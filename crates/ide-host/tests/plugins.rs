//! End-to-end tests of the plugin host against real components.
//!
//! The components are checked in (`dist/plugin.wasm` of the fixtures in
//! `crates/ide-plugin/tests/fixtures/`: `hello`, `jobs`, `misbehave`, …) so
//! tests need no wasm toolchain. Rebuild them with
//! `plugins/build.sh <dir>` after changing their source or `wit/`.

mod common;

use ide_core::error::ErrorKind;
use ide_core::ipc_path::to_ipc;
use ide_host::plugins::*;
use ide_host::{Host, HostConfig};
use ide_plugin::{EditorContext, HostError, Invocation, Limits};
use parking_lot::Mutex;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

type Events = Arc<Mutex<Vec<(Option<String>, PluginEvent)>>>;
type EventReadGate = (std::sync::mpsc::Sender<()>, std::sync::mpsc::Receiver<()>);

/// What plugins see of the test project: real `Documents`, as in the IDE.
struct TestWorkspace {
    root: PathBuf,
    other_roots: Mutex<Vec<PathBuf>>,
    documents: Arc<ide_workspace::Documents>,
    trusted: bool,
    project_queries_left: Mutex<Option<usize>>,
    event_read_gate: Mutex<Option<EventReadGate>>,
    on_write_check: Mutex<Option<Box<dyn FnOnce() + Send>>>,
    /// (producer, path) → published diagnostics.
    diagnostics: Mutex<std::collections::BTreeMap<(String, PathBuf), Vec<ide_core::Diagnostic>>>,
    /// plugin → its settings as the user set them.
    settings: Mutex<std::collections::BTreeMap<String, serde_json::Map<String, serde_json::Value>>>,
    global_settings: Mutex<std::collections::BTreeMap<String, serde_json::Map<String, serde_json::Value>>>,
    /// What plugins sent the language server `mock`: (method, params, whether a notification).
    server_messages: Mutex<Vec<(String, Option<serde_json::Value>, bool)>>,
    /// Files opened with `open`: the editors of the "main" window.
    editors: Mutex<Vec<PathBuf>>,
}

impl TestWorkspace {
    fn new(root: &Path) -> Arc<Self> {
        let documents = ide_workspace::Documents::new(
            Arc::new(ide_core::NullSink),
            Box::new(|_: &Path, _: Option<&str>| ide_core::LanguageId::new("text")),
        );
        Arc::new(Self {
            root: root.to_path_buf(),
            other_roots: Mutex::default(),
            documents: Arc::new(documents),
            trusted: true,
            project_queries_left: Mutex::new(None),
            event_read_gate: Mutex::new(None),
            on_write_check: Mutex::new(None),
            diagnostics: Mutex::default(),
            settings: Mutex::default(),
            global_settings: Mutex::default(),
            server_messages: Mutex::default(),
            editors: Mutex::default(),
        })
    }

    /// Opens `rel` in an "editor": the invocation's focused editor.
    fn open(&self, rel: &str, selections: &[(u32, u32, u32, u32)]) -> EditorContext {
        let path = self.root.join(rel);
        self.documents.open(&path).unwrap();
        self.editors.lock().push(path.clone());
        let selections = selections
            .iter()
            .map(|&(a, b, c, d)| ide_core::Range::new(ide_core::Pos::new(a, b), ide_core::Pos::new(c, d)))
            .collect();
        EditorContext { path, language: "text".into(), selections, visible_lines: None }
    }

    fn text(&self, rel: &str) -> String {
        self.documents.text_of(&self.root.join(rel)).unwrap()
    }

    /// The user types at the start of the document.
    fn type_text(&self, rel: &str, text: &str) {
        let doc = self.documents.by_path(&self.root.join(rel)).unwrap();
        let edit = ide_core::TextEdit { range: ide_core::Range::default(), new_text: text.into() };
        self.documents.apply_edits(doc, &[edit]).unwrap();
    }
}

impl PluginWorkspace for TestWorkspace {
    fn repositories(&self, root: &Path) -> Result<ide_vcs::Repos, HostError> {
        ide_vcs::Repos::discover(root, &|_| false).map_err(|e| HostError::Failed(e.message))
    }

    fn run_configuration(&self, _client: &str, plugin: &str, id: &str) -> Result<ide_run::RunConfig, HostError> {
        if !(plugin == "execution" && matches!(id, "detected" | "dynamic" | "built")
            || plugin == "api14" && id == "tests"
            || plugin == "test.run-attach" && id == "server")
        {
            return Err(HostError::NotFound(id.into()));
        }
        let command = if plugin == "test.run-attach" { "attach-tool" } else { "execution-tool" };
        Ok(ide_run::RunConfig {
            id: format!("plugin:{plugin}:{id}"),
            name: "Tests".into(),
            kind: "plugin".into(),
            command: command.into(),
            args: vec!["test".into()],
            cwd: Some(self.root.clone().into()),
            env: Default::default(),
            detected: true,
            is_test: true,
            debug_adapter: None,
            allow_parallel: false,
            extras: ide_run::RunExtras { params: [("framework".into(), "plugin".into())].into(), ..Default::default() },
        })
    }

    fn projects(&self) -> Vec<PathBuf> {
        std::iter::once(self.root.clone()).chain(self.other_roots.lock().iter().cloned()).collect()
    }
    fn open_editors(&self, client: &str) -> Result<Vec<ide_plugin::OpenEditor>, HostError> {
        let editors = if client == "main" { self.editors.lock().clone() } else { Vec::new() };
        Ok(editors
            .into_iter()
            .map(|p| ide_plugin::OpenEditor {
                path: p.to_string_lossy().into(),
                language: "text".into(),
                dirty: false,
                active: false,
            })
            .collect())
    }
    /// Find in Files over the fixture's files on disk.
    fn search_text(
        &self,
        _client: Option<&str>,
        root: &Path,
        query: ide_plugin::TextQuery,
        limit: u32,
        cancel: &ide_core::CancellationToken,
    ) -> Result<ide_plugin::TextSearch, HostError> {
        let query = ide_search::SearchQuery {
            pattern: query.pattern,
            is_regex: query.regex,
            case_sensitive: query.case_sensitive,
            whole_word: query.whole_word,
            include: query.include,
            exclude: query.exclude,
            scope: ide_search::SearchScope::Project,
            max_matches: limit,
            context: Default::default(),
            include_excluded: false,
            skip_large_files: false,
        };
        let files = Mutex::new(Vec::new());
        let summary = ide_search::search(root, &query, &|_| None, cancel, &|file| files.lock().push(file))
            .map_err(|e| HostError::Failed(e.to_string()))?;
        let matches = files
            .into_inner()
            .into_iter()
            .flat_map(|file| {
                file.matches.into_iter().map(move |m| ide_plugin::TextMatch {
                    location: ide_plugin::Location {
                        path: PathBuf::from(&file.path.0),
                        range: ide_core::Range::new(ide_core::Pos::new(m.line, 0), ide_core::Pos::new(m.line, 0)),
                    },
                    line: m.text,
                })
            })
            .collect();
        Ok(ide_plugin::TextSearch { matches, limit_hit: summary.limit_hit })
    }
    fn buffer_text(&self, path: &Path) -> Option<String> {
        if path.ends_with("event-barrier.txt") || path.ends_with("routes.txt") {
            let gate = self.event_read_gate.lock().take();
            if let Some((entered, release)) = gate {
                entered.send(()).unwrap();
                release.recv_timeout(Duration::from_secs(10)).expect("release blocked event read");
            }
        }
        if path.ends_with("stalled.txt") {
            std::thread::sleep(Duration::from_millis(900));
        }
        self.documents.text_of(path)
    }
    fn buffer_dirty(&self, path: &Path) -> bool {
        let on_check = self.on_write_check.lock().take();
        if let Some(on_check) = on_check {
            on_check();
        }
        self.documents.by_path(path).is_some_and(|doc| self.documents.is_dirty(doc).unwrap_or(false))
    }
    fn document(&self, path: &Path) -> Option<(u64, String)> {
        let snap = self.documents.snapshot(self.documents.by_path(path)?).ok()?;
        Some((u64::from(snap.version), snap.text))
    }
    fn apply_edits(
        &self,
        path: &Path,
        version: u64,
        edits: &[ide_core::TextEdit],
        background: bool,
    ) -> Result<u64, HostError> {
        let doc = self.documents.by_path(path).ok_or_else(|| HostError::NotFound("not open".into()))?;
        let applied = if background {
            self.documents.apply_background_edits_at(doc, version as u32, edits)
        } else {
            self.documents.apply_edits_at(doc, version as u32, edits)
        };
        match applied {
            Ok(Some(v)) => Ok(u64::from(v)),
            Ok(None) => Err(HostError::Stale),
            Err(e) => Err(HostError::Failed(e.message)),
        }
    }
    fn trusted(&self, _root: &Path) -> bool {
        self.trusted
    }
    /// One language server runs for the project, `mock`: it answers with what it was sent.
    fn lsp_request(
        &self,
        _root: &Path,
        server: &str,
        method: &str,
        params: Option<serde_json::Value>,
        notify: bool,
        _cancel: &ide_core::CancellationToken,
        _timeout: Duration,
    ) -> Result<serde_json::Value, HostError> {
        if server != "mock" {
            return Err(HostError::NotFound(format!("no language server `{server}` is running for this project")));
        }
        self.server_messages.lock().push((method.into(), params.clone(), notify));
        Ok(if notify { serde_json::Value::Null } else { serde_json::json!({ "method": method, "params": params }) })
    }
    /// A Maven module with a lost version conflict, and a Gradle project with one report.
    fn build_graph(&self, _root: &Path) -> Result<BuildGraph, HostError> {
        let dep = |artifact: &str, version: &str| ide_build::MavenDependency {
            group_id: "org.apache.commons".into(),
            artifact_id: artifact.into(),
            version: Some(version.into()),
            scope: "compile".into(),
            ..Default::default()
        };
        let mut text = dep("commons-text", "1.11.0");
        text.children = vec![ide_build::MavenDependency {
            omitted: Some(ide_build::Omission::Conflict),
            conflict_with: Some("3.14.0".into()),
            ..dep("commons-lang3", "3.12.0")
        }];
        let app = ide_build::MavenProject {
            group_id: "com.example".into(),
            artifact_id: "app".into(),
            version: "1.0".into(),
            dependencies: vec![text],
            ..Default::default()
        };
        let snakeyaml = ide_build::GradleDependency {
            group: "org.yaml".into(),
            name: "snakeyaml".into(),
            requested: Some("2.2".into()),
            ..Default::default()
        };
        let report = ide_build::GradleReport {
            project: ":web".into(),
            configuration: "runtimeClasspath".into(),
            dependencies: vec![snakeyaml],
        };
        Ok(BuildGraph { maven: vec![app], gradle: vec![GradleModule { path: ":web".into(), reports: vec![report] }] })
    }
    fn project_windows(&self, root: &Path) -> Vec<String> {
        // `main` shows the fixture project; other open roots have no window left.
        if root == self.root { vec!["closing".into(), "main".into()] } else { Vec::new() }
    }
    fn project_of(&self, _window: &str) -> Option<PathBuf> {
        if let Some(left) = self.project_queries_left.lock().as_mut() {
            if *left == 0 {
                return None;
            }
            *left -= 1;
        }
        Some(self.root.clone())
    }
    fn publish_diagnostics(
        &self,
        source: &str,
        path: &Path,
        items: Vec<ide_core::Diagnostic>,
    ) -> Result<(), HostError> {
        if !path.starts_with(&self.root) {
            return Err(HostError::Invalid("not in the project".into()));
        }
        self.diagnostics.lock().insert((source.to_owned(), path.to_path_buf()), items);
        Ok(())
    }
    fn plugin_settings(&self, plugin: &str, root: Option<&Path>) -> serde_json::Map<String, serde_json::Value> {
        let layer = if root.is_some() { &self.settings } else { &self.global_settings };
        layer.lock().get(plugin).cloned().unwrap_or_default()
    }
}

fn repo() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../..").canonicalize().unwrap()
}

/// A test fixture plugin (`crates/ide-plugin/tests/fixtures/<name>`).
fn sample(name: &str) -> PathBuf {
    repo().join("crates/ide-plugin/tests/fixtures").join(name)
}

fn theme_template() -> PathBuf {
    repo().join("crates/ide-host/src/bin/openidea-plugin/theme-template")
}

fn misbehave_pkg() -> PathBuf {
    repo().join("crates/ide-plugin/tests/fixtures/misbehave")
}

/// `misbehave` with `fs.read:<granted>` added to its capabilities.
fn misbehave_granted(dir: &Path, granted: &Path) -> PathBuf {
    let pkg = dir.join("misbehave-granted");
    copy_dir(&misbehave_pkg(), &pkg);
    let manifest = pkg.join("plugin.toml");
    let text = std::fs::read_to_string(&manifest).unwrap();
    let path = granted.to_string_lossy().replace('\\', "/");
    let required = format!("required = [\"project.read\", \"fs.read:{path}\"]");
    let text = text.replace("required = [\"project.read\"]", &required);
    std::fs::write(&manifest, text).unwrap();
    pkg
}

/// `misbehave` requiring `capability` too, which is new in API 1.3.
fn misbehave_with(dir: &Path, name: &str, capability: &str) -> PathBuf {
    let pkg = dir.join(name);
    copy_dir(&misbehave_pkg(), &pkg);
    let manifest = pkg.join("plugin.toml");
    let text = std::fs::read_to_string(&manifest).unwrap();
    let required = format!("required = [\"project.read\", \"{capability}\"]");
    let text = text
        .replace("required = [\"project.read\"]", &required)
        .replace("engines.openidea = \"^1.0\"", "engines.openidea = \"^1.3\"");
    std::fs::write(&manifest, text).unwrap();
    pkg
}

/// Whether `f` holds within 5 s. A call a slow runner keeps waiting behind
/// another (or behind a new instance starting) holds once it caught up.
fn eventually(mut f: impl FnMut() -> bool) -> bool {
    let until = Instant::now() + Duration::from_secs(5);
    while !f() {
        if Instant::now() > until {
            return false;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    true
}

/// A theme package with a light and a dark theme, plus licence files, in `dir`.
fn write_theme_pair(dir: &Path) {
    std::fs::create_dir_all(dir.join("t")).unwrap();
    std::fs::write(
        dir.join("plugin.toml"),
        "id = \"theme-pair\"\nname = \"Pair\"\nversion = \"1.0.0\"\nengines.openidea = \"^1.0\"\n\
         [[contributes.themes]]\npath = \"t/day.json\"\n[[contributes.themes]]\npath = \"t/night.json\"\n",
    )
    .unwrap();
    std::fs::write(
        dir.join("t/day.json"),
        r##"{"id":"day","name":"Day","kind":"light","tokens":{"--bg-frame":"#eeeeee"}}"##,
    )
    .unwrap();
    std::fs::write(
        dir.join("t/night.json"),
        r##"{"id":"night","name":"Night","kind":"dark","tokens":{"--bg-frame":"#111111"}}"##,
    )
    .unwrap();
    std::fs::write(dir.join("LICENSE"), "MIT License\n").unwrap();
    std::fs::write(dir.join("NOTICE"), "Palette notice\n").unwrap();
}

fn copy_dir(from: &Path, to: &Path) {
    std::fs::create_dir_all(to).unwrap();
    for entry in std::fs::read_dir(from).unwrap().flatten() {
        let (src, dst) = (entry.path(), to.join(entry.file_name()));
        if entry.file_name() == "target" {
            continue;
        }
        if src.is_dir() { copy_dir(&src, &dst) } else { std::fs::copy(&src, &dst).map(|_| ()).unwrap() }
    }
}

/// A copy of `hello` whose manifest is rewritten by `f`.
fn hello_variant(dir: &Path, f: impl Fn(&str) -> String) -> PathBuf {
    let pkg = dir.join("hello");
    copy_dir(&sample("hello"), &pkg);
    let manifest = pkg.join("plugin.toml");
    let text = std::fs::read_to_string(&manifest).unwrap();
    std::fs::write(&manifest, f(&text)).unwrap();
    pkg
}

/// `hello` requiring `required`, activated by `insert-date` only.
fn hello_02(text: &str, required: &str) -> String {
    text.replace("activation = [\"on-command:*\", \"on-view:greetings\"]", "activation = [\"on-command:insert-date\"]")
        .replace("required = [\"editor.read\", \"editor.write\"]", &format!("required = [{required}]"))
}

/// `hello` with a 0.1 manifest (`openidea-api`, `permissions`, no activation).
fn hello_01(text: &str) -> String {
    // A Windows checkout may have CRLF line ends.
    text.replace("\r\n", "\n")
        .replace("engines.openidea = \"^1.0\"", "openidea-api = \"0.1\"")
        .replace("activation = [\"on-command:*\", \"on-view:greetings\"]\n", "")
        .replace(
            "[capabilities]\nrequired = [\"editor.read\", \"editor.write\"]",
            "permissions = [\"project-read\", \"editor-read\", \"editor-write\"]",
        )
}

struct Fixture {
    host: PluginHost,
    workspace: Arc<TestWorkspace>,
    events: Events,
    _tmp: tempfile::TempDir,
    plugins_dir: PathBuf,
    project: PathBuf,
}

fn fixture(limits: Limits) -> Fixture {
    let tmp = tempfile::tempdir().unwrap();
    let plugins_dir = tmp.path().join("plugins");
    let project = tmp.path().join("project");
    std::fs::create_dir_all(project.join("src")).unwrap();
    std::fs::write(project.join("src/notes.txt"), "one two three\nfour five\n").unwrap();
    std::fs::write(tmp.path().join("secret.txt"), "top secret").unwrap();
    let project = ide_core::canonicalize(project).unwrap();
    let events: Events = Arc::default();
    let sink = {
        let events = events.clone();
        move |client: Option<&str>, e: PluginEvent| events.lock().push((client.map(str::to_owned), e))
    };
    let host = PluginHost::new(plugins_dir.clone(), Arc::new(sink), limits).unwrap();
    let workspace = TestWorkspace::new(&project);
    host.set_workspace(Some(workspace.clone()));
    host.load_all();
    host.startup_finished();
    Fixture { host, workspace, events, _tmp: tmp, plugins_dir, project }
}

impl Fixture {
    fn inv(&self) -> Invocation {
        Invocation {
            command_chain: Vec::new(),
            client: Some("main".into()),
            workspace_root: Some(self.project.clone()),
            editor: None,
            selected_paths: Vec::new(),
            global_settings: false,
            git_action: None,
            confirmed_tool_call: false,
        }
    }

    fn install(&self, dir: &Path) -> PluginInfo {
        self.host.install_from_dir(dir, &Consent::all()).unwrap()
    }

    /// The installed copy of a plugin (its active version's directory).
    fn installed(&self, id: &str) -> PathBuf {
        self.host.info_of(id).unwrap().path.0
    }

    fn run(&self, plugin: &str, cmd: &str, arg: Option<&str>) -> Result<Option<String>, String> {
        self.host.run_command(plugin, cmd, arg, self.inv()).map_err(|e| e.message)
    }

    /// Runs a command with `editor` focused.
    fn run_in(&self, editor: &EditorContext, plugin: &str, cmd: &str) -> Result<Option<String>, String> {
        let inv = Invocation { editor: Some(editor.clone()), ..self.inv() };
        self.host.run_command(plugin, cmd, None, inv).map_err(|e| e.message)
    }

    fn status(&self, id: &str) -> PluginStatus {
        self.host.info_of(id).unwrap().status
    }

    fn take_events(&self) -> Vec<(Option<String>, PluginEvent)> {
        std::mem::take(&mut *self.events.lock())
    }

    /// Titles of the `commands` UI contributions of `plugin`.
    fn command_titles(&self, plugin: &str) -> Vec<String> {
        self.host
            .ui_items(COMMANDS)
            .into_iter()
            .filter(|c| c.plugin_id == plugin)
            .map(|c| c.decl["title"].as_str().unwrap().to_owned())
            .collect()
    }

    fn theme_kinds(&self, plugin: &str) -> Vec<(String, ThemeKind)> {
        self.host
            .ui_items("themes")
            .into_iter()
            .filter(|c| c.plugin_id == plugin)
            .map(|c| {
                let t: ThemeDef = serde_json::from_value(c.decl).unwrap();
                (t.id, t.kind)
            })
            .collect()
    }
}

#[test]
fn hello_plugin_commands() {
    let f = fixture(Limits::default());
    let info = f.install(&sample("hello"));
    assert_eq!(info.status, PluginStatus::Inactive, "{:?}", info.error);
    assert!(f.installed("hello").join("plugin.toml").is_file());
    assert!(f.installed("hello").join("dist/plugin.wasm").is_file());
    assert_eq!(f.command_titles("hello"), ["Hello: Insert Date", "Hello: Word Count of Active File"]);

    // Insert Date: one versioned edit replacing every selection (one undo step).
    let editor = f.workspace.open("src/notes.txt", &[(0, 0, 0, 0), (1, 0, 1, 4)]);
    let date = f.run_in(&editor, "hello", "insert-date").unwrap().unwrap();
    assert!(date.len() == 10 && date.as_bytes()[4] == b'-' && date.starts_with("20"), "{date}");
    assert_eq!(f.workspace.text("src/notes.txt"), format!("{date}one two three\n{date} five\n"));
    assert_eq!(f.status("hello"), PluginStatus::Active, "activated by its command");

    // Word Count reads the document, unsaved changes included.
    let summary = f.run_in(&editor, "hello", "word-count").unwrap().unwrap();
    assert!(summary.starts_with("5 words, 2 lines"), "{summary}");
    assert!(f.take_events().iter().any(|(client, e)| client.as_deref() == Some("main")
        && matches!(e,
        PluginEvent::Notification { title, level: NotificationLevel::Info, .. } if title == "Word count: notes.txt")));

    // Without an editor it fails cleanly; guest errors don't disable the plugin.
    assert!(f.run("hello", "word-count", None).unwrap_err().contains("no file is open"));
    let inv = Invocation { editor: Some(editor.clone()), ..f.inv() };
    let err = f.host.run_command("hello", "nope", None, inv).unwrap_err();
    assert_eq!(err.kind, ErrorKind::NotFound, "{err:?}");
    assert_eq!(f.status("hello"), PluginStatus::Active);
    let stats = f.host.info_of("hello").unwrap().stats;
    assert_eq!(stats.activations, 1);
    // "no file is open" is the plugin failing; an unknown command is not.
    assert!(stats.calls >= 4 && stats.errors == 1, "{stats:?}");
}

/// Edits name the document version they were computed for.
#[test]
fn edits_are_refused_when_the_document_changed() {
    use ide_plugin::{HostApi, Runtime, RuntimeSetup};
    let f = fixture(Limits::default());
    f.install(&sample("hello"));
    let editor = f.workspace.open("src/notes.txt", &[(0, 0, 0, 3)]);
    let doc = f.workspace.document(&editor.path).unwrap();
    f.workspace.type_text("src/notes.txt", "typed ");
    let edit = ide_core::TextEdit {
        range: ide_core::Range::new(ide_core::Pos::new(0, 0), ide_core::Pos::new(0, 3)),
        new_text: "ONE".into(),
    };
    assert_eq!(f.workspace.apply_edits(&editor.path, doc.0, std::slice::from_ref(&edit), false), Err(HostError::Stale));
    assert_eq!(f.workspace.text("src/notes.txt"), "typed one two three\nfour five\n");
    let now = f.workspace.document(&editor.path).unwrap().0;
    assert_eq!(f.workspace.apply_edits(&editor.path, now, &[edit], false), Ok(now + 1));
    assert_eq!(f.workspace.text("src/notes.txt"), "ONEed one two three\nfour five\n");
    let _ = (
        std::any::type_name::<Runtime>(),
        std::any::type_name::<RuntimeSetup>(),
        std::any::type_name::<&dyn HostApi>(),
    );
}

#[test]
fn read_file_is_confined_to_the_project() {
    let f = fixture(Limits::default());
    f.install(&misbehave_pkg());
    assert_eq!(f.run("misbehave", "read", Some("src/notes.txt")).unwrap().unwrap(), "one two three\nfour five\n");
    let abs = f.project.join("src/notes.txt");
    assert!(f.run("misbehave", "read", Some(abs.to_str().unwrap())).is_ok());
    let err = f.run("misbehave", "read", Some("../secret.txt")).unwrap_err();
    assert!(err.contains("outside the project root"), "{err}");
    let err = f.run("misbehave", "read", Some("src/../../secret.txt")).unwrap_err();
    assert!(err.contains("outside the project root"), "{err}");
    assert!(f.run("misbehave", "read", Some("/etc/hosts")).is_err());
    // A missing path inside the project is `not-found`, like the mock reports.
    let err = f.run("misbehave", "read", Some("src/missing.txt")).unwrap_err();
    assert!(err.contains("not found"), "{err}");
    // Without a project there is nothing to read.
    let inv = Invocation::default();
    let err = f.host.run_command("misbehave", "read", Some("src/notes.txt"), inv).unwrap_err().message;
    assert!(err.contains("no project is open"), "{err}");
    assert_eq!(f.run("misbehave", "root", None).unwrap().unwrap(), to_ipc(&f.project));
    assert_eq!(f.status("misbehave"), PluginStatus::Active);
}

/// `project.read-files` reads each path as `read-file`, in order, and refuses oversized batches.
#[test]
fn read_files_reads_like_read_file_in_order_and_bounds_batches() {
    let f = fixture(Limits::default());
    f.install(&misbehave_pkg());
    std::fs::write(f.project.join("src/other.txt"), "other\n").unwrap();
    std::fs::write(f.project.join("src/bad.bin"), [0xff, 0xfe]).unwrap();
    let abs = f.project.join("src/other.txt");
    f.workspace.open("src/notes.txt", &[]);
    f.workspace.type_text("src/notes.txt", "typed ");
    let paths = ["src/notes.txt", abs.to_str().unwrap(), "src/missing.txt", "../secret.txt", "src/bad.bin"];
    let out = f.run("misbehave", "read-files", Some(&paths.join("\n"))).unwrap().unwrap();
    assert_eq!(out, r#"[Some("typed one two three\nfour five\n"), Some("other\n"), None, None, None]"#);
    // Without a project there is nothing to read.
    let inv = Invocation::default();
    let err = f.host.run_command("misbehave", "read-files", Some("src/notes.txt"), inv).unwrap_err().message;
    assert!(err.contains("no project is open"), "{err}");
    // A single file over 16 MiB is `None`; more than 16 MiB of text total is invalid.
    std::fs::write(f.project.join("src/big.txt"), vec![b'a'; (16 << 20) + 1]).unwrap();
    let out = f.run("misbehave", "read-files", Some("src/big.txt")).unwrap().unwrap();
    assert_eq!(out, "[None]");
    std::fs::write(f.project.join("src/a9.txt"), vec![b'a'; 9 << 20]).unwrap();
    std::fs::write(f.project.join("src/b9.txt"), vec![b'b'; 9 << 20]).unwrap();
    let two = "src/a9.txt\nsrc/b9.txt";
    let err = f.run("misbehave", "read-files", Some(two)).unwrap_err();
    assert!(err.contains("split"), "{err}");
    // More than 512 paths is invalid before reading.
    let many = vec!["src/notes.txt"; 513].join("\n");
    let err = f.run("misbehave", "read-files", Some(&many)).unwrap_err();
    assert!(err.contains("512") && err.contains("split"), "{err}");
    assert_eq!(f.status("misbehave"), PluginStatus::Active);
}

/// `project.read-bytes` returns the exact bytes on disk, where `read-file`
/// wants UTF-8, and follows `read-file`'s confinement rules.
#[test]
fn read_bytes_reads_the_project_file_exactly_and_stays_inside() {
    let f = fixture(Limits::default());
    f.install(&misbehave_pkg());
    let binary = [0x25u8, 0x50, 0x44, 0x46, 0x00, 0xff, 0x1b, 0x7f];
    std::fs::write(f.project.join("logo.bin"), binary).unwrap();
    let hex = binary.iter().map(|b| format!("{b:02x}")).collect::<Vec<_>>().join(" ");
    assert_eq!(f.run("misbehave", "read-bytes", Some("logo.bin")).unwrap().unwrap(), format!("8 {hex}"));
    let abs = f.project.join("logo.bin");
    assert_eq!(f.run("misbehave", "read-bytes", Some(abs.to_str().unwrap())).unwrap().unwrap(), format!("8 {hex}"));
    // The same refusal and not-found behaviour as `read-file`; like every
    // refusal, it is the plugin's to handle: it keeps running.
    let err = f.run("misbehave", "read-bytes", Some("../secret.txt")).unwrap_err();
    assert!(err.contains("outside the project root"), "{err}");
    let err = f.run("misbehave", "read-bytes", Some("src/missing.bin")).unwrap_err();
    assert!(err.contains("not found"), "{err}");
    let err = f.run("misbehave", "read-bytes", Some("src")).unwrap_err();
    assert!(err.contains("not a file"), "{err}");
    assert_eq!(f.status("misbehave"), PluginStatus::Active);
}

/// `fs.read` reaches the granted paths and nothing else, through the real
/// component: the same checks the runtime makes, against a real file system.
#[test]
fn fs_read_reaches_only_the_granted_paths() {
    let f = fixture(Limits::default());
    let shared = f._tmp.path().join("shared");
    std::fs::create_dir_all(&shared).unwrap();
    let notes = shared.join("notes.txt");
    std::fs::write(&notes, "outside the project\n").unwrap();
    // A sibling whose name starts with the grant's: not covered by it.
    let sibling = f._tmp.path().join("shared-other");
    std::fs::create_dir_all(&sibling).unwrap();
    let other = sibling.join("notes.txt");
    std::fs::write(&other, "not the same directory\n").unwrap();
    let secret = f._tmp.path().join("secret.txt");
    f.install(&misbehave_granted(f._tmp.path(), &shared));

    assert_eq!(f.run("misbehave", "fsread", Some(notes.to_str().unwrap())).unwrap().unwrap(), "outside the project\n");
    let err = f.run("misbehave", "fsread", Some(secret.to_str().unwrap())).unwrap_err();
    assert!(err.contains("fs.read:"), "the refusal names what to grant: {err}");
    let err = f.run("misbehave", "fsread", Some(other.to_str().unwrap())).unwrap_err();
    assert!(err.contains("fs.read:"), "a name prefix grants nothing: {err}");
    let err = f.run("misbehave", "fsread", Some("notes.txt")).unwrap_err();
    assert!(err.contains("absolute"), "{err}");
    let err = f.run("misbehave", "fsread", Some(shared.to_str().unwrap())).unwrap_err();
    assert!(err.contains("not a file"), "{err}");
    let missing = shared.join("gone.txt");
    let err = f.run("misbehave", "fsread", Some(missing.to_str().unwrap())).unwrap_err();
    assert!(err.starts_with("not found:"), "{err}");
    // A refusal is the plugin's to handle, like any other error it gets.
    let info = f.host.info_of("misbehave").unwrap();
    assert_eq!((info.status, info.stats.crashes, info.stats.errors), (PluginStatus::Active, 0, 0), "{info:?}");
}

/// `fs.read-dir` lists a granted directory, sorted, and refuses the rest.
#[test]
fn fs_read_dir_lists_a_granted_directory() {
    let f = fixture(Limits::default());
    let shared = f._tmp.path().join("shared");
    std::fs::create_dir_all(shared.join("zeta")).unwrap();
    std::fs::write(shared.join("beta.txt"), "b").unwrap();
    std::fs::write(shared.join("alpha.txt"), "a").unwrap();
    f.install(&misbehave_granted(f._tmp.path(), &shared));

    let listing = f.run("misbehave", "read-dir", Some(shared.to_str().unwrap())).unwrap().unwrap();
    let lines: Vec<&str> = listing.lines().collect();
    assert_eq!(lines, vec!["file alpha.txt", "file beta.txt", "dir zeta"], "{listing}");

    // A file is not a directory, and a path outside the grant is refused.
    let file = shared.join("alpha.txt");
    let err = f.run("misbehave", "read-dir", Some(file.to_str().unwrap())).unwrap_err();
    assert!(err.contains("not a directory"), "{err}");
    let err = f.run("misbehave", "read-dir", Some(f._tmp.path().to_str().unwrap())).unwrap_err();
    assert!(err.contains("fs.read:"), "{err}");
}

/// `project.write` creates and replaces files under the project root, and never
/// leaves it, through the real component.
#[test]
fn project_write_stays_inside_the_project() {
    let f = fixture(Limits::default());
    f.install(&misbehave_with(f._tmp.path(), "misbehave-project-writer", "project.write"));

    // A Run configuration: neither the file nor `.openidea/` exists yet.
    assert_eq!(f.run("misbehave", "projwrite", Some(".openidea/run.toml")).unwrap(), None);
    let conf = f.project.join(".openidea").join("run.toml");
    assert_eq!(std::fs::read_to_string(&conf).unwrap(), "written inside the project\n");
    // What it wrote reads back through the project.
    assert_eq!(
        f.run("misbehave", "read", Some(".openidea/run.toml")).unwrap().as_deref(),
        Some("written inside the project\n")
    );
    // An absolute path inside the root lands in the same place.
    let fresh = f.project.join("build").join("patch.txt");
    assert_eq!(f.run("misbehave", "projwrite", Some(fresh.to_str().unwrap())).unwrap(), None);
    assert_eq!(std::fs::read_to_string(&fresh).unwrap(), "written inside the project\n");
    // Replacing an existing file rewrites it whole.
    assert_eq!(f.run("misbehave", "projwrite", Some("src/notes.txt")).unwrap(), None);
    assert_eq!(std::fs::read_to_string(f.project.join("src/notes.txt")).unwrap(), "written inside the project\n");
    // Unsaved changes in an editor are not overwritten.
    f.workspace.open("src/notes.txt", &[]);
    f.workspace.type_text("src/notes.txt", "typed ");
    let err = f.run("misbehave", "projwrite", Some("src/notes.txt")).unwrap_err();
    assert!(err.contains("unsaved changes"), "{err}");
    // Leaving the root is refused, and nothing is written.
    let err = f.run("misbehave", "projwrite", Some("../escape.txt")).unwrap_err();
    assert!(err.contains("outside the project root"), "{err}");
    let info = f.host.info_of("misbehave").unwrap();
    assert_eq!((info.status, info.stats.crashes, info.stats.errors), (PluginStatus::Active, 0, 0), "{info:?}");
}

#[cfg(unix)]
#[test]
fn project_writes_confine_symlink_targets() {
    use std::os::unix::fs::symlink;
    let f = fixture(Limits::default());
    f.install(&misbehave_with(f._tmp.path(), "misbehave-symlink-writer", "project.write"));
    let outside = f._tmp.path().join("secret.txt");
    let missing = f._tmp.path().join("missing.txt");
    symlink(&outside, f.project.join("outside.txt")).unwrap();
    symlink(&missing, f.project.join("dangling.txt")).unwrap();
    for name in ["outside.txt", "dangling.txt"] {
        let error = f.run("misbehave", "projwrite", Some(name)).unwrap_err();
        assert!(error.contains("access outside the project root is not allowed"), "{error}");
    }
    assert_eq!(std::fs::read_to_string(outside).unwrap(), "top secret");
    assert!(!missing.exists());
    for (name, target) in [("inside.txt", "src/notes.txt"), ("new.txt", "new/deep.txt")] {
        symlink(target, f.project.join(name)).unwrap();
        f.run("misbehave", "projwrite", Some(name)).unwrap();
        assert_eq!(std::fs::read_to_string(f.project.join(target)).unwrap(), "written inside the project\n");
        assert!(std::fs::symlink_metadata(f.project.join(name)).unwrap().is_symlink());
    }
}

/// `fs.write` replaces files the grant covers and nothing else, through the
/// real component.
#[test]
fn fs_write_reaches_only_the_granted_paths() {
    let f = fixture(Limits::default());
    let shared = f._tmp.path().join("shared");
    std::fs::create_dir_all(&shared).unwrap();
    let notes = shared.join("notes.txt");
    std::fs::write(&notes, "old\n").unwrap();
    let bommed = shared.join("bom.txt");
    std::fs::write(&bommed, b"\xef\xbb\xbfold").unwrap();
    let sibling = f._tmp.path().join("shared-other");
    std::fs::create_dir_all(&sibling).unwrap();
    let other = sibling.join("notes.txt");
    std::fs::write(&other, "not the same directory\n").unwrap();
    let secret = f._tmp.path().join("secret.txt");
    std::fs::write(&secret, "keep me\n").unwrap();
    let grant = format!("fs.write:{}", shared.to_string_lossy().replace('\\', "/"));
    f.install(&misbehave_with(f._tmp.path(), "misbehave-writable", &grant));

    // An existing file is replaced…
    assert_eq!(f.run("misbehave", "fswrite", Some(notes.to_str().unwrap())).unwrap(), None);
    assert_eq!(std::fs::read_to_string(&notes).unwrap(), "written by the plugin\n");
    // …a new one is created…
    let fresh = shared.join("fresh.txt");
    assert_eq!(f.run("misbehave", "fswrite", Some(fresh.to_str().unwrap())).unwrap(), None);
    assert_eq!(std::fs::read_to_string(&fresh).unwrap(), "written by the plugin\n");
    // …and a file's encoding and BOM survive the write.
    assert_eq!(f.run("misbehave", "fswrite", Some(bommed.to_str().unwrap())).unwrap(), None);
    let bytes = std::fs::read(&bommed).unwrap();
    assert!(bytes.starts_with(b"\xef\xbb\xbf"), "the BOM stays: {bytes:?}");
    assert_eq!(String::from_utf8(bytes[3..].to_vec()).unwrap(), "written by the plugin\n");

    // Outside the grant nothing changes.
    let err = f.run("misbehave", "fswrite", Some(secret.to_str().unwrap())).unwrap_err();
    assert!(err.contains("fs.write:"), "the refusal names what to grant: {err}");
    assert_eq!(std::fs::read_to_string(&secret).unwrap(), "keep me\n");
    let err = f.run("misbehave", "fswrite", Some(other.to_str().unwrap())).unwrap_err();
    assert!(err.contains("fs.write:"), "a name prefix grants nothing: {err}");
    let err = f.run("misbehave", "fswrite", Some("notes.txt")).unwrap_err();
    assert!(err.contains("absolute"), "{err}");
    let missing_parent = shared.join("conf").join("web.xml");
    let err = f.run("misbehave", "fswrite", Some(missing_parent.to_str().unwrap())).unwrap_err();
    assert!(err.contains("directory does not exist"), "{err}");
    // Writing a directory fails rather than replacing it.
    assert!(f.run("misbehave", "fswrite", Some(shared.to_str().unwrap())).is_err(), "a directory is not a file");
    assert!(shared.is_dir(), "the directory is still there");

    // `fs.write` does not carry `fs.read`.
    let err = f.run("misbehave", "fsread", Some(notes.to_str().unwrap())).unwrap_err();
    assert!(err.contains("fs.read:"), "write does not imply read: {err}");
    // A refusal is the plugin's to handle, like any other error it gets.
    let info = f.host.info_of("misbehave").unwrap();
    assert_eq!((info.status, info.stats.crashes, info.stats.errors), (PluginStatus::Active, 0, 0), "{info:?}");
}

/// A program kept running behind a handle: the plugin writes its stdin, closes
/// it, and waits for the exit status and what the program printed. A one-off run
/// passes the environment it names.
#[test]
fn a_plugin_keeps_a_process_running_behind_a_handle() {
    let f = fixture(Limits::default());
    f.install(&misbehave_pkg());
    f.host.set_capability("misbehave", "process:git", false).unwrap();
    assert!(f.run("misbehave", "envrun", Some("legacy")).unwrap_err().contains("process:git"));
    for command in ["envrun", "envstart", "child"] {
        let err = f.run("misbehave", command, None).unwrap_err();
        assert!(err.contains("process:git"), "{command}: {err}");
    }
    // The fixture declares `process:git` as optional: it needs a program that
    // reads stdin and reports its environment. Machines running these tests have
    // git; without one, there is nothing to run and nothing to check.
    if f.host.set_capability("misbehave", "process:git", true).is_err() {
        return;
    }

    let out = f.run("misbehave", "child", None).expect("the handle works").expect("a result");
    let (hash, status) = out.split_once(' ').unwrap_or_else(|| panic!("{out}"));
    assert_eq!(hash.len(), 40, "a sha1 of what was written: {out}");
    assert!(hash.chars().all(|c| c.is_ascii_hexdigit()), "{out}");
    assert_eq!(status, "Some(0)", "it ended by itself: {out}");

    assert!(f.run("misbehave", "envrun", Some("legacy")).unwrap().unwrap().starts_with("git version"));
    let ident = f.run("misbehave", "envrun", None).expect("a run with extra environment").expect("a result");
    assert_eq!(ident.trim(), "added by the plugin");
    assert_eq!(f.run("misbehave", "envstart", None).unwrap().unwrap().trim(), "added by the plugin");
    for command in ["envdeny-run", "envdeny-start"] {
        let inherited = std::env::vars().find(|(key, _)| key != "PATH" && !key.contains('=')).unwrap().0;
        for key in ["PATH", inherited.as_str(), "", "BAD=KEY", "BAD\0KEY"] {
            let err = f.run("misbehave", command, Some(key)).unwrap_err();
            assert!(err.contains("environment variable"), "{command} {key:?}: {err}");
        }
    }
    // Dropping a resource returns the slot; the limit is simultaneous handles.
    for _ in 0..10 {
        f.run("misbehave", "childkeep", None).unwrap();
        assert_eq!(f.run("misbehave", "childpoll", None).unwrap().as_deref(), Some("None"));
        f.run("misbehave", "childdrop", None).unwrap();
    }
    for _ in 0..8 {
        f.run("misbehave", "childkeep", None).unwrap();
    }
    assert!(f.run("misbehave", "childkeep", None).unwrap_err().contains("at most 8"));
    f.run("misbehave", "childdrop", None).unwrap();
    f.run("misbehave", "childkeep", None).unwrap();
    f.host.forget_client("main");
    assert!(f.run("misbehave", "childpoll", None).unwrap_err().contains("no process"));
    assert!(f.run("misbehave", "childkeep", None).is_err(), "late starts are cancelled");
    f.host.reopen_client("main");
    f.run("misbehave", "childdrop", None).unwrap();

    let info = f.host.info_of("misbehave").unwrap();
    assert_eq!((info.status, info.stats.crashes, info.stats.errors), (PluginStatus::Active, 0, 0), "{info:?}");
}

#[cfg(unix)]
#[test]
fn plugin_processes_end_with_their_owner() {
    for mode in ["disable", "unload", "shutdown", "reclaim", "trap", "window"] {
        let f = fixture(Limits { idle_timeout: Some(Duration::from_millis(50)), ..Limits::default() });
        f.install(&misbehave_pkg());
        f.host.set_capability("misbehave", "process:git", true).unwrap();
        let marker = format!("--path={}/process-{mode}", f.project.display());
        let alive = || {
            let ps = std::process::Command::new("ps").args(["-axo", "command="]).output().unwrap();
            assert!(ps.status.success());
            String::from_utf8_lossy(&ps.stdout).lines().any(|line| line.contains(&marker))
        };
        f.run("misbehave", "childkeep", marker.strip_prefix("--path=")).unwrap();
        // fork+exec is not atomic: `ps` can still report the owner until the child execs.
        let started = Instant::now() + Duration::from_secs(5);
        while !alive() && Instant::now() < started {
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(alive(), "{mode}: the process started");
        match mode {
            "disable" => f.host.set_enabled("misbehave", false).unwrap(),
            "unload" => f.host.uninstall("misbehave").unwrap(),
            "shutdown" => f.host.shutdown(),
            "reclaim" => {
                std::thread::sleep(Duration::from_millis(75));
                f.host.tick();
                assert_eq!(f.host.instances(), 0);
            }
            "trap" => {
                assert!(f.run("misbehave", "panic", None).is_err());
            }
            "window" => f.host.forget_client("main"),
            _ => unreachable!(),
        }
        let deadline = Instant::now() + Duration::from_secs(5);
        while alive() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(!alive(), "{mode}: the process must end with its owner");
    }
}

fn begin_detached(f: &Fixture, key: &str) -> String {
    let result = f.run("timers", "begin-task", Some(key)).unwrap().unwrap();
    let budget: serde_json::Value = serde_json::from_str(&result).unwrap();
    assert!(budget["interrupt_ms"].as_u64().unwrap() <= 5000, "{result}");
    let events = f.take_events();
    assert!(!events.iter().any(|(_, e)| matches!(e, PluginEvent::TaskEnded { .. })));
    events
        .into_iter()
        .find_map(|(window, event)| match event {
            PluginEvent::TaskStarted { task_id, title, cancellable, .. } => {
                assert_eq!(window.as_deref(), Some("main"));
                assert!(cancellable);
                assert_eq!(title, "Build");
                Some(task_id)
            }
            _ => None,
        })
        .expect("the task stays visible after the command returns")
}

#[test]
fn detached_task_reports_from_a_timer_and_ends_in_its_original_window() {
    let f = fixture(Limits::default());
    f.install(&sample("timers"));
    let id = begin_detached(&f, "build");
    f.run("timers", "schedule", Some("build 300")).unwrap();
    f.host.flush_events_at(Instant::now() + Duration::from_secs(1));
    assert!(f.host.wait_events(Duration::from_secs(5)));
    assert!(f.take_events().iter().any(|(window, e)| window.as_deref() == Some("main")
        && matches!(e, PluginEvent::TaskProgress { task_id, done: 1, total: Some(2), message: Some(m), .. }
            if task_id == &id && m == "Building")));

    let other = Invocation { client: Some("other".into()), ..f.inv() };
    let result = f.host.run_command("timers", "check-task", Some("build"), other.clone()).unwrap().unwrap();
    let state: serde_json::Value = serde_json::from_str(&result).unwrap();
    assert_eq!(state["cancelled"], false);
    assert!(state["budget"]["interrupt_ms"].as_u64().unwrap() <= 5000, "{result}");
    f.host.run_command("timers", "end-task", Some("build"), other).unwrap();
    let events = f.take_events();
    assert!(events.iter().any(|(window, e)| window.as_deref() == Some("main")
        && matches!(e, PluginEvent::TaskProgress { task_id, done: 2, .. } if task_id == &id)));
    assert!(events.iter().any(|(window, e)| window.as_deref() == Some("main")
        && matches!(e, PluginEvent::TaskEnded { task_id, .. } if task_id == &id)));
    assert!(!f.host.cancel_task("main", &id));
}

#[test]
fn detached_task_pins_the_instance_until_cancelled_even_if_the_plugin_keeps_the_handle() {
    let f = fixture(Limits { idle_timeout: Some(Duration::ZERO), ..Limits::default() });
    f.install(&sample("timers"));
    #[cfg(unix)]
    {
        f.host.set_capability("timers", "process:cat", true).unwrap();
        f.run("timers", "start-child", None).unwrap();
    }
    let id = begin_detached(&f, "build");
    assert!(!f.host.cancel_task("other", &id));
    f.host.tick();
    assert_eq!(f.status("timers"), PluginStatus::Active);
    #[cfg(unix)]
    f.run("timers", "check-child", None).unwrap();
    assert!(f.host.cancel_task("main", &id));
    assert!(f.host.cancel_task("main", &id));
    assert_eq!(f.run("timers", "fired", None).unwrap().as_deref(), Some(r#"["build"]"#));
    let result = f.run("timers", "check-task", Some("build")).unwrap().unwrap();
    assert_eq!(serde_json::from_str::<serde_json::Value>(&result).unwrap()["cancelled"], true);
    assert!(eventually(|| {
        f.host.tick();
        f.status("timers") == PluginStatus::Inactive
    }));
    assert!(eventually(|| f
        .events
        .lock()
        .iter()
        .any(|(_, e)| matches!(e, PluginEvent::TaskEnded { task_id, .. } if task_id == &id))));
}

#[test]
fn detached_task_ids_and_cancellation_are_private_to_each_plugin() {
    let f = fixture(Limits::default());
    f.install(&sample("timers"));
    let id = begin_detached(&f, "build");
    let copy = f._tmp.path().join("other");
    copy_dir(&sample("timers"), &copy);
    let manifest = copy.join("plugin.toml");
    let text = std::fs::read_to_string(&manifest).unwrap().replacen("timers", "other", 1);
    std::fs::write(&manifest, &text).unwrap();
    f.install(&copy);
    f.run("other", "begin-task", Some("build")).unwrap();
    assert!(f.host.cancel_task("main", &id));
    assert_eq!(f.run("timers", "fired", None).unwrap().as_deref(), Some(r#"["build"]"#));
    assert_eq!(f.run("other", "fired", None).unwrap(), None);
    let result = f.run("other", "check-task", Some("build")).unwrap().unwrap();
    assert_eq!(serde_json::from_str::<serde_json::Value>(&result).unwrap()["cancelled"], false);
}

#[test]
fn detached_task_ids_are_bounded_per_plugin_and_reusable_after_drop() {
    let f = fixture(Limits::default());
    f.install(&sample("timers"));
    assert!(f.host.run_command("timers", "begin-task", Some("a"), Invocation::default()).is_err());
    for key in ["", &"界".repeat(43)] {
        assert!(f.run("timers", "begin-task", Some(key)).unwrap_err().contains("128"));
    }
    let id = begin_detached(&f, "build");
    assert!(f.host.cancel_task("main", &id));
    assert!(f.run("timers", "begin-task", Some("build")).unwrap_err().contains("already"));
    for key in ["b", "c", &"d".repeat(128)] {
        begin_detached(&f, key);
    }
    assert!(f.run("timers", "begin-task", Some("fifth")).unwrap_err().contains("four"));
    f.run("timers", "end-task", Some("build")).unwrap();
    f.take_events();
    assert_ne!(begin_detached(&f, "build"), id);
}

#[test]
fn detached_tasks_end_on_window_close_reload_disable_and_traps() {
    for reason in ["close", "reload", "disable", "trap"] {
        let f = fixture(Limits { fuel: 250_000, ..Limits::default() });
        f.install(&sample("timers"));
        let id = begin_detached(&f, "build");
        match reason {
            "close" => {
                f.host.forget_client("other");
                assert!(!f.events.lock().iter().any(|(_, e)| matches!(e, PluginEvent::TaskEnded { .. })));
                f.host.forget_client("main");
                f.host.reopen_client("main");
                let result = f.run("timers", "check-task", Some("build")).unwrap().unwrap();
                assert_eq!(serde_json::from_str::<serde_json::Value>(&result).unwrap()["cancelled"], true);
            }
            "reload" => {
                f.host.reload("timers").unwrap();
            }
            "disable" => {
                f.host.set_enabled("timers", false).unwrap();
                f.host.set_enabled("timers", true).unwrap();
            }
            _ => {
                // Neither reporting nor polling a detached task can refill CPU fuel.
                let error = f.run("timers", "spin-task", Some("build")).unwrap_err();
                assert!(error.contains("exceeded its CPU budget (250000 fuel per call)"), "{error}");
            }
        }
        assert!(
            eventually(|| f
                .events
                .lock()
                .iter()
                .any(|(_, e)| matches!(e, PluginEvent::TaskEnded { task_id, .. } if task_id == &id))),
            "{reason}"
        );
        assert!(!f.host.cancel_task("main", &id));
    }
}

/// A task that keeps reporting progress is still working: each report renews
/// the background budget, so the call outlives the 400 ms it began with. A task
/// that goes quiet is still cut off (see `tasks_that_stop_reporting_are_cut_off`).
#[test]
fn a_reporting_task_outlives_its_background_budget() {
    let f = fixture(Limits {
        timeout: Duration::from_millis(1_000),
        background: Duration::from_millis(2_000),
        ..Limits::default()
    });
    f.install(&misbehave_pkg());
    if f.host.set_capability("misbehave", "process:git", true).is_err() {
        return;
    }

    // Twenty-five waits of 100 ms: 2.5 s of wall time, more than the
    // budget, spent inside the host rather than the plugin.
    let started = std::time::Instant::now();
    let out = f.run("misbehave", "patient", None).expect("a patient task").expect("a result");
    let took = started.elapsed();
    assert_eq!(out, "still here");
    assert!(took >= Duration::from_millis(2_500), "it really ran the waits: {took:?}");

    let info = f.host.info_of("misbehave").unwrap();
    assert_eq!((info.status, info.stats.crashes, info.stats.errors), (PluginStatus::Active, 0, 0), "{info:?}");
}

#[test]
fn background_tasks_scale_and_renew_cpu_fuel_budget() {
    // Room for activation (about 3_100 on macOS, more on Windows). A background task gets ten
    // times it (5 s / 500 ms): enough for each step of `patient` with its CPU work (32_000 to
    // 80_000), not for the whole run without the refill on each report.
    let limits = Limits {
        fuel: 40_000,
        timeout: Duration::from_millis(500),
        background: Duration::from_millis(5_000),
        ..Limits::default()
    };
    let f = fixture(limits);
    f.install(&misbehave_pkg());
    f.host.set_capability("misbehave", "process:git", true).expect("grant Git capability");
    // Warm up activation in its own call so `patient` starts with a fresh budget.
    assert_eq!(f.run("misbehave", "echo", Some("warm")).unwrap().as_deref(), Some("warm"));

    let out = f.run("misbehave", "patient", Some("4000")).expect("background task succeeds").expect("output");
    assert_eq!(out, "still here");

    let err = f.run("misbehave", "spin", None).unwrap_err();
    assert!(err.contains("exceeded its CPU budget (40000 fuel per call)"), "{err}");

    // Beginning a task alone must not renew its scaled budget.
    let quiet = fixture(limits);
    quiet.install(&misbehave_pkg());
    quiet.host.set_capability("misbehave", "process:git", true).expect("grant Git capability");
    let err = quiet.run("misbehave", "patient", Some("quiet:4000")).unwrap_err();
    assert!(err.contains("exceeded its CPU budget (400000 fuel per call)"), "{err}");
}

#[test]
fn fs_read_range_reads_large_files_under_the_existing_grants() {
    use std::fs::{File, OpenOptions};
    use std::io::{Seek, SeekFrom, Write};

    let f = fixture(Limits { timeout: Duration::from_secs(30), ..Limits::default() });
    let shared = f._tmp.path().join("shared");
    std::fs::create_dir(&shared).unwrap();
    let pkg = f._tmp.path().join("private-dir");
    copy_dir(&sample("private-dir"), &pkg);
    let manifest = pkg.join("plugin.toml");
    let text = std::fs::read_to_string(&manifest).unwrap();
    let path = shared.to_string_lossy().replace('\\', "/");
    std::fs::write(&manifest, text.replace("required = []", &format!("required = [\"fs.read:{path}\"]"))).unwrap();
    f.install(&pkg);
    let run = |cmd: &str, arg: Option<&str>| f.host.run_command("test.private-dir", cmd, arg, Invocation::default());
    let dir = PathBuf::from(run("directory", None).unwrap().unwrap());
    let file = dir.join("events.bin");
    const SIZE: u64 = 100 << 20;
    let mut writer = File::create(&file).unwrap();
    writer.write_all(&[0, 255, 1, 2]).unwrap();
    writer.seek(SeekFrom::Start(SIZE - 4)).unwrap();
    writer.write_all(&[3, 4, 5, 6]).unwrap();
    drop(writer);

    let read = |path: &Path, offset: u64, max: u32| {
        f.host.run_command(
            "test.private-dir",
            "read-range",
            Some(&format!("{offset}\n{max}\n{}", path.display())),
            Invocation::default(),
        )
    };
    let oversized = run("read-bytes", file.to_str()).unwrap_err();
    assert_eq!(oversized.kind, ErrorKind::InvalidInput);
    assert!(oversized.message.contains("larger than 16 MiB"), "{oversized}");
    assert_eq!(read(&file, 0, 4).unwrap().unwrap(), format!("0 {SIZE} 4 [0, 255, 1, 2]"));
    assert_eq!(read(&file, SIZE - 4, 8).unwrap().unwrap(), format!("{} {SIZE} 4 [3, 4, 5, 6]", SIZE - 4));
    assert_eq!(read(&file, 0, u32::MAX).unwrap().unwrap(), format!("0 {SIZE} {} [0, 255, 1, 2]", 16 << 20));
    assert_eq!(read(&file, u64::MAX, 4).unwrap().unwrap(), format!("{SIZE} {SIZE} 0 []"));

    let mut writer = OpenOptions::new().append(true).open(&file).unwrap();
    writer.write_all(&[7, 8]).unwrap();
    drop(writer);
    assert_eq!(read(&file, SIZE, 8).unwrap().unwrap(), format!("{SIZE} {} 2 [7, 8]", SIZE + 2));

    OpenOptions::new().write(true).open(&file).unwrap().set_len(2).unwrap();
    assert_eq!(read(&file, SIZE + 2, 8).unwrap().as_deref(), Some("2 2 0 []"));

    let granted = shared.join("external.bin");
    std::fs::write(&granted, [1, 2, 3]).unwrap();
    assert_eq!(read(&granted, 1, 1).unwrap().as_deref(), Some("1 3 1 [2]"));
    assert_eq!(read(&granted, 1, 0).unwrap().as_deref(), Some("1 3 0 []"));

    let outside = f._tmp.path().join("outside.bin");
    std::fs::write(&outside, b"ungranted").unwrap();
    let denied = read(&outside, 0, 4).unwrap_err();
    assert_eq!(denied.kind, ErrorKind::PermissionDenied);
    assert!(denied.message.contains("fs.read:"), "{denied}");
    #[cfg(unix)]
    {
        let link = dir.join("link.bin");
        std::os::unix::fs::symlink(&outside, &link).unwrap();
        assert_eq!(read(&link, 0, 4).unwrap_err().kind, ErrorKind::PermissionDenied);
    }
    assert_eq!(read(&dir.join("missing.bin"), 0, 4).unwrap_err().kind, ErrorKind::NotFound);
    assert_eq!(read(&dir, 0, 0).unwrap_err().kind, ErrorKind::InvalidInput);
}

fn write_session_fixture() -> (Fixture, PathBuf) {
    let f = fixture(Limits { idle_timeout: Some(Duration::ZERO), ..Limits::default() });
    f.host.install_from_dir(&sample("private-dir"), &Consent::default()).unwrap();
    let dir = f.run("test.private-dir", "directory", None).unwrap().unwrap();
    (f, PathBuf::from(dir))
}

#[test]
fn fs_write_session_rejects_an_arrival_or_change_after_save_as_confirmation() {
    let (f, dir) = write_session_fixture();
    let source = dir.join("in.txt");
    let target = dir.join("out.txt");
    std::fs::write(&source, b"ERROR").unwrap();
    let path = target.to_str().unwrap();
    let args = format!("{}\n{path}", source.display());
    for content in ["first arrival", "second longer version"] {
        let (selected, _) =
            run_and_answer_for(&f, "test.private-dir", "choose-save", None, Some(&[path]), Duration::ZERO);
        assert_eq!(selected.unwrap().as_deref(), Some(path));
        std::fs::write(&target, content).unwrap();
        assert!(f.run("test.private-dir", "replace-error", Some(&args)).is_err());
        assert_eq!(std::fs::read_to_string(&target).unwrap(), content);
    }
    run_and_answer_for(&f, "test.private-dir", "choose-save", None, Some(&[path]), Duration::ZERO).0.unwrap();
    f.run("test.private-dir", "replace-error", Some(&args)).unwrap();
    assert_eq!(std::fs::read(target).unwrap(), b"WARNING");
    assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 2, "successful Save As left a backup");
    assert!(!f.take_events().iter().any(|(_, event)| matches!(event,
        PluginEvent::Notification { title, .. } if title == "File save"
    )));
}

#[test]
fn fs_write_session_replaces_across_chunks_on_save_as_and_in_place() {
    let (f, dir) = write_session_fixture();
    let source = dir.join("events.bin");
    let copy = dir.join("copy.bin");
    // Larger than read-bytes/write-bytes allow, with ER|ROR split across two 1 MiB reads.
    let mut bytes = vec![0xff; 17 << 20];
    let start = (1 << 20) - 2;
    bytes[..4].copy_from_slice(b"\xef\xbb\xbf\0");
    bytes[start..start + 5].copy_from_slice(b"ERROR");
    bytes[start + 5..start + 9].copy_from_slice(b"\r\n\0\n");
    *bytes.last_mut().unwrap() = 0x80;
    std::fs::write(&source, &bytes).unwrap();

    let replace = |target: &Path| {
        let arg = format!("{}\n{}", source.display(), target.display());
        f.run("test.private-dir", "replace-error", Some(&arg)).unwrap();
    };
    replace(&copy);
    assert!(std::fs::read(&source).unwrap() == bytes, "Save As must leave the source untouched");
    bytes.splice(start..start + 5, *b"WARNING");
    assert!(std::fs::read(&copy).unwrap() == bytes, "Save As changed bytes outside the match");
    replace(&source);
    assert!(std::fs::read(&source).unwrap() == bytes, "in-place save must preserve the same bytes");
}

#[test]
fn fs_write_session_reports_a_refused_overwrite_without_changing_the_target() {
    let (f, dir) = write_session_fixture();
    let source = dir.join("source");
    let target = dir.join("protected");
    std::fs::write(&source, b"ERROR").unwrap();
    std::fs::write(&target, b"keep this").unwrap();
    let original = std::fs::metadata(&target).unwrap().permissions();
    let mut protected = original.clone();
    protected.set_readonly(true);
    std::fs::set_permissions(&target, protected).unwrap();
    let arg = format!("{}\n{}", source.display(), target.display());
    let result = f.run("test.private-dir", "replace-error", Some(&arg));
    std::fs::set_permissions(&target, original).unwrap();
    assert!(result.is_err());
    assert_eq!(std::fs::read(&target).unwrap(), b"keep this");
    assert!(f.take_events().iter().any(|(_, e)| matches!(e,
        PluginEvent::Notification { level: NotificationLevel::Error, body, .. } if body.contains("protected")
    )));
}

#[test]
fn fs_write_session_discards_uncommitted_output_when_the_plugin_stops() {
    for idle in [false, true] {
        let (f, dir) = write_session_fixture();
        let source = dir.join("events.bin");
        std::fs::write(&source, b"original").unwrap();
        f.run("test.private-dir", "hold-write", source.to_str()).unwrap();
        assert_eq!(std::fs::read(&source).unwrap(), b"original");
        assert!(std::fs::read_dir(&dir).unwrap().count() > 1, "the pending write has staged output");

        if idle {
            assert!(eventually(|| {
                f.host.tick();
                f.status("test.private-dir") == PluginStatus::Inactive
            }));
        } else {
            f.host.set_enabled("test.private-dir", false).unwrap();
        }
        // Idle reclaim doesn't join the actor. Wait for both attempts, not just temp-file cleanup.
        assert!(
            eventually(|| {
                f.take_events().iter().any(|(_, e)| matches!(e,
            PluginEvent::Notification { title, body, .. } if title == "deactivate" && body == "discarded and blocked"
        ))
            }),
            "deactivate must reject both writes (idle: {idle})"
        );
        assert_eq!(std::fs::read(&source).unwrap(), b"original");
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 1, "staged output survived stop");
    }
}

#[test]
fn fs_write_session_editor_save_waits_for_commit_then_succeeds() {
    use std::sync::mpsc::{RecvTimeoutError, channel};

    let (f, dir) = write_session_fixture();
    let target = dir.join("events.txt");
    std::fs::write(&target, "original").unwrap();
    f.run("test.private-dir", "hold-write", target.to_str()).unwrap();

    // Pause commit at the dirty-buffer check, after it has taken the target lock.
    let timeout = Duration::from_secs(10);
    let (locked, wait_locked) = channel();
    let (resume, wait_resume) = channel();
    *f.workspace.on_write_check.lock() = Some(Box::new(move || {
        locked.send(()).unwrap();
        wait_resume.recv_timeout(timeout).unwrap();
    }));
    let (committed, wait_commit) = channel();
    let commit = std::thread::spawn(move || {
        let result = f.run("test.private-dir", "commit-held", None);
        committed.send(result).unwrap();
        f
    });
    wait_locked.recv_timeout(timeout).unwrap();

    let (started, wait_start) = channel();
    let (saved, wait_save) = channel();
    let path = target.clone();
    let editor = std::thread::spawn(move || {
        started.send(()).unwrap();
        saved.send(ide_vfs::save_text(&path, "editor", "utf-8", false)).unwrap();
    });
    wait_start.recv_timeout(timeout).unwrap();
    assert!(matches!(wait_save.recv_timeout(Duration::from_millis(150)), Err(RecvTimeoutError::Timeout)));
    assert_eq!(std::fs::read(&target).unwrap(), b"original");
    resume.send(()).unwrap();
    wait_commit.recv_timeout(timeout).expect("commit deadlocked").unwrap();
    wait_save.recv_timeout(timeout).expect("editor save deadlocked").unwrap();
    editor.join().unwrap();
    let _fixture = commit.join().unwrap();
    assert_eq!(std::fs::read(&target).unwrap(), b"editor");
    assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 1);
}

#[test]
fn fs_write_session_shutdown_during_commit_prevents_publish() {
    let (f, dir) = write_session_fixture();
    let f = Arc::new(f);
    let source = dir.join("events.bin");
    std::fs::write(&source, b"original").unwrap();
    f.run("test.private-dir", "hold-write", source.to_str()).unwrap();

    // Stop on the actor thread during commit's unsaved-buffer check, after it captured cancellation.
    let stopping = Arc::downgrade(&f);
    *f.workspace.on_write_check.lock() = Some(Box::new(move || stopping.upgrade().unwrap().host.shutdown()));
    let err = f.host.run_command("test.private-dir", "commit-held", None, f.inv()).unwrap_err();
    assert_eq!(err.kind, ErrorKind::Cancelled);
    assert_eq!(std::fs::read(&source).unwrap(), b"original");
    assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 1, "staged output survived interrupted commit");
}

#[test]
fn fs_write_session_requires_read_and_write_permission_separately() {
    let (f, dir) = write_session_fixture();
    let private = dir.join("events.bin");
    std::fs::write(&private, b"ERROR").unwrap();
    let outside = f._tmp.path().join("secret.txt");
    for (source, target, grant) in [(&outside, &private, "fs.read:"), (&private, &outside, "fs.write:")] {
        let arg = format!("{}\n{}", source.display(), target.display());
        let err =
            f.host.run_command("test.private-dir", "replace-error", Some(&arg), Invocation::default()).unwrap_err();
        assert_eq!(err.kind, ErrorKind::PermissionDenied);
        assert!(err.message.contains(grant), "{err}");
    }
    assert_eq!(std::fs::read(&private).unwrap(), b"ERROR");
    assert_eq!(std::fs::read(&outside).unwrap(), b"top secret");
}

#[test]
fn private_directory_is_owned_persistent_and_removed_on_uninstall() {
    let f = fixture(Limits {
        timeout: Duration::from_secs(30),
        idle_timeout: Some(Duration::from_millis(100)),
        ..Limits::default()
    });
    let pkg = sample("private-dir");
    f.host.install_from_dir(&pkg, &Consent::default()).unwrap();
    let run = |cmd: &str, arg: Option<&str>| f.host.run_command("test.private-dir", cmd, arg, Invocation::default());
    let dir = PathBuf::from(run("directory", None).unwrap().unwrap());
    assert!(!dir.starts_with(f.installed("test.private-dir")));
    assert_eq!(run("roundtrip", None).unwrap().as_deref(), Some("fake private data\n"));
    assert_eq!(run("large-cache", None).unwrap().as_deref(), Some("83886080"));
    let file = dir.join("fake-secret.txt");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(std::fs::metadata(&dir).unwrap().permissions().mode() & 0o777, 0o700);
        for name in ["fake-secret.txt", "cache.bin"] {
            assert_eq!(std::fs::metadata(dir.join(name)).unwrap().permissions().mode() & 0o777, 0o600);
        }
    }
    for path in [f._tmp.path().join("secret.txt"), dir.parent().unwrap().join("adjacent.txt")] {
        std::fs::write(&path, "other content").unwrap();
        for cmd in ["read", "write"] {
            assert_eq!(run(cmd, path.to_str()).unwrap_err().kind, ErrorKind::PermissionDenied);
        }
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "other content");
    }
    let other_pkg = f._tmp.path().join("other-plugin");
    copy_dir(&pkg, &other_pkg);
    let manifest = other_pkg.join("plugin.toml");
    let text = std::fs::read_to_string(&manifest).unwrap().replace("test.private-dir", "test.private-dir-other");
    std::fs::write(manifest, text).unwrap();
    f.host.install_from_dir(&other_pkg, &Consent::default()).unwrap();
    f.host.run_command("test.private-dir-other", "roundtrip", None, Invocation::default()).unwrap();
    let other_dir = PathBuf::from(
        f.host.run_command("test.private-dir-other", "directory", None, Invocation::default()).unwrap().unwrap(),
    );
    for cmd in ["read", "write"] {
        assert_eq!(run(cmd, other_dir.join("fake-secret.txt").to_str()).unwrap_err().kind, ErrorKind::PermissionDenied);
    }
    for path in [
        dir.join("../adjacent.txt"),
        dir.join("../../test.private-dir-other/files/fake-secret.txt"),
        dir.join("../../test.private-dir-other/files/new.txt"),
    ] {
        assert_eq!(run("write", path.to_str()).unwrap_err().kind, ErrorKind::PermissionDenied);
        if path.exists() {
            assert_eq!(run("read", path.to_str()).unwrap_err().kind, ErrorKind::PermissionDenied);
        }
    }
    assert!(!other_dir.join("new.txt").exists());
    assert_eq!(std::fs::read_to_string(dir.parent().unwrap().join("adjacent.txt")).unwrap(), "other content");
    assert_eq!(std::fs::read_to_string(other_dir.join("fake-secret.txt")).unwrap(), "fake private data\n");
    #[cfg(unix)]
    {
        use std::os::unix::fs::symlink;
        symlink(other_dir.join("fake-secret.txt"), dir.join("escape.txt")).unwrap();
        symlink(&other_dir, dir.join("escape-dir")).unwrap();
        for path in [dir.join("escape.txt"), dir.join("escape-dir/fake-secret.txt")] {
            for cmd in ["read", "write"] {
                assert_eq!(run(cmd, path.to_str()).unwrap_err().kind, ErrorKind::PermissionDenied);
            }
        }
        assert_eq!(
            run("write", dir.join("escape-dir/new.txt").to_str()).unwrap_err().kind,
            ErrorKind::PermissionDenied
        );
    }
    // The same real file opens and saves through Documents, preserving privacy.
    f.workspace.documents.open(&file).unwrap();
    let doc = f.workspace.documents.by_path(&file).unwrap();
    f.workspace
        .documents
        .apply_edits(doc, &[ide_core::TextEdit { range: ide_core::Range::default(), new_text: "edited ".into() }])
        .unwrap();
    assert!(run("write", None).unwrap_err().message.contains("unsaved changes"));
    assert!(run("hold-write", file.to_str()).unwrap_err().message.contains("unsaved changes"));
    assert_eq!(run("read", None).unwrap().as_deref(), Some("edited fake private data\n"));
    f.workspace.documents.save(doc).unwrap();
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "edited fake private data\n");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(std::fs::metadata(&file).unwrap().permissions().mode() & 0o777, 0o600);
    }
    // Reload and idle reclaim never remove content.
    f.host.reload("test.private-dir").unwrap();
    assert_eq!(run("directory", None).unwrap().as_deref(), dir.to_str());
    std::thread::sleep(Duration::from_millis(150));
    f.host.tick();
    assert_eq!(f.status("test.private-dir"), PluginStatus::Inactive);
    assert!(file.exists());
    f.host.uninstall("test.private-dir").unwrap();
    assert!(!dir.exists());
    assert!(other_dir.join("fake-secret.txt").exists());
    f.host.install_from_dir(&pkg, &Consent::default()).unwrap();
    assert!(run("read", None).unwrap_err().message.contains("no such file"));
}

#[test]
fn private_directory_is_available_to_providers_without_a_project() {
    let f = fixture(Limits::default());
    f.host.install_from_dir(&sample("private-dir"), &Consent::default()).unwrap();
    f.host.set_workspace(None);
    f.host.run_command("test.private-dir", "roundtrip", None, Invocation::default()).unwrap();
    let doc = ide_plugin::ProviderDocument {
        path: f._tmp.path().join("outside.txt"),
        language: "private-fixture".into(),
        version: 1,
        text: String::new(),
    };
    assert!(eventually(|| f
        .host
        .provide_completion(&doc, ide_core::Pos::new(0, 0), None)
        .iter()
        .any(|(_, item)| item.label == "fake private data\n")));
}

#[test]
fn private_directory_survives_host_restart_and_inactive_uninstall() {
    let f = fixture(Limits::default());
    f.host.install_from_dir(&sample("private-dir"), &Consent::default()).unwrap();
    f.run("test.private-dir", "roundtrip", None).unwrap();
    let dir = PathBuf::from(f.run("test.private-dir", "directory", None).unwrap().unwrap());
    f.host.shutdown();
    let host =
        PluginHost::new(f.plugins_dir.clone(), Arc::new(|_: Option<&str>, _: PluginEvent| {}), Limits::default())
            .unwrap();
    host.load_all();
    host.startup_finished();
    assert_eq!(
        host.run_command("test.private-dir", "read", None, Invocation::default()).unwrap().as_deref(),
        Some("fake private data\n")
    );
    host.shutdown();
    host.uninstall("test.private-dir").unwrap();
    assert!(!dir.exists());
}

#[test]
fn private_uninstall_cleanup_failure_is_retryable() {
    for fail_data in [true, false] {
        let f = fixture(Limits::default());
        let id = "test.private-dir";
        f.host.install_from_dir(&sample("private-dir"), &Consent::default()).unwrap();
        f.run(id, "roundtrip", None).unwrap();
        let dir = PathBuf::from(f.run(id, "directory", None).unwrap().unwrap());
        let target = if fail_data { dir.parent().unwrap().to_path_buf() } else { f.plugins_dir.join(id) };
        let backup = target.with_extension("blocked-backup");
        // A regular file deterministically makes remove_dir_all fail, even as root.
        std::fs::rename(&target, &backup).unwrap();
        std::fs::write(&target, "controlled cleanup failure").unwrap();
        assert!(f.host.uninstall(id).is_err());
        assert!(f.host.info_of(id).is_ok(), "failed uninstall must retain its target");
        assert_eq!(f.status(id), PluginStatus::Failed);
        assert!(f.command_titles(id).is_empty());
        std::fs::remove_file(&target).unwrap();
        std::fs::rename(&backup, &target).unwrap();
        if fail_data {
            assert!(f.installed(id).join("plugin.toml").exists());
            f.host.shutdown();
            let host = PluginHost::new(
                f.plugins_dir.clone(),
                Arc::new(|_: Option<&str>, _: PluginEvent| {}),
                Limits::default(),
            )
            .unwrap();
            host.load_all();
            host.uninstall(id).unwrap();
        } else {
            f.host.uninstall(id).unwrap();
        }
        assert!(!dir.exists());
        assert!(!f.plugins_dir.join(id).exists());
    }
}

#[test]
fn private_uninstall_recovers_after_package_metadata_is_removed() {
    for remove_entire_package in [false, true] {
        let f = fixture(Limits::default());
        let id = "test.private-dir";
        f.install(&sample("private-dir"));
        f.run(id, "roundtrip", None).unwrap();
        let package = f.installed(id);
        let root = f.plugins_dir.join(id);
        let backup = root.with_extension("blocked-backup");
        std::fs::rename(&root, &backup).unwrap();
        std::fs::write(&root, "controlled package cleanup failure").unwrap();
        assert!(f.host.uninstall(id).is_err());
        std::fs::remove_file(&root).unwrap();
        std::fs::rename(&backup, &root).unwrap();
        // Reproduce the metadata loss a partial recursive deletion can leave behind.
        if remove_entire_package {
            std::fs::remove_dir_all(&root).unwrap();
        } else {
            std::fs::remove_file(root.join("active")).unwrap();
            std::fs::remove_file(package.join("plugin.toml")).unwrap();
        }
        if remove_entire_package {
            // An interrupted cleanup (and older records) has no saved failure yet.
            let record = f.plugins_dir.join(".uninstall").join(format!("{id}.json"));
            let mut value: serde_json::Value = serde_json::from_slice(&std::fs::read(&record).unwrap()).unwrap();
            value.as_object_mut().unwrap().remove("error");
            std::fs::write(record, serde_json::to_vec(&value).unwrap()).unwrap();
        }
        f.host.shutdown();
        let host =
            PluginHost::new(f.plugins_dir.clone(), Arc::new(|_: Option<&str>, _: PluginEvent| {}), Limits::default())
                .unwrap();
        host.load_all();
        assert!(host.info_of(id).is_ok(), "partial package cleanup must retain a restartable uninstall target");
        assert!(host.info_of(id).unwrap().error.is_some());
        assert_eq!(host.info_of(id).unwrap().status, PluginStatus::Failed);
        assert!(host.reload(id).is_err());
        assert!(host.set_enabled(id, true).is_err());
        assert_eq!(
            host.install_from_dir(&sample("private-dir"), &Consent::all()).unwrap_err().kind,
            ErrorKind::Unavailable
        );
        host.uninstall(id).unwrap();
        assert!(host.info_of(id).is_err());
        assert!(!root.exists());
        assert!(!f.plugins_dir.join(".uninstall").join(format!("{id}.json")).exists());
        host.install_from_dir(&sample("private-dir"), &Consent::all()).unwrap();
        host.uninstall(id).unwrap();
        assert!(!root.exists());
    }
}

#[test]
fn private_uninstall_cleans_up_a_package_with_a_damaged_manifest() {
    let f = fixture(Limits::default());
    let id = "test.private-dir";
    f.install(&sample("private-dir"));
    f.run(id, "roundtrip", None).unwrap();
    let dir = PathBuf::from(f.run(id, "directory", None).unwrap().unwrap());
    let package = f.installed(id);
    f.host.shutdown();
    std::fs::write(package.join("plugin.toml"), "broken = [").unwrap();
    let host =
        PluginHost::new(f.plugins_dir.clone(), Arc::new(|_: Option<&str>, _: PluginEvent| {}), Limits::default())
            .unwrap();
    host.load_all();
    assert_eq!(host.info_of(id).unwrap().status, PluginStatus::Failed);
    host.uninstall(id).unwrap();
    assert!(!dir.exists());
    assert!(!f.plugins_dir.join(id).exists());

    let broken = f.plugins_dir.join("Broken Package");
    std::fs::create_dir(&broken).unwrap();
    std::fs::write(broken.join("plugin.toml"), "broken = [").unwrap();
    let other = f.plugins_dir.join("invalid-broken-package");
    std::fs::create_dir(&other).unwrap();
    std::fs::write(other.join("keep.txt"), "untouched").unwrap();
    host.load_all();
    host.uninstall("Broken Package").unwrap();
    assert!(!broken.exists());
    assert_eq!(std::fs::read_to_string(other.join("keep.txt")).unwrap(), "untouched");
}

#[test]
fn private_uninstall_cannot_be_restarted_through_lifecycle_actions() {
    let f = fixture(Limits::default());
    let id = "test.private-dir";
    f.install(&sample("private-dir"));
    f.run(id, "roundtrip", None).unwrap();
    let dir = PathBuf::from(f.run(id, "directory", None).unwrap().unwrap());
    let target = dir.parent().unwrap();
    let backup = target.with_extension("blocked-backup");
    std::fs::rename(target, &backup).unwrap();
    std::fs::write(target, "controlled cleanup failure").unwrap();
    assert!(f.host.uninstall(id).is_err());
    let error = f.host.info_of(id).unwrap().error.unwrap();
    for restart in [false, true] {
        let recovered;
        let host = if restart {
            f.host.shutdown();
            recovered = PluginHost::new(
                f.plugins_dir.clone(),
                Arc::new(|_: Option<&str>, _: PluginEvent| {}),
                Limits::default(),
            )
            .unwrap();
            recovered.load_all();
            &recovered
        } else {
            &f.host
        };
        assert_eq!(host.info_of(id).unwrap().error.as_deref(), Some(error.as_str()));
        assert!(host.set_enabled(id, true).is_err());
        assert!(host.set_enabled(id, false).is_err());
        assert!(host.reload(id).is_err());
        assert!(host.grant(id, &Consent::default()).is_err());
        assert!(host.set_capability(id, "project.read", true).is_err());
        assert!(host.install_from_dir(&sample("private-dir"), &Consent::default()).is_err());
        assert!(host.roll_back_update(id).is_err());
        host.startup_finished();
        assert_eq!(host.info_of(id).unwrap().status, PluginStatus::Failed);
        assert!(host.run_command(id, "roundtrip", None, Invocation::default()).is_err());
        if restart {
            std::fs::remove_file(target).unwrap();
            std::fs::rename(&backup, target).unwrap();
            host.uninstall(id).unwrap();
            assert!(!dir.exists());
        }
    }
}

#[test]
fn private_uninstall_retains_failed_secret_cleanup_for_retry() {
    struct FailingSecrets;
    impl SecretStore for FailingSecrets {
        fn get(&self, _: &str, _: &str) -> Option<String> {
            None
        }
        fn set(&self, _: &str, _: &str, _: Option<&str>) -> Result<(), String> {
            Err("keychain locked".into())
        }
        fn names(&self, _: &str) -> Vec<String> {
            Vec::new()
        }
    }
    let f = fixture(Limits::default());
    let id = "test.private-dir";
    let pkg = f._tmp.path().join("private-with-secret");
    copy_dir(&sample("private-dir"), &pkg);
    let manifest = pkg.join("plugin.toml");
    let text = std::fs::read_to_string(&manifest).unwrap().replace("required = []", "required = [\"secrets\"]");
    std::fs::write(
        manifest,
        format!("{text}\n[[contributes.secrets]]\nname = \"cleanup-test\"\nlabel = \"Cleanup test\"\n"),
    )
    .unwrap();
    f.install(&pkg);
    f.host.set_secret_store(Arc::new(FailingSecrets));
    assert!(f.host.uninstall(id).is_err());
    assert!(f.host.info_of(id).unwrap().error.unwrap().contains("keychain locked"));
    assert!(f.installed(id).join("plugin.toml").exists());
    f.host.shutdown();
    let host =
        PluginHost::new(f.plugins_dir.clone(), Arc::new(|_: Option<&str>, _: PluginEvent| {}), Limits::default())
            .unwrap();
    host.load_all();
    assert!(host.info_of(id).unwrap().error.unwrap().contains("keychain locked"));
    host.uninstall(id).unwrap();
    assert!(host.info_of(id).is_err());
}

#[cfg(unix)]
#[test]
fn private_uninstall_does_not_follow_cleanup_symlinks() {
    use std::os::unix::fs::symlink;
    for relative in [".data", ".data/test.private-dir", "test.private-dir"] {
        let f = fixture(Limits::default());
        let id = "test.private-dir";
        f.install(&sample("private-dir"));
        f.run(id, "roundtrip", None).unwrap();
        let target = f.plugins_dir.join(relative);
        let backup = target.with_extension("blocked-backup");
        std::fs::rename(&target, &backup).unwrap();
        let outside = f._tmp.path().join("outside");
        copy_dir(&backup, &outside);
        std::fs::write(outside.join("keep.txt"), "untouched").unwrap();
        symlink(&outside, &target).unwrap();
        assert!(f.host.uninstall(id).is_err(), "{relative}");
        assert_eq!(std::fs::read_to_string(outside.join("keep.txt")).unwrap(), "untouched");
        std::fs::remove_file(&target).unwrap();
        std::fs::rename(&backup, &target).unwrap();
        f.host.uninstall(id).unwrap();
        assert!(f.host.info_of(id).is_err());
        assert_eq!(std::fs::read_to_string(outside.join("keep.txt")).unwrap(), "untouched");
    }
    let f = fixture(Limits::default());
    let id = "test.private-dir";
    f.install(&sample("private-dir"));
    let outside = f._tmp.path().join("outside");
    std::fs::create_dir(&outside).unwrap();
    std::fs::write(outside.join("keep.txt"), "untouched").unwrap();
    let nested = f.plugins_dir.join(".data").join(id).join("nested");
    std::fs::create_dir_all(nested.parent().unwrap()).unwrap();
    symlink(&outside, nested).unwrap();
    f.host.uninstall(id).unwrap();
    assert_eq!(std::fs::read_to_string(outside.join("keep.txt")).unwrap(), "untouched");
    for file in ["secrets.json", "secrets.tmp"] {
        let f = fixture(Limits::default());
        f.install(&sample("private-dir"));
        let outside = f._tmp.path().join("outside-secret");
        std::fs::write(&outside, "untouched").unwrap();
        let target = f.plugins_dir.join(".data").join(id).join(file);
        std::fs::create_dir_all(target.parent().unwrap()).unwrap();
        symlink(&outside, &target).unwrap();
        assert!(f.host.uninstall(id).is_err());
        assert_eq!(std::fs::read_to_string(&outside).unwrap(), "untouched");
        std::fs::remove_file(target).unwrap();
        f.host.uninstall(id).unwrap();
        assert_eq!(std::fs::read_to_string(&outside).unwrap(), "untouched");
    }
}

#[test]
fn private_uninstall_blocks_inactive_reactivation_during_cleanup() {
    struct BlockingSecrets {
        entered: std::sync::Barrier,
        release: std::sync::Barrier,
    }
    impl SecretStore for BlockingSecrets {
        fn get(&self, _: &str, _: &str) -> Option<String> {
            None
        }
        fn set(&self, _: &str, _: &str, _: Option<&str>) -> Result<(), String> {
            self.entered.wait();
            self.release.wait();
            Ok(())
        }
        fn names(&self, _: &str) -> Vec<String> {
            Vec::new()
        }
    }
    let f = fixture(Limits::default());
    let pkg = f._tmp.path().join("private-with-secret");
    copy_dir(&sample("private-dir"), &pkg);
    let manifest = pkg.join("plugin.toml");
    let text = std::fs::read_to_string(&manifest).unwrap().replace("required = []", "required = [\"secrets\"]");
    std::fs::write(
        manifest,
        format!("{text}\n[[contributes.secrets]]\nname = \"cleanup-test\"\nlabel = \"Cleanup test\"\n"),
    )
    .unwrap();
    f.install(&pkg);
    assert_eq!(f.status("test.private-dir"), PluginStatus::Inactive);
    let store = Arc::new(BlockingSecrets { entered: std::sync::Barrier::new(2), release: std::sync::Barrier::new(2) });
    f.host.set_secret_store(store.clone());
    let result = std::thread::scope(|scope| {
        let uninstall = scope.spawn(|| f.host.uninstall("test.private-dir"));
        store.entered.wait();
        let result = f.run("test.private-dir", "roundtrip", None);
        store.release.wait();
        uninstall.join().unwrap().unwrap();
        result
    });
    assert!(result.is_err(), "plugin must remain stopped during uninstall");
}

#[cfg(unix)]
#[test]
fn private_paths_work_with_open_location_and_approved_process_arguments() {
    let f = fixture(Limits::default());
    f.host.install_from_dir(&sample("private-dir"), &Consent::default()).unwrap();
    f.run("test.private-dir", "roundtrip", None).unwrap();
    let path = PathBuf::from(f.run("test.private-dir", "open", None).unwrap().unwrap());
    assert!(f.take_events().iter().any(|(client, event)| client.as_deref() == Some("main")
        && matches!(event, PluginEvent::OpenLocation { path: opened, line: 0, column: 0, .. } if opened.0 == path)));
    assert!(f.run("test.private-dir", "process", None).unwrap_err().contains("process:cat"));
    f.host.set_capability("test.private-dir", "process:cat", true).unwrap();
    assert_eq!(f.run("test.private-dir", "process", None).unwrap().as_deref(), Some("fake private data\n"));
}

/// A missing capability is an error the plugin can handle, not a trap.
#[test]
fn ungranted_capabilities_are_denied_not_trapped() {
    let f = fixture(Limits::default());
    f.install(&misbehave_pkg());
    let editor = f.workspace.open("src/notes.txt", &[]);
    let inv = Invocation { editor: Some(editor.clone()), ..f.inv() };
    let err = f.host.run_command("misbehave", "insert", None, inv).unwrap_err();
    assert_eq!(err.kind, ErrorKind::PermissionDenied, "{err:?}");
    assert!(err.message.contains("editor.write"), "{err:?}");
    let info = f.host.info_of("misbehave").unwrap();
    assert_eq!((info.status, info.stats.crashes), (PluginStatus::Active, 0), "the instance lives on");
    assert_eq!(info.stats.errors, 0, "a missing grant is not the plugin failing");
    let err = f.host.run_command("misbehave", "cancel", None, f.inv()).unwrap_err();
    assert_eq!(err.kind, ErrorKind::Cancelled, "{err:?}");
    assert_eq!(f.host.info_of("misbehave").unwrap().stats.errors, 0, "nor is the user cancelling");
    assert_eq!(f.workspace.text("src/notes.txt"), "one two three\nfour five\n");
}

/// A missing `agents` grant is an error the plugin can handle, not a trap.
#[test]
fn ungranted_agents_fork_is_denied_not_trapped() {
    let f = fixture(Limits::default());
    f.install(&misbehave_pkg());
    let err = f
        .host
        .run_command("misbehave", "fork-session", Some("claude 11111111-2222-3333-4444-555555555555 /tmp"), f.inv())
        .unwrap_err();
    assert_eq!(err.kind, ErrorKind::PermissionDenied, "{err:?}");
    assert!(err.message.contains("agents"), "{err:?}");
    let info = f.host.info_of("misbehave").unwrap();
    assert_eq!((info.status, info.stats.crashes), (PluginStatus::Active, 0), "the instance lives on");
    assert_eq!(info.stats.errors, 0, "a missing grant is not the plugin failing");
}

/// With the `agents` grant the call reaches the core fork over a real project:
/// an unknown session is the core's `not-found`, not a denial or a host stub.
#[tokio::test]
async fn granted_agents_fork_reaches_the_core() {
    let f = fixture(Limits::default());
    // Hermetic: the core scans the home transcript folders; a real ~/.codex with
    // thousands of rollouts would time the command out.
    // SAFETY: set before the Host reads HOME; nextest isolates this test's process.
    unsafe { std::env::set_var("HOME", f._tmp.path().join("home")) };
    let host = Arc::new(Host::new(HostConfig {
        config_dir: f._tmp.path().join("config"),
        data_dir: f._tmp.path().join("data"),
        local_data_dir: f._tmp.path().join("local"),
        languages: Arc::new(ide_language::LanguageRegistry::load(None).unwrap()),
        syntax: Arc::default(),
        sink_for: Box::new(|_| Arc::new(ide_core::NullSink)),
        owner: |w| w,
        runtime: tokio::runtime::Handle::current(),
        project_environment: false,
    }));
    host.trust.decide(&f.project, true, false).unwrap();
    host.open_project("main", &f.project).unwrap();
    f.host.set_workspace(Some(Arc::new(HostWorkspace(Arc::downgrade(&host)))));

    // `misbehave` with the `agents` grant, which needs API 1.18.
    let pkg = f._tmp.path().join("misbehave-agents");
    copy_dir(&misbehave_pkg(), &pkg);
    let manifest = pkg.join("plugin.toml");
    let text = std::fs::read_to_string(&manifest).unwrap();
    let text = text
        .replace("required = [\"project.read\"]", "required = [\"project.read\", \"agents\"]")
        .replace("engines.openidea = \"^1.0\"", "engines.openidea = \"^1.18\"");
    std::fs::write(&manifest, text).unwrap();
    f.install(&pkg);

    let session = "11111111-2222-3333-4444-555555555555";
    let arg = format!("claude {session} {}", f.project.to_str().unwrap());
    let err = f.run("misbehave", "fork-session", Some(&arg)).unwrap_err();
    assert!(err.contains("unknown claude session"), "{err}");
    // Detached: the blocking close joins the LSP/index workers, which can stall under nextest.
    host.close_project_detached("main");
}

/// A real Host over `f.project` with `misbehave` granted `agents` at `engines`.
/// Hermetic HOME: the core scans the home transcript folders when forking.
fn agents_host(f: &Fixture, engines: &str) -> Arc<Host> {
    // SAFETY: set before the Host reads HOME; nextest isolates this test's process.
    unsafe { std::env::set_var("HOME", f._tmp.path().join("home")) };
    let host = Arc::new(Host::new(common::host_config(f._tmp.path())));
    host.trust.decide(&f.project, true, false).unwrap();
    host.open_project("main", &f.project).unwrap();
    f.host.set_workspace(Some(Arc::new(HostWorkspace(Arc::downgrade(&host)))));
    let pkg = f._tmp.path().join("misbehave-agents");
    copy_dir(&misbehave_pkg(), &pkg);
    let manifest = pkg.join("plugin.toml");
    let text = std::fs::read_to_string(&manifest).unwrap();
    let text = text
        .replace("required = [\"project.read\"]", "required = [\"project.read\", \"agents\"]")
        .replace("engines.openidea = \"^1.0\"", &format!("engines.openidea = \"{engines}\""));
    std::fs::write(&manifest, text).unwrap();
    f.install(&pkg);
    host
}

/// A missing `agents` grant is an error the plugin can handle, not a trap (API 1.21).
#[test]
fn ungranted_agents_start_task_is_denied_not_trapped() {
    let f = fixture(Limits::default());
    let pkg = f._tmp.path().join("misbehave-no-agents");
    copy_dir(&misbehave_pkg(), &pkg);
    let manifest = pkg.join("plugin.toml");
    let text = std::fs::read_to_string(&manifest).unwrap();
    let text = text.replace("engines.openidea = \"^1.0\"", "engines.openidea = \"^1.21\"");
    std::fs::write(&manifest, text).unwrap();
    f.install(&pkg);
    let err = f.host.run_command("misbehave", "start-task", Some("claude investigate this"), f.inv()).unwrap_err();
    assert_eq!(err.kind, ErrorKind::PermissionDenied, "{err:?}");
    assert!(err.message.contains("agents"), "{err:?}");
    let info = f.host.info_of("misbehave").unwrap();
    assert_eq!((info.status, info.stats.crashes), (PluginStatus::Active, 0), "the instance lives on");
    assert_eq!(info.stats.errors, 0, "a missing grant is not the plugin failing");
}

/// With the `agents` grant the task is created UNSENT: Ready, no turn, nothing
/// queued, and `OpenAgentTask` carries its id and the prompt for the user to review.
#[tokio::test(flavor = "multi_thread")]
async fn granted_agents_start_task_creates_an_unsent_task() {
    let f = fixture(Limits::default());
    let host = agents_host(&f, "^1.21");
    f.take_events();
    let id = f.run("misbehave", "start-task", Some("claude investigate this")).unwrap().unwrap();
    let project = host.project("main").unwrap();
    let agents = &project.agents;
    let task = agents.task_snapshot(&id).expect("the task exists");
    assert_eq!(task.status, ide_agent::AgentStatus::Ready, "created unsent");
    assert_eq!((task.provider.as_str(), task.title.as_str()), ("claude", "investigate this"));
    assert_eq!(task.isolation, ide_agent::Isolation::Local);
    assert!(task.queue.is_empty(), "nothing is queued to send");
    assert!(agents.entries(&id, None).unwrap().is_empty(), "no turn was sent");
    let events = f.take_events();
    assert!(
        events.iter().any(|(client, e)| client.as_deref() == Some("main")
            && matches!(e, PluginEvent::OpenAgentTask { task_id, prompt } if task_id == &id && prompt == "investigate this")),
        "OpenAgentTask emitted: {events:?}"
    );
    // Detached: the blocking close joins the LSP/index workers, which can stall under nextest.
    host.close_project_detached("main");
}

/// The `fork` variant reuses fork-session's validation: an unknown session is the
/// core's not-found, exactly as `fork-session` reports it.
#[tokio::test(flavor = "multi_thread")]
async fn granted_agents_start_task_fork_reuses_fork_validation() {
    let f = fixture(Limits::default());
    let host = agents_host(&f, "^1.21");
    let session = "11111111-2222-3333-4444-555555555555";
    let arg = format!("fork claude {session} {} continue the recording", f.project.to_str().unwrap());
    let err = f.run("misbehave", "start-task", Some(&arg)).unwrap_err();
    assert!(err.contains("unknown claude session"), "{err}");
    host.close_project_detached("main");
}

fn install_decorations_for_api(f: &Fixture, version: &str) {
    let pkg = f._tmp.path().join("decorations-old");
    copy_dir(&sample("decorations"), &pkg);
    let path = pkg.join("plugin.toml");
    let mut manifest: toml::Table = std::fs::read_to_string(&path).unwrap().parse().unwrap();
    assert_ne!(manifest["engines"]["openidea"].as_str(), Some(version));
    manifest["engines"]["openidea"] = version.into();
    std::fs::write(path, toml::to_string(&manifest).unwrap()).unwrap();
    f.install(&pkg);
}

/// API 1.26: up to 8 actions on a card (those past 3 go to its More Actions menu). A plugin for
/// an older API keeps the limit of 4.
#[test]
fn api26_allows_eight_actions_per_decoration() {
    let f = fixture(Limits::default());
    install_decorations_for_api(&f, "^1.25");
    let err = f.run("decorations", "actionable-bad", Some("5 src/notes.txt")).unwrap_err();
    assert!(err.contains("more than 4 actions per decoration is new in plugin API 1.26"), "{err}");
    assert!(f.host.decoration_sets().get("decorations").is_none_or(|s| s.is_empty()), "nothing is stored");

    let f = fixture(Limits::default());
    f.install(&sample("decorations"));
    f.run("decorations", "actionable-bad", Some("8 src/notes.txt")).unwrap();
    let sets = f.host.decoration_sets();
    let labels: Vec<_> = sets["decorations"][0].items[0].actions.iter().map(|a| a.label.as_str()).collect();
    assert_eq!(labels, ["A0", "A1", "A2", "A3", "A4", "A5", "A6", "A7"]);
}

/// API 1.21: a pre-1.21 `engines.openidea` is refused by `require_api`, not trapped.
#[test]
fn agents_start_task_requires_api_1_21() {
    let f = fixture(Limits::default());
    let pkg = f._tmp.path().join("misbehave-agents-118");
    copy_dir(&misbehave_pkg(), &pkg);
    let manifest = pkg.join("plugin.toml");
    let text = std::fs::read_to_string(&manifest).unwrap();
    let text = text
        .replace("required = [\"project.read\"]", "required = [\"project.read\", \"agents\"]")
        .replace("engines.openidea = \"^1.0\"", "engines.openidea = \"^1.18\"");
    std::fs::write(&manifest, text).unwrap();
    f.install(&pkg);
    let err = f.run("misbehave", "start-task", Some("claude investigate this")).unwrap_err();
    assert!(err.contains("set engines.openidea"), "{err}");
    assert!(err.contains("1.21"), "{err}");
    let info = f.host.info_of("misbehave").unwrap();
    assert_eq!((info.status, info.stats.crashes), (PluginStatus::Active, 0), "the instance lives on");
}

/// A long-lived plugin that writes to stderr on every call keeps working: the host keeps each
/// call's stderr, not the plugin's lifetime total, which once filled a fixed-size pipe.
#[test]
fn a_plugin_writing_stderr_on_every_call_keeps_working() {
    let f = fixture(Limits::default());
    f.install(&misbehave_pkg());
    for i in 1..=100 {
        assert_eq!(f.run("misbehave", "stderr", Some("4")), Ok(Some("4".into())), "call {i}");
    }
}

/// A trap drops the instance, which restarts on next use after a
/// backoff that doubles; only consecutive crashes stop the plugin.
#[test]
fn crashes_restart_with_backoff_until_the_circuit_opens() {
    // Long enough that a slow runner still calls again before it ends.
    let backoff = Duration::from_secs(1);
    let f = fixture(Limits { restart_backoff: backoff, max_failures: 3, ..Limits::default() });
    f.install(&sample("hello"));
    f.install(&misbehave_pkg());
    f.take_events();

    let err = f.run("misbehave", "panic", None).unwrap_err();
    assert!(err.contains("crashed"), "{err}");
    assert!(err.contains("boom"), "stderr panic message is surfaced: {err}");
    let info = f.host.info_of("misbehave").unwrap();
    assert_eq!(info.status, PluginStatus::Inactive);
    assert!(info.error.as_deref().is_some_and(|e| e.contains("boom")));
    assert!(!info.contributions.is_empty(), "contributions stay while it can restart");
    let events = f.take_events();
    assert!(events.iter().any(|(client, e)| client.as_deref() == Some("main")
        && matches!(
            e,
            PluginEvent::FailureNotice {
                disabled: false,
                failure: PluginFailure { kind: PluginFailureKind::Crash, reportable: true, .. },
                ..
            }
        )));

    // Backing off, then a fresh instance; a call that returns resets the count.
    assert!(f.run("misbehave", "echo", Some("x")).unwrap_err().contains("restarts in"));
    std::thread::sleep(backoff + Duration::from_millis(50));
    assert_eq!(f.run("misbehave", "echo", Some("back")).unwrap().as_deref(), Some("back"));
    let info = f.host.info_of("misbehave").unwrap();
    assert_eq!((info.status, info.stats.activations, info.error), (PluginStatus::Active, 2, None));

    // Three in a row: stopped for the session, backing off between them (the wait
    // doubles: `Limits::backoff`, tested where it is defined; wall-clock waits on CI
    // are too noisy to compare).
    f.take_events();
    for crash in 0..3 {
        let err = loop {
            match f.run("misbehave", "panic", None) {
                Err(e) if e.contains("restarts in") => std::thread::sleep(Duration::from_millis(20)),
                other => break other.unwrap_err(),
            }
        };
        assert!(err.contains("crashed"), "{err}");
        if crash < 2 {
            assert!(f.run("misbehave", "echo", None).unwrap_err().contains("restarts in"), "backing off");
        }
    }
    let info = f.host.info_of("misbehave").unwrap();
    assert_eq!(info.status, PluginStatus::Failed);
    assert!(info.error.as_deref().is_some_and(|e| e.contains("3 times in a row")), "{:?}", info.error);
    assert!(info.enabled, "failure is per session, not persisted");
    assert!(info.contributions.is_empty(), "a failed plugin's contributions are withdrawn");
    let events = f.take_events();
    assert!(events.iter().any(|(_, e)| matches!(
        e,
        PluginEvent::FailureNotice {
            disabled: true,
            failure: PluginFailure { kind: PluginFailureKind::Crash, reportable: true, .. },
            ..
        }
    )));
    assert_eq!(
        events.iter().filter(|(_, e)| matches!(e, PluginEvent::FailureNotice { disabled: false, .. })).count(),
        1,
        "one crash notice per streak"
    );
    assert!(f.run("misbehave", "echo", Some("x")).unwrap_err().contains("not running"));
    // Other plugins are unaffected.
    let editor = f.workspace.open("src/notes.txt", &[(0, 0, 0, 0)]);
    assert!(f.run_in(&editor, "hello", "insert-date").is_ok());

    // Toggling restarts it with a fresh instance.
    f.host.set_enabled("misbehave", true).unwrap();
    assert_eq!(f.run("misbehave", "echo", Some("again")).unwrap().as_deref(), Some("again"));
    assert_eq!(f.status("misbehave"), PluginStatus::Active);
}

#[test]
fn fuel_exhaustion_traps() {
    let f =
        fixture(Limits { fuel: 50_000_000, timeout: Duration::from_secs(30), max_failures: 1, ..Limits::default() });
    f.install(&misbehave_pkg());
    let err = f.run("misbehave", "spin", None).unwrap_err();
    assert!(err.contains("CPU budget"), "{err}");
    assert_eq!(f.status("misbehave"), PluginStatus::Failed, "max_failures 1: the first crash stops it");
}

#[test]
fn wall_clock_timeout_traps() {
    let f = fixture(Limits { fuel: u64::MAX, timeout: Duration::from_millis(200), ..Limits::default() });
    f.install(&misbehave_pkg());
    let started = std::time::Instant::now();
    let err = f.run("misbehave", "spin", None).unwrap_err();
    assert!(err.contains("timed out after 200ms"), "{err}");
    assert!(started.elapsed() < Duration::from_secs(5));
    assert_eq!(f.host.info_of("misbehave").unwrap().stats.crashes, 1);
}

/// The host being slow to answer a lookup is not the plugin's fault: it keeps its instance.
#[test]
fn a_stalled_host_lookup_does_not_time_the_plugin_out() {
    let f = fixture(Limits { timeout: Duration::from_millis(500), ..Limits::default() });
    f.install(&misbehave_pkg());
    std::fs::write(f.project.join("stalled.txt"), "text").unwrap();
    assert_eq!(f.run("misbehave", "read", Some("stalled.txt")).unwrap().as_deref(), Some("text"));
    assert_eq!(f.host.info_of("misbehave").unwrap().stats.crashes, 0);
}

#[test]
fn memory_limit_traps() {
    let f = fixture(Limits { memory_bytes: 32 << 20, ..Limits::default() });
    f.install(&misbehave_pkg());
    let err = f.run("misbehave", "alloc", None).unwrap_err();
    assert!(err.contains("(memory limit 32 MiB)"), "{err}");
    assert_eq!(f.host.info_of("misbehave").unwrap().stats.crashes, 1);
}

/// A running call can be interrupted from another thread; the
/// instance is rebuilt on next use without counting as a crash.
#[test]
fn running_calls_can_be_cancelled() {
    let f = Arc::new(fixture(Limits { fuel: u64::MAX, timeout: Duration::from_secs(30), ..Limits::default() }));
    f.install(&misbehave_pkg());
    let spinning = {
        let f = f.clone();
        std::thread::spawn(move || f.run("misbehave", "spin", None))
    };
    // A cancel before the call runs (the instance may still be starting) does nothing: repeat it.
    let until = Instant::now() + Duration::from_secs(5);
    while !spinning.is_finished() {
        assert!(Instant::now() < until, "the running call wasn't interrupted");
        f.host.cancel("misbehave");
        std::thread::sleep(Duration::from_millis(20));
    }
    let err = spinning.join().unwrap().unwrap_err();
    assert!(err.contains("was cancelled"), "{err}");
    assert_eq!(f.run("misbehave", "echo", Some("x")).unwrap().as_deref(), Some("x"), "no backoff");
    let stats = f.host.info_of("misbehave").unwrap().stats;
    assert_eq!((stats.crashes, stats.activations), (0, 2));
}

/// `misbehave` contributing a language, so its `syntax-provider` serves it.
fn misbehave_with_language(dir: &Path) -> PathBuf {
    let pkg = dir.join("misbehave");
    copy_dir(&misbehave_pkg(), &pkg);
    std::fs::write(
        pkg.join("plugin.toml"),
        "id = \"misbehave\"\nname = \"Misbehave\"\nversion = \"0.0.1\"\nengines.openidea = \"^1.0\"\n\
         wasm = \"dist/plugin.wasm\"\nactivation = [\"on-language:mis\"]\n\
         [[contributes.languages]]\npath = \"mis.toml\"\n",
    )
    .unwrap();
    std::fs::write(pkg.join("mis.toml"), "id = \"mis\"\nname = \"Mis\"\nextensions = [\"mis\"]\n").unwrap();
    pkg
}

/// A language activation fired before the plugin was there (a remote server gets the desktop's
/// packages after the window opened its files; a plugin installed with such a file open)
/// activates it once it loads; one that never fired doesn't.
#[test]
fn plugins_loaded_after_their_activation_event_fired_activate() {
    use ide_extension::ActivationEvent;
    let tmp = tempfile::tempdir().unwrap();
    let host = Arc::new(
        PluginHost::new(tmp.path().join("plugins"), Arc::new(|_: Option<&str>, _| {}), Limits::default()).unwrap(),
    );
    host.load_all();
    host.startup_finished();
    host.activation_event(&ActivationEvent::Language("other".into()), None);
    host.install_from_dir(&misbehave_with_language(tmp.path()), &Consent::all()).unwrap();
    assert_eq!(host.info_of("misbehave").unwrap().status, PluginStatus::Inactive);
    host.uninstall("misbehave").unwrap();

    host.activation_event(&ActivationEvent::Language("mis".into()), None);
    host.install_from_dir(&misbehave_with_language(tmp.path()), &Consent::all()).unwrap();
    assert!(eventually(|| host.info_of("misbehave").is_ok_and(|i| i.status == PluginStatus::Active)));
}

/// Edit-path calls stop waiting at the soft deadline (the result is
/// dropped, the instance kept) and are interrupted at the hard one.
#[test]
fn edit_path_calls_have_soft_and_hard_deadlines() {
    use ide_core::LanguageId;
    let tmp = tempfile::tempdir().unwrap();
    let limits = Limits {
        edit_soft: Duration::from_millis(50),
        edit_hard: Duration::from_millis(400),
        fuel: u64::MAX,
        restart_backoff: Duration::ZERO,
        ..Limits::default()
    };
    let host =
        Arc::new(PluginHost::new(tmp.path().join("plugins"), Arc::new(|_: Option<&str>, _| {}), limits).unwrap());
    host.load_all();
    host.startup_finished();
    host.install_from_dir(&misbehave_with_language(tmp.path()), &Consent::all()).unwrap();
    let provider = host.syntax_provider();
    let mis = LanguageId::new("mis");

    // The first call starts the instance, which may take longer than the soft deadline.
    let mut tokens = None;
    assert!(eventually(|| {
        tokens = provider.highlights(&mis, "fast");
        tokens.is_some()
    }));
    let tokens = tokens.unwrap();
    assert_eq!((tokens[0].start, tokens[0].end, tokens[0].kind.as_str()), (0, 4, "keyword"));

    // Slower than the soft deadline: dropped (however late this thread gets
    // to look), but the instance lives on.
    assert!(provider.highlights(&mis, "sleep:150").is_none());
    assert!(eventually(|| provider.highlights(&mis, "fast").is_some()));
    let info = host.info_of("misbehave").unwrap();
    assert!(info.stats.slow_calls >= 1, "{:?}", info.stats);
    assert_eq!((info.stats.crashes, info.stats.activations), (0, 1));

    // Past the hard deadline: interrupted; the next call gets a new instance.
    // Nothing waits for the spin, so only `tick` can notice the crash. A call the
    // plugin's thread starts after the soft deadline is skipped, so a loaded runner
    // can drop the spin: if no crash comes, the instance must be idle, and the spin
    // is sent again.
    let mut crashed = false;
    for _ in 0..3 {
        assert!(provider.highlights(&mis, "spin").is_none());
        std::thread::sleep(Duration::from_millis(450));
        // A slow runner may interrupt the spinning call a little after its deadline.
        crashed = eventually(|| {
            host.tick();
            host.info_of("misbehave").unwrap().stats.crashes > 0
        });
        if crashed {
            break;
        }
        assert!(eventually(|| provider.highlights(&mis, "fast").is_some()));
        let stats = host.info_of("misbehave").unwrap().stats;
        assert_eq!((stats.crashes, stats.activations), (0, 1), "{stats:?}");
    }
    assert!(crashed, "{:?}", host.info_of("misbehave").unwrap().stats);
    let info = host.info_of("misbehave").unwrap();
    assert_eq!(info.stats.crashes, 1, "{:?}", info.error);
    assert!(info.error.as_deref().is_some_and(|e| e.contains("timed out after 400ms")), "{:?}", info.error);
    // The new instance may take longer to start than the soft deadline on a slow runner.
    assert!(eventually(|| provider.highlights(&mis, "fast").is_some()));
    assert_eq!(host.info_of("misbehave").unwrap().stats.activations, 2);
}

/// Editor providers of several plugins are asked at the same time: the wait
/// is the slowest plugin's, not the sum, so each has the whole budget.
#[test]
fn providers_of_several_plugins_run_concurrently() {
    let tmp = tempfile::tempdir().unwrap();
    // A budget no runner misses, so only the overlap is measured.
    let limits = Limits {
        edit_soft: Duration::from_secs(5),
        edit_hard: Duration::from_secs(10),
        fuel: u64::MAX,
        ..Limits::default()
    };
    let host =
        Arc::new(PluginHost::new(tmp.path().join("plugins"), Arc::new(|_: Option<&str>, _| {}), limits).unwrap());
    host.load_all();
    host.startup_finished();
    for id in ["slow-a", "slow-b"] {
        let pkg = tmp.path().join(id);
        copy_dir(&misbehave_pkg(), &pkg);
        std::fs::write(
            pkg.join("plugin.toml"),
            format!(
                "id = \"{id}\"\nname = \"{id}\"\nversion = \"0.0.1\"\nengines.openidea = \"^1.0\"\n\
                 wasm = \"dist/plugin.wasm\"\nactivation = [\"on-language:text\"]\n\
                 [[contributes.providers]]\nkinds = [\"completion\"]\nlanguages = [\"text\"]\n"
            ),
        )
        .unwrap();
        host.install_from_dir(&pkg, &Consent::all()).unwrap();
    }
    let doc = |text: &str| ide_plugin::ProviderDocument {
        path: "/p/a.txt".into(),
        language: "text".into(),
        version: 1,
        text: text.into(),
    };
    let at = ide_core::Pos::new(0, 0);
    // Activation is not what is measured: a first call that starts an instance
    // can run past the edit-path budget, and its answer is dropped.
    assert!(eventually(|| host.provide_completion(&doc("fast"), at, None).len() == 2));

    let started = Instant::now();
    let items = host.provide_completion(&doc("sleep:500"), at, None);
    let elapsed = started.elapsed();
    let mut from: Vec<&str> = items.iter().map(|(p, _)| p.as_str()).collect();
    from.sort();
    assert_eq!(from, ["slow-a", "slow-b"], "both within the budget");
    assert!(elapsed < Duration::from_millis(950), "one after the other would take 1000ms: {elapsed:?}");
    assert_eq!(host.info_of("slow-b").unwrap().stats.slow_calls, 0);
}

/// Idle instances are reclaimed; the plugin activates again on its
/// next use, and `on-schedule` activations don't keep it alive.
#[test]
fn idle_instances_are_reclaimed_and_schedules_reactivate() {
    let tmp = tempfile::tempdir().unwrap();
    let f = fixture(Limits { idle_timeout: Some(Duration::from_millis(100)), ..Limits::default() });
    f.install(&misbehave_pkg());
    assert_eq!(f.run("misbehave", "echo", Some("x")).unwrap().as_deref(), Some("x"));
    assert_eq!(f.host.instances(), 1);
    f.host.tick();
    assert_eq!(f.host.instances(), 1, "not idle yet");
    std::thread::sleep(Duration::from_millis(150));
    f.host.tick();
    assert_eq!(f.host.instances(), 0);
    let info = f.host.info_of("misbehave").unwrap();
    assert_eq!((info.status, info.stats.reclaims), (PluginStatus::Inactive, 1));
    assert_eq!(f.command_titles("misbehave").len(), 29, "contributions stay");
    assert_eq!(f.run("misbehave", "echo", Some("y")).unwrap().as_deref(), Some("y"));
    assert_eq!(f.host.info_of("misbehave").unwrap().stats.activations, 2);

    let pkg = hello_variant(tmp.path(), |t| {
        hello_02(t, "\"editor.read\"")
            .replace("activation = [\"on-command:insert-date\"]", "activation = [\"on-schedule:60\"]")
    });
    f.install(&pkg);
    assert_eq!(f.status("hello"), PluginStatus::Inactive);
    let now = Instant::now();
    f.host.tick_at(now);
    f.host.tick_at(now + Duration::from_secs(59));
    assert_eq!(f.status("hello"), PluginStatus::Inactive, "not due yet");
    f.host.tick_at(now + Duration::from_secs(61));
    assert!(f.host.wait_events(Duration::from_secs(10)));
    assert_eq!(f.status("hello"), PluginStatus::Active, "due");
    std::thread::sleep(Duration::from_millis(150));
    f.host.tick();
    assert_eq!(f.status("hello"), PluginStatus::Inactive, "reclaimed again");
}

#[test]
fn contribution_only_plugins() {
    let f = fixture(Limits::default());
    let theme = f.install(&theme_template());
    assert_eq!(theme.status, PluginStatus::Static);
    assert!(!theme.has_code);
    assert!(theme.icon.is_none());
    assert_eq!(f.theme_kinds("openidea.harbor-night")[0].0, "harbor-night");
    let lang = f.install(&sample("language-toy"));
    assert_eq!(lang.status, PluginStatus::Static);
    assert_eq!(f.host.languages()[0].id.as_str(), "toy");
    assert_eq!(f.host.languages()[0].block_comment, Some(("(*".into(), "*)".into())));
    assert!(f.run("language-toy", "x", None).unwrap_err().contains("no code"));

    f.take_events();
    let active = f.host.set_theme(Some(("openidea.harbor-night", "harbor-night"))).unwrap().unwrap();
    assert_eq!(active.theme.tokens["--bg-app"], "#14171c");
    assert_eq!(active.theme.tokens["--syn-string"], "#9ccc7a");
    assert!(f.take_events().iter().any(|(_, e)| matches!(e, PluginEvent::ThemeChanged { theme: Some(_) })));
    assert_eq!(f.host.list(None).active_theme, Some(active));

    // Disabling the plugin withdraws its theme and language.
    f.host.set_enabled("openidea.harbor-night", false).unwrap();
    assert!(f.host.active_theme().is_none());
    assert!(f.take_events().iter().any(|(_, e)| *e == PluginEvent::ThemeChanged { theme: None }));
    f.host.set_enabled("language-toy", false).unwrap();
    assert!(f.host.languages().is_empty());
    assert_eq!(f.status("language-toy"), PluginStatus::Disabled);
}

#[test]
fn theme_template_installs_with_its_editor_scheme() {
    let f = fixture(Limits::default());
    let info = f.install(&theme_template());
    assert_eq!(info.status, PluginStatus::Static);
    assert_eq!(f.theme_kinds("openidea.harbor-night"), [("harbor-night".to_owned(), ThemeKind::Dark)]);
    // The scheme file is copied with the package and merged over the UI tokens.
    assert!(f.installed("openidea.harbor-night").join("themes/harbor-night.scheme.json").is_file());
    let active = f.host.set_theme(Some(("openidea.harbor-night", "harbor-night"))).unwrap().unwrap();
    let tokens = &active.theme.tokens;
    assert!(
        tokens.contains_key("--bg-app") && tokens.contains_key("--syn-keyword") && tokens.contains_key("--ansi-red")
    );
    assert!(tokens.len() > 150);
}

#[test]
fn theme_packages_install_with_their_licence() {
    let f = fixture(Limits::default());
    let dir = tempfile::tempdir().unwrap();
    write_theme_pair(dir.path());
    let info = f.install(dir.path());
    assert_eq!(info.status, PluginStatus::Static, "{:?}", info.error);
    let installed = f.installed("theme-pair");
    assert!(std::fs::read_to_string(installed.join("LICENSE")).unwrap().contains("MIT License"));
    assert!(installed.join("NOTICE").is_file());
    for (theme, kind) in [("day", ThemeKind::Light), ("night", ThemeKind::Dark)] {
        let active = f.host.set_theme(Some(("theme-pair", theme))).unwrap().unwrap();
        assert_eq!(active.theme.kind, kind);
    }
}

#[test]
fn theme_frame_follows_the_selection() {
    let f = fixture(Limits::default());
    let dir = tempfile::tempdir().unwrap();
    write_theme_pair(dir.path());
    f.install(dir.path());
    // Nothing to attach it to without a selected theme.
    f.host.set_theme_frame(Some("#111111")).unwrap();
    assert_eq!(f.host.startup_frame(), None);
    f.host.set_theme(Some(("theme-pair", "night"))).unwrap();
    assert!(f.host.set_theme_frame(Some("hsl(220, 13%, 15%)")).is_err());
    f.host.set_theme_frame(Some("#111111")).unwrap();
    assert_eq!(f.host.startup_frame().as_deref(), Some("#111111"));
    f.host.set_enabled("theme-pair", false).unwrap();
    assert_eq!(f.host.startup_frame(), None);
    f.host.set_enabled("theme-pair", true).unwrap();
    assert_eq!(f.host.startup_frame().as_deref(), Some("#111111"));
    // A new selection drops the old theme's colour until the UI reports the new one.
    f.host.set_theme(Some(("theme-pair", "day"))).unwrap();
    assert_eq!(f.host.startup_frame(), None);
    f.host.set_theme_frame(Some("#eeeeee")).unwrap();
    f.host.set_theme(None).unwrap();
    assert_eq!(f.host.startup_frame(), None);
}

#[test]
fn theme_background_image_resolves_inside_the_package() {
    let f = fixture(Limits::default());
    let dir = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(dir.path().join("t/img")).unwrap();
    std::fs::write(
        dir.path().join("plugin.toml"),
        "id = \"glassy\"\nname = \"G\"\nversion = \"1.0.0\"\nengines.openidea = \"^1.0\"\n\
         [[contributes.themes]]\npath = \"t/g.json\"\n",
    )
    .unwrap();
    let theme = |image: &str| {
        format!(
            r#"{{"id":"g","name":"G","kind":"dark","tokens":{{}},"glass":{{}},"backgroundImage":{{"path":"{image}","opacity":40}}}}"#
        )
    };
    std::fs::write(dir.path().join("t/img/bg.png"), b"\x89PNG dummy").unwrap();
    // Relative to the package, not to the theme file.
    std::fs::write(dir.path().join("t/g.json"), theme("t/img/bg.png")).unwrap();
    f.install(dir.path());
    let item = f.host.ui_items("themes").into_iter().find(|i| i.plugin_id == "glassy").unwrap();
    let image = &item.decl["backgroundImage"];
    let path = std::path::PathBuf::from(image["path"].as_str().unwrap());
    assert!(path.is_absolute() && path.ends_with("t/img/bg.png"), "{path:?}");
    assert!(path.starts_with(f.plugins_dir.canonicalize().unwrap()), "{path:?}");
    assert_eq!(image["opacity"], 40);

    for (image, why) in [("../outside.png", "outside"), ("t/img/missing.png", "no such file"), ("t/g.json", "image")] {
        std::fs::write(dir.path().join("t/g.json"), theme(image)).unwrap();
        let err = f.host.install_from_dir(dir.path(), &Consent::all()).unwrap_err().message;
        assert!(err.contains(why), "{image}: {err}");
    }
}

#[test]
fn theme_with_broken_editor_scheme_is_rejected() {
    let f = fixture(Limits::default());
    let dir = tempfile::tempdir().unwrap();
    std::fs::create_dir(dir.path().join("t")).unwrap();
    std::fs::write(
        dir.path().join("plugin.toml"),
        "id = \"bad-scheme\"\nname = \"B\"\nversion = \"1.0.0\"\nengines.openidea = \"^1.0\"\n\
         [[contributes.themes]]\npath = \"t/a.json\"\neditor-scheme = \"t/a.scheme.json\"\n",
    )
    .unwrap();
    std::fs::write(dir.path().join("t/a.json"), r##"{"id":"a","name":"A","kind":"light","tokens":{}}"##).unwrap();
    std::fs::write(dir.path().join("t/a.scheme.json"), "{\n  \"tokens\": { \"--caret\": \"url(x)\" }\n}").unwrap();
    // Validation happens before anything is copied.
    let err = f.host.install_from_dir(dir.path(), &Consent::all()).unwrap_err().message;
    assert!(err.contains("a.scheme.json"), "{err}");
    assert!(!f.plugins_dir.join("bad-scheme").exists());
    // Already on disk (copied by hand): listed as failed.
    copy_dir(dir.path(), &f.plugins_dir.join("bad-scheme"));
    f.host.load_all();
    let info = f.host.info_of("bad-scheme").unwrap();
    assert_eq!(info.status, PluginStatus::Failed);
    assert!(info.error.unwrap_or_default().contains("a.scheme.json"));
}

#[test]
fn state_persists_across_restarts() {
    let f = fixture(Limits::default());
    f.install(&sample("hello"));
    f.install(&theme_template());
    f.host.set_enabled("hello", false).unwrap();
    f.host.set_theme(Some(("openidea.harbor-night", "harbor-night"))).unwrap();
    f.host.set_theme_frame(Some("#1f252e")).unwrap();

    let again = PluginHost::new(f.plugins_dir.clone(), Arc::new(|_: Option<&str>, _| {}), Limits::default()).unwrap();
    // Known before the plugins are loaded: new windows open in the theme's frame colour.
    assert_eq!(again.startup_frame().as_deref(), Some("#1f252e"));
    assert!(!again.wait_initial_load(Duration::from_millis(1)));
    again.load_all();
    assert!(again.wait_initial_load(Duration::ZERO));
    let list = again.list(None);
    let hello = list.plugins.iter().find(|p| p.id == "hello").unwrap();
    assert!(!hello.enabled);
    assert_eq!(hello.status, PluginStatus::Disabled);
    assert_eq!(list.active_theme.unwrap().theme.id, "harbor-night");
    assert!(
        again
            .run_command("hello", "insert-date", None, Invocation::default())
            .unwrap_err()
            .message
            .contains("disabled")
    );
}

#[test]
fn startup_loads_without_instantiating_wasm() {
    let f = fixture(Limits::default());
    f.install(&sample("hello"));
    let again = PluginHost::new(f.plugins_dir.clone(), Arc::new(|_: Option<&str>, _| {}), Limits::default()).unwrap();
    again.load_all();
    let hello = again.info_of("hello").unwrap();
    assert_eq!(hello.status, PluginStatus::Inactive, "no instance before start-up finished");
    assert_eq!(hello.stats.activations, 0);
    assert_eq!(again.ui_items(COMMANDS).len(), 2, "commands are shown without running code");
    again.startup_finished();
    assert_eq!(again.instances(), 0, "hello waits for its commands");

    // `on-startup-finished` plugins are activated then, not before.
    let tmp = tempfile::tempdir().unwrap();
    let eager = hello_variant(tmp.path(), |t| t.replace("on-command:*", "on-startup-finished"));
    f.install(&eager);
    let again = PluginHost::new(f.plugins_dir.clone(), Arc::new(|_: Option<&str>, _| {}), Limits::default()).unwrap();
    again.load_all();
    assert_eq!(again.instances(), 0);
    again.startup_finished();
    assert_eq!(again.info_of("hello").unwrap().status, PluginStatus::Active);
}

#[test]
fn lazy_activation_on_command() {
    let f = fixture(Limits::default());
    let tmp = tempfile::tempdir().unwrap();
    let pkg = hello_variant(tmp.path(), |t| hello_02(t, "\"project.read\", \"editor.read\", \"editor.write\""));
    let info = f.install(&pkg);
    assert_eq!(info.status, PluginStatus::Inactive, "{:?}", info.error);
    assert_eq!(info.activation, ["on-command:insert-date"]);
    assert_eq!(f.command_titles("hello").len(), 2);
    let editor = f.workspace.open("src/notes.txt", &[(0, 0, 0, 0)]);
    assert!(f.run_in(&editor, "hello", "insert-date").unwrap().is_some());
    assert_eq!(f.status("hello"), PluginStatus::Active);
}

#[test]
fn project_plugins_need_consent_even_in_trusted_projects() {
    let f = fixture(Limits::default());
    f.host.set_project_policy(Arc::new(|_| true));
    let dev = f.project.join(DEV_PLUGINS_DIR).join("toy");
    copy_dir(&sample("language-toy"), &dev);
    f.host.sync_project(&f.project);
    let mine = f.host.list(Some(&f.project));
    assert_eq!(mine.plugins.len(), 1);
    assert_eq!(mine.plugins[0].source, PluginSource::Dev);
    assert_eq!(mine.plugins[0].status, PluginStatus::NeedsConsent);
    assert!(f.host.languages().is_empty(), "nothing takes effect before consent");
    assert!(f.host.list(None).plugins.is_empty(), "project plugins only show for their project");

    f.host.grant("language-toy", &Consent::default()).unwrap();
    assert_eq!(f.status("language-toy"), PluginStatus::Static);
    assert_eq!(f.host.languages().len(), 1);
    assert!(f.host.uninstall("language-toy").is_err());
    assert!(f.host.install_from_dir(&sample("language-toy"), &Consent::all()).is_err(), "id clash with a dev plugin");

    // Edit + reload picks up changes; the grant is by path, so no new prompt.
    let manifest = dev.join("plugin.toml");
    let src = std::fs::read_to_string(&manifest).unwrap().replace("Toy Language", "Toy Language (dev)");
    std::fs::write(&manifest, src).unwrap();
    let info = f.host.reload("language-toy").unwrap();
    assert_eq!(info.name, "Toy Language (dev)");
    assert_eq!(info.status, PluginStatus::Static);

    std::fs::remove_dir_all(&dev).unwrap();
    f.host.sync_project(&f.project);
    assert!(f.host.list(Some(&f.project)).plugins.is_empty());
}

#[test]
fn untrusted_or_unconfirmed_project_plugins_never_run() {
    let f = fixture(Limits::default());
    // Its commands are registered by `activate` only.
    let dev = f.project.join(DEV_PLUGINS_DIR).join("misbehave");
    copy_dir(&misbehave_pkg(), &dev);
    let trusted = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let policy = trusted.clone();
    f.host.set_project_policy(Arc::new(move |_| policy.load(std::sync::atomic::Ordering::Acquire)));
    f.host.sync_project(&f.project);
    assert!(f.host.list(Some(&f.project)).plugins.is_empty());
    assert!(f.host.info_of("misbehave").is_err());

    // Trusted but not confirmed: listed, nothing runs, activation registers nothing.
    trusted.store(true, std::sync::atomic::Ordering::Release);
    f.host.sync_project(&f.project);
    let info = f.host.info_of("misbehave").unwrap();
    assert_eq!(info.status, PluginStatus::NeedsConsent);
    assert!(f.command_titles("misbehave").is_empty(), "unconfirmed plugin registered its activation witness");
    assert!(f.run("misbehave", "echo", None).unwrap_err().contains("permission"));

    // Positive control: after consent, activation itself registers the commands.
    let info = f.host.grant("misbehave", &Consent::default()).unwrap();
    assert_eq!(info.status, PluginStatus::Inactive, "{:?}", info.error);
    assert_eq!(f.run("misbehave", "echo", Some("x")).unwrap().as_deref(), Some("x"));
    assert!(f.command_titles("misbehave").iter().any(|t| t == "echo"));

    trusted.store(false, std::sync::atomic::Ordering::Release);
    assert!(f.host.reload("misbehave").is_err());
    assert!(f.host.set_enabled("misbehave", true).is_err());
    assert!(f.run("misbehave", "echo", None).is_err());
    let doc = ide_plugin::ProviderDocument {
        path: f.project.join("a.txt"),
        language: "text".into(),
        version: 1,
        text: "prompts".into(),
    };
    let action = ide_plugin::CodeAction {
        title: "Ask input".into(),
        kind: None,
        preferred: false,
        edits: Vec::new(),
        operations: Vec::new(),
        open: None,
        data: Some("input".into()),
        file_action: false,
    };
    let error = f.host.resolve_code_action("misbehave", &doc, action, f.inv()).unwrap_err();
    assert!(error.message.contains("Restricted Mode"), "{}", error.message);
    assert!(f.take_events().iter().all(|(_, e)| !matches!(e, PluginEvent::PromptRequested { .. })));
    f.host.sync_project(&f.project);
    assert!(f.host.list(Some(&f.project)).plugins.is_empty());
}

#[test]
fn new_capabilities_require_consent_again() {
    let f = fixture(Limits::default());
    let tmp = tempfile::tempdir().unwrap();
    let v1 = hello_variant(&tmp.path().join("v1"), |t| hello_02(t, "\"project.read\""));
    let info = f.install(&v1);
    assert_eq!(info.status, PluginStatus::Inactive);
    assert!(info.capabilities.iter().all(|c| c.granted));

    // Same capabilities, new version: accepted silently.
    let v2 = hello_variant(&tmp.path().join("v2"), |t| {
        hello_02(t, "\"project.read\"").replace("version = \"0.3.0\"", "version = \"0.3.1\"")
    });
    f.host.load_all();
    std::fs::remove_dir_all(f.plugins_dir.join("hello")).unwrap();
    copy_dir(&v2, &f.plugins_dir.join("hello"));
    let again = PluginHost::new(f.plugins_dir.clone(), Arc::new(|_: Option<&str>, _| {}), Limits::default()).unwrap();
    again.load_all();
    assert_eq!(again.info_of("hello").unwrap().status, PluginStatus::Inactive);
    drop(again);

    // A new required capability: waits for consent, nothing contributed.
    let v3 = hello_variant(&tmp.path().join("v3"), |t| {
        hello_02(t, "\"project.read\", \"editor.write\"").replace("version = \"0.3.0\"", "version = \"0.4.0\"")
    });
    std::fs::remove_dir_all(f.plugins_dir.join("hello")).unwrap();
    copy_dir(&v3, &f.plugins_dir.join("hello"));
    let again = PluginHost::new(f.plugins_dir.clone(), Arc::new(|_: Option<&str>, _| {}), Limits::default()).unwrap();
    again.load_all();
    let info = again.info_of("hello").unwrap();
    assert_eq!(info.status, PluginStatus::NeedsConsent);
    let write = info.capabilities.iter().find(|c| c.id == "editor.write").unwrap();
    assert!(!write.granted);
    assert!(again.ui_items(COMMANDS).is_empty());
    again.grant("hello", &Consent::default()).unwrap();
    assert_eq!(again.info_of("hello").unwrap().status, PluginStatus::Inactive);

    // Revoking a required capability stops it again.
    let info = again.set_capability("hello", "editor.write", false).unwrap();
    assert_eq!(info.status, PluginStatus::NeedsConsent);
}

#[test]
fn migrated_plugins_get_low_risk_capabilities_and_ask_on_first_use() {
    let tmp = tempfile::tempdir().unwrap();
    let plugins_dir = tmp.path().join("plugins");
    // Installed by a version without the grant ledger (a 0.1 manifest).
    copy_dir(&sample("hello"), &plugins_dir.join("hello"));
    let manifest = plugins_dir.join("hello/plugin.toml");
    std::fs::write(&manifest, hello_01(&std::fs::read_to_string(&manifest).unwrap())).unwrap();
    let events: Events = Arc::default();
    let sink = {
        let events = events.clone();
        move |client: Option<&str>, e: PluginEvent| events.lock().push((client.map(str::to_owned), e))
    };
    let host = PluginHost::new(plugins_dir.clone(), Arc::new(sink), Limits::default()).unwrap();
    host.load_all();
    let info = host.info_of("hello").unwrap();
    assert_eq!(info.status, PluginStatus::Inactive, "{:?}", info.error);
    let granted: Vec<_> = info.capabilities.iter().filter(|c| c.granted).map(|c| c.id.as_str()).collect();
    assert_eq!(granted, ["project.read", "editor.read"]);
    let inv = Invocation { client: Some("w".into()), ..Invocation::default() };
    let err = host.run_command("hello", "insert-date", None, inv.clone()).unwrap_err();
    assert_eq!(err.kind, ide_core::error::ErrorKind::PermissionDenied);
    assert!(events.lock().iter().any(|(c, e)| c.as_deref() == Some("w")
        && matches!(e, PluginEvent::ConsentRequested { capabilities, .. } if capabilities[0].id == "editor.write")));
    host.grant("hello", &Consent::default()).unwrap();
    // Runs now (and fails only for want of an editor).
    let err = host.run_command("hello", "insert-date", None, inv).unwrap_err();
    assert!(err.message.contains("no file is open"), "{err:?}");
}

#[cfg(unix)]
#[test]
fn replaced_binaries_are_refused() {
    use std::os::unix::fs::PermissionsExt;
    let f = fixture(Limits::default());
    let tmp = tempfile::tempdir().unwrap();
    let bin = tmp.path().join("bin");
    std::fs::create_dir(&bin).unwrap();
    std::fs::write(bin.join("toylsp"), "#!/bin/sh\n").unwrap();
    std::fs::set_permissions(bin.join("toylsp"), std::fs::Permissions::from_mode(0o755)).unwrap();
    let path = bin.clone();
    f.host.set_program_path(Arc::new(move || Some(path.clone().into_os_string())));

    let pkg = tmp.path().join("pkg");
    copy_dir(&sample("language-toy"), &pkg);
    let lang = pkg.join("languages/toy.toml");
    let text = std::fs::read_to_string(&lang).unwrap();
    std::fs::write(&lang, format!("{text}\n[[language-servers]]\nname = \"toylsp\"\ncommand = \"toylsp\"\n")).unwrap();

    let preview = f.host.preview_install(&pkg).unwrap();
    let lsp = preview.capabilities.iter().find(|c| c.id == "process:toylsp").unwrap();
    assert_eq!(lsp.risk, ide_extension::Risk::High);
    assert!(lsp.optional, "declaration-derived capabilities can be refused");

    // Refused: the language still works.
    f.host.install_from_dir(&pkg, &Consent::default()).unwrap();
    assert_eq!(f.host.languages().len(), 1);
    assert!(f.host.program_for("language-toy", "toylsp").is_err());

    // Accepted: pinned to the resolved file.
    f.host.set_capability("language-toy", "process:toylsp", true).unwrap();
    let resolved = f.host.program_for("language-toy", "toylsp").unwrap();
    assert!(resolved.ends_with("toylsp"));
    std::fs::write(bin.join("toylsp"), "#!/bin/sh\necho replaced\n").unwrap();
    let err = f.host.program_for("language-toy", "toylsp").unwrap_err();
    assert_eq!(err.kind, ide_core::error::ErrorKind::PermissionDenied);
    assert!(err.message.contains("confirm"), "{}", err.message);
}

/// A declaration-only language plugin reaches detection and LSP of
/// every project; its server starts only while `process:` is granted, from
/// the approved file.
#[cfg(unix)]
#[tokio::test]
async fn plugin_languages_join_the_registry_and_start_only_granted_servers() {
    use ide_core::LanguageId;
    use ide_language::LanguageRegistry;
    use std::os::unix::fs::PermissionsExt;
    let f = fixture(Limits::default());
    let tmp = tempfile::tempdir().unwrap();
    let bin = tmp.path().join("bin");
    std::fs::create_dir(&bin).unwrap();
    std::fs::write(bin.join("toylsp"), "#!/bin/sh\n").unwrap();
    std::fs::set_permissions(bin.join("toylsp"), std::fs::Permissions::from_mode(0o755)).unwrap();
    let path = bin.clone();
    f.host.set_program_path(Arc::new(move || Some(path.clone().into_os_string())));

    let registry = LanguageRegistry::load(None).unwrap();
    registry.attach_plugins(f.host.language_store().clone());
    let project = Arc::new(registry.fork());
    let toy = LanguageId::new("toy");
    assert_eq!(project.detect(Path::new("/p/a.toy"), None), LanguageId::plain_text());

    let pkg = tmp.path().join("pkg");
    copy_dir(&sample("language-toy"), &pkg);
    let lang = pkg.join("languages/toy.toml");
    let text = std::fs::read_to_string(&lang).unwrap();
    std::fs::write(&lang, format!("{text}\n[[language-servers]]\nname = \"toylsp\"\ncommand = \"toylsp\"\n")).unwrap();

    // Refused: detected and listed, no server.
    f.host.install_from_dir(&pkg, &Consent::default()).unwrap();
    assert_eq!(project.detect(Path::new("/p/a.toy"), None), toy);
    assert!(registry.all().iter().any(|l| l.id == toy), "the UI language list includes it");
    assert!(project.get(&toy).unwrap().language_servers.is_empty());

    // Granted: the server is pinned to the approved file.
    f.host.set_capability("language-toy", "process:toylsp", true).unwrap();
    let server = project.get(&toy).unwrap().language_servers[0].clone();
    let pin = server.pinned.expect("pinned").binary;
    assert_eq!(pin.verify().unwrap(), ide_core::canonicalize(bin.join("toylsp")).unwrap());
    // Replaced afterwards: refused when it would start.
    std::fs::write(bin.join("toylsp"), "#!/bin/sh\necho replaced\n").unwrap();
    assert!(pin.verify().unwrap_err().contains("changed since it was approved"));

    // A blocked server offers a review without starting the replacement.
    // Reconfiguration after approval must use the new pin on the existing route.
    let marker = tmp.path().join("started");
    std::fs::write(bin.join("toylsp"), "#!/bin/sh\necho ready > started\n").unwrap();
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let sink = Arc::new(move |event| {
        if let ide_core::IdeEvent::PluginServerLaunchFailed { plugin_id, program } = event {
            let _ = tx.send((plugin_id, program));
        }
    });
    let lsp = ide_lsp::LspManager::new(tmp.path().into(), project.clone(), sink);
    lsp.did_open(ide_core::DocId::next(), &tmp.path().join("a.toy"), &toy, 1, "text");
    let notice = tokio::time::timeout(Duration::from_secs(10), rx.recv()).await.unwrap().unwrap();
    assert_eq!(notice, ("language-toy".into(), "toylsp".into()));
    assert!(!marker.exists());
    let Some(ide_host::plugins::PluginProgram::Changed { revision, .. }) =
        f.host.inspect_program("language-toy", "toylsp", None).unwrap()
    else {
        panic!("expected replacement")
    };
    f.host.reapprove_program("language-toy", "toylsp", None, &revision).unwrap();
    lsp.reconfigure().await;
    tokio::time::timeout(Duration::from_secs(10), async {
        while !marker.exists() {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
    lsp.shutdown_all().await;

    // Revoked, then disabled.
    f.host.set_capability("language-toy", "process:toylsp", false).unwrap();
    assert!(project.get(&toy).unwrap().language_servers.is_empty());
    f.host.set_enabled("language-toy", false).unwrap();
    assert_eq!(project.detect(Path::new("/p/a.toy"), None), LanguageId::plain_text());
}

/// A plugin provides the syntax of a language the IDE has no grammar
/// for (the Solidity fixture, built with the SDK), activated on first use.
#[test]
fn plugin_syntax_for_languages_without_a_grammar() {
    use ide_core::{DocId, LanguageId, SymbolKind};
    use ide_language::{Syntax, SyntaxCache, SyntaxHighlightKind};
    let tmp = tempfile::tempdir().unwrap();
    let host = Arc::new(
        PluginHost::new(tmp.path().join("plugins"), Arc::new(|_: Option<&str>, _| {}), Limits::default()).unwrap(),
    );
    host.load_all();
    host.startup_finished();
    let info = host.install_from_dir(&sample("solidity"), &Consent::default()).unwrap();
    assert_eq!(info.status, PluginStatus::Inactive, "{:?}", info.error);
    assert!(info.capabilities.iter().all(|c| c.optional && !c.granted), "language servers were refused");

    let provider = host.syntax_provider();
    let sol = LanguageId::new("solidity");
    let text = "// c\ncontract A {\n    uint256 public x;\n    function f() public {}\n}\n";
    assert!(provider.highlights(&LanguageId::new("rust"), text).is_none(), "only its own languages");
    // The first call of a new instance can run past the edit-path budget on a
    // slow machine; its answer is dropped and a later call asks again.
    let deadline = Instant::now() + Duration::from_secs(10);
    let tokens = loop {
        match provider.highlights(&sol, text) {
            Some(tokens) => break tokens,
            None if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(50)),
            None => panic!("no highlights"),
        }
    };
    let kind_at =
        |s: &str| tokens.iter().find(|t| &text[t.start as usize..t.end as usize] == s).map(|t| t.kind.as_str());
    assert_eq!(kind_at("contract"), Some("keyword"));
    assert_eq!(kind_at("uint256"), Some("type"));
    assert_eq!(kind_at("// c"), Some("comment"));
    assert_eq!(host.info_of("test.solidity").unwrap().status, PluginStatus::Active, "activated on first use");

    // As the editor gets it: through a project's syntax cache.
    ide_language::set_external_syntax(Some(provider.clone()));
    let cache = SyntaxCache::new(Arc::new(Syntax::new()));
    let outline = cache.outline(DocId(1), &sol, 1, text);
    assert_eq!(outline.len(), 1);
    assert_eq!((outline[0].name.as_str(), outline[0].kind), ("A", SymbolKind::Class));
    let members: Vec<_> = outline[0].children.iter().map(|c| (c.name.as_str(), c.kind)).collect();
    assert_eq!(members, [("x", SymbolKind::Field), ("f", SymbolKind::Method)]);
    assert_eq!(outline[0].selection_range.start.line, 1);
    let folds = cache.folding(DocId(1), &sol, 1, text);
    assert!(folds.iter().any(|f| f.start_line == 1 && f.end_line == 4));
    let highlights = cache.highlights(DocId(1), &sol, 1, text);
    let keyword = SyntaxHighlightKind::ALL.iter().position(|k| *k == SyntaxHighlightKind::Keyword).unwrap() as u32;
    assert!(highlights.data.chunks(3).any(|t| t == [5, 13, keyword]), "UTF-16 offsets of `contract`");
    ide_language::set_external_syntax(None);
}

/// Plugins add run configurations to `ide-run`'s detection; the
/// command runs only while granted, from the approved file.
#[cfg(unix)]
#[test]
fn run_detectors_offer_granted_commands_in_marked_projects() {
    use std::os::unix::fs::PermissionsExt;
    let f = fixture(Limits::default());
    let tmp = tempfile::tempdir().unwrap();
    let bin = tmp.path().join("bin");
    std::fs::create_dir(&bin).unwrap();
    std::fs::write(bin.join("forge"), "#!/bin/sh\n").unwrap();
    std::fs::set_permissions(bin.join("forge"), std::fs::Permissions::from_mode(0o755)).unwrap();
    let path = bin.clone();
    f.host.set_program_path(Arc::new(move || Some(path.clone().into_os_string())));

    let pkg = tmp.path().join("pkg");
    std::fs::create_dir(&pkg).unwrap();
    std::fs::write(
        pkg.join("plugin.toml"),
        "id = \"acme.forge\"\nname = \"Forge\"\nversion = \"1.0.0\"\nengines.openidea = \"^1.0\"\n\
         [[contributes.runDetectors]]\nid = \"test\"\nname = \"forge test\"\nfiles = [\"foundry.toml\"]\n\
         command = \"forge\"\nargs = [\"test\"]\ntest = true\n",
    )
    .unwrap();
    let preview = f.host.preview_install(&pkg).unwrap();
    assert!(preview.capabilities.iter().any(|c| c.id == "process:forge" && c.optional));
    f.host.install_from_dir(&pkg, &Consent::default()).unwrap();

    let detection = f.host.run_detection();
    let project = tmp.path().join("chain");
    std::fs::create_dir(&project).unwrap();
    assert!(detection.detect(&project).is_empty(), "no marker");
    std::fs::write(project.join("foundry.toml"), "").unwrap();
    assert!(detection.detect(&project).is_empty(), "not granted");

    f.host.set_capability("acme.forge", "process:forge", true).unwrap();
    let configs = detection.detect(&project);
    assert_eq!(configs.len(), 1);
    let config = &configs[0];
    assert_eq!(
        (config.id.as_str(), config.name.as_str(), config.is_test),
        ("plugin:acme.forge:test", "forge test", true)
    );
    assert_eq!(detection.launch(config).unwrap(), ide_core::canonicalize(bin.join("forge")).unwrap());

    std::fs::write(bin.join("forge"), "#!/bin/sh\necho swapped\n").unwrap();
    assert!(detection.launch(config).unwrap_err().contains("changed since it was approved"));
    f.host.set_enabled("acme.forge", false).unwrap();
    assert!(detection.detect(&project).is_empty());
    assert!(detection.launch(config).unwrap_err().contains("no longer enabled"));
}

/// A plugin's Java agent (`[[contributes.javaAgents]]`, the `java-agent` fixture): an optional
/// high-risk `java.agent` capability; refusing or revoking it keeps the plugin working and the
/// launch gets no agent; granting it pins the jar, which may not change afterwards.
#[test]
fn java_agent_loads_only_while_granted_and_unchanged() {
    let f = fixture(Limits::default());
    let tmp = tempfile::tempdir().unwrap();
    let pkg = tmp.path().join("java-agent");
    copy_dir(&sample("java-agent"), &pkg);
    let preview = f.host.preview_install(&pkg).unwrap();
    let cap = preview.capabilities.iter().find(|c| c.id == "java.agent").expect("derived from the declaration");
    assert!(cap.optional && cap.risk == ide_extension::Risk::High && !cap.granted);
    assert_eq!(cap.description, "Run code inside the Java applications you start");

    // Refused on install: the plugin is on, Java launches get no agent.
    let info = f.host.install_from_dir(&pkg, &Consent::default()).unwrap();
    assert_eq!(info.status, PluginStatus::Static, "{:?}", info.error);
    assert!(info.contributions.iter().any(|c| c.point == "javaAgents" && c.label == "fixture agent.jar=mode=test"));
    let agent = info.java_agent.clone().expect("agent metadata");
    assert_eq!(agent.file_name, "fixture agent.jar");
    assert_eq!(agent.args.as_deref(), Some("mode=test"));
    assert!(agent.vm_options.is_empty());
    assert!(agent.jdk.is_none());
    assert!(!agent.approved);
    let source = f.host.java_agents();
    let launch = || {
        let agents = ide_run::java_agent::approved(&source.agents());
        let mut args: Vec<String> = ["-Xmx1g", "-cp", "/p/classes", "app.Main"].map(String::from).into();
        ide_run::java_agent::add_to_args(&mut args, &agents.options);
        (args, agents.notes)
    };
    let plain: Vec<String> = ["-Xmx1g", "-cp", "/p/classes", "app.Main"].map(String::from).into();
    assert_eq!(launch(), (plain.clone(), vec![]));

    // Granted: the installed jar with its arguments, one argument after the VM options.
    let info = f.host.set_capability("java-agent", "java.agent", true).unwrap();
    assert!(info.capabilities.iter().any(|c| c.id == "java.agent" && c.granted));
    assert!(info.java_agent.as_ref().is_some_and(|agent| agent.approved));
    let jar = ide_core::canonicalize(f.installed("java-agent").join("agent/fixture agent.jar")).unwrap();
    let option = format!("-javaagent:{}=mode=test", jar.display());
    let mut with_agent = plain.clone();
    with_agent.insert(3, option.clone());
    assert_eq!(launch(), (with_agent.clone(), vec![]));

    // The jar changed since it was granted: left out, with a reason, until approved again.
    std::fs::write(&jar, "swapped").unwrap();
    let (args, notes) = launch();
    assert_eq!(args, plain);
    assert!(notes.len() == 1 && notes[0].contains("changed since it was approved"), "{notes:?}");
    let changed = f.host.info_of("java-agent").unwrap();
    assert!(!changed.java_agent.as_ref().unwrap().approved, "Settings must show the changed jar");
    f.host.set_capability("java-agent", "java.agent", false).unwrap();
    f.host.set_capability("java-agent", "java.agent", true).unwrap();
    assert!(f.host.info_of("java-agent").unwrap().java_agent.as_ref().is_some_and(|a| a.approved));
    assert_eq!(launch(), (with_agent.clone(), vec![]));

    // Revoked, then the plugin disabled: no agent either way.
    f.host.set_capability("java-agent", "java.agent", false).unwrap();
    assert_eq!(f.status("java-agent"), PluginStatus::Static);
    assert_eq!(launch(), (plain.clone(), vec![]));
    f.host.set_capability("java-agent", "java.agent", true).unwrap();
    f.host.set_enabled("java-agent", false).unwrap();
    assert_eq!(launch(), (plain, vec![]));
}

/// A Java agent bound to an executor (`executor = "Hot Reload"`, API 1.18): the plugin's
/// "Run/Debug with Hot Reload" launches get it, plain launches don't, and the same grant
/// and jar pin apply.
#[test]
fn an_executor_bound_java_agent_loads_only_through_its_executor() {
    let f = fixture(Limits::default());
    let tmp = tempfile::tempdir().unwrap();
    let pkg = tmp.path().join("java-agent");
    copy_dir(&sample("java-agent"), &pkg);
    let manifest = std::fs::read_to_string(pkg.join("plugin.toml")).unwrap();
    let manifest = manifest
        .replace("^1.10", "^1.18")
        .replace("args = \"mode=test\"", "args = \"mode=test\"\nexecutor = \"Hot Reload\"");
    std::fs::write(pkg.join("plugin.toml"), manifest).unwrap();

    let info = f.host.install_from_dir(&pkg, &Consent::default()).unwrap();
    assert!(info.contributions.iter().any(|c| c.label == "fixture agent.jar=mode=test (Run with Hot Reload)"));
    let agent = info.java_agent.expect("agent metadata");
    assert_eq!(agent.executor.as_deref(), Some("Hot Reload"));
    assert!(!agent.approved);
    let source = f.host.java_agents();
    let ungranted = ide_run::java_agent::for_executor(&source.agents(), None, Some("java-agent"));
    assert!(ungranted.options.is_empty());
    assert!(ungranted.notes[0].contains("needs the java.agent permission"), "{:?}", ungranted.notes);

    f.host.set_capability("java-agent", "java.agent", true).unwrap();
    let jar = ide_core::canonicalize(f.installed("java-agent").join("agent/fixture agent.jar")).unwrap();
    let option = format!("-javaagent:{}=mode=test", jar.display());
    let plain = ide_run::java_agent::for_executor(&source.agents(), None, None);
    assert_eq!(plain, ide_run::java_agent::Agents::default(), "a plain Run leaves it out");
    let through = ide_run::java_agent::for_executor(&source.agents(), None, Some("java-agent"));
    assert_eq!(through.options, [option]);
    assert!(through.notes.is_empty());

    f.host.set_enabled("java-agent", false).unwrap();
    let gone = ide_run::java_agent::for_executor(&source.agents(), None, Some("java-agent"));
    assert!(gone.options.is_empty() && gone.notes.len() == 1);
}

/// Compiled components are cached across runs (keyed by module and
/// engine), so a cold activation only deserializes.
#[test]
fn precompiled_components_make_cold_activation_cheap() {
    let f = fixture(Limits::default());
    f.install(&sample("hello"));
    let cache = f.plugins_dir.join(".cache/components");
    let cached = || std::fs::read_dir(&cache).map(|d| d.count()).unwrap_or(0);
    assert_eq!(cached(), 1, "install validation compiled it once, into the cache");

    // Another run of the IDE: activation deserializes.
    let again = PluginHost::new(f.plugins_dir.clone(), Arc::new(|_: Option<&str>, _| {}), Limits::default()).unwrap();
    again.load_all();
    let started = Instant::now();
    let _ = again.run_command("hello", "word-count", None, Invocation::default());
    let cold = started.elapsed();
    let stats = again.info_of("hello").unwrap().stats;
    assert_eq!(stats.activations, 1);
    eprintln!("cold activation with a precompiled component: {:.1} ms (wall {cold:?})", stats.activation_ms);
    assert!(stats.activation_ms < 250.0, "{} ms", stats.activation_ms);

    // A stale entry (other engine or uninstalled plugin) is pruned by the warm-up.
    std::fs::write(cache.join("0000-stale.cwasm"), b"junk").unwrap();
    again.warm_component_cache();
    assert_eq!(cached(), 1);
    // A corrupt entry is discarded and recompiled. The host that loaded it goes
    // first: its component maps the file (which Windows won't let anyone replace).
    drop(again);
    for e in std::fs::read_dir(&cache).unwrap().flatten() {
        std::fs::write(e.path(), b"junk").unwrap();
    }
    let third = PluginHost::new(f.plugins_dir.clone(), Arc::new(|_: Option<&str>, _| {}), Limits::default()).unwrap();
    third.load_all();
    assert!(
        third.run_command("hello", "word-count", None, Invocation::default()).is_err(),
        "no active file, but it runs"
    );
    assert_eq!(third.info_of("hello").unwrap().status, PluginStatus::Active);
}

#[test]
fn install_validation_atomic_replace_and_uninstall() {
    let f = fixture(Limits::default());
    let tmp = tempfile::tempdir().unwrap();

    // Missing component file.
    let pkg = tmp.path().join("broken");
    std::fs::create_dir_all(&pkg).unwrap();
    std::fs::write(
        pkg.join("plugin.toml"),
        "id = \"b\"\nname = \"B\"\nversion = \"1.0.0\"\nengines.openidea = \"^1.0\"\nwasm = \"x.wasm\"",
    )
    .unwrap();
    let install = |p: &Path| f.host.install_from_dir(p, &Consent::all());
    assert!(install(&pkg).unwrap_err().message.contains("missing"));
    // Not a component.
    std::fs::write(pkg.join("x.wasm"), b"\0asm garbage").unwrap();
    assert!(install(&pkg).unwrap_err().message.contains("not a valid plugin component"));
    // Bad manifest.
    std::fs::write(pkg.join("plugin.toml"), "id = \"B!\"").unwrap();
    assert!(install(&pkg).is_err());
    assert!(f.host.list(None).plugins.is_empty(), "failed installs leave nothing behind");

    // A broken package already in the plugins dir shows up as failed.
    std::fs::create_dir_all(f.plugins_dir.join("junk")).unwrap();
    std::fs::write(f.plugins_dir.join("junk/plugin.toml"), "garbage = ").unwrap();
    f.host.load_all();
    let junk = &f.host.list(None).plugins[0];
    assert_eq!(junk.status, PluginStatus::Failed);
    assert!(junk.error.is_some());

    // Reinstall replaces; a failing reinstall keeps the installed version.
    f.install(&sample("hello"));
    f.install(&sample("hello"));
    assert_eq!(f.status("hello"), PluginStatus::Inactive);
    let bad = hello_variant(tmp.path(), |t| t.replace("version = \"0.3.0\"", "version = \"0.9.0\""));
    std::fs::write(bad.join("dist/plugin.wasm"), b"not wasm").unwrap();
    assert!(install(&bad).is_err());
    assert_eq!(f.host.info_of("hello").unwrap().version, "0.3.0");
    assert!(f.installed("hello").join("dist/plugin.wasm").is_file());
    assert!(f.installed("hello").join(".package-hash").is_file());
    let leftovers: Vec<_> = std::fs::read_dir(&f.plugins_dir)
        .unwrap()
        .flatten()
        .filter(|e| e.file_name().to_string_lossy().starts_with(".staging"))
        .collect();
    assert!(leftovers.is_empty());

    f.host.uninstall("hello").unwrap();
    assert!(!f.plugins_dir.join("hello").exists());
    assert!(f.host.info_of("hello").is_err());
}

#[test]
fn unknown_contribution_points_are_skipped_with_a_warning() {
    let f = fixture(Limits::default());
    let tmp = tempfile::tempdir().unwrap();
    let pkg = tmp.path().join("future");
    copy_dir(&sample("language-toy"), &pkg);
    let manifest = pkg.join("plugin.toml");
    let text = std::fs::read_to_string(&manifest).unwrap();
    std::fs::write(&manifest, format!("{text}\n[[contributes.holograms]]\nshape = \"cube\"\n")).unwrap();
    let info = f.install(&pkg);
    assert_eq!(info.status, PluginStatus::Static);
    assert!(info.warnings.iter().any(|w| w.contains("holograms")));
    assert_eq!(f.host.languages().len(), 1);
}

#[test]
fn icon_themes_are_a_contribution_type_like_any_other() {
    let f = fixture(Limits::default());
    let tmp = tempfile::tempdir().unwrap();
    let pkg = tmp.path().join("icons");
    std::fs::create_dir_all(pkg.join("svg")).unwrap();
    std::fs::write(pkg.join("svg/rust.svg"), r#"<svg viewBox="0 0 16 16"><path d="M0 0h16"/></svg>"#).unwrap();
    std::fs::write(pkg.join("svg/file.svg"), r#"<svg viewBox="0 0 16 16"><rect width="9" height="9"/></svg>"#).unwrap();
    std::fs::write(
        pkg.join("theme.json"),
        r#"{"iconDefinitions":{"rust":"svg/rust.svg","file":"svg/file.svg"},"file":"file","fileExtensions":{"rs":"rust"}}"#,
    )
    .unwrap();
    std::fs::write(
        pkg.join("plugin.toml"),
        "id = \"acme.icons\"\nname = \"Icons\"\nversion = \"1.0.0\"\nengines.openidea = \"^1.0\"\n\
         [[contributes.iconThemes]]\nid = \"acme\"\nlabel = \"Acme Icons\"\npath = \"theme.json\"\n",
    )
    .unwrap();
    let info = f.install(&pkg);
    assert_eq!(info.status, PluginStatus::Static, "{:?}", info.error);
    assert!(f.installed("acme.icons").join("svg/rust.svg").is_file(), "referenced files are installed");
    let items = f.host.ui_items("iconThemes");
    assert_eq!(items.len(), 1);
    assert_eq!(items[0].decl["label"], "Acme Icons");
    let svgs = f.host.assets("acme.icons", &icon_theme_svg_prefix("acme")).unwrap();
    assert_eq!(svgs.len(), 2);
    let map = f.host.assets("acme.icons", &icon_theme_map_asset("acme")).unwrap();
    assert!(map[0].1.contains("\"rs\":\"rust\""));
    f.host.set_enabled("acme.icons", false).unwrap();
    assert!(f.host.ui_items("iconThemes").is_empty());
    assert!(f.host.assets("acme.icons", "").is_err());
}

/// An icon theme with thousands of SVGs (sanitising, package size, start-up).
#[test]
fn thousands_of_icons_install_and_reload_within_budget() {
    const ICONS: usize = 3000;
    let f = fixture(Limits::default());
    let tmp = tempfile::tempdir().unwrap();
    let pkg = tmp.path().join("many");
    std::fs::create_dir_all(pkg.join("svg")).unwrap();
    let mut defs = serde_json::Map::new();
    let mut exts = serde_json::Map::new();
    for i in 0..ICONS {
        let svg = format!(
            r##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><rect x="1" y="1" width="14" height="14" rx="3" fill="#{:06x}"/><path fill="#fff" fill-opacity=".4" d="M4 1h5.6L13 4.4V14a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V2a1 1 0 0 1 1-1z"/><text x="8" y="11" font-family="system-ui, sans-serif" font-size="7" font-weight="700" text-anchor="middle" fill="#fff">{}</text></svg>"##,
            i * 2654435 % 0xff_ffff,
            i % 100
        );
        std::fs::write(pkg.join(format!("svg/i{i}.svg")), svg).unwrap();
        defs.insert(format!("i{i}"), format!("svg/i{i}.svg").into());
        exts.insert(format!("x{i}"), format!("i{i}").into());
    }
    let theme = serde_json::json!({ "iconDefinitions": defs, "file": "i0", "fileExtensions": exts });
    std::fs::write(pkg.join("theme.json"), theme.to_string()).unwrap();
    std::fs::write(
        pkg.join("plugin.toml"),
        "id = \"acme.many\"\nname = \"Many\"\nversion = \"1.0.0\"\nengines.openidea = \"^1.0\"\n\
         [[contributes.iconThemes]]\nid = \"many\"\nlabel = \"Many\"\npath = \"theme.json\"\n",
    )
    .unwrap();

    let started = Instant::now();
    let info = f.install(&pkg);
    let install = started.elapsed();
    assert_eq!(info.status, PluginStatus::Static, "{:?}", info.error);
    assert_eq!(f.host.assets("acme.many", &icon_theme_svg_prefix("many")).unwrap().len(), ICONS);

    let started = Instant::now();
    let again = PluginHost::new(f.plugins_dir.clone(), Arc::new(|_: Option<&str>, _| {}), Limits::default()).unwrap();
    again.load_all();
    let reload = started.elapsed();
    assert_eq!(again.assets("acme.many", &icon_theme_svg_prefix("many")).unwrap().len(), ICONS);
    eprintln!("{ICONS} icons: install {install:?}, load at start-up {reload:?} (from the contribution index)");
    // Guards against work that grows faster than the icon count, not a
    // benchmark: a debug build takes ~1.6 s / ~0.35 s on a laptop; shared CI
    // runners running the suite in parallel take several times that (Windows
    // ~11 s to install).
    assert!(install < Duration::from_secs(30), "install took {install:?}");
    assert!(reload < Duration::from_secs(10), "start-up load took {reload:?}");

    // Start-up reads the validated declaration from the index, not the SVGs:
    // a tampered icon file is not even looked at...
    let index = f.plugins_dir.join(".cache/contributions");
    assert_eq!(std::fs::read_dir(&index).unwrap().count(), 1);
    std::fs::write(f.installed("acme.many").join("svg/i1.svg"), "<svg><script>alert(1)</script></svg>").unwrap();
    let third = PluginHost::new(f.plugins_dir.clone(), Arc::new(|_: Option<&str>, _| {}), Limits::default()).unwrap();
    third.load_all();
    let icon = third.assets("acme.many", &icon_theme_svg_prefix("many")).unwrap();
    assert!(icon.iter().all(|(_, svg)| !svg.contains("script")));
    // ...and without the index everything is validated again.
    std::fs::remove_dir_all(&index).unwrap();
    let fourth = PluginHost::new(f.plugins_dir.clone(), Arc::new(|_: Option<&str>, _| {}), Limits::default()).unwrap();
    fourth.load_all();
    assert_eq!(fourth.info_of("acme.many").unwrap().status, PluginStatus::Failed, "the tampered icon is rejected");
}

/// Simulate the CLI updating links.json, then let the host pick up the change.
fn set_links(host: &PluginHost, paths: &[&Path]) {
    let paths: Vec<_> = paths.iter().map(|path| ide_core::canonicalize(path).unwrap()).collect();
    let links = serde_json::json!({ "paths": paths });
    std::fs::write(host.plugins_dir().join("links.json"), links.to_string()).unwrap();
    host.sync_links();
}

#[test]
fn linked_development_plugins() {
    let f = fixture(Limits::default());
    let tmp = tempfile::tempdir().unwrap();
    let pkg = tmp.path().join("toy");
    copy_dir(&sample("language-toy"), &pkg);
    set_links(&f.host, &[&pkg]);
    let info = f.host.info_of("language-toy").unwrap();
    assert_eq!(info.source, PluginSource::Linked);
    assert_eq!(info.status, PluginStatus::NeedsConsent);
    f.host.grant("language-toy", &Consent::default()).unwrap();
    assert_eq!(f.host.languages().len(), 1);
    // Survives a restart (links.json) and keeps its grant (by path).
    let again = PluginHost::new(f.plugins_dir.clone(), Arc::new(|_: Option<&str>, _| {}), Limits::default()).unwrap();
    again.load_all();
    assert_eq!(again.info_of("language-toy").unwrap().status, PluginStatus::Static);
    set_links(&again, &[]);
    assert!(again.info_of("language-toy").is_err());
}

/// Drives the event flush the app runs every 250 ms until `f` holds.
fn flushing(host: &PluginHost, mut f: impl FnMut() -> bool) -> bool {
    eventually(|| {
        host.flush_events();
        f()
    })
}

/// Plugin changes announced since the last call (each reload announces one).
fn announced_changes(f: &Fixture) -> usize {
    f.take_events().iter().filter(|(_, e)| matches!(e, PluginEvent::CommandsChanged)).count()
}

/// Lets the watch of a just-linked folder go quiet: macOS reports the files written right
/// before the watch started as a first change, which reloads the plugin once.
fn settle(f: &Fixture) {
    changes_within(f, Duration::from_millis(600));
    f.host.event_wake().wait(Duration::ZERO);
}

/// Runs the flush for `span` and counts the plugin changes announced meanwhile.
fn changes_within(f: &Fixture, span: Duration) -> usize {
    let until = Instant::now() + span;
    while Instant::now() < until {
        f.host.flush_events();
        std::thread::sleep(Duration::from_millis(25));
    }
    announced_changes(f)
}

fn night_tokens(f: &Fixture) -> Option<String> {
    let active = f.host.active_theme()?;
    active.theme.tokens.get("--bg-frame").cloned()
}

fn night_json(color: &str) -> String {
    format!(r##"{{"id":"night","name":"Night","kind":"dark","tokens":{{"--bg-frame":"{color}"}}}}"##)
}

#[test]
fn linked_plugins_reload_when_their_files_change() {
    let f = fixture(Limits::default());
    let tmp = tempfile::tempdir().unwrap();
    let pkg = tmp.path().join("pair");
    write_theme_pair(&pkg);
    set_links(&f.host, &[&pkg]);
    f.host.grant("theme-pair", &Consent::default()).unwrap();
    f.host.set_theme(Some(("theme-pair", "night"))).unwrap();
    assert_eq!(night_tokens(&f).as_deref(), Some("#111111"));
    settle(&f);

    // A script regenerates the theme: temp file, rename, then touches it again.
    let theme = pkg.join("t/night.json");
    for color in ["#222222", "#333333", "#444444"] {
        let tmp_file = pkg.join("t/night.json.tmp");
        std::fs::write(&tmp_file, night_json(color)).unwrap();
        std::fs::rename(&tmp_file, &theme).unwrap();
    }
    let mut reloads = 0;
    let loaded = flushing(&f.host, || {
        reloads += announced_changes(&f);
        night_tokens(&f).as_deref() == Some("#444444")
    });
    assert!(loaded, "the final write is loaded");
    reloads += changes_within(&f, Duration::from_millis(600));
    assert_eq!(reloads, 1, "the whole burst is one batch and reloads once");

    // A change that doesn't load shows its error; the next valid write recovers.
    std::fs::write(&theme, "{ not json").unwrap();
    assert!(flushing(&f.host, || f.status("theme-pair") == PluginStatus::Failed));
    assert!(f.host.info_of("theme-pair").unwrap().error.is_some());
    std::fs::write(&theme, night_json("#555555")).unwrap();
    assert!(flushing(&f.host, || f.status("theme-pair") == PluginStatus::Static));
    assert_eq!(night_tokens(&f).as_deref(), Some("#555555"), "the selected theme survives the failed reload");

    // Build output and VCS metadata are not part of the package.
    f.take_events();
    std::fs::create_dir_all(pkg.join("target/debug")).unwrap();
    std::fs::create_dir_all(pkg.join(".git")).unwrap();
    std::fs::write(pkg.join("target/debug/out.bin"), "x").unwrap();
    std::fs::write(pkg.join(".git/index"), "x").unwrap();
    std::fs::write(pkg.join("t/night.json~"), "x").unwrap();
    assert_eq!(changes_within(&f, Duration::from_millis(600)), 0);
}

#[test]
fn a_change_to_a_linked_plugin_wakes_the_event_pump() {
    let f = fixture(Limits::default());
    let tmp = tempfile::tempdir().unwrap();
    let pkg = tmp.path().join("pair");
    write_theme_pair(&pkg);
    set_links(&f.host, &[&pkg]);
    settle(&f);
    let wake = f.host.event_wake();
    assert!(!wake.wait(Duration::from_millis(50)), "idle until something changes");

    std::fs::write(pkg.join("t/night.json"), night_json("#666666")).unwrap();
    assert!(wake.wait(Duration::from_secs(5)), "the pump is woken without waiting for its period");
    f.host.flush_events();
    assert_eq!(announced_changes(&f), 1, "the woken flush reloads the plugin");

    // Files that are not part of the package leave the pump asleep.
    std::fs::create_dir_all(pkg.join("target")).unwrap();
    std::fs::write(pkg.join("target/out.bin"), "x").unwrap();
    std::fs::write(pkg.join("t/night.json~"), "x").unwrap();
    assert!(!wake.wait(Duration::from_millis(600)));
}

#[test]
fn only_linked_plugins_are_watched() {
    let f = fixture(Limits::default());
    let tmp = tempfile::tempdir().unwrap();
    let linked = tmp.path().join("linked");
    write_theme_pair(&linked);
    set_links(&f.host, &[&linked]);
    let copied = tmp.path().join("copied");
    write_theme_pair(&copied);
    std::fs::write(
        copied.join("plugin.toml"),
        std::fs::read_to_string(copied.join("plugin.toml")).unwrap().replace("theme-pair", "theme-copy"),
    )
    .unwrap();
    f.install(&copied);
    let installed = f.installed("theme-copy");
    settle(&f);

    // The installed copy is not read in place again: editing it changes nothing.
    std::fs::write(installed.join("t/night.json"), night_json("#999999")).unwrap();
    assert_eq!(changes_within(&f, Duration::from_millis(600)), 0);

    // Unlinking ends the watch (and the plugin): later edits don't bring it back.
    std::fs::write(linked.join("t/day.json"), r##"{"id":"day","name":"Day","kind":"light","tokens":{}}"##).unwrap();
    assert!(flushing(&f.host, || announced_changes(&f) > 0), "a linked plugin is watched");
    set_links(&f.host, &[]);
    f.take_events();
    std::fs::write(
        linked.join("t/day.json"),
        r##"{"id":"day","name":"Day","kind":"light","tokens":{"--bg-frame":"#fff"}}"##,
    )
    .unwrap();
    assert_eq!(changes_within(&f, Duration::from_millis(600)), 0);
    assert!(f.host.info_of("theme-pair").is_err());
}

#[test]
fn catalog_lists_sample_packages() {
    let f = fixture(Limits::default());
    let tmp = tempfile::tempdir().unwrap();
    let broken = tmp.path().join("broken");
    std::fs::create_dir_all(&broken).unwrap();
    std::fs::write(
        broken.join("plugin.toml"),
        "id = \"x\"\nname = \"X\"\nversion = \"1.0.0\"\nengines.openidea = \"^1.0\"\nwasm = \"dist/plugin.wasm\"\n",
    )
    .unwrap();
    std::fs::create_dir_all(tmp.path().join("junk")).unwrap();
    std::fs::write(tmp.path().join("junk/plugin.toml"), "garbage = ").unwrap();

    let catalog = f.host.catalog(&[
        repo().join("crates/ide-plugin/tests/fixtures"),
        theme_template().parent().unwrap().to_path_buf(),
        tmp.path().to_path_buf(),
    ]);
    let ids: Vec<&str> = catalog.iter().map(|c| c.id.as_str()).collect();
    for id in ["hello", "openidea.harbor-night", "language-toy", "x"] {
        assert!(ids.contains(&id), "{id} missing from {ids:?}");
    }
    let hello = catalog.iter().find(|c| c.id == "hello").unwrap();
    assert!(hello.has_code && hello.problem.is_none() && hello.change_notes.is_some());
    assert_eq!(hello.contributions.iter().find(|c| c.point == "commands").unwrap().count, 2);
    let theme = catalog.iter().find(|c| c.id == "openidea.harbor-night").unwrap();
    assert!(!theme.has_code);
    assert_eq!(theme.contributions[0].count, 1);
    let x = catalog.iter().find(|c| c.id == "x").unwrap();
    assert!(x.problem.as_deref().unwrap().contains("plugin.wasm"));
}

/// Android Devices: a device provider without code, offered once
/// `process:sh` is granted, for Gradle install and connected test tasks.
#[cfg(unix)]
#[test]
fn android_devices() {
    let f = fixture(Limits::default());
    let info = f.install(&sample("android-devices"));
    assert!(info.error.is_none(), "{:?}", info.error);
    let providers = f.host.device_providers();
    assert_eq!(providers.len(), 1, "{providers:?}");
    let android = &providers[0];
    assert_eq!((android.plugin_id.as_str(), android.id.as_str()), ("test.android-devices", "android"));
    assert_eq!(android.env.get("ANDROID_SERIAL").map(String::as_str), Some("${device.id}"));
    let applies = regex_lite::Regex::new(&android.applies_to).unwrap();
    assert!(applies.is_match("./gradlew :app:installDebug"));
    assert!(applies.is_match("./gradlew connectedDebugAndroidTest"));
    assert!(!applies.is_match("./gradlew build"));
}

/// Key Promoter: action events are batched; an idle plugin is
/// woken once per batch, and its counts persist in storage.
#[test]
fn key_promoter() {
    let f = fixture(Limits::default());
    f.install(&sample("key-promoter"));
    assert!(f.host.event_kinds().contains(&EventKind::ActionPerformed), "subscribed by its manifest");
    let menu = |action: &str| {
        WorkbenchEvent::ActionPerformed(ActionPerformed {
            action: action.into(),
            title: "Duplicate Line".into(),
            source: ActionSource::Menu,
            shortcut: Some("Ctrl+D".into()),
        })
    };
    let typed = WorkbenchEvent::ActionPerformed(ActionPerformed {
        action: "editor.copy".into(),
        title: "Copy".into(),
        source: ActionSource::Keyboard,
        shortcut: Some("Ctrl+C".into()),
    });
    f.take_events();
    let now = Instant::now();
    f.host.post_events(Some("main"), vec![menu("code.duplicate"), typed]);
    f.host.flush_events_at(now);
    assert_eq!(f.host.instances(), 0, "an idle plugin collects a batch first");
    f.host.post_events(Some("main"), vec![menu("code.duplicate"), menu("code.duplicate")]);
    f.host.flush_events_at(now + Duration::from_secs(3));
    assert!(f.host.wait_events(Duration::from_secs(10)));
    let info = f.host.info_of("test.key-promoter").unwrap();
    assert_eq!((info.status, info.stats.activations, info.stats.calls), (PluginStatus::Active, 1, 1), "one wake-up");
    let tips: Vec<_> = f
        .take_events()
        .into_iter()
        .filter_map(|(client, e)| match e {
            PluginEvent::Notification { title, body, .. } => Some((client, title, body)),
            _ => None,
        })
        .collect();
    assert_eq!(tips.len(), 1, "{tips:?}");
    assert_eq!(tips[0].0.as_deref(), Some("main"), "shown in the window the actions came from");
    assert!(tips[0].1.contains("Ctrl+D") && tips[0].2.contains("3 times"), "{tips:?}");
    let stored = stored(&f, "test.key-promoter");
    assert!(stored.contains(&("count:code.duplicate".into(), "3".into())), "{stored:?}");

    // Uninstalling removes its data.
    f.host.uninstall("test.key-promoter").unwrap();
    assert!(!f.plugins_dir.join(".data/test.key-promoter").exists());
    assert!(f.host.event_kinds().is_empty());
}

#[test]
fn storage_keeps_multimegabyte_indexes_after_idle_reclaim_and_removes_them_on_uninstall() {
    let f = fixture(Limits { idle_timeout: Some(Duration::from_millis(100)), ..Limits::default() });
    let pkg = Path::new(env!("CARGO_MANIFEST_DIR")).join("../ide-plugin/tests/fixtures/storage");
    f.install(&pkg);
    f.run("test.storage", "save", None).unwrap();
    assert_eq!(f.host.instances(), 1);
    std::thread::sleep(Duration::from_millis(150));
    f.host.tick();
    assert_eq!(f.host.instances(), 0);
    assert_eq!(f.host.info_of("test.storage").unwrap().stats.reclaims, 1);
    assert_eq!(f.run("test.storage", "load", None).unwrap().as_deref(), Some("4194304"));
    assert_eq!(f.host.info_of("test.storage").unwrap().stats.activations, 2);
    let storage_dir = f.plugins_dir.join(".data/test.storage");
    assert_eq!(std::fs::read_dir(storage_dir.join("storage")).unwrap().count(), 1, "one file per key");
    f.host.uninstall("test.storage").unwrap();
    assert!(!storage_dir.exists());
    f.install(&pkg);
    assert!(f.run("test.storage", "load", None).unwrap_err().contains("missing index"));
}

/// A plugin's stored entries (key, value), read from its files.
fn stored(f: &Fixture, plugin: &str) -> Vec<(String, String)> {
    let dir = f.plugins_dir.join(".data").join(plugin).join("storage");
    let mut entries: Vec<_> = std::fs::read_dir(dir)
        .unwrap()
        .map(|e| {
            let bytes = std::fs::read(e.unwrap().path()).unwrap();
            let len = usize::from(u16::from_le_bytes([bytes[0], bytes[1]]));
            let key = String::from_utf8(bytes[2..2 + len].to_vec()).unwrap();
            (key, String::from_utf8(bytes[2 + len..].to_vec()).unwrap())
        })
        .collect();
    entries.sort();
    entries
}

fn git(dir: &Path, args: &[&str]) {
    let out = std::process::Command::new("git")
        .args(["-c", "user.name=t", "-c", "user.email=t@t", "-c", "init.defaultBranch=main"])
        .args(args)
        .current_dir(dir)
        .output()
        .expect("git");
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
}

/// A tiny HTTP server: each request is answered after `delay(n)` (n counts
/// requests) with `body`. Returns its port and the request bodies it got.
fn http_server(
    body: &'static str,
    delay: impl Fn(usize) -> Duration + Send + Sync + 'static,
) -> (u16, Arc<Mutex<Vec<String>>>) {
    use std::io::{BufRead, BufReader, Read, Write};
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let seen: Arc<Mutex<Vec<String>>> = Arc::default();
    let (log, delay) = (seen.clone(), Arc::new(delay));
    std::thread::spawn(move || {
        for (n, stream) in listener.incoming().flatten().enumerate() {
            let (log, delay) = (log.clone(), delay.clone());
            std::thread::spawn(move || {
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let mut len = 0;
                loop {
                    let mut line = String::new();
                    if reader.read_line(&mut line).unwrap_or(0) == 0 || line == "\r\n" {
                        break;
                    }
                    if let Some(v) = line.to_ascii_lowercase().strip_prefix("content-length:") {
                        len = v.trim().parse().unwrap_or(0);
                    }
                }
                let mut req = vec![0; len];
                let _ = reader.read_exact(&mut req);
                log.lock().push(String::from_utf8_lossy(&req).into_owned());
                std::thread::sleep(delay(n));
                let mut stream = stream;
                let _ = write!(
                    stream,
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
            });
        }
    });
    (port, seen)
}

/// AI Completion: typing on cancels the previous request (the fetch
/// returns `cancelled`, the instance stays); the plugin's own work stays
/// within the edit-path budget.
#[test]
fn ai_completion_cancels_superseded_requests() {
    let f = fixture(Limits::default());
    f.install(&sample("ai-completion"));
    let (port, seen) = http_server(r#"{"choices":[{"text":"a + b\n"}]}"#, |n| {
        if n == 0 { Duration::from_secs(3) } else { Duration::ZERO }
    });
    f.run("test.ai-completion", "set-endpoint", Some(&format!("http://localhost:{port}"))).unwrap();
    let doc = ide_plugin::ProviderDocument {
        path: f.project.join("src/a.rs"),
        language: "rust".into(),
        version: 1,
        text: "fn add(a: i32, b: i32) -> i32 {\n    \n}\n".into(),
    };
    let at = ide_core::Pos::new(1, 4);
    let host = Arc::new(f);
    // A slow request, superseded by the next keystroke's once the server has it
    // (starting the instance comes first, and takes longer on a slow runner).
    let first = ide_core::CancellationToken::new();
    let slow = {
        let (host, doc, first) = (host.clone(), doc.clone(), first.clone());
        std::thread::spawn(move || (host.host.provide_inline_completion(&doc, at, &first), Instant::now()))
    };
    assert!(eventually(|| seen.lock().len() == 1), "the first request reaches the server");
    let cancelled = Instant::now();
    first.cancel();
    let started = Instant::now();
    let second = host.host.provide_inline_completion(&doc, at, &ide_core::CancellationToken::new());
    let took = started.elapsed();
    let (old, old_done) = slow.join().unwrap();
    let old_took = old_done.saturating_duration_since(cancelled);
    assert!(old.is_empty(), "the superseded request yields nothing");
    assert!(old_took < Duration::from_secs(1), "cancelled, not waited out: {old_took:?}");
    assert_eq!(second.into_iter().map(|(_, s)| s.insert_text).collect::<Vec<_>>(), ["a + b"]);
    eprintln!("inline completion after cancelling the previous request: {took:?}");
    let info = host.host.info_of("test.ai-completion").unwrap();
    assert_eq!((info.stats.crashes, info.stats.activations), (0, 1), "cooperative: same instance");
    assert!(seen.lock()[1].contains("\"prompt\":\"fn add(a: i32, b: i32) -> i32 {\\n    \""), "{:?}", seen.lock());

    // The plugin's own share of a call (local server, no delay): edit-path budget.
    let mut times = Vec::new();
    for _ in 0..10 {
        let started = Instant::now();
        assert!(!host.host.provide_inline_completion(&doc, at, &ide_core::CancellationToken::new()).is_empty());
        times.push(started.elapsed());
    }
    times.sort();
    eprintln!("inline completion round trip p95 (local server): {:?}", times[9]);
    assert!(times[9] < Duration::from_millis(500), "{times:?}");
}

/// Installed with the optional network permission refused (it is not ticked by
/// default), a suggestion request says so in the window instead of failing silently.
#[test]
fn ai_completion_explains_a_refused_network_permission() {
    let f = fixture(Limits::default());
    f.host.install_from_dir(&sample("ai-completion"), &Consent::default()).unwrap();
    let (port, seen) = http_server(r#"{"choices":[{"text":"a + b\n"}]}"#, |_| Duration::ZERO);
    f.run("test.ai-completion", "set-endpoint", Some(&format!("http://localhost:{port}"))).unwrap();
    f.take_events();
    let doc = ide_plugin::ProviderDocument {
        path: f.project.join("src/a.rs"),
        language: "rust".into(),
        version: 1,
        text: "let x = ".into(),
    };
    for _ in 0..2 {
        assert!(f.host.provide_inline_completion(&doc, ide_core::Pos::new(0, 8), &Default::default()).is_empty());
    }
    assert!(seen.lock().is_empty(), "denied before connecting");
    let notices: Vec<String> = f
        .take_events()
        .into_iter()
        .filter_map(|(_, e)| match e {
            PluginEvent::Notification { level: NotificationLevel::Warning, body, .. } => Some(body),
            _ => None,
        })
        .collect();
    assert_eq!(notices.len(), 1, "once: {notices:?}");
    assert!(notices[0].contains("Settings › Plugins › AI Completion"), "{notices:?}");
    assert_eq!(f.status("test.ai-completion"), PluginStatus::Active, "not a crash");
}

/// Installing the tool after consent needs a user decision, not a plugin restart.
#[cfg(unix)]
#[test]
fn checkstyle_approves_a_late_install_in_the_running_command() {
    use std::os::unix::fs::PermissionsExt;
    let f = fixture(Limits::default());
    let bin = f.plugins_dir.parent().unwrap().join("bin");
    std::fs::create_dir_all(&bin).unwrap();
    let exe = bin.join("checkstyle");
    f.host.set_program_path(Arc::new(move || Some(bin.clone().into_os_string())));
    f.install(&sample("checkstyle"));
    std::fs::write(f.project.join("src/A.java"), "class A {}").unwrap();
    let editor = f.workspace.open("src/A.java", &[]);
    let run = || f.run_in(&editor, "test.checkstyle", "check");
    let missing = run().unwrap_err();
    assert!(missing.contains("not found"), "{missing}");
    std::fs::write(&exe, "#!/bin/sh\nexit 1\n").unwrap();
    std::fs::set_permissions(&exe, std::fs::Permissions::from_mode(0o755)).unwrap();
    let path = ide_core::canonicalize(&exe).unwrap();
    let request = |allow: bool, replace: bool| {
        std::thread::scope(|scope| {
            let command = scope.spawn(run);
            let (id, prompt) = prompt_in_window(&f, "main");
            if replace {
                std::fs::write(&exe, "#!/bin/sh\necho '<checkstyle></checkstyle>'\n").unwrap();
            }
            assert!(f.host.answer_prompt(&id, allow.then(|| vec!["allow".into()])));
            assert_eq!(prompt, ide_plugin::Prompt::ProgramPermission { path: path.to_str().unwrap().into() });
            command.join().unwrap()
        })
    };
    assert!(request(false, false).unwrap_err().contains("cancel"));
    assert!(f.host.program_for("test.checkstyle", "checkstyle").is_err());
    assert!(request(true, true).unwrap_err().contains("executable changed during approval"));
    assert!(f.host.program_for("test.checkstyle", "checkstyle").is_err());
    assert_eq!(request(true, false).unwrap().as_deref(), Some("0 problems"));
    assert_eq!(f.host.program_for("test.checkstyle", "checkstyle").unwrap(), path);
    let ledger = ide_extension::ledger::Ledger::load(&f.plugins_dir);
    let subject = ide_extension::ledger::Subject::Installed("test.checkstyle".into());
    assert_eq!(ledger.check_binary(&subject, &ide_extension::Capability::Process("checkstyle".into())).unwrap(), path);
    assert_eq!(run().unwrap().as_deref(), Some("0 problems"));
    std::fs::write(&exe, "#!/bin/sh\nexit 0\n").unwrap();
    // A save has a window but is not a user command. It cannot ask for a new pin.
    f.take_events();
    let java = f.project.join("src/A.java");
    f.host.post_events(Some("main"), vec![WorkbenchEvent::FileSaved(to_ipc(&java))]);
    f.host.flush_events_at(Instant::now() + Duration::from_secs(3));
    assert!(f.host.wait_events(Duration::from_secs(10)));
    assert!(!f.take_events().iter().any(|(_, event)| matches!(event, PluginEvent::PromptRequested { .. })));

    let review = |allow: bool, replace: bool| {
        std::thread::scope(|scope| {
            let command = scope.spawn(run);
            let (id, prompt) = prompt_in_window(&f, "main");
            if replace {
                std::fs::write(&exe, "#!/bin/sh\n# latest\necho '<checkstyle/>'\n").unwrap();
            }
            assert!(f.host.answer_prompt(&id, allow.then(|| vec!["allow".into()])));
            let ide_plugin::Prompt::ProgramChanged { change } = prompt else { panic!("wrong prompt") };
            assert_eq!(change.path, path.to_str().unwrap());
            assert_eq!(change.capability, "process:checkstyle");
            assert!(!change.project);
            assert!(change.approved_ms.is_some() && change.previous_size.is_some());
            command.join().unwrap()
        })
    };
    assert!(review(false, false).unwrap_err().contains("changed since it was approved"));
    assert!(run().unwrap_err().contains("changed since it was approved"));
    std::fs::write(&exe, "#!/bin/sh\n# another version\nexit 0\n").unwrap();
    assert!(review(true, true).unwrap_err().contains("changed since it was approved"));
    assert!(f.host.program_for("test.checkstyle", "checkstyle").is_err());
    // The project closing while the question is open ends the command.
    std::thread::scope(|scope| {
        let command = scope.spawn(run);
        let (id, _) = prompt_in_window(&f, "main");
        f.host.project_closed(&f.project, "main");
        f.host.answer_prompt(&id, Some(vec!["allow".into()]));
        assert!(command.join().unwrap().unwrap_err().contains("cancel"));
    });
    assert!(f.host.program_for("test.checkstyle", "checkstyle").is_err());
    assert_eq!(review(true, false).unwrap().as_deref(), Some("0 problems"));
    assert_eq!(run().unwrap().as_deref(), Some("0 problems"));
    let saved = ide_extension::ledger::Ledger::load(&f.plugins_dir);
    assert_eq!(saved.check_binary(&subject, &ide_extension::Capability::Process("checkstyle".into())).unwrap(), path);
}

/// Checkstyle: a save runs the approved `checkstyle` and publishes
/// diagnostics; quick fixes come through the code-action provider; saving
/// again cancels the check still running.
#[cfg(unix)]
#[test]
fn checkstyle_checks_on_save() {
    use std::os::unix::fs::PermissionsExt;
    let f = fixture(Limits::default());
    let bin = f.plugins_dir.parent().unwrap().join("bin");
    std::fs::create_dir_all(&bin).unwrap();
    // Reports a tab on line 2; files containing SLOW take 5 s.
    std::fs::write(
        bin.join("checkstyle"),
        "#!/bin/sh\nfor a; do file=\"$a\"; done\ngrep -q SLOW \"$file\" && sleep 5\n\
         echo '<?xml version=\"1.0\"?><checkstyle><file name=\"'\"$file\"'\">'\n\
         echo '<error line=\"2\" column=\"1\" severity=\"warning\" message=\"Line contains a tab character.\" source=\"com.puppycrawl.tools.checkstyle.checks.whitespace.FileTabCharacterCheck\"/>'\n\
         echo '</file></checkstyle>'\nexit 1\n",
    )
    .unwrap();
    std::fs::set_permissions(bin.join("checkstyle"), std::fs::Permissions::from_mode(0o755)).unwrap();
    let path = bin.clone();
    f.host.set_program_path(Arc::new(move || Some(path.clone().into_os_string())));
    let info = f.install(&sample("checkstyle"));
    assert_eq!(info.status, PluginStatus::Inactive, "{:?}", info.error);

    let java = f.project.join("src/A.java");
    std::fs::write(&java, "class A {\n\tint x;\n}\n").unwrap();
    let saved = |f: &Fixture| {
        f.host.post_events(Some("main"), vec![WorkbenchEvent::FileSaved(to_ipc(&java))]);
        f.host.flush_events_at(Instant::now() + Duration::from_secs(3));
    };
    saved(&f);
    assert!(f.host.wait_events(Duration::from_secs(20)));
    let diagnostics =
        |f: &Fixture| f.workspace.diagnostics.lock().get(&("test.checkstyle".into(), java.clone())).cloned();
    let d = diagnostics(&f).expect("published");
    assert_eq!((d.len(), d[0].code.as_deref(), d[0].range.start.line), (1, Some("FileTabCharacter"), 1));

    // The quick fix, through the provider (as the editor asks for it).
    let doc = ide_plugin::ProviderDocument {
        path: java.clone(),
        language: "java".into(),
        version: 1,
        text: std::fs::read_to_string(&java).unwrap(),
    };
    let range = ide_core::Range::new(ide_core::Pos::new(1, 0), ide_core::Pos::new(1, 0));
    let actions = f.host.provide_code_actions(&doc, range);
    assert_eq!(actions.len(), 1, "{actions:?}");
    assert_eq!(actions[0].1.title, "Checkstyle: Replace tabs with spaces");
    assert_eq!(actions[0].1.edits[0].1[0].new_text, "    int x;");

    // A slow check is cancelled by the next save.
    f.workspace.diagnostics.lock().clear();
    std::fs::write(&java, "class A { // SLOW\n\tint x;\n}\n").unwrap();
    let started = Instant::now();
    saved(&f);
    std::thread::sleep(Duration::from_millis(300));
    std::fs::write(&java, "class A {\n\tint y;\n}\n").unwrap();
    saved(&f);
    assert!(f.host.wait_events(Duration::from_secs(20)));
    assert!(started.elapsed() < Duration::from_secs(4), "the slow run was killed: {:?}", started.elapsed());
    assert_eq!(diagnostics(&f).map(|d| d.len()), Some(1), "published by the second check");
    let info = f.host.info_of("test.checkstyle").unwrap();
    assert_eq!(info.stats.crashes, 0);
}

/// CSV Editor: a custom editor renders the document as a table (the
/// rows asked for), and edits the document itself — versioned, so a text edit
/// made meanwhile is never overwritten.
#[test]
fn csv_editor_edits_the_shared_document() {
    let f = fixture(Limits::default());
    let info = f.install(&sample("csv-editor"));
    assert_eq!(info.status, PluginStatus::Inactive, "{:?}", info.error);
    std::fs::write(f.project.join("people.csv"), "name,city\nAda,London\nBob,Oslo\n").unwrap();
    let editor = f.workspace.open("people.csv", &[]);
    let inv = Invocation { editor: Some(editor.clone()), ..f.inv() };
    let viewport = Some(ide_plugin::Viewport { first_row: 1, rows: 10 });
    let view = f.host.render_view("test.csv-editor", "table", viewport, inv.clone()).unwrap();
    let ide_plugin::ViewBody::Table(t) = &view.body else { panic!("{view:?}") };
    assert_eq!((t.columns.clone(), t.total_rows, t.first_row), (vec!["name".to_owned(), "city".into()], 2, 1));
    assert_eq!(t.rows, [vec!["Bob".to_owned(), "Oslo".into()]]);
    assert_eq!(view.status.as_deref(), Some("2 rows × 2 columns, delimiter ','"));

    let cell = ide_plugin::ViewEvent::Cell { row: 0, column: 1, value: "Paris, FR".into() };
    f.host.view_event("test.csv-editor", "table", cell, inv.clone()).unwrap();
    assert_eq!(f.workspace.text("people.csv"), "name,city\nAda,\"Paris, FR\"\nBob,Oslo\n");

    // Add Row appends, also on wasm32 (where its row index used to wrap to the header).
    let add = ide_plugin::ViewEvent::Button { id: "add-row".into() };
    f.host.view_event("test.csv-editor", "table", add, inv.clone()).unwrap();
    assert_eq!(f.workspace.text("people.csv"), "name,city\nAda,\"Paris, FR\"\nBob,Oslo\n,\n");

    // Settings: without a header row every record is a row.
    let mut values = serde_json::Map::new();
    values.insert("firstRowIsHeader".into(), serde_json::Value::Bool(false));
    f.workspace.settings.lock().insert("test.csv-editor".into(), values);
    let view = f.host.render_view("test.csv-editor", "table", None, inv.clone()).unwrap();
    let ide_plugin::ViewBody::Table(t) = &view.body else { panic!("{view:?}") };
    assert_eq!((t.columns[0].as_str(), t.total_rows), ("Column 1", 4));

    // Undeclared views are refused before any code runs.
    let err = f.host.render_view("test.csv-editor", "other", None, inv).unwrap_err();
    assert_eq!(err.kind, ide_core::error::ErrorKind::NotFound);
}

#[test]
fn context_menu_entries_can_name_a_submenu() {
    fn with_menu(version: &'static str, extra: &'static str) -> impl Fn(&str) -> String {
        move |m: &str| {
            let m = m.replace("engines.openidea = \"^1.0\"", &format!("engines.openidea = \"{version}\""));
            format!("{m}\n[[contributes.menus]]\ncommand = \"word-count\"\n{extra}\n")
        }
    }
    let f = fixture(Limits::default());
    let dir = tempfile::tempdir().unwrap();
    let ok = hello_variant(dir.path(), with_menu("^1.3", "menu = \"editor.context\"\nsubmenu = \"Words\""));
    assert_eq!(f.install(&ok).status, PluginStatus::Inactive);
    let submenus: Vec<_> =
        f.host.ui_items("menus").into_iter().filter_map(|i| i.decl["submenu"].as_str().map(str::to_owned)).collect();
    assert_eq!(submenus, ["Words"]);
    f.host.uninstall("hello").unwrap();

    for (version, extra, message) in [
        ("^1.3", "menu = \"tools\"\nsubmenu = \"Words\"", "only for context menus"),
        ("^1.3", "menu = \"editor.context\"\nsubmenu = \" \"", "titles are"),
        ("^1.2", "menu = \"editor.context\"\nsubmenu = \"Words\"", "1.3"),
    ] {
        let dir = tempfile::tempdir().unwrap();
        let pkg = hello_variant(dir.path(), with_menu(version, extra));
        let err = f.host.install_from_dir(&pkg, &Consent::all()).unwrap_err();
        assert!(err.message.contains(message), "{extra}: {}", err.message);
    }
}

#[test]
fn view_item_menus_name_a_declared_view() {
    /// The menu is new in API 1.2.
    fn api_1_2(m: &str) -> String {
        m.replace("engines.openidea = \"^1.0\"", "engines.openidea = \"^1.2\"")
    }
    fn with_menu(extra: &str) -> impl Fn(&str) -> String + '_ {
        move |m: &str| format!("{}\n[[contributes.menus]]\ncommand = \"word-count\"\n{extra}\n", api_1_2(m))
    }
    let f = fixture(Limits::default());
    let tmp = tempfile::tempdir().unwrap();

    let second_view =
        "[[contributes.views]]\nid = \"more\"\ntitle = \"More\"\nicon = \"plugin\"\nlocation = \"right\"\n";
    let ok = hello_variant(tmp.path(), |m| {
        let on_greetings =
            with_menu("menu = \"viewItem.context\"\nview = \"greetings\"\nwhen = \"viewItemKind == English\"")(m);
        let on_more = with_menu("menu = \"viewItem.context\"\nview = \"more\"")("");
        format!("{on_greetings}\n{second_view}\n{on_more}")
    });
    assert_eq!(f.install(&ok).status, PluginStatus::Inactive);
    let item = f.host.ui_items("menus").into_iter().find(|i| i.decl["menu"] == "viewItem.context").unwrap();
    assert_eq!(
        (item.key.as_str(), item.decl["view"].as_str()),
        ("viewItem.context/greetings/word-count", Some("greetings"))
    );
    let keys: Vec<String> = f.host.ui_items("menus").into_iter().map(|i| i.key).collect();
    for view in ["greetings", "more"] {
        assert!(keys.contains(&format!("viewItem.context/{view}/word-count")), "{keys:?}");
    }
    f.host.uninstall("hello").unwrap();

    for (extra, message) in [
        ("menu = \"viewItem.context\"", "needs `view`"),
        ("menu = \"viewItem.context\"\nview = \"nope\"", "view \"nope\" is not declared"),
        ("menu = \"projectView.context\"\nview = \"greetings\"", "`view` is only for viewItem.context"),
    ] {
        let dir = tempfile::tempdir().unwrap();
        let err = f.host.install_from_dir(&hello_variant(dir.path(), with_menu(extra)), &Consent::all()).unwrap_err();
        assert!(err.message.contains(message), "{extra}: {}", err.message);
    }

    let dir = tempfile::tempdir().unwrap();
    let web_view = "[[contributes.views]]\nid = \"page\"\ntitle = \"Page\"\nicon = \"plugin\"\nlocation = \"right\"\nweb = \"web/index.html\"\n";
    let pkg = hello_variant(dir.path(), |m| {
        let on_page = with_menu("menu = \"viewItem.context\"\nview = \"page\"")("");
        format!("{}\n{web_view}\n{on_page}", api_1_2(m))
    });
    std::fs::create_dir_all(pkg.join("web")).unwrap();
    std::fs::write(pkg.join("web/index.html"), "<p>hi</p>").unwrap();
    let err = f.host.install_from_dir(&pkg, &Consent::all()).unwrap_err();
    assert!(err.message.contains("is a web view"), "{}", err.message);

    let dir = tempfile::tempdir().unwrap();
    let old = hello_variant(dir.path(), |m| {
        format!(
            "{m}\n[[contributes.menus]]\nmenu = \"viewItem.context\"\nview = \"greetings\"\ncommand = \"word-count\"\n"
        )
    });
    let err = f.host.install_from_dir(&old, &Consent::all()).unwrap_err();
    assert!(err.message.contains("new in plugin API 1.2"), "{}", err.message);
}

#[test]
fn conditional_and_grouped_views_need_api_1_3() {
    for field in ["group = \"spring\"", "when = \"workspaceContains:pom.xml || plugin.hello.ready\""] {
        let f = fixture(Limits::default());
        let tmp = tempfile::tempdir().unwrap();
        let old =
            hello_variant(tmp.path(), |m| m.replace("location = \"right\"", &format!("location = \"right\"\n{field}")));
        let err = f.host.install_from_dir(&old, &Consent::all()).unwrap_err();
        assert!(err.message.contains("new in plugin API 1.3"), "{err:?}");
    }
    let f = fixture(Limits::default());
    let tmp = tempfile::tempdir().unwrap();
    let pkg = hello_variant(tmp.path(), |m| {
        m.replace("engines.openidea = \"^1.0\"", "engines.openidea = \"^1.3\"").replace(
            "location = \"right\"",
            "location = \"right\"\ngroup = \"spring\"\nwhen = \"workspaceContains:pom.xml || plugin.hello.ready\"",
        )
    });
    let info = f.install(&pkg);
    assert_eq!(info.status, PluginStatus::Inactive, "declaring views must not activate code");
    let view = f.host.ui_items("views").remove(0);
    assert_eq!(view.decl["group"], "spring");
    assert_eq!(view.decl["when"], "workspaceContains:pom.xml || plugin.hello.ready");
    f.host.set_enabled("hello", false).unwrap();
    assert!(f.host.ui_items("views").is_empty());
}

#[test]
fn web_tab_reviews_are_bound_to_the_declared_tab_key_revision_and_window() {
    use ide_plugin::review::{ReviewReply as Reply, ReviewRequest as Request};
    let f = fixture(Limits::default());
    let info = f.install(&sample("change-review"));
    assert!(info.error.is_none(), "{:?}", info.error);
    let call = |window: &str, view: &str, mount: &str, request| {
        f.host.review("change-review", view, mount.into(), request, f.host.review_window(window)?, f.project.clone())
    };
    let first = "tab:comparison:1:sample:1";
    for invalid in ["tab:changes:1:a", "tab:comparison:1:", "tab:comparison:x:a", "tab:comparison:4294967296:a"] {
        assert!(call("main", invalid, "", Request::Open).is_err(), "{invalid}");
    }
    let open = |view| {
        let Reply::Mounted(id) = call("main", view, "", Request::Open).unwrap() else { panic!("missing mount") };
        id
    };
    let second = "tab:comparison:1:sample:2";
    let a = open(first);
    let b = open(second);
    assert_ne!(a, b);
    assert!(call("main", second, &a, Request::Render).is_err());
    assert!(call("main", "tab:comparison:2:sample:1", &a, Request::Render).is_err());
    assert!(call("other", first, &a, Request::Render).is_err());
    call("main", first, &a, Request::Locate("notes:added".into())).unwrap();
    call("main", first, &a, Request::Close).unwrap();
    assert!(call("main", first, &a, Request::Render).is_err());
    assert!(matches!(call("main", second, &b, Request::Render).unwrap(), Reply::Model(_)));
    call("main", second, &b, Request::Close).unwrap();
}

#[test]
fn change_review_binds_snapshots_and_activation_to_the_live_mount() {
    use ide_plugin::review::{ReviewReply as Reply, ReviewRequest as Request, ReviewTarget};
    let f = fixture(Limits::default());
    let info = f.install(&sample("change-review"));
    assert!(info.error.is_none(), "{:?}", info.error);
    let call = |window: &str, id: &str, request| {
        f.host.review("change-review", "changes", id.into(), request, f.host.review_window(window)?, f.project.clone())
    };
    let open = |window| {
        let Reply::Mounted(id) = call(window, "", Request::Open).unwrap() else { panic!("missing mount") };
        assert!(matches!(call(window, &id, Request::Render).unwrap(), Reply::Model(_)));
        id
    };
    let a = open("main");
    let b = open("second");
    assert_ne!(a, b);
    assert!(call("second", &a, Request::Render).is_err());
    let pair = |n| ReviewTarget { row_key: "config".into(), comparison_key: format!("config:1-{n}") };
    let preview = |window, id, n| {
        let Reply::Diff(diff) = call(window, id, Request::Preview(pair(n))).unwrap() else { panic!("missing preview") };
        assert_eq!(diff.right, Some(format!("timeout = {n}0\n")));
        diff
    };
    preview("main", &a, 2);
    for event in [
        ide_plugin::ViewEvent::DeleteRows { rows: vec![0] },
        ide_plugin::ViewEvent::Button { id: "undeclared".into() },
        ide_plugin::ViewEvent::Activate { key: "config".into() },
    ] {
        assert!(call("main", &a, Request::Tree(event)).is_err());
    }
    call("main", &a, Request::Tree(ide_plugin::ViewEvent::Button { id: "pair".into() })).unwrap();
    call("main", &a, Request::Render).unwrap();
    assert!(call("main", &a, Request::Preview(pair(2))).is_err());
    assert!(call("main", &a, Request::Activate(pair(2))).is_err());
    assert!(call("main", &a, Request::Locate(pair(2).comparison_key)).is_err());
    let current = preview("main", &a, 3);
    let Reply::Opened { diff, .. } = call("main", &a, Request::Activate(pair(3))).unwrap() else {
        panic!("missing Diff")
    };
    assert_eq!(diff, current);
    preview("second", &b, 2);
    call("main", &a, Request::Close).unwrap();
    assert!(call("main", &a, Request::Activate(pair(3))).is_err());
    preview("second", &b, 2);
    f.host.forget_client("second");
    assert!(call("second", &b, Request::Render).is_err());
}

#[test]
fn change_review_rejects_queued_opens_after_teardown_and_rebinds_on_reload() {
    use ide_plugin::review::{ReviewReply, ReviewRequest};
    let f = fixture(Limits::default());
    f.install(&sample("change-review"));
    let window = || f.host.review_window("main").unwrap();
    let open =
        |scope| f.host.review("change-review", "changes", String::new(), ReviewRequest::Open, scope, f.project.clone());
    let queued = window();
    f.host.forget_client("main");
    assert!(f.host.review_window("main").is_err());
    f.host.reopen_client("main");
    assert!(open(queued).is_err());
    let queued = window();
    f.host.project_closed(&f.project, "main");
    assert!(open(queued).is_err());

    let generation = || {
        f.host.list(None).ui.into_iter().find(|c| c.plugin_id == "change-review" && c.key == "changes").unwrap().decl["reviewGeneration"].as_str().unwrap().to_owned()
    };
    let before = generation();
    let ReviewReply::Mounted(old) = open(window()).unwrap() else { panic!("missing mount") };
    assert_eq!(generation(), before);
    f.host.reload("change-review").unwrap();
    assert_ne!(generation(), before);
    assert!(
        f.host.review("change-review", "changes", old, ReviewRequest::Render, window(), f.project.clone()).is_err()
    );
    assert!(matches!(open(window()).unwrap(), ReviewReply::Mounted(_)));
}

#[test]
fn grouped_views_fixture_renders_and_scopes_context_and_reveal() {
    let f = fixture(Limits::default());
    let info = f.install(&sample("grouped-views"));
    assert_eq!(info.status, PluginStatus::Inactive, "views stay lazy");
    assert!(info.error.is_none(), "{:?}", info.error);
    let views = f.host.ui_items("views");
    assert_eq!(views.len(), 3);
    assert_eq!(views[0].decl["group"], "demo");
    assert_eq!(views[1].decl["when"], "workspaceContains:grouped-views.txt");
    f.take_events();
    f.run("grouped-views", "show", None).unwrap();
    assert!(f.take_events().iter().any(|(client, event)| matches!(
        event,
        PluginEvent::ContextChanged { plugin_id, key, value }
            if client.as_deref() == Some("main") && plugin_id == "grouped-views"
                && key == "ready" && value.as_deref() == Some("true")
    )));
    assert!(f.host.context_keys(Some("other")).is_empty());
    for view in ["overview", "files", "legacy"] {
        let rendered = f.host.render_view("grouped-views", view, None, f.inv()).unwrap();
        assert!(matches!(rendered.body, ide_plugin::ViewBody::Message(_)));
        f.run("grouped-views", "reveal", Some(view)).unwrap();
        assert!(f.take_events().iter().any(|(client, event)| matches!(
            event,
            PluginEvent::RevealView { plugin_id, view: target, anchor: None }
                if client.as_deref() == Some("main") && plugin_id == "grouped-views" && target == view
        )));
    }
    assert!(f.run("grouped-views", "reveal", Some("plugin.hello.greetings")).is_err());
    f.host.set_enabled("grouped-views", false).unwrap();
    assert!(f.host.ui_items("views").is_empty());
    assert!(f.host.context_keys(Some("main")).is_empty());
}

#[test]
fn view_conditions_and_group_ids_are_validated() {
    for (field, message) in [
        ("group = \"\"", "invalid view group"),
        ("group = \"../other\"", "invalid view group"),
        ("when = \"ready && (\"", "when"),
    ] {
        let f = fixture(Limits::default());
        let tmp = tempfile::tempdir().unwrap();
        let pkg = hello_variant(tmp.path(), |m| {
            m.replace("engines.openidea = \"^1.0\"", "engines.openidea = \"^1.3\"")
                .replace("location = \"right\"", &format!("location = \"right\"\n{field}"))
        });
        let err = f.host.install_from_dir(&pkg, &Consent::all()).unwrap_err();
        assert!(err.message.contains(message), "{field}: {err:?}");
    }
}

/// The sample plugin makes a tool window with a tree view.
/// Its menus, shortcut and status bar item are declarations, listed before
/// any code runs; the tree is rendered by the code, which loads on first show.
#[test]
fn sample_plugin_tool_window_with_a_tree() {
    let f = fixture(Limits::default());
    let info = f.install(&sample("hello"));
    assert_eq!(info.status, PluginStatus::Inactive, "{:?}", info.error);
    for point in ["menus", "keymaps", "statusBar", "views"] {
        assert_eq!(f.host.ui_items(point).len(), 1, "{point}");
    }
    let view = f.host.ui_items("views").remove(0);
    assert_eq!((view.key.as_str(), view.decl["location"].as_str()), ("greetings", Some("right")));
    assert_eq!(f.status("hello"), PluginStatus::Inactive, "declarations need no code");

    let tree = |f: &Fixture| match f.host.render_view("hello", "greetings", None, f.inv()).unwrap().body {
        ide_plugin::ViewBody::Tree(items) => items,
        other => panic!("{other:?}"),
    };
    assert_eq!(tree(&f).iter().map(|i| i.label.as_str()).collect::<Vec<_>>(), ["English", "Deutsch", "日本語"]);
    assert_eq!(f.status("hello"), PluginStatus::Active, "activated on show (on-view)");
    f.take_events();
    f.host.view_event("hello", "greetings", ide_plugin::ViewEvent::Expand { key: "English".into() }, f.inv()).unwrap();
    let refreshed = f.take_events().into_iter().any(|(_, e)| {
        matches!(e, PluginEvent::ViewChanged { ref plugin_id, ref view } if plugin_id == "hello" && view == "greetings")
    });
    assert!(refreshed, "the plugin asked for a refresh");
    let items = tree(&f);
    assert_eq!(items.len(), 6);
    assert_eq!(items[1].parent.as_deref(), Some("English"));
    f.host
        .view_event("hello", "greetings", ide_plugin::ViewEvent::Activate { key: "English/Hi".into() }, f.inv())
        .unwrap();
    assert!(f.take_events().iter().any(|(_, e)| matches!(e, PluginEvent::Notification { title, .. } if title == "Hi")));

    // Disabling withdraws every declaration.
    f.host.set_enabled("hello", false).unwrap();
    for point in ["menus", "keymaps", "statusBar", "views"] {
        assert!(f.host.ui_items(point).is_empty(), "{point}");
    }
}

/// The tables fixture sorts its own rows: a `table` body sent through `other`
/// opts the headers in, and a header click leaves as an `other` view-event
/// (kind `sort`) the plugin decodes and answers with the rows in the asked
/// order (plugins/README.md §10: released types stay, `other` carries new
/// cases).
#[test]
fn sortable_plugin_table_round_trips_sort_events() {
    let f = fixture(Limits::default());
    let info = f.install(&sample("tables"));
    assert_eq!(info.status, PluginStatus::Inactive, "{:?}", info.error);

    let table = |f: &Fixture| match f.host.render_view("tables", "tables", None, f.inv()).unwrap().body {
        ide_plugin::ViewBody::Table(t) => t,
        other => panic!("{other:?}"),
    };
    // No sort yet: headers are clickable, rows in the plugin's own order.
    let t = table(&f);
    assert_eq!((t.columns.clone(), t.total_rows), (vec!["ext".to_owned(), "files".into()], 4));
    assert_eq!((t.sortable, t.sort), (true, None), "a `table` through `other` opts the headers in");
    assert_eq!(t.rows.iter().map(|r| r[0].clone()).collect::<Vec<_>>(), ["rs", "md", "java", "toml"]);

    f.take_events();
    let sort = |f: &Fixture, descending| {
        f.host.view_event("tables", "tables", ide_plugin::ViewEvent::Sort { column: 1, descending }, f.inv()).unwrap();
        assert!(f.take_events().into_iter().any(
            |(_, e)| matches!(e, PluginEvent::ViewChanged { ref plugin_id, ref view } if plugin_id == "tables" && view == "tables")
        ));
        table(f)
    };

    // The plugin reports the sort it ordered by, with the rows to match.
    let t = sort(&f, false);
    assert_eq!(t.sort, Some(ide_plugin::TableSort { column: 1, descending: false }));
    assert_eq!(t.rows.iter().map(|r| r[1].clone()).collect::<Vec<_>>(), ["3", "9", "12", "20"]);
    let t = sort(&f, true);
    assert_eq!(t.sort, Some(ide_plugin::TableSort { column: 1, descending: true }));
    assert_eq!(t.rows.iter().map(|r| r[1].clone()).collect::<Vec<_>>(), ["20", "12", "9", "3"]);
}

#[test]
fn settings_actions_choose_their_layer_without_losing_the_project() {
    let f = fixture(Limits::default());
    f.install(&sample("settings-pages"));
    for (global, name) in [(false, "Project"), (true, "Global")] {
        let values = serde_json::json!({ "profiles": [{ "name": name, "provider": "local", "baseUrl": "http://localhost", "model": "test", "enabled": true, "temperature": 0.7, "limit": 100 }] });
        let layer = if global { &f.workspace.global_settings } else { &f.workspace.settings };
        layer.lock().insert("settings-pages".into(), values.as_object().unwrap().clone());
    }
    for (global_settings, name) in [(false, "Project"), (true, "Global"), (false, "Project")] {
        let inv = Invocation { global_settings, ..f.inv() };
        let result = f.host.run_command("settings-pages", "test", None, inv).unwrap().unwrap();
        let result: serde_json::Value = serde_json::from_str(&result).unwrap();
        assert_eq!(result["profiles"][0]["name"], name);
        assert_eq!(result["hasProject"], true);
    }
}

/// API 1.21: radio, segmented, slider, colour and checkbox-list settings, `enumOptions` with
/// icons and `when` conditions reach the page; the option icons are served sanitised.
#[test]
fn settings_controls_project_with_their_option_icons() {
    let f = fixture(Limits::default());
    let info = f.install(&sample("settings-controls"));
    assert!(info.error.is_none(), "{:?}", info.error);
    let settings = f.host.ui_items("settings").into_iter().find(|s| s.plugin_id == "settings-controls").unwrap();
    let props = settings.decl["properties"].as_array().unwrap();
    let presentations: Vec<_> = props.iter().map(|p| p["presentation"].as_str().unwrap_or("")).collect();
    assert_eq!(presentations, ["segmented", "slider", "radio", "color", "checkbox-list", "slider", ""]);
    assert_eq!(props[0]["enumOptions"][0]["label"], "Compact");
    assert_eq!(props[3]["when"], serde_json::json!({"key": "folders", "in": ["specific", "classic"]}));
    assert!(settings.decl["iconRevision"].is_string());
    let icons: Vec<_> =
        f.host.assets("settings-controls", "settingIcon/").unwrap().into_iter().map(|(id, _)| id).collect();
    assert_eq!(icons.len(), 4, "{icons:?}");
    assert!(icons.contains(&"settingIcon/density/0/dark".to_owned()));
}

/// API 1.19: a plugin opens Settings at its own node, one of its declared pages or its
/// permissions, in the invoking window; it can't name a page it doesn't declare. Its
/// `[capabilities.reasons]` come with the permissions, translated.
#[test]
fn plugins_open_their_own_settings_and_explain_their_permissions() {
    let f = fixture(Limits::default());
    let info = f.install(&sample("settings-pages"));
    let net = info.capabilities.iter().find(|c| c.id == "net:api.example.com").unwrap();
    assert_eq!(net.reason.as_deref(), Some("Tests a model profile against the provider's API."));
    assert_eq!(net.reason_locales.get("zh-CN").map(String::as_str), Some("用服务商的 API 测试模型配置。"));
    assert!(net.description.contains("api.example.com"), "the host's description stays: {}", net.description);

    let opened = |f: &Fixture| {
        f.take_events().into_iter().find_map(|(client, e)| match e {
            PluginEvent::OpenSettings { plugin_id, page, permissions } => Some((client, plugin_id, page, permissions)),
            _ => None,
        })
    };
    f.take_events();
    let main = Some("main".to_owned());
    let id = "settings-pages".to_owned();
    f.run("settings-pages", "open-settings", None).unwrap();
    assert_eq!(opened(&f), Some((main.clone(), id.clone(), None, false)));
    f.run("settings-pages", "open-settings", Some("llm")).unwrap();
    assert_eq!(opened(&f), Some((main.clone(), id.clone(), Some("llm".into()), false)));
    f.run("settings-pages", "open-permissions", None).unwrap();
    assert_eq!(opened(&f), Some((main, id, None, true)));

    let err = f.run("settings-pages", "open-settings", Some("Plugins")).unwrap_err();
    assert!(err.contains("declares no settings page"), "{err}");
    assert_eq!(opened(&f), None);
    // Without a window there is nowhere to open it.
    let no_window = Invocation { client: None, ..f.inv() };
    assert!(f.host.run_command("settings-pages", "open-permissions", None, no_window).is_err());
    assert_eq!(opened(&f), None);
}

/// A tree filled from a pinned program's output, and a terminal for the
/// activated entry in the invoking window, titled and sized by the plugin's
/// settings (the `jobs` fixture).
#[cfg(unix)]
#[test]
fn pinned_programs_fill_views_and_open_terminals() {
    use std::os::unix::fs::PermissionsExt;
    let f = fixture(Limits::default());
    let bin = f.plugins_dir.parent().unwrap().join("bin");
    std::fs::create_dir_all(&bin).unwrap();
    std::fs::write(bin.join("jobs"), "#!/bin/sh\n[ \"$1\" = list ] && printf 'build\\ndeploy\\n'\n").unwrap();
    std::fs::set_permissions(bin.join("jobs"), std::fs::Permissions::from_mode(0o755)).unwrap();
    let path = bin.clone();
    f.host.set_program_path(Arc::new(move || Some(path.clone().into_os_string())));
    let info = f.install(&sample("jobs"));
    assert_eq!(info.status, PluginStatus::Inactive, "{:?}", info.error);

    let view = f.host.render_view("jobs", "jobs", None, f.inv()).unwrap();
    let ide_plugin::ViewBody::Tree(items) = &view.body else { panic!("{view:?}") };
    assert_eq!(items.iter().map(|i| i.key.as_str()).collect::<Vec<_>>(), ["build", "deploy"]);

    let open = |key: &str| {
        f.take_events();
        f.host.view_event("jobs", "jobs", ide_plugin::ViewEvent::Activate { key: key.into() }, f.inv()).unwrap();
        f.take_events().into_iter().find_map(|(client, e)| match e {
            PluginEvent::OpenTerminal { title, program, args, .. } => Some((client, title, program, args)),
            _ => None,
        })
    };
    let (client, title, program, args) = open("deploy").expect("a terminal");
    assert_eq!((client.as_deref(), title.as_str()), (Some("main"), "follow: deploy"));
    assert_eq!(program.0, bin.join("jobs").canonicalize().unwrap());
    assert_eq!(args, ["follow", "deploy", "--lines=20"]);

    // The plugin's settings, string and number.
    let values = serde_json::json!({ "title": "tail ", "lines": 5 }).as_object().unwrap().clone();
    f.workspace.settings.lock().insert("jobs".into(), values);
    let (_, title, _, args) = open("build").expect("a terminal");
    assert_eq!(title, "tail build");
    assert_eq!(args, ["follow", "build", "--lines=5"]);
}

#[test]
fn views_open_project_files_at_a_line() {
    let f = fixture(Limits::default());
    let info = f.install(&sample("jobs"));
    assert_eq!(info.status, PluginStatus::Inactive, "{:?}", info.error);
    std::fs::write(f.project.join("jobs.log"), "build\ndeploy\nfailed\n").unwrap();
    let press = |button: &str| {
        f.take_events();
        let result = f.host.view_event("jobs", "jobs", ide_plugin::ViewEvent::Button { id: button.into() }, f.inv());
        let opened = f.take_events().into_iter().find_map(|(client, e)| match e {
            PluginEvent::OpenLocation { path, line, column, .. } => Some((client, path.0, line, column)),
            _ => None,
        });
        (result, opened)
    };

    let (result, opened) = press("log");
    assert!(result.is_ok(), "{result:?}");
    let (client, path, line, column) = opened.expect("a location");
    assert_eq!((client.as_deref(), line, column), (Some("main"), 2, 4));
    assert_eq!(path.canonicalize().unwrap(), f.project.join("jobs.log").canonicalize().unwrap());

    let (result, opened) = press("outside");
    assert!(result.is_err(), "a path outside the project is refused");
    assert!(opened.is_none());

    f.host.set_capability("jobs", "project.read", false).unwrap();
    let (result, opened) = press("log");
    assert!(result.unwrap_err().message.contains("project.read"), "needs project.read");
    assert!(opened.is_none());
}

#[test]
fn views_open_locations_use_invoking_root_and_reject_symlink_escapes() {
    let f = fixture(Limits::default());
    f.install(&sample("jobs"));
    let other = f._tmp.path().join("project-b");
    std::fs::create_dir_all(&other).unwrap();
    let other = ide_core::canonicalize(other).unwrap();
    for root in [&f.project, &other] {
        std::fs::write(root.join("jobs.log"), "build\ndeploy\nfailed\n").unwrap();
    }
    let press = |client: &str, root: Option<&Path>| {
        f.take_events();
        let inv = Invocation {
            client: Some(client.into()),
            workspace_root: root.map(Path::to_path_buf),
            ..Default::default()
        };
        let result = f.host.view_event("jobs", "jobs", ide_plugin::ViewEvent::Button { id: "log".into() }, inv);
        let opened = f
            .take_events()
            .into_iter()
            .filter_map(|(client, event)| match event {
                PluginEvent::OpenLocation { plugin_id, path, line, column } => {
                    Some((client, plugin_id, path.0, line, column))
                }
                _ => None,
            })
            .collect::<Vec<_>>();
        (result, opened)
    };

    for (client, root) in [("window-a", &f.project), ("window-b", &other), ("window-a", &f.project)] {
        let (result, opened) = press(client, Some(root));
        result.unwrap();
        assert_eq!(opened, vec![(Some(client.into()), "jobs".into(), root.join("jobs.log"), 2, 4)]);
    }

    let link = f.project.join("jobs.log");
    std::fs::remove_file(&link).unwrap();
    let (result, opened) = press("window-a", Some(&f.project));
    let error = result.unwrap_err();
    assert_eq!(error.kind, ErrorKind::InvalidInput);
    assert!(error.message.contains("no such file"), "{error:?}");
    assert!(opened.is_empty());

    let (result, opened) = press("window-a", None);
    let error = result.unwrap_err();
    assert_eq!(error.kind, ErrorKind::InvalidInput);
    assert!(error.message.contains("no project is open"), "{error:?}");
    assert!(opened.is_empty());

    #[cfg(unix)]
    {
        use std::os::unix::fs::symlink;
        symlink(other.join("jobs.log"), &link).unwrap();
        let (result, opened) = press("window-a", Some(&f.project));
        let error = result.unwrap_err();
        assert_eq!(error.kind, ErrorKind::InvalidInput);
        assert!(error.message.contains("outside the project root"), "{error:?}");
        assert!(opened.is_empty());

        std::fs::remove_file(&link).unwrap();
        let target = f.project.join("构建 日志 [ ] # %.log");
        std::fs::write(&target, "build\ndeploy\nfailed\n").unwrap();
        symlink(target.file_name().unwrap(), &link).unwrap();
        let (result, opened) = press("window-a", Some(&f.project));
        result.unwrap();
        assert_eq!(opened, vec![(Some("window-a".into()), "jobs".into(), target, 2, 4)]);
    }
}

#[test]
fn commands_see_the_paths_they_were_run_on() {
    let f = fixture(Limits::default());
    f.install(&sample("jobs"));
    let (a, b) = (f.project.join("src/a.txt"), f.project.join("src/b.txt"));
    let inv = Invocation { selected_paths: vec![a.clone(), b.clone()], ..f.inv() };
    let out = f.host.run_command("jobs", "selection", Some(&to_ipc(&a)), inv).unwrap();
    assert_eq!(out.as_deref(), Some(format!("{}\n{}", to_ipc(&a), to_ipc(&b)).as_str()));
    assert_eq!(f.run("jobs", "selection", None).unwrap().as_deref(), Some(""));
}

#[test]
fn plugin_reads_the_repository_owning_the_path() {
    let f = fixture(Limits::default());
    f.install(&sample("jobs"));
    let lookup = |path: Option<&str>| f.run("jobs", "repository-at", path);
    for name in ["alpha", "beta", "alpha/nested"] {
        let dir = f.project.join(name);
        std::fs::create_dir_all(&dir).unwrap();
        git(&dir, &["init", "-b", "work"]);
        git(&dir, &["remote", "add", "origin", &format!("https://user:pass@example.org/{name}.git")]);
        std::fs::write(dir.join("file.txt"), name).unwrap();
    }
    assert_eq!(lookup(None).unwrap().unwrap().lines().count(), 3);
    for (path, repo, relative) in [
        ("alpha/file.txt", "alpha", "file.txt"),
        ("beta/file.txt", "beta", "file.txt"),
        ("alpha/nested/file.txt", "alpha/nested", "file.txt"),
        ("alpha/nested", "alpha/nested", ""),
    ] {
        let root = to_ipc(&f.project.join(repo));
        let expected = format!("{root}|{relative}|work|[(\"origin\", \"https://example.org/{repo}.git\")]");
        assert_eq!(lookup(Some(path)).unwrap().as_deref(), Some(expected.as_str()));
    }
    assert_eq!(lookup(Some(".")).unwrap(), None);
    assert!(lookup(Some("..")).unwrap_err().contains("outside"));
    f.host.set_capability("jobs", "vcs.read", false).unwrap();
    assert!(lookup(None).unwrap_err().contains("vcs.read"));
    assert!(lookup(Some("alpha/file.txt")).unwrap_err().contains("vcs.read"));
}

#[test]
fn vcs_remotes_clipboard_and_open_url() {
    let f = fixture(Limits::default());
    let info = f.install(&sample("jobs"));
    assert_eq!(info.status, PluginStatus::Inactive, "{:?}", info.error);

    // Not a git repository yet: `vcs-remotes` returns an empty list.
    assert_eq!(f.run("jobs", "remotes", None).unwrap().as_deref(), Some(""));

    git(&f.project, &["init", "-b", "main"]);
    git(&f.project, &["remote", "add", "origin", "git@github.com:l0ng-ai/openidea.git"]);
    git(&f.project, &["remote", "add", "upstream", "https://github.com/org/openidea"]);
    assert_eq!(
        f.run("jobs", "remotes", None).unwrap().as_deref(),
        Some("origin=git@github.com:l0ng-ai/openidea.git\nupstream=https://github.com/org/openidea")
    );

    f.host.set_capability("jobs", "vcs.read", false).unwrap();
    assert!(f.run("jobs", "remotes", None).unwrap_err().contains("vcs.read"), "needs vcs.read");

    // `ui.copy-to-clipboard` requires `clipboard` and addresses the calling window.
    f.take_events();
    f.run("jobs", "copy", Some("https://github.com/l0ng-ai/openidea")).unwrap();
    let copied = f.take_events().into_iter().find_map(|(client, e)| match e {
        PluginEvent::CopyToClipboard { plugin_id, text } => Some((client, plugin_id, text)),
        _ => None,
    });
    assert_eq!(copied, Some((Some("main".into()), "jobs".into(), "https://github.com/l0ng-ai/openidea".into())));

    f.host.set_capability("jobs", "clipboard", false).unwrap();
    f.take_events();
    assert!(f.run("jobs", "copy", Some("secret")).unwrap_err().contains("clipboard"), "needs clipboard");
    assert!(f.take_events().iter().all(|(_, e)| !matches!(e, PluginEvent::CopyToClipboard { .. })));

    // `ui.open-url` accepts http(s) URLs and rejects other schemes.
    f.take_events();
    f.run("jobs", "open-url", Some("https://github.com/l0ng-ai/openidea/blob/main/README.md#L1")).unwrap();
    let opened = f.take_events().into_iter().find_map(|(client, e)| match e {
        PluginEvent::OpenUrl { plugin_id, url } => Some((client, plugin_id, url)),
        _ => None,
    });
    assert_eq!(
        opened,
        Some(
            (Some("main".into()), "jobs".into(), "https://github.com/l0ng-ai/openidea/blob/main/README.md#L1".into(),)
        )
    );

    for bad in ["javascript:alert(1)", "file:///etc/passwd", ""] {
        f.take_events();
        let err = f.run("jobs", "open-url", Some(bad)).unwrap_err();
        assert!(err.contains("http:// or https://"), "{bad:?}: {err}");
        assert!(f.take_events().iter().all(|(_, e)| !matches!(e, PluginEvent::OpenUrl { .. })));
    }
}

/// Runs `cmd` of the jobs plugin; once it asks the user, answers after `delay`
/// (`None`: dismisses). Returns the command's result and what it asked.
fn run_and_answer(
    f: &Fixture,
    cmd: &str,
    arg: Option<&str>,
    answer: Option<&[&str]>,
    delay: Duration,
) -> (Result<Option<String>, String>, ide_plugin::Prompt) {
    run_and_answer_for(f, "jobs", cmd, arg, answer, delay)
}

fn run_and_answer_for(
    f: &Fixture,
    plugin: &str,
    cmd: &str,
    arg: Option<&str>,
    answer: Option<&[&str]>,
    delay: Duration,
) -> (Result<Option<String>, String>, ide_plugin::Prompt) {
    std::thread::scope(|scope| {
        let running = scope.spawn(|| f.run(plugin, cmd, arg));
        let deadline = Instant::now() + Duration::from_secs(10);
        let (client, prompt_id, prompt) = loop {
            let asked = f.take_events().into_iter().find_map(|(client, e)| match e {
                PluginEvent::PromptRequested { prompt_id, prompt, .. } => Some((client, prompt_id, prompt)),
                _ => None,
            });
            if let Some(asked) = asked {
                break asked;
            }
            assert!(Instant::now() < deadline && !running.is_finished(), "the command never asked");
            std::thread::sleep(Duration::from_millis(10));
        };
        assert_eq!(client.as_deref(), Some("main"), "asks in the window that ran the command");
        std::thread::sleep(delay);
        let answer = answer.map(|a| a.iter().map(|s| (*s).to_owned()).collect());
        assert!(f.host.answer_prompt(&prompt_id, answer));
        assert!(!f.host.answer_prompt(&prompt_id, None), "an answer counts once");
        (running.join().unwrap(), prompt)
    })
}

#[test]
fn pick_at_fixture_anchors_the_prompt_and_returns_the_chosen_key() {
    use ide_plugin::{PickAnchor, PickItem, Prompt};
    let f = fixture(Limits { timeout: Duration::from_millis(500), ..Limits::default() });
    let info = f.install(&sample("pick-at"));
    assert_eq!(info.status, PluginStatus::Inactive, "{:?}", info.error);

    let (result, prompt) = std::thread::scope(|scope| {
        let running = scope.spawn(|| f.run("test.pick-at", "pick-at", Some("C:/work/a.txt")));
        let deadline = Instant::now() + Duration::from_secs(10);
        let (client, prompt_id, prompt) = loop {
            let asked = f.take_events().into_iter().find_map(|(client, e)| match e {
                PluginEvent::PromptRequested { prompt_id, prompt, .. } => Some((client, prompt_id, prompt)),
                _ => None,
            });
            if let Some(asked) = asked {
                break asked;
            }
            assert!(Instant::now() < deadline && !running.is_finished(), "the command never asked");
            std::thread::sleep(Duration::from_millis(10));
        };
        assert_eq!(client.as_deref(), Some("main"));
        assert!(f.host.answer_prompt(&prompt_id, Some(vec!["b".into()])));
        (running.join().unwrap(), prompt)
    });

    assert_eq!(
        prompt,
        Prompt::QuickPick {
            title: "Choose".into(),
            items: vec![
                PickItem { key: "a".into(), label: "Alpha".into(), description: Some("first".into()) },
                PickItem { key: "b".into(), label: "Beta".into(), description: None },
            ],
            multiple: false,
            anchor: Some(PickAnchor { path: "C:/work/a.txt".into(), line: 2 }),
        }
    );
    assert_eq!(result.unwrap().as_deref(), Some("C:/work/a.txt:b"));
}

#[test]
fn reveal_at_fixture_anchors_popup_dialogs_and_rejects_other_views() {
    use ide_plugin::RevealAnchor;
    let f = fixture(Limits::default());
    let info = f.install(&sample("reveal-at"));
    assert_eq!(info.status, PluginStatus::Inactive, "{:?}", info.error);

    f.take_events();
    let res = f.run("test.reveal-at", "reveal-at", Some("card|/work/a.rs")).unwrap();
    assert_eq!(res.as_deref(), Some("card:/work/a.rs"));
    let expected = RevealAnchor {
        path: "/work/a.rs".into(),
        range: ide_core::Range { start: ide_core::Pos { line: 3, col: 4 }, end: ide_core::Pos { line: 3, col: 12 } },
    };
    assert!(f.take_events().iter().any(|(client, event)| matches!(
        event,
        PluginEvent::RevealView { plugin_id, view, anchor }
            if client.as_deref() == Some("main")
                && plugin_id == "test.reveal-at"
                && view == "card"
                && anchor.as_ref() == Some(&expected)
    )));

    // Only `popup = true` dialogs can use `reveal-at`.
    let err = f.run("test.reveal-at", "reveal-at", Some("modal|/work/a.rs")).unwrap_err();
    assert!(err.contains("popup = true"), "{err}");
    let err = f.run("test.reveal-at", "reveal-at", Some("panel|/work/a.rs")).unwrap_err();
    assert!(err.contains("popup = true"), "{err}");
    let err = f.run("test.reveal-at", "reveal-at", Some("missing|/work/a.rs")).unwrap_err();
    assert!(err.contains("declares no dialog"), "{err}");
    let err = f.run("test.reveal-at", "reveal-at", Some("card|relative.rs")).unwrap_err();
    assert!(err.contains("absolute"), "{err}");

    // Requires an invoking window (not a background call).
    let no_window = Invocation { client: None, ..f.inv() };
    let err =
        f.host.run_command("test.reveal-at", "reveal-at", Some("card|/work/a.rs"), no_window).unwrap_err().message;
    assert!(err.contains("window"), "{err}");
}

#[test]
fn search_picker_uses_one_component_call_and_only_its_own_window() {
    let f = fixture(Limits::default());
    f.install(&sample("pick-at"));
    let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
    for dismiss in [false, true] {
        std::thread::scope(|scope| {
            let running = scope.spawn(|| f.run("test.pick-at", "pick-search", None));
            let (id, prompt) = prompt_in_window(&f, "main");
            assert!(matches!(prompt, Prompt::SearchPick { items, multiple: true, .. } if items[0].key == "a"));
            let send = |window: &str, action| rt.block_on(f.host.picker_action(window, &id, action));
            let finish = || PickerAction::Finish { keys: None };
            assert!(send("other", finish()).is_err());
            assert!(send("main", PickerAction::Finish { keys: Some(vec!["unknown".into()]) }).is_err());
            assert!(!f.host.answer_prompt(&id, None));
            let search = |request, text: &str, cursor| PickerAction::Search { request, text: text.into(), cursor };
            if !dismiss {
                send("main", PickerAction::Cancel { request: 1 }).unwrap();
                assert!(send("main", search(1, "stale", None)).is_err());
                let failure = send("main", search(2, "fail", None)).unwrap_err();
                assert!(failure.message.contains("Try again"));
                let retry = send("main", search(3, "fail", None)).unwrap().unwrap();
                assert_eq!(retry.items[0].label, "fail");
                let page = send("main", search(4, "beta", None)).unwrap().unwrap();
                assert_eq!(page.items[0].key, "beta");
                assert_eq!(page.next.as_deref(), Some("beta-2"));
                let page = send("main", search(5, "beta", page.next)).unwrap().unwrap();
                assert_eq!(page.items[0].key, "beta-2");
                assert!(page.next.is_none());
            }
            let keys = (!dismiss).then(|| vec!["a".into(), "beta-2".into()]);
            send("main", PickerAction::Finish { keys }).unwrap();
            assert_eq!(running.join().unwrap().unwrap().as_deref(), Some(if dismiss { "none" } else { "a,beta-2" }));
            assert!(send("main", finish()).is_err());
        });
    }
}

#[test]
fn search_picker_releases_the_actor_when_its_window_closes() {
    let f = fixture(Limits::default());
    f.install(&sample("pick-at"));
    std::thread::scope(|scope| {
        let running = scope.spawn(|| f.run("test.pick-at", "pick-search", None));
        let _ = prompt_in_window(&f, "main");
        f.host.forget_client("main");
        f.host.reopen_client("main");
        assert!(running.join().unwrap().is_err());
    });
    std::thread::scope(|scope| {
        let running = scope.spawn(|| f.run("test.pick-at", "pick-at", None));
        let (id, _) = prompt_in_window(&f, "main");
        assert!(f.host.answer_prompt(&id, Some(vec!["a".into()])));
        assert!(running.join().unwrap().unwrap().unwrap().ends_with(":a"));
    });
}

#[test]
fn search_picker_requires_api_1_26() {
    let f = fixture(Limits::default());
    let copy = f._tmp.path().join("old-picker");
    copy_dir(&sample("pick-at"), &copy);
    let manifest = copy.join("plugin.toml");
    let text = std::fs::read_to_string(&manifest).unwrap().replace("^1.28", "^1.22");
    std::fs::write(manifest, text).unwrap();
    f.install(&copy);
    let error = f.run("test.pick-at", "pick-search", None).unwrap_err();
    assert!(error.contains("ui.pick-search") && error.contains("1.26"), "{error}");
}

#[test]
fn read_key_returns_the_pressed_key_and_excludes_the_wait_from_the_budget() {
    use ide_plugin::Prompt;
    let f = fixture(Limits { timeout: Duration::from_millis(500), ..Limits::default() });
    let info = f.install(&sample("pick-at"));
    assert_eq!(info.status, PluginStatus::Inactive, "{:?}", info.error);

    let ask = |answer: Option<&[&str]>, delay: Duration| {
        std::thread::scope(|scope| {
            let running = scope.spawn(|| f.run("test.pick-at", "read-key", None));
            let deadline = Instant::now() + Duration::from_secs(10);
            let (client, prompt_id, prompt) = loop {
                let asked = f.take_events().into_iter().find_map(|(client, e)| match e {
                    PluginEvent::PromptRequested { prompt_id, prompt, .. } => Some((client, prompt_id, prompt)),
                    _ => None,
                });
                if let Some(asked) = asked {
                    break asked;
                }
                assert!(Instant::now() < deadline && !running.is_finished(), "the command never asked");
                std::thread::sleep(Duration::from_millis(10));
            };
            assert_eq!(client.as_deref(), Some("main"));
            std::thread::sleep(delay);
            let answer = answer.map(|a| a.iter().map(|s| (*s).to_owned()).collect());
            assert!(f.host.answer_prompt(&prompt_id, answer));
            (running.join().unwrap(), prompt)
        })
    };

    let (result, prompt) = ask(Some(&["Escape"]), Duration::from_millis(1200));
    assert_eq!(prompt, Prompt::ReadKey);
    assert_eq!(result.unwrap().as_deref(), Some("Escape"), "the wait is not part of the 500 ms budget");

    let (result, prompt) = ask(None, Duration::ZERO);
    assert_eq!(prompt, Prompt::ReadKey);
    assert_eq!(result.unwrap().as_deref(), Some("none"), "dismissed when the editor loses focus");
}

#[test]
fn read_key_requires_events_input() {
    let f = fixture(Limits::default());
    let info = f.install(&sample("pick-at"));
    assert_eq!(info.status, PluginStatus::Inactive, "{:?}", info.error);
    f.host.set_capability("test.pick-at", "events.input", false).unwrap();
    f.take_events();
    let error = f.run("test.pick-at", "read-key", None).unwrap_err();
    assert!(error.contains("events.input"), "{error}");
    assert!(
        f.take_events().iter().all(|(_, e)| !matches!(e, PluginEvent::PromptRequested { .. })),
        "a denied call asks nothing"
    );
}

#[test]
fn read_key_requires_api_1_28() {
    let f = fixture(Limits::default());
    let copy = f._tmp.path().join("old-read-key");
    copy_dir(&sample("pick-at"), &copy);
    let manifest = copy.join("plugin.toml");
    let text = std::fs::read_to_string(&manifest).unwrap().replace("^1.28", "^1.27");
    std::fs::write(manifest, text).unwrap();
    f.install(&copy);
    let error = f.run("test.pick-at", "read-key", None).unwrap_err();
    assert!(error.contains("ui.read-key") && error.contains("1.28"), "{error}");
}

#[test]
fn commands_ask_the_user_and_reveal_their_views() {
    use ide_plugin::{PickItem, Prompt};
    let f = fixture(Limits { timeout: Duration::from_millis(500), ..Limits::default() });
    let info = f.install(&sample("jobs"));
    assert_eq!(info.status, PluginStatus::Inactive, "{:?}", info.error);
    let none = Duration::ZERO;

    let (result, prompt) = run_and_answer(&f, "pick", None, Some(&["b"]), none);
    assert_eq!(result.unwrap().as_deref(), Some("b"));
    let items = vec![
        PickItem { key: "a".into(), label: "Alpha".into(), description: Some("first".into()) },
        PickItem { key: "b".into(), label: "Beta".into(), description: None },
        PickItem { key: "c".into(), label: "Gamma".into(), description: None },
    ];
    assert_eq!(prompt, Prompt::QuickPick { title: "Pick".into(), items, multiple: false, anchor: None });

    let (result, prompt) = run_and_answer(&f, "pick-many", None, Some(&["a", "c"]), none);
    assert_eq!(result.unwrap().as_deref(), Some("a,c"));
    assert!(matches!(prompt, Prompt::QuickPick { multiple: true, .. }));
    assert_eq!(run_and_answer(&f, "pick", None, None, none).0.unwrap().as_deref(), Some("none"));

    let (result, prompt) = run_and_answer(&f, "input", Some("Main"), Some(&["Other"]), none);
    assert_eq!(result.unwrap().as_deref(), Some("Other"));
    assert_eq!(prompt, Prompt::Input { prompt: "Name".into(), value: Some("Main".into()), multiline: false });
    assert_eq!(run_and_answer(&f, "input", None, None, none).0.unwrap().as_deref(), Some("none"));

    let (result, prompt) = run_and_answer(&f, "input-multiline", Some("one\ntwo"), Some(&["a\nb"]), none);
    assert_eq!(result.unwrap().as_deref(), Some("a\nb"));
    assert_eq!(prompt, Prompt::Input { prompt: "Name".into(), value: Some("one\ntwo".into()), multiline: true });
    assert_eq!(run_and_answer(&f, "input-multiline", None, None, none).0.unwrap().as_deref(), Some("none"));

    let (result, prompt) = run_and_answer(&f, "confirm", None, Some(&[]), none);
    assert_eq!(result.unwrap().as_deref(), Some("true"));
    assert_eq!(prompt, Prompt::Confirm { title: "Delete".into(), message: "Really?".into() });
    assert_eq!(run_and_answer(&f, "confirm", None, None, none).0.unwrap().as_deref(), Some("false"));

    // The wait is not part of the call's 500 ms budget.
    let (result, _) = run_and_answer(&f, "confirm", None, Some(&[]), Duration::from_millis(1200));
    assert_eq!(result.unwrap().as_deref(), Some("true"));

    // Keys come back as given: one that doesn't fit is refused, not cut.
    f.take_events();
    let err = f.run("jobs", "pick", Some("long-key")).unwrap_err();
    assert!(err.contains("item key is longer"), "{err}");
    assert!(f.take_events().iter().all(|(_, e)| !matches!(e, PluginEvent::PromptRequested { .. })));

    // Without a window there is nothing to attach the dialog to.
    f.take_events();
    let no_window = Invocation { client: None, ..f.inv() };
    for cmd in ["pick", "input", "input-multiline", "confirm"] {
        let err = f.host.run_command("jobs", cmd, None, no_window.clone()).unwrap_err().message;
        assert!(err.contains("from a command the user invoked"), "{cmd}: {err}");
    }
    assert!(f.take_events().iter().all(|(_, e)| !matches!(e, PluginEvent::PromptRequested { .. })));

    // `views.reveal` only knows the plugin's own declared views.
    f.take_events();
    f.run("jobs", "reveal", Some("jobs")).unwrap();
    let revealed = f.take_events().into_iter().find_map(|(client, e)| match e {
        PluginEvent::RevealView { plugin_id, view, anchor: None } => Some((client, plugin_id, view)),
        _ => None,
    });
    assert_eq!(revealed, Some((Some("main".into()), "jobs".into(), "jobs".into())));
    for view in ["greetings", ""] {
        let err = f.run("jobs", "reveal", Some(view)).unwrap_err();
        assert!(err.contains("declares no view"), "{view:?}: {err}");
    }
    assert!(f.run("jobs", "reveal", Some("jobs")).is_ok(), "the instance survives");
}

#[test]
fn disabling_a_plugin_that_waits_for_an_answer_does_not_hang() {
    let f = fixture(Limits::default());
    let info = f.install(&sample("jobs"));
    assert_eq!(info.status, PluginStatus::Inactive, "{:?}", info.error);
    std::thread::scope(|scope| {
        let running = scope.spawn(|| f.run("jobs", "confirm", None));
        let deadline = Instant::now() + Duration::from_secs(10);
        while !f.take_events().iter().any(|(_, e)| matches!(e, PluginEvent::PromptRequested { .. })) {
            assert!(Instant::now() < deadline && !running.is_finished(), "the command never asked");
            std::thread::sleep(Duration::from_millis(10));
        }
        let started = Instant::now();
        f.host.set_enabled("jobs", false).unwrap();
        assert!(started.elapsed() < Duration::from_secs(5), "disabling waited for the user");
        assert!(running.join().unwrap().is_err(), "the waiting command ends with an error");
    });
    f.host.set_enabled("jobs", true).unwrap();
    let (result, _) = run_and_answer(&f, "confirm", None, Some(&[]), Duration::ZERO);
    assert_eq!(result.unwrap().as_deref(), Some("true"), "prompts work again after the restart");
}

#[test]
fn message_commands_preserve_levels_and_distinguish_dismissal_from_host_cancellation() {
    use ide_plugin::{NotificationLevel, Prompt};
    for (kind, level, how) in [
        ("message-info", NotificationLevel::Info, "ok"),
        ("message-warning", NotificationLevel::Warning, "dismiss"),
        ("message-error", NotificationLevel::Error, "ok"),
        ("message-info", NotificationLevel::Info, "cancel"),
        ("message-error", NotificationLevel::Error, "request-cancel"),
        ("message-warning", NotificationLevel::Warning, "disable"),
        ("message-error", NotificationLevel::Error, "close"),
        ("message-info", NotificationLevel::Info, "close-reopen"),
    ] {
        let f = fixture(Limits { timeout: Duration::from_millis(500), ..Limits::default() });
        f.install(&misbehave_pkg());
        let cancel = ide_core::CancellationToken::new();
        std::thread::scope(|scope| {
            let running = scope
                .spawn(|| f.host.run_command_with_cancel("misbehave", "message", Some(kind), f.inv(), Some(&cancel)));
            let (id, prompt) = prompt_in_window(&f, "main");
            if how == "ok" {
                std::thread::sleep(Duration::from_millis(650));
            }
            let started = Instant::now();
            match how {
                "ok" => assert!(f.host.answer_prompt(&id, Some(vec![]))),
                "dismiss" => assert!(f.host.answer_prompt(&id, None)),
                "cancel" => f.host.cancel("misbehave"),
                "request-cancel" => cancel.cancel(),
                "disable" => f.host.set_enabled("misbehave", false).unwrap(),
                "close" => f.host.forget_client("main"),
                "close-reopen" => {
                    f.host.forget_client("main");
                    f.host.reopen_client("main");
                }
                _ => unreachable!(),
            }
            let result = running.join().unwrap();
            assert!(started.elapsed() < Duration::from_secs(5), "{how}");
            assert_eq!(
                prompt,
                Prompt::Message { level, title: "Plugin message".into(), message: "Message body\nSecond line".into() }
            );
            if matches!(how, "ok" | "dismiss") {
                assert_eq!(result.unwrap().as_deref(), Some("message closed"));
            } else if how == "cancel" {
                let error = result.unwrap_err();
                // A hard interrupt can trap before the guest returns its cancellation error.
                assert!(
                    error.kind == ErrorKind::Cancelled
                        || (error.kind == ErrorKind::Internal && error.message.contains("was cancelled")),
                    "{error:?}"
                );
            } else {
                let error = result.unwrap_err();
                assert_eq!(error.kind, ErrorKind::Cancelled, "{how}: {error:?}");
            }
            if how == "request-cancel" {
                // The caller stops waiting before the prompt channel finishes closing.
                let deadline = Instant::now() + Duration::from_secs(5);
                while !f
                    .take_events()
                    .iter()
                    .any(|(_, event)| matches!(event, PluginEvent::PromptClosed { prompt_id } if prompt_id == &id))
                {
                    assert!(Instant::now() < deadline, "the cancelled prompt was not closed");
                    std::thread::sleep(Duration::from_millis(10));
                }
            }
            assert!(!f.host.answer_prompt(&id, Some(vec![])), "{how}: a late answer is ignored");
        });
        if how == "disable" {
            f.host.set_enabled("misbehave", true).unwrap();
        }
        f.host.reopen_client("main");
        assert_eq!(f.run("misbehave", "echo", Some("ready")).unwrap().as_deref(), Some("ready"));
        assert_eq!(f.host.info_of("misbehave").unwrap().stats.crashes, 0);
        f.take_events();
        let no_window = Invocation { client: None, ..f.inv() };
        let err = f.host.run_command("misbehave", "message", Some(kind), no_window).unwrap_err();
        assert_eq!(err.kind, ErrorKind::InvalidInput);
        assert!(f.take_events().iter().all(|(_, e)| !matches!(e, PluginEvent::PromptRequested { .. })));
    }
}

#[test]
fn views_can_use_an_svg_icon_from_the_package() {
    let f = fixture(Limits::default());
    let tmp = tempfile::tempdir().unwrap();
    let clean = r##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><rect width="16" height="16" fill="#08f"/></svg>"##;
    let package = |dir: &str, icon: &str, svg: &str| {
        let pkg = tmp.path().join(dir);
        for (path, text) in [("panel/index.html", "<p>panel</p>"), ("icons/panel.svg", svg)] {
            std::fs::create_dir_all(pkg.join(path).parent().unwrap()).unwrap();
            std::fs::write(pkg.join(path), text).unwrap();
        }
        std::fs::write(
            pkg.join("plugin.toml"),
            format!(
                r#"id = "panel-icon"
name = "Panel Icon"
version = "1.0.0"
engines.openidea = "^1.0"

[[contributes.views]]
id = "panel"
title = "Panel"
icon = "{icon}"
location = "bottom"
web = "panel/index.html"
"#
            ),
        )
        .unwrap();
        pkg
    };

    assert!(f.host.install_from_dir(&package("missing", "icons/missing.svg", clean), &Consent::all()).is_err());
    let scripted = clean.replace("<rect", "<script>alert(1)</script><rect");
    assert!(f.host.install_from_dir(&package("scripted", "icons/panel.svg", &scripted), &Consent::all()).is_err());

    let info = f.install(&package("clean", "icons/panel.svg", clean));
    assert!(info.error.is_none(), "{:?}", info.error);
    let view = f.host.ui_items("views").into_iter().find(|v| v.key == "panel").expect("the view");
    assert_eq!(view.decl["icon"].as_str(), Some("icons/panel.svg"));
    let assets = f.host.assets("panel-icon", "viewIcon/panel").unwrap();
    assert_eq!(assets.len(), 1);
    assert!(assets[0].1.contains("<rect"));
}

#[test]
fn a_package_ships_translations_in_locales() {
    let f = fixture(Limits::default());
    let tmp = tempfile::tempdir().unwrap();
    let package = |id: &str, catalogs: &[(&str, &str)]| {
        let pkg = tmp.path().join(id);
        std::fs::create_dir_all(pkg.join("locales")).unwrap();
        for (name, text) in catalogs {
            std::fs::write(pkg.join("locales").join(name), text).unwrap();
        }
        std::fs::write(
            pkg.join("plugin.toml"),
            format!(
                "id = \"{id}\"\nname = \"Words\"\nversion = \"1.0.0\"\nengines.openidea = \"^1.0\"\n\n\
                 [[contributes.commands]]\nid = \"count\"\ntitle = \"Count Words\"\n"
            ),
        )
        .unwrap();
        pkg
    };

    for bad in ["{", "[]", r#"{"Count Words": 1}"#] {
        let pkg = package("bad-catalog", &[("fr.json", bad)]);
        assert!(f.host.install_from_dir(&pkg, &Consent::all()).is_err(), "{bad}");
    }

    let pkg = package("words", &[("fr.json", r#"{"Count Words": "Compter les mots"}"#), ("zh-CN.json", "{}")]);
    let info = f.install(&pkg);
    assert!(info.error.is_none(), "{:?}", info.error);
    let item = f.host.ui_items("locales").into_iter().find(|i| i.plugin_id == "words").expect("the catalogs");
    assert_eq!(item.decl["tags"], serde_json::json!(["fr", "zh-CN"]));
    let assets = f.host.assets("words", "locale/fr").unwrap();
    assert_eq!(assets.len(), 1);
    assert!(assets[0].1.contains("Compter les mots"));

    let other = f.install(&package("other", &[]));
    assert!(other.error.is_none(), "{:?}", other.error);
    assert!(f.host.assets("other", "locale/").unwrap().is_empty());
}

/// A plugin with web views and no code: its pages and their files are
/// installed with it and served only from the declared directories, while
/// it is enabled and only for the installed version; file icons and
/// templates are projected too.
#[test]
fn web_views_serve_only_their_own_files() {
    let f = fixture(Limits::default());
    let tmp = tempfile::tempdir().unwrap();
    let pkg = tmp.path().join("web-demo");
    for (path, text) in [
        ("web/index.html", "<!doctype html><html><head></head><body>draw</body></html>"),
        ("web/assets/app.js", "console.log(1)"),
        ("panel/index.html", "<p>panel</p>"),
        (
            "icons/draw.svg",
            r##"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><rect width="16" height="16" fill="#08f"/></svg>"##,
        ),
        ("templates/new.draw", "{\"type\": \"drawing\"}\n"),
        ("secret.txt", "not served"),
    ] {
        std::fs::create_dir_all(pkg.join(path).parent().unwrap()).unwrap();
        std::fs::write(pkg.join(path), text).unwrap();
    }
    std::fs::write(
        pkg.join("plugin.toml"),
        r#"id = "web-demo"
name = "Web Demo"
version = "1.0.0"
engines.openidea = "^1.0"

[capabilities]
optional = ["clipboard"]

[[contributes.customEditors]]
id = "draw"
title = "Drawing"
patterns = ["*.draw"]
layout = "preview"
web = "web/index.html"

[[contributes.views]]
id = "panel"
title = "Panel"
web = "panel/index.html"

[[contributes.fileIcons]]
id = "draw"
patterns = ["*.draw"]
icon = "icons/draw.svg"

[[contributes.fileTemplates]]
id = "draw"
name = "Drawing"
extension = "draw"
path = "templates/new.draw"
"#,
    )
    .unwrap();
    let info = f.install(&pkg);
    assert_eq!(info.status, PluginStatus::Static, "{:?}", info.error);
    assert!(info.capabilities.iter().any(|c| c.id == "clipboard" && c.granted), "{:?}", info.capabilities);
    // The pages' directories are installed with the plugin; files nothing declares are not.
    let installed = f.installed("web-demo");
    assert!(installed.join("web/assets/app.js").is_file() && installed.join("panel/index.html").is_file());
    assert!(!installed.join("secret.txt").exists());

    let page = f.host.web_page("web-demo", "draw").unwrap();
    let (rev, entry) = page.path.strip_prefix("web-demo/").unwrap().split_once('/').unwrap();
    assert_eq!(entry, "web/index.html");
    let file = |path: &str| f.host.web_file("web-demo", path);
    let js = file(&format!("{rev}/web/assets/app.js")).unwrap();
    assert_eq!((js.bytes.as_slice(), js.mime), (b"console.log(1)".as_slice(), "text/javascript; charset=utf-8"));
    assert!(file(&format!("{rev}/panel/index.html")).is_ok());
    assert_eq!(f.host.web_page("web-demo", "panel").unwrap().path, format!("web-demo/{rev}/panel/index.html"));
    for denied in [
        format!("{rev}/secret.txt"),
        format!("{rev}/plugin.toml"),
        format!("{rev}/web/../secret.txt"),
        format!("{rev}/icons/draw.svg"),
        "stale-revision/web/index.html".to_owned(),
    ] {
        assert!(file(&denied).is_err(), "{denied} was served");
    }
    assert!(f.host.web_page("web-demo", "nope").is_err());

    // File icons and templates.
    let icon = f.host.assets("web-demo", "fileIcon/draw/").unwrap();
    assert_eq!(icon.len(), 1);
    assert!(icon[0].0 == "fileIcon/draw/light" && icon[0].1.contains("<rect"));
    let templates = f.host.ui_items("fileTemplates");
    assert_eq!(templates[0].decl["body"], "{\"type\": \"drawing\"}\n");
    assert_eq!(f.host.ui_items("customEditors")[0].decl["layout"], "preview");

    // Disabled: nothing is served.
    f.host.set_enabled("web-demo", false).unwrap();
    assert!(file(&format!("{rev}/web/index.html")).is_err());
    assert!(f.host.web_page("web-demo", "draw").is_err());
}

#[test]
fn a_caret_effect_is_served_only_while_enabled() {
    let f = fixture(Limits::default());
    let package = Path::new(env!("CARGO_MANIFEST_DIR")).join("../ide-plugin/tests/fixtures/caret-effect");
    let info = f.install(&package);
    assert_eq!(info.status, PluginStatus::Static, "{:?}", info.error);
    assert!(info.capabilities.is_empty());
    let items = f.host.ui_items("caretEffects");
    assert_eq!(items.len(), 1);
    assert_eq!(items[0].key, "probe");
    let page = f.host.web_page("caret-effect", "probe").unwrap();
    let path = page.path.strip_prefix("caret-effect/").unwrap();
    let file = f.host.web_file("caret-effect", path).unwrap();
    assert!(file.mime.starts_with("text/html"));
    assert!(std::str::from_utf8(&file.bytes).unwrap().contains("openidea.caret"));
    f.host.set_enabled("caret-effect", false).unwrap();
    assert!(f.host.ui_items("caretEffects").is_empty());
    assert!(f.host.web_page("caret-effect", "probe").is_err());
}

#[test]
fn a_progress_skin_is_projected_and_served_without_a_capability() {
    let f = fixture(Limits::default());
    let package = Path::new(env!("CARGO_MANIFEST_DIR")).join("../ide-plugin/tests/fixtures/progress-bar");
    let info = f.install(&package);
    assert_eq!(info.status, PluginStatus::Static, "{:?}", info.error);
    assert!(info.capabilities.is_empty());
    let items = f.host.ui_items("progressBar");
    assert_eq!(items.len(), 1);
    assert_eq!(items[0].key, "probe");
    let page = f.host.web_page("progress-bar", "probe").unwrap();
    let path = page.path.strip_prefix("progress-bar/").unwrap();
    let file = f.host.web_file("progress-bar", path).unwrap();
    assert!(file.mime.starts_with("text/html"));
    assert!(std::str::from_utf8(&file.bytes).unwrap().contains("openidea.progress"));
    f.host.set_enabled("progress-bar", false).unwrap();
    assert!(f.host.web_page("progress-bar", "probe").is_err());
}

#[test]
fn reloading_a_plugin_advances_its_web_revision() {
    let f = fixture(Limits::default());
    let tmp = tempfile::tempdir().unwrap();

    // 1. Linked dev plugin (no package digest): mutable files are non-immutable and every
    //    reload advances the revision so open WebViews fetch fresh assets instead of reusing
    //    an unchanged `v<version>` URL.
    let linked = tmp.path().join("linked-web");
    std::fs::create_dir_all(linked.join("web")).unwrap();
    std::fs::write(
        linked.join("plugin.toml"),
        r#"
id = "linked-web"
name = "Linked Web"
version = "0.1.0"
engines.openidea = "^1.0"

[[contributes.views]]
id = "panel"
title = "Panel"
web = "web/index.html"
"#,
    )
    .unwrap();
    std::fs::write(linked.join("web/index.html"), "<p>v1</p>").unwrap();

    set_links(&f.host, &[&linked]);
    let linked_info = f.host.grant("linked-web", &Consent::default()).unwrap();
    assert_eq!(linked_info.status, PluginStatus::Static, "{:?}", linked_info.error);

    let p1 = f.host.web_page("linked-web", "panel").unwrap();
    let (rev1, entry1) = p1.path.strip_prefix("linked-web/").unwrap().split_once('/').unwrap();
    assert_eq!(entry1, "web/index.html");
    let f1 = f.host.web_file("linked-web", &format!("{rev1}/{entry1}")).unwrap();
    assert_eq!(f1.bytes, b"<p>v1</p>");
    assert!(!f1.immutable);
    // Unrelated list refresh keeps the exact same revision (no spurious iframe reload).
    let _ = f.host.list(None);
    assert_eq!(f.host.web_page("linked-web", "panel").unwrap().path, p1.path);

    // Updating a web file and reloading advances the revision and rejects the stale one.
    std::fs::write(linked.join("web/index.html"), "<p>v2</p>").unwrap();
    f.host.reload("linked-web").unwrap();
    let p2 = f.host.web_page("linked-web", "panel").unwrap();
    let (rev2, entry2) = p2.path.strip_prefix("linked-web/").unwrap().split_once('/').unwrap();
    assert_ne!(rev1, rev2, "reloading a linked plugin must produce a new web revision");
    assert!(f.host.web_file("linked-web", &format!("{rev1}/{entry1}")).is_err());
    let f2 = f.host.web_file("linked-web", &format!("{rev2}/{entry2}")).unwrap();
    assert_eq!(f2.bytes, b"<p>v2</p>");
    assert!(!f2.immutable);

    // 2. Installed plugin (with package digest): immutable on disk, keeps its digest revision
    //    until explicitly reloaded, and advances on reload so open WebViews re-handshake.
    let installed_src = tmp.path().join("installed-web");
    std::fs::create_dir_all(installed_src.join("web")).unwrap();
    std::fs::write(
        installed_src.join("plugin.toml"),
        r#"
id = "installed-web"
name = "Installed Web"
version = "1.0.0"
engines.openidea = "^1.0"

[[contributes.views]]
id = "panel"
title = "Panel"
web = "web/index.html"
"#,
    )
    .unwrap();
    std::fs::write(installed_src.join("web/index.html"), "<p>installed</p>").unwrap();
    let installed_info = f.install(&installed_src);
    assert_eq!(installed_info.status, PluginStatus::Static, "{:?}", installed_info.error);

    let ip1 = f.host.web_page("installed-web", "panel").unwrap();
    let (irev1, ientry) = ip1.path.strip_prefix("installed-web/").unwrap().split_once('/').unwrap();
    let if1 = f.host.web_file("installed-web", &format!("{irev1}/{ientry}")).unwrap();
    assert!(if1.immutable);

    f.host.reload("installed-web").unwrap();
    let ip2 = f.host.web_page("installed-web", "panel").unwrap();
    let (irev2, _) = ip2.path.strip_prefix("installed-web/").unwrap().split_once('/').unwrap();
    assert_ne!(irev1, irev2, "reloading an installed plugin must advance its web revision");
    assert!(f.host.web_file("installed-web", &format!("{irev1}/{ientry}")).is_err());
    let if2 = f.host.web_file("installed-web", &format!("{irev2}/{ientry}")).unwrap();
    assert!(if2.immutable);
}

#[test]
fn web_pages_embed_only_declared_and_granted_frames() {
    let f = fixture(Limits::default());
    let tmp = tempfile::tempdir().unwrap();
    let pkg = tmp.path().join("frame-demo");
    for (path, text) in [
        ("hall/index.html", "<iframe src=\"https://play.games.test:8443/room\"></iframe>"),
        ("hall/rules.html", "<p>rules</p>"),
        ("hall/app.js", "console.log(1)"),
        ("panel/index.html", "<p>panel</p>"),
    ] {
        std::fs::create_dir_all(pkg.join(path).parent().unwrap()).unwrap();
        std::fs::write(pkg.join(path), text).unwrap();
    }
    std::fs::write(
        pkg.join("plugin.toml"),
        r#"id = "frame-demo"
name = "Frame Demo"
version = "1.0.0"
engines.openidea = "^1.16"

[capabilities]
optional = ["net:example.com", "net:*.games.test", "net:localhost", "net:127.0.0.1"]

[[contributes.views]]
id = "hall"
title = "Hall"
web = "hall/index.html"
frames = ["https://example.com/", "https://play.games.test:8443", "https://example.com", "http://localhost:*", "http://127.0.0.1:*"]

[[contributes.views]]
id = "panel"
title = "Panel"
web = "panel/index.html"
"#,
    )
    .unwrap();
    let info = f.install(&pkg);
    assert_eq!(info.status, PluginStatus::Static, "{:?}", info.error);
    assert_eq!(
        f.host.ui_items("views").iter().find(|v| v.decl["id"] == "hall").unwrap().decl["frames"],
        serde_json::json!([
            "https://example.com",
            "https://play.games.test:8443",
            "http://localhost:*",
            "http://127.0.0.1:*"
        ])
    );
    let page = f.host.web_page("frame-demo", "hall").unwrap();
    let rev = page.path.strip_prefix("frame-demo/").unwrap().split_once('/').unwrap().0.to_owned();
    let frames = |path: &str| f.host.web_file("frame-demo", &format!("{rev}/{path}")).unwrap().frames;
    let all = Some(
        ["https://example.com", "https://play.games.test:8443", "http://localhost:*", "http://127.0.0.1:*"]
            .map(str::to_owned)
            .to_vec(),
    );
    // Every page in the declaring view's directory, not its other files nor another view's pages.
    assert_eq!(frames("hall/index.html"), all);
    assert_eq!(frames("hall/rules.html"), all);
    assert_eq!(frames("hall/app.js"), None);
    assert_eq!(frames("panel/index.html"), None);

    // Only what the user granted: declining a host takes it out of the policy.
    f.host.set_capability("frame-demo", "net:localhost", false).unwrap();
    assert_eq!(
        frames("hall/index.html"),
        Some(["https://example.com", "https://play.games.test:8443", "http://127.0.0.1:*"].map(str::to_owned).to_vec())
    );
    f.host.set_capability("frame-demo", "net:127.0.0.1", false).unwrap();
    f.host.set_capability("frame-demo", "net:example.com", false).unwrap();
    assert_eq!(frames("hall/index.html"), Some(vec!["https://play.games.test:8443".to_owned()]));
    f.host.set_capability("frame-demo", "net:*.games.test", false).unwrap();
    assert_eq!(frames("hall/index.html"), Some(Vec::new()));
    f.host.set_capability("frame-demo", "net:example.com", true).unwrap();
    assert_eq!(frames("hall/index.html"), Some(vec!["https://example.com".to_owned()]));
}

#[test]
fn file_icons_without_patterns_require_api_1_8_and_project_assets() {
    let f = fixture(Limits::default());
    let tmp = tempfile::tempdir().unwrap();
    let pkg = tmp.path().join("dynamic-icons");
    std::fs::create_dir_all(pkg.join("icons")).unwrap();
    std::fs::write(pkg.join("icons/helm-dir.svg"), r#"<svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="6"/></svg>"#)
        .unwrap();
    let write_manifest = |api: &str| {
        std::fs::write(
            pkg.join("plugin.toml"),
            format!(
                r#"id = "dynamic-icons"
name = "Dynamic Icons"
version = "0.1.0"
engines.openidea = "{api}"

[[contributes.fileIcons]]
id = "helm-dir"
icon = "icons/helm-dir.svg"
"#
            ),
        )
        .unwrap();
    };
    write_manifest("^1.7");
    let err = f.host.install_from_dir(&pkg, &Consent::all()).unwrap_err();
    assert!(err.message.contains("1.8"), "{err:?}");

    write_manifest("^1.8");
    let info = f.install(&pkg);
    assert!(info.error.is_none(), "{:?}", info.error);
    let assets = f.host.assets("dynamic-icons", "fileIcon/helm-dir/").unwrap();
    assert_eq!(assets.len(), 1);
    assert!(assets[0].1.contains("<circle"));
}

#[test]
fn file_templates_fixture_installs_without_write_capabilities() {
    let f = fixture(Limits::default());
    let info = f.install(&sample("file-templates"));
    assert!(info.capabilities.is_empty());
    let templates = f.host.ui_items("fileTemplates");
    assert_eq!(templates.len(), 4);
    let template = |id: &str| templates.iter().find(|t| t.decl["id"] == id).unwrap();
    assert_eq!(template("dockerignore").decl["fileName"], ".dockerignore");
    assert_eq!(template("attributes").decl["variables"].as_array().unwrap().len(), 2);
    assert!(template("repository").decl["body"].as_str().unwrap().contains("$PACKAGE$"));
    assert!(f.installed("file-templates").join("templates/repository.txt").is_file());
    assert_eq!(f.run("file-templates", "ping", None).unwrap().as_deref(), Some("File templates ready"));
    f.host.set_enabled("file-templates", false).unwrap();
    assert!(f.host.ui_items("fileTemplates").is_empty());
}

#[test]
fn file_templates_api_13_names_and_variables() {
    let f = fixture(Limits::default());
    let tmp = tempfile::tempdir().unwrap();
    let pkg = tmp.path().join("template-demo");
    std::fs::create_dir_all(&pkg).unwrap();
    std::fs::write(pkg.join("body.txt"), "$ENTITY$ $PACKAGE$\n").unwrap();
    let install = |api: &str, fields: &str| {
        std::fs::write(
            pkg.join("plugin.toml"),
            format!(
                r#"id = "template-demo"
name = "Templates"
version = "1.0.0"
engines.openidea = "{api}"
[[contributes.fileTemplates]]
id = "template"
name = "Template"
path = "body.txt"
{fields}
"#
            ),
        )
        .unwrap();
        f.host.install_from_dir(&pkg, &Consent::all())
    };
    for fields in [r#"fileName = ".dockerignore""#, "extension = \"java\"\nvariables = []"] {
        let err = install("^1.2", fields).unwrap_err().message;
        assert!(err.contains("1.3"), "{err}");
    }
    for name in ["", ".", "..", "../escape", "a/b", r"a\b", "/absolute", "C:evil", "a?", " a", "a.", "NUL.txt", "COM1"]
    {
        let fields = format!("fileName = {}", serde_json::to_string(name).unwrap());
        assert!(install("^1.3", &fields).is_err(), "accepted {name:?}");
    }
    for vars in [
        r#"[{ name = "", prompt = "Entity" }]"#,
        r#"[{ name = "1bad", prompt = "Entity" }]"#,
        r#"[{ name = "bad-name", prompt = "Entity" }]"#,
        r#"[{ name = "PACKAGE", prompt = "Entity" }]"#,
        r#"[{ name = "ENTITY", prompt = "" }]"#,
        r#"[{ name = "ENTITY", prompt = "Entity" }, { name = "ENTITY", prompt = "Again" }]"#,
    ] {
        assert!(install("^1.3", &format!("extension = \"java\"\nvariables = {vars}")).is_err(), "accepted {vars}");
    }
    install(
        "^1.3",
        r#"fileName = ".dockerignore"
variables = [{ name = "ENTITY", prompt = "Entity class" }]"#,
    )
    .unwrap();
    let items = f.host.ui_items("fileTemplates");
    assert_eq!(items[0].decl["fileName"], ".dockerignore");
    assert_eq!(items[0].decl["extension"], "");
    assert_eq!(items[0].decl["variables"][0]["prompt"], "Entity class");
    assert_eq!(items[0].decl["body"], "$ENTITY$ $PACKAGE$\n");
}

/// A view needs a page or code to render it; a page's directory can't be the package itself.
#[test]
fn web_view_declarations_are_checked() {
    let f = fixture(Limits::default());
    let tmp = tempfile::tempdir().unwrap();
    let pkg = tmp.path().join("bad-web");
    std::fs::create_dir_all(&pkg).unwrap();
    std::fs::write(pkg.join("index.html"), "x").unwrap();
    let manifest = |decl: &str| {
        std::fs::write(
            pkg.join("plugin.toml"),
            format!("id = \"bad-web\"\nname = \"B\"\nversion = \"1.0.0\"\nengines.openidea = \"^1.0\"\n{decl}"),
        )
        .unwrap();
        f.host.install_from_dir(&pkg, &Consent::all()).unwrap_err().message
    };
    let err = manifest("[[contributes.customEditors]]\nid = \"e\"\ntitle = \"E\"\npatterns = [\"*.x\"]\n");
    assert!(err.contains("give a web page (`web`) or the code"), "{err}");
    let err = manifest("[[contributes.views]]\nid = \"v\"\ntitle = \"V\"\nweb = \"index.html\"\n");
    assert!(err.contains("directory of its own"), "{err}");
    let err = manifest(
        "[[contributes.customEditors]]\nid = \"e\"\ntitle = \"E\"\npatterns = [\"*.x\"]\nlayout = \"side\"\nweb = \"w/i.html\"\n",
    );
    assert!(err.contains("no such file") || err.contains("`layout`"), "{err}");
}

/// Listing plugins (each plugin's state, then its grants) while another
/// window's project changes (the grants, then each plugin's state) must not
/// deadlock: both take the grant ledger first.
#[test]
fn listing_while_projects_change_does_not_deadlock() {
    let f = fixture(Limits::default());
    f.install(&misbehave_pkg());
    f.install(&sample("hello"));
    let host = Arc::new(f.host);
    let done = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let workers: Vec<_> = (0..4)
        .map(|i| {
            let (host, done) = (host.clone(), done.clone());
            let root = f._tmp.path().join(format!("p{i}"));
            std::thread::spawn(move || {
                while !done.load(std::sync::atomic::Ordering::Relaxed) {
                    if i % 2 == 0 {
                        host.list(None);
                    } else {
                        host.restrict_project(&root);
                    }
                }
            })
        })
        .collect();
    std::thread::sleep(Duration::from_millis(500));
    done.store(true, std::sync::atomic::Ordering::Relaxed);
    let started = Instant::now();
    for w in workers {
        while !w.is_finished() {
            assert!(started.elapsed() < Duration::from_secs(10), "deadlocked");
            std::thread::sleep(Duration::from_millis(10));
        }
        w.join().unwrap();
    }
}

/// Zips `dir` as an archiver does: the folder itself at the top, plus macOS metadata.
fn zip_folder(dir: &Path, out: &Path) {
    use std::io::Write;
    let name = dir.file_name().unwrap().to_string_lossy().into_owned();
    let mut zip = zip::ZipWriter::new(std::fs::File::create(out).unwrap());
    let options = zip::write::SimpleFileOptions::default();
    let mut stack = vec![(dir.to_path_buf(), name.clone())];
    while let Some((real, rel)) = stack.pop() {
        for entry in std::fs::read_dir(&real).unwrap().flatten() {
            let (path, rel) = (entry.path(), format!("{rel}/{}", entry.file_name().to_string_lossy()));
            if path.is_dir() {
                stack.push((path, rel));
            } else {
                zip.start_file(rel, options).unwrap();
                zip.write_all(&std::fs::read(&path).unwrap()).unwrap();
            }
        }
    }
    zip.start_file(format!("__MACOSX/{name}/._plugin.toml"), options).unwrap();
    zip.write_all(b"metadata").unwrap();
    zip.finish().unwrap();
}

#[test]
fn a_zipped_plugin_folder_installs_like_the_folder() {
    let f = fixture(Limits::default());
    let tmp = tempfile::tempdir().unwrap();
    let archive = tmp.path().join("language-toy.zip");
    zip_folder(&sample("language-toy"), &archive);

    let dir = f.host.unpack_package(&archive).unwrap();
    let preview = f.host.preview_install(&dir).unwrap();
    assert_eq!(preview.id, "language-toy");
    assert!(preview.unsigned);
    let info = f.host.install_from_dir(&dir, &Consent::all()).unwrap();
    assert_eq!(info.id, "language-toy");
    assert_eq!(f.host.languages().len(), 1);

    // A zip that isn't an OpenIDEA plugin says so.
    let other = tmp.path().join("intellij-plugin.zip");
    let mut zip = zip::ZipWriter::new(std::fs::File::create(&other).unwrap());
    zip.start_file("my-plugin/lib/my-plugin.jar", zip::write::SimpleFileOptions::default()).unwrap();
    zip.finish().unwrap();
    let err = f.host.unpack_package(&other).unwrap_err().message;
    assert!(err.contains("is not an OpenIDEA plugin"), "{err}");
}

/// What the UI writes for an imported IntelliJ theme goes through the install page.
#[test]
fn a_generated_package_is_staged_for_the_install_page() {
    let f = fixture(Limits::default());
    let file = |path: &str, text: &str| PackageFile { path: path.into(), text: text.into() };
    let manifest = r#"id = "intellij.deep-sea"
name = "Deep Sea"
version = "2.3.0"
engines.openidea = "^1.0"

[[contributes.themes]]
path = "themes/deep-sea.theme.json"
editor-scheme = "themes/deep-sea.scheme.json"
"#;
    let files = [
        file("plugin.toml", manifest),
        file(
            "themes/deep-sea.theme.json",
            r##"{"id":"deep-sea","name":"Deep Sea","kind":"dark","tokens":{"--bg-app":"#101820"}}"##,
        ),
        file("themes/deep-sea.scheme.json", r##"{"name":"Deep Sea","tokens":{"--syn-keyword":"#cc7832"}}"##),
    ];
    let dir = f.host.stage_package("intellij.deep-sea", &files).unwrap();
    let preview = f.host.preview_install(&dir).unwrap();
    assert_eq!((preview.id.as_str(), preview.has_code, preview.unsigned), ("intellij.deep-sea", false, true));
    assert!(preview.capabilities.is_empty());
    f.install(&dir);
    let active = f.host.set_theme(Some(("intellij.deep-sea", "deep-sea"))).unwrap().unwrap();
    assert_eq!(active.theme.tokens["--bg-app"], "#101820");
    assert_eq!(active.theme.tokens["--syn-keyword"], "#cc7832");

    // Staging the same package again starts from an empty folder; importing it again replaces it.
    assert_eq!(f.host.stage_package("intellij.deep-sea", &files[..1]).unwrap(), dir);
    assert!(!dir.join("themes").exists());
    let mut changed = files.clone();
    changed[2] = file("themes/deep-sea.scheme.json", r##"{"tokens":{"--syn-keyword":"#ff8800"}}"##);
    f.install(&f.host.stage_package("intellij.deep-sea", &changed).unwrap());
    let active = f.host.set_theme(Some(("intellij.deep-sea", "deep-sea"))).unwrap().unwrap();
    assert_eq!(active.theme.tokens["--syn-keyword"], "#ff8800");

    for bad in ["../x", "/abs", "a//b", r"a\b", "C:x", ".hidden", "a/./b", ""] {
        let err = f.host.stage_package("p", &[file("plugin.toml", manifest), file(bad, "x")]).unwrap_err().message;
        assert!(err.contains("invalid package path"), "{bad:?}: {err}");
    }
    let err = f.host.stage_package("p", &[file("x.json", "{}")]).unwrap_err().message;
    assert!(err.contains("needs a plugin.toml"), "{err}");
    let err = f.host.stage_package("p", &[file("plugin.toml", ""), file("PLUGIN.toml", "")]).unwrap_err().message;
    assert!(err.contains("twice"), "{err}");
    assert!(f.host.stage_package("../p", &files).is_err());
}

/// Secrets live outside the plugin's directory (the OS keychain on the
/// desktop): uninstalling the plugin deletes the ones it declares.
#[test]
fn uninstalling_deletes_the_plugins_secrets() {
    #[derive(Default)]
    struct Keychain(Mutex<std::collections::HashMap<(String, String), String>>);
    impl SecretStore for Keychain {
        fn get(&self, plugin: &str, name: &str) -> Option<String> {
            self.0.lock().get(&(plugin.into(), name.into())).cloned()
        }
        fn set(&self, plugin: &str, name: &str, value: Option<&str>) -> Result<(), String> {
            let key = (plugin.to_owned(), name.to_owned());
            match value {
                Some(v) => self.0.lock().insert(key, v.into()),
                None => self.0.lock().remove(&key),
            };
            Ok(())
        }
        fn names(&self, plugin: &str) -> Vec<String> {
            self.0.lock().keys().filter(|(p, _)| p == plugin).map(|(_, n)| n.clone()).collect()
        }
    }
    let f = fixture(Limits::default());
    let keychain = Arc::new(Keychain::default());
    f.host.set_secret_store(keychain.clone());
    f.install(&sample("ai-completion"));
    f.host.set_secret("test.ai-completion", "api-key", Some("sk-test")).unwrap();
    assert!(keychain.get("test.ai-completion", "api-key").is_some());
    f.host.uninstall("test.ai-completion").unwrap();
    assert!(keychain.0.lock().is_empty(), "{:?}", keychain.0.lock().keys().collect::<Vec<_>>());
}

/// A declared secret group takes runtime entries: `group/id` names are stored,
/// listed by `secrets`, refused when the group or the entry is not declared,
/// and removed with the plugin.
#[test]
fn secret_groups_store_list_and_clean_up() {
    #[derive(Default)]
    struct Keychain(Mutex<std::collections::HashMap<(String, String), String>>);

    impl SecretStore for Keychain {
        fn get(&self, plugin: &str, name: &str) -> Option<String> {
            self.0.lock().get(&(plugin.into(), name.into())).cloned()
        }
        fn set(&self, plugin: &str, name: &str, value: Option<&str>) -> Result<(), String> {
            let key = (plugin.to_owned(), name.to_owned());
            match value {
                Some(v) => self.0.lock().insert(key, v.into()),
                None => self.0.lock().remove(&key),
            };
            Ok(())
        }
        fn names(&self, plugin: &str) -> Vec<String> {
            self.0.lock().keys().filter(|(p, _)| p == plugin).map(|(_, n)| n.clone()).collect()
        }
    }

    let f = fixture(Limits::default());
    let keychain = Arc::new(Keychain::default());
    f.host.set_secret_store(keychain.clone());
    let pkg = f._tmp.path().join("grouped");
    copy_dir(&sample("ai-completion"), &pkg);
    let manifest = pkg.join("plugin.toml");
    let text = std::fs::read_to_string(&manifest).unwrap();
    std::fs::write(
        manifest,
        format!("{text}\n[[contributes.secretGroups]]\nname = \"credential\"\nlabel = \"Connection passwords\"\n"),
    )
    .unwrap();
    let old = f._tmp.path().join("grouped-old");
    copy_dir(&pkg, &old);
    let gated = std::fs::read_to_string(old.join("plugin.toml")).unwrap().replace("^1.26", "^1.25");
    std::fs::write(old.join("plugin.toml"), gated).unwrap();
    let refused = f.host.install_from_dir(&old, &Consent::default());
    assert!(format!("{refused:?}").contains("new in plugin API 1.26"), "{refused:?}");
    f.install(&pkg);
    let id = "test.ai-completion";
    f.host.set_secret(id, "credential/one", Some("pw-1")).unwrap();
    f.host.set_secret(id, "credential/two", Some("pw-2")).unwrap();
    assert!(f.host.set_secret(id, "other/one", Some("x")).is_err(), "undeclared group");
    assert!(f.host.set_secret(id, "credential/", Some("x")).is_err(), "empty entry");
    assert!(f.host.set_secret(id, "credential/a/b", Some("x")).is_err(), "nested entry");
    assert!(f.host.set_secret(id, "nope", Some("x")).is_err(), "undeclared secret");
    let list = f.host.secrets(id).unwrap();
    assert!(list.contains(&("credential/one".to_owned(), true)));
    assert!(list.contains(&("credential/two".to_owned(), true)));
    assert!(list.contains(&("api-key".to_owned(), false)));
    f.host.set_secret(id, "credential/one", None).unwrap();
    assert!(!f.host.secrets(id).unwrap().iter().any(|(n, _)| n == "credential/one"));
    f.host.uninstall(id).unwrap();
    assert!(keychain.0.lock().is_empty(), "entries outlive the plugin: {:?}", keychain.0.lock());
}

/// One plugin stores at most `MAX_SECRETS_PER_PLUGIN` secrets, group entries
/// included; a new entry past the ceiling is refused, an overwrite still works.
#[test]
fn secret_groups_are_capped_per_plugin() {
    let f = fixture(Limits::default());
    let pkg = f._tmp.path().join("capped");
    copy_dir(&sample("ai-completion"), &pkg);
    let manifest = pkg.join("plugin.toml");
    let text = std::fs::read_to_string(&manifest).unwrap();
    std::fs::write(
        manifest,
        format!("{text}\n[[contributes.secretGroups]]\nname = \"credential\"\nlabel = \"Connection passwords\"\n"),
    )
    .unwrap();
    f.install(&pkg);
    let id = "test.ai-completion";
    for i in 0..MAX_SECRETS_PER_PLUGIN {
        f.host.set_secret(id, &format!("credential/{i}"), Some("x")).unwrap();
    }
    assert!(f.host.set_secret(id, "credential/over", Some("x")).is_err(), "ceiling not enforced");
    f.host.set_secret(id, &format!("credential/{}", MAX_SECRETS_PER_PLUGIN - 1), Some("y")).unwrap();
}

/// Plugin API 1.0 leaves room to grow: event kinds are names, and the editor
/// providers carry snippets, imports, lazily computed quick fixes and tagged
/// problems.
#[test]
fn completion_quick_fixes_problems_and_event_kinds_of_api_1() {
    let f = fixture(Limits::default());
    let pkg = f._tmp.path().join("misbehave-providers");
    copy_dir(&misbehave_pkg(), &pkg);
    let manifest = std::fs::read_to_string(pkg.join("plugin.toml")).unwrap();
    std::fs::write(
        pkg.join("plugin.toml"),
        format!("{manifest}\n[[contributes.providers]]\nkinds = [\"completion\", \"code-actions\"]\nlanguages = [\"text\"]\n"),
    )
    .unwrap();
    f.install(&pkg);
    let doc = |text: &str| ide_plugin::ProviderDocument {
        path: f.project.join("a.txt"),
        language: "text".into(),
        version: 1,
        text: text.into(),
    };
    let at = ide_core::Pos::new(0, 0);

    // The first call starts the instance, which may take longer than the edit-path budget.
    let mut items = Vec::new();
    assert!(eventually(|| {
        items = f.host.provide_completion(&doc("rich"), at, None);
        !items.is_empty()
    }));
    let item = &items[0].1;
    assert_eq!(
        (item.insert_text.as_str(), item.snippet, item.filter_text.as_deref()),
        ("f(${1:x})$0", true, Some("fun"))
    );
    assert_eq!(item.additional_edits[0].new_text, "use f;\n");

    // Offered without edits; computed when picked.
    let actions = f.host.provide_code_actions(&doc("lazy"), ide_core::Range::default());
    let (plugin, action) = actions.into_iter().next().expect("offered");
    assert!(action.edits.is_empty() && action.data.as_deref() == Some("fix"));
    let resolved = f.host.resolve_code_action(&plugin, &doc("lazy"), action.clone(), f.inv()).unwrap();
    assert_eq!(resolved.edits[0].1[0].new_text, "fixed ");
    let foreign = ide_plugin::CodeAction { data: Some("other".into()), ..action };
    assert!(f.host.resolve_code_action(&plugin, &doc("lazy"), foreign, f.inv()).is_err());

    // File operations come from the `file-actions` export, next to the providers' own.
    let mut actions = f.host.provide_code_actions(&doc("files"), ide_core::Range::default()).into_iter();
    let (_, action) = actions.next().expect("offered");
    let (plugin, later) = actions.next().expect("a lazy one too");
    let dir = f.project.clone();
    assert_eq!(action.title, "Reorganise");
    assert_eq!(
        action.operations,
        vec![
            ide_plugin::FileOperation::Create { path: dir.join("created.txt"), text: "hello".into(), overwrite: false },
            ide_plugin::FileOperation::Rename { from: dir.join("old.txt"), to: dir.join("renamed.txt") },
            ide_plugin::FileOperation::Delete { path: dir.join("gone.txt") },
        ]
    );
    assert_eq!(action.open, Some(dir.join("created.txt")));
    // Listed with `data` only: `resolve` on the same export computes its operations.
    assert!(later.file_action && later.operations.is_empty() && later.data.is_some());
    let resolved = f.host.resolve_code_action(&plugin, &doc("files"), later, f.inv()).unwrap();
    assert_eq!(
        resolved.operations,
        vec![ide_plugin::FileOperation::Create { path: dir.join("later.txt"), text: "later".into(), overwrite: false }]
    );
    assert!(f.host.provide_code_actions(&doc("rich"), ide_core::Range::default()).is_empty());

    // A kind this IDE doesn't know is refused, not a trap.
    let err = f.host.run_command("misbehave", "subscribe", Some("file-deleted"), f.inv()).unwrap_err();
    assert!(err.message.contains("no event kind"), "{}", err.message);
    let err = f.host.run_command("misbehave", "subscribe", Some("file-saved"), f.inv()).unwrap_err();
    assert!(err.message.contains("events"), "known, but not granted: {}", err.message);

    // Tags the IDE knows, the tool that found it.
    let path = f.project.join("a.txt");
    f.host.run_command("misbehave", "diagnose", Some(&path.to_string_lossy()), f.inv()).unwrap();
    let d = f.workspace.diagnostics.lock().get(&("misbehave".into(), path)).cloned().unwrap();
    assert_eq!((d[0].unnecessary, d[0].deprecated, d[0].source.as_deref()), (true, false, Some("lint")));
}

fn interactive_actions_fixture() -> (Fixture, ide_plugin::ProviderDocument) {
    let f = fixture(Limits { timeout: Duration::from_millis(500), ..Limits::default() });
    let pkg = f._tmp.path().join("interactive-actions");
    copy_dir(&misbehave_pkg(), &pkg);
    let manifest = std::fs::read_to_string(pkg.join("plugin.toml"))
        .unwrap()
        .replace("required = [\"project.read\"]", "required = [\"project.read\", \"clipboard\"]");
    std::fs::write(pkg.join("plugin.toml"), format!(
        "{manifest}\n[[contributes.providers]]\nkinds = [\"completion\", \"code-actions\"]\nlanguages = [\"text\"]\n"
    )).unwrap();
    f.install(&pkg);
    f.host.run_command("misbehave", "echo", None, f.inv()).unwrap();
    let doc = ide_plugin::ProviderDocument {
        path: f.project.join("a.txt"),
        language: "text".into(),
        version: 1,
        text: "prompts".into(),
    };
    (f, doc)
}

/// The fixture's code actions, once the provider answers within its 500 ms budget (a slow
/// runner can miss it on the first request).
fn interactive_actions(f: &Fixture, doc: &ide_plugin::ProviderDocument) -> Vec<(String, ide_plugin::CodeAction)> {
    let mut actions = Vec::new();
    assert!(eventually(|| {
        actions = f.host.provide_code_actions(doc, ide_core::Range::default());
        !actions.is_empty()
    }));
    actions
}

fn prompt_in_window(f: &Fixture, window: &str) -> (String, ide_plugin::Prompt) {
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        if let Some((client, id, prompt)) = f.take_events().into_iter().find_map(|(client, event)| match event {
            PluginEvent::PromptRequested { prompt_id, prompt, .. } => Some((client, prompt_id, prompt)),
            _ => None,
        }) {
            assert_eq!(client.as_deref(), Some(window));
            return (id, prompt);
        }
        assert!(Instant::now() < deadline, "the plugin never asked");
        std::thread::sleep(Duration::from_millis(10));
    }
}

fn action_prompt(f: &Fixture) -> (String, ide_plugin::Prompt) {
    prompt_in_window(f, "editor-window")
}

fn action_invocation() -> Invocation {
    Invocation { client: Some("editor-window".into()), ..Default::default() }
}

#[test]
fn code_action_resolution_prompts_in_the_editor_window_under_the_command_budget() {
    use ide_plugin::{NotificationLevel, Prompt};
    let (f, doc) = interactive_actions_fixture();
    let actions = interactive_actions(&f, &doc);
    assert_eq!(actions.len(), 13);
    for (kind, answer, expected) in [
        ("pick", Some(vec!["b"]), "b"),
        ("pick-many", Some(vec!["a", "b"]), "a,b"),
        ("input", Some(vec!["Service😀"]), "Service😀"),
        ("confirm", Some(vec![]), "confirmed"),
        ("message-info", Some(vec![]), "message closed"),
        ("message-warning", None, "message closed"),
        ("message-error", Some(vec![]), "message closed"),
    ] {
        let action = actions.iter().find(|(_, a)| a.data.as_deref() == Some(kind)).unwrap().1.clone();
        std::thread::scope(|scope| {
            let running = scope.spawn(|| f.host.resolve_code_action("misbehave", &doc, action, action_invocation()));
            let (id, prompt) = action_prompt(&f);
            // More than the command budget; waiting for the user is excluded.
            std::thread::sleep(Duration::from_millis(650));
            assert!(f.host.answer_prompt(&id, answer.map(|a| a.into_iter().map(str::to_owned).collect())));
            let resolved = running.join().unwrap().unwrap();
            assert!(match kind {
                "pick" => matches!(prompt, Prompt::QuickPick { multiple: false, .. }),
                "pick-many" => matches!(prompt, Prompt::QuickPick { multiple: true, .. }),
                "input" => matches!(prompt, Prompt::Input { multiline: false, .. }),
                "message-info" => matches!(prompt, Prompt::Message { level: NotificationLevel::Info, .. }),
                "message-warning" => matches!(prompt, Prompt::Message { level: NotificationLevel::Warning, .. }),
                "message-error" => matches!(prompt, Prompt::Message { level: NotificationLevel::Error, .. }),
                _ => matches!(prompt, Prompt::Confirm { .. }),
            });
            assert_eq!(resolved.edits[0].1[0].new_text, expected);
        });
    }
    for kind in ["input-multiline", "reveal", "open-url", "clipboard", "pick-directory", "open-project"] {
        let action = actions.iter().find(|(_, a)| a.data.as_deref() == Some(kind)).unwrap().1.clone();
        let err = std::thread::scope(|scope| {
            let running = scope.spawn(|| f.host.resolve_code_action("misbehave", &doc, action, action_invocation()));
            let mut prompted = false;
            while !running.is_finished() {
                for (_, event) in f.take_events() {
                    if let PluginEvent::PromptRequested { prompt_id, .. } = event {
                        prompted = true;
                        f.host.answer_prompt(&prompt_id, None);
                    }
                }
                std::thread::sleep(Duration::from_millis(10));
            }
            let result = running.join().unwrap();
            assert!(!prompted, "{kind} must remain restricted to commands and events");
            result.unwrap_err()
        });
        assert_eq!(err.kind, ErrorKind::InvalidInput, "{kind}: {}", err.message);
    }
    let doc = ide_plugin::ProviderDocument { text: "prompt-provider".into(), ..doc };
    assert!(eventually(|| !f.host.provide_completion(&doc, ide_core::Pos::new(0, 0), None).is_empty()));
    assert!(f.take_events().iter().all(|(_, e)| !matches!(e, PluginEvent::PromptRequested { .. })));
}

#[test]
fn a_command_from_another_window_is_refused_while_the_plugin_waits_for_an_answer() {
    let (f, doc) = interactive_actions_fixture();
    let action =
        interactive_actions(&f, &doc).into_iter().find(|(_, action)| action.data.as_deref() == Some("pick")).unwrap().1;
    std::thread::scope(|scope| {
        let running = scope.spawn(|| f.host.resolve_code_action("misbehave", &doc, action, action_invocation()));
        let (id, _) = action_prompt(&f);
        // Queued behind the open prompt it would not run until the prompt is answered.
        let other = Invocation { client: Some("other-window".into()), ..Default::default() };
        let err = f.host.run_command("misbehave", "anything", None, other).unwrap_err();
        assert_eq!(err.kind, ErrorKind::InvalidInput);
        assert!(err.message.contains("waiting for your answer in another window"), "{}", err.message);
        let events = f.take_events();
        assert!(
            events.iter().any(|(client, e)| client.as_deref() == Some("editor-window")
                && matches!(e, PluginEvent::PromptWaiting { plugin_id } if plugin_id == "misbehave")),
            "the prompting window is brought forward: {events:?}"
        );
        assert!(f.host.answer_prompt(&id, Some(vec!["b".into()])));
        running.join().unwrap().unwrap();
    });
}

#[test]
fn code_action_prompts_dismiss_cancel_and_close_without_edits_or_hanging() {
    for (how, kind) in [
        ("dismiss", "pick"),
        ("dismiss", "pick-many"),
        ("dismiss", "input"),
        ("dismiss", "confirm"),
        ("disable", "pick"),
        ("close", "pick"),
        ("close-reopen", "pick"),
        ("no-window", "pick"),
    ] {
        let (f, doc) = interactive_actions_fixture();
        let action = interactive_actions(&f, &doc)
            .into_iter()
            .find(|(_, action)| action.data.as_deref() == Some(kind))
            .unwrap()
            .1;
        if how == "no-window" {
            assert!(f.host.resolve_code_action("misbehave", &doc, action, Invocation::default()).is_err());
            assert!(f.take_events().iter().all(|(_, e)| !matches!(e, PluginEvent::PromptRequested { .. })));
            continue;
        }
        std::thread::scope(|scope| {
            let running = scope.spawn(|| f.host.resolve_code_action("misbehave", &doc, action, action_invocation()));
            let (id, _) = action_prompt(&f);
            let started = Instant::now();
            match how {
                "dismiss" => {
                    assert!(f.host.answer_prompt(&id, None));
                }
                "disable" => {
                    f.host.set_enabled("misbehave", false).unwrap();
                }
                "close" => f.host.forget_client("editor-window"),
                "close-reopen" => {
                    f.host.forget_client("editor-window");
                    f.host.reopen_client("editor-window");
                }
                _ => unreachable!(),
            }
            assert!(running.join().unwrap().is_err());
            assert!(started.elapsed() < Duration::from_secs(5));
            assert!(!f.host.answer_prompt(&id, Some(vec!["late".into()])));
        });
        assert!(!f.project.join("a.txt").exists(), "resolution must only return edits");
        if how == "close-reopen" {
            let action = f.host.provide_code_actions(&doc, ide_core::Range::default()).remove(0).1;
            std::thread::scope(|scope| {
                let running =
                    scope.spawn(|| f.host.resolve_code_action("misbehave", &doc, action, action_invocation()));
                let (id, _) = action_prompt(&f);
                assert!(f.host.answer_prompt(&id, Some(vec!["b".into()])));
                assert_eq!(running.join().unwrap().unwrap().edits[0].1[0].new_text, "b");
            });
        }
    }
}

#[test]
fn file_action_resolution_can_ask_before_returning_resource_operations() {
    let (f, doc) = interactive_actions_fixture();
    let doc = ide_plugin::ProviderDocument { text: "prompt-files".into(), ..doc };
    let action = interactive_actions(&f, &doc).remove(0).1;
    assert!(action.file_action && action.operations.is_empty());
    std::thread::scope(|scope| {
        let running = scope.spawn(|| f.host.resolve_code_action("misbehave", &doc, action, action_invocation()));
        let (id, _) = action_prompt(&f);
        assert!(f.host.answer_prompt(&id, Some(vec!["Service".into()])));
        let resolved = running.join().unwrap().unwrap();
        assert_eq!(
            resolved.operations,
            vec![ide_plugin::FileOperation::Create {
                path: f.project.join("Service.txt"),
                text: "Service".into(),
                overwrite: false,
            }]
        );
        assert_eq!(resolved.open, Some(f.project.join("Service.txt")));
        assert!(!f.project.join("Service.txt").exists(), "resolution does not apply the edit");
    });
}

/// `hello` as a services view, which needs API 1.3.
fn services_variant(text: &str) -> String {
    text.replace("location = \"right\"", "location = \"services\"")
        .replace("engines.openidea = \"^1.0\"", "engines.openidea = \"^1.3\"")
}

#[test]
fn services_views_need_api_1_3_and_code() {
    let f = fixture(Limits::default());
    let tmp = tempfile::tempdir().unwrap();
    let info = f.install(&hello_variant(tmp.path(), services_variant));
    assert!(info.error.is_none(), "{:?}", info.error);
    assert_eq!(f.host.ui_items("views").remove(0).decl["location"].as_str(), Some("services"));

    for (edit, message) in [
        (
            Box::new(|t: &str| t.replace("location = \"right\"", "location = \"services\""))
                as Box<dyn Fn(&str) -> String>,
            "new in plugin API 1.3",
        ),
        (
            Box::new(|t: &str| t.replace("location = \"right\"", "location = \"middle\"")),
            "left, right, bottom or services",
        ),
        (
            Box::new(|t: &str| {
                services_variant(t)
                    .replace("location = \"services\"", "location = \"services\"\nweb = \"web/index.html\"")
            }),
            "a services view is rendered by the plugin's code (no `web`)",
        ),
    ] {
        let tmp = tempfile::tempdir().unwrap();
        let pkg = hello_variant(tmp.path(), edit);
        std::fs::create_dir_all(pkg.join("web")).unwrap();
        std::fs::write(pkg.join("web/index.html"), "<p>x</p>").unwrap();
        let err = f.host.install_from_dir(&pkg, &Consent::all()).unwrap_err();
        assert!(err.message.contains(message), "{message}: {err:?}");
    }
}

#[test]
fn services_views_have_a_detail_pane() {
    let f = fixture(Limits::default());
    let tmp = tempfile::tempdir().unwrap();
    f.install(&hello_variant(tmp.path(), services_variant));
    let tabs = f.host.service_detail("hello", "greetings", "pod:default/nginx", f.inv()).unwrap();
    assert_eq!(tabs.iter().map(|t| t.id.as_str()).collect::<Vec<_>>(), ["log", "info"]);
    assert_eq!(tabs[1].body, ide_plugin::ServicePane::Text("greetings: pod:default/nginx".into()));
    let ide_plugin::ServicePane::Log(log) = &tabs[0].body else { panic!("a log: {:?}", tabs[0].body) };
    assert_eq!(
        (log.program.as_str(), log.args.as_slice()),
        ("sh", ["-c".to_owned(), "pod:default/nginx".to_owned()].as_slice())
    );

    let f = fixture(Limits::default());
    f.install(&sample("hello"));
    let err = f.host.service_detail("hello", "greetings", "x", f.inv()).unwrap_err();
    assert!(err.message.contains("declares no detail view"), "a right view has no pane: {err:?}");
}

#[test]
fn detail_views_work_in_every_location_and_require_api_1_3_code() {
    for location in ["left", "right", "bottom", "services"] {
        let f = fixture(Limits::default());
        let tmp = tempfile::tempdir().unwrap();
        let pkg = hello_variant(tmp.path(), |t| {
            t.replace("engines.openidea = \"^1.0\"", "engines.openidea = \"^1.3\"")
                .replace("location = \"right\"", &format!("location = {location:?}\ndetail = true"))
        });
        assert!(f.install(&pkg).error.is_none());
        assert_eq!(f.host.ui_items("views")[0].decl["detail"], true);
        let tabs = f.host.service_detail("hello", "greetings", "item:😀", f.inv()).unwrap();
        assert_eq!(tabs[1].body, ide_plugin::ServicePane::Text("greetings: item:😀".into()));
        assert!(f.host.service_detail("hello", "missing", "x", f.inv()).is_err());
    }
    for (api, web, message) in
        [("^1.0", false, "new in plugin API 1.3"), ("^1.3", true, "`detail` needs a tree or list")]
    {
        let f = fixture(Limits::default());
        let tmp = tempfile::tempdir().unwrap();
        let pkg = hello_variant(tmp.path(), |t| {
            t.replace("engines.openidea = \"^1.0\"", &format!("engines.openidea = {api:?}")).replace(
                "location = \"right\"",
                if web {
                    "location = \"right\"\ndetail = true\nweb = \"web/index.html\""
                } else {
                    "location = \"right\"\ndetail = true"
                },
            )
        });
        if web {
            std::fs::create_dir_all(pkg.join("web")).unwrap();
            std::fs::write(pkg.join("web/index.html"), "<p>x</p>").unwrap();
        }
        let error = f.host.install_from_dir(&pkg, &Consent::all()).unwrap_err();
        assert!(error.message.contains(message), "{error:?}");
    }
}

#[test]
fn detail_fixture_tracks_selection_and_refresh_for_tree_list_and_services() {
    let f = fixture(Limits::default());
    assert!(f.install(&sample("detail-views")).error.is_none());
    for view in ["tree", "list", "services"] {
        assert!(matches!(
            f.host.render_view("test.detail-views", view, None, f.inv()).unwrap().body,
            ide_plugin::ViewBody::Tree(_) | ide_plugin::ViewBody::List(_)
        ));
        f.host
            .view_event("test.detail-views", view, ide_plugin::ViewEvent::Select { key: "beta".into() }, f.inv())
            .unwrap();
        let tabs = f.host.service_detail("test.detail-views", view, "beta", f.inv()).unwrap();
        let ide_plugin::ServicePane::Text(text) = &tabs[0].body else { panic!("text detail") };
        assert!(text.starts_with(&format!("{view}: beta")));
        f.host
            .view_event("test.detail-views", view, ide_plugin::ViewEvent::Button { id: "refresh".into() }, f.inv())
            .unwrap();
        let refreshed = f.host.service_detail("test.detail-views", view, "beta", f.inv()).unwrap();
        assert_ne!(tabs, refreshed);
    }
    let selections = [("tree", "alpha"), ("list", "beta"), ("services", "alpha")];
    for (view, key) in selections {
        f.host
            .view_event("test.detail-views", view, ide_plugin::ViewEvent::Select { key: key.into() }, f.inv())
            .unwrap();
    }
    for (view, key) in selections {
        let tabs = f.host.service_detail("test.detail-views", view, key, f.inv()).unwrap();
        let ide_plugin::ServicePane::Text(text) = &tabs[0].body else { panic!("text detail") };
        assert!(text.starts_with(&format!("{view}: {key}")));
    }
}

/// `hello` as a services view that may run `sh`, granted or not.
#[cfg(unix)]
fn services_with_sh(f: &Fixture, dir: &Path, grant: bool) {
    let sh = PathBuf::from("/bin");
    f.host.set_program_path(Arc::new(move || Some(sh.clone().into_os_string())));
    let pkg = hello_variant(dir, |t| {
        services_variant(t).replace(
            "required = [\"editor.read\", \"editor.write\"]",
            "required = [\"editor.read\", \"editor.write\"]\noptional = [\"process:sh\"]",
        )
    });
    f.install(&pkg);
    f.host.set_capability("hello", "process:sh", grant).unwrap();
}

/// Follows the Log tab of the node whose key is `script`.
#[cfg(unix)]
fn stream(
    f: &Fixture,
    script: &str,
    on: &[&str],
    cancel: &ide_core::CancellationToken,
    lines: impl Fn(PluginOutputLine),
) -> ide_core::IdeResult<Option<i32>> {
    let on: Vec<String> = on.iter().map(|s| (*s).to_owned()).collect();
    f.host.stream_service_log("hello", "greetings", script, "log", &on, f.inv(), cancel, &lines)
}

#[cfg(unix)]
#[test]
fn service_logs_stream_lines_with_the_toggles_args() {
    let f = fixture(Limits::default());
    let tmp = tempfile::tempdir().unwrap();
    services_with_sh(&f, tmp.path(), true);
    let lines = Mutex::new(Vec::new());
    let script = "printf 'a\\nb\\n'; printf 'e\\n' >&2; exit 3";
    let status = stream(&f, script, &[], &Default::default(), |l| lines.lock().push(l));
    assert_eq!(status.unwrap(), Some(3));
    let mut lines = lines.into_inner();
    lines.sort_by_key(|l| l.stderr);
    let line = |stderr: bool, text: &str| PluginOutputLine { stderr, text: text.into() };
    assert_eq!(lines, [line(false, "a"), line(false, "b"), line(true, "e")]);

    // `sh -c script arg` names the script `arg` ($0): the toggle's args are appended.
    let named = Mutex::new(Vec::new());
    stream(&f, "echo $0", &["named"], &Default::default(), |l| named.lock().push(l.text)).unwrap();
    assert_eq!(named.into_inner(), ["named"]);

    let long = Mutex::new(Vec::new());
    stream(&f, "head -c 40000 /dev/zero | tr '\\0' x; echo; echo next", &[], &Default::default(), |l| {
        long.lock().push(l.text.len())
    })
    .unwrap();
    assert_eq!(long.into_inner(), [16 << 10, 4], "a long line is cut, the next one is whole");
}

#[cfg(unix)]
#[test]
fn service_logs_need_the_grant_and_a_log_tab() {
    let f = fixture(Limits::default());
    let tmp = tempfile::tempdir().unwrap();
    services_with_sh(&f, tmp.path(), false);
    let marker = tmp.path().join("ran");
    let script = format!("touch {}", marker.display());
    let err = stream(&f, &script, &[], &Default::default(), |_| {}).unwrap_err();
    assert_eq!(err.kind, ErrorKind::PermissionDenied);
    assert!(err.message.contains("permission denied: process:sh is not granted"), "{err:?}");
    assert!(!marker.exists(), "nothing was started");

    f.host.set_capability("hello", "process:sh", true).unwrap();
    let info =
        f.host.stream_service_log("hello", "greetings", &script, "info", &[], f.inv(), &Default::default(), &|_| {});
    assert_eq!(info.unwrap_err().kind, ErrorKind::NotFound, "a text tab runs nothing");
    let cancelled = ide_core::CancellationToken::default();
    cancelled.cancel();
    assert_eq!(stream(&f, &script, &[], &cancelled, |_| {}).unwrap_err().kind, ErrorKind::Cancelled);
    assert!(!marker.exists(), "a cancelled request starts nothing");
}

#[cfg(unix)]
#[test]
fn ordinary_detail_views_reuse_log_grants_and_streaming() {
    let f = fixture(Limits::default());
    let tmp = tempfile::tempdir().unwrap();
    let pkg = hello_variant(tmp.path(), |t| {
        services_variant(t).replace("location = \"services\"", "location = \"right\"\ndetail = true").replace(
            "required = [\"editor.read\", \"editor.write\"]",
            "required = [\"editor.read\", \"editor.write\"]\noptional = [\"process:sh\"]",
        )
    });
    f.install(&pkg);
    f.host.set_capability("hello", "process:sh", false).unwrap();
    assert_eq!(
        stream(&f, "echo allowed", &[], &Default::default(), |_| {}).unwrap_err().kind,
        ErrorKind::PermissionDenied
    );
    f.host.set_capability("hello", "process:sh", true).unwrap();
    f.host.set_program_path(Arc::new(|| Some(PathBuf::from("/bin").into_os_string())));
    let lines = Mutex::new(Vec::new());
    assert_eq!(stream(&f, "echo allowed", &[], &Default::default(), |l| lines.lock().push(l.text)).unwrap(), Some(0));
    assert_eq!(lines.into_inner(), ["allowed"]);
}

#[cfg(unix)]
#[test]
fn service_log_cancel_kills_the_child() {
    let f = fixture(Limits::default());
    let tmp = tempfile::tempdir().unwrap();
    services_with_sh(&f, tmp.path(), true);
    let cancel = ide_core::CancellationToken::default();
    let started = Instant::now();
    let result = stream(&f, "echo up; sleep 30.4321", &[], &cancel, |l| {
        if l.text == "up" {
            cancel.cancel();
        }
    });
    assert!(started.elapsed() < Duration::from_secs(2), "{:?}", started.elapsed());
    assert_eq!(result.unwrap_err().kind, ErrorKind::Cancelled);
    let orphan = || std::process::Command::new("pgrep").args(["-f", "sleep 30.4321"]).status().unwrap().success();
    assert!(eventually(|| !orphan()), "what the program started is killed too");
}

#[cfg(unix)]
#[test]
fn service_log_stops_when_the_grant_is_revoked() {
    let f = fixture(Limits::default());
    let tmp = tempfile::tempdir().unwrap();
    services_with_sh(&f, tmp.path(), true);
    let started = Instant::now();
    let watchdog = ide_core::CancellationToken::default();
    let timer = watchdog.clone();
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_secs(3));
        timer.cancel();
    });
    let result = stream(&f, "while :; do echo tick; sleep 0.05; done", &[], &watchdog, |l| {
        if l.text == "tick" && started.elapsed() < Duration::from_secs(1) {
            f.host.set_capability("hello", "process:sh", false).unwrap();
        }
    });
    assert!(started.elapsed() < Duration::from_secs(3), "{:?}", started.elapsed());
    let err = result.unwrap_err();
    assert_eq!(err.kind, ErrorKind::PermissionDenied, "{err:?}");
}

#[test]
fn plugins_set_their_own_context_keys() {
    let f = fixture(Limits::default());
    f.install(&sample("jobs"));
    f.take_events();
    f.run("jobs", "context", Some("connected=true")).unwrap();
    let changed: Vec<_> = f
        .take_events()
        .into_iter()
        .filter_map(|(client, e)| match e {
            PluginEvent::ContextChanged { plugin_id, key, value } => Some((client, plugin_id, key, value)),
            _ => None,
        })
        .collect();
    assert_eq!(changed, [(Some("main".into()), "jobs".into(), "connected".into(), Some("true".into()))]);
    assert_eq!(f.host.context_keys(Some("main")).len(), 1);
    assert!(f.host.context_keys(Some("other")).is_empty(), "window-scoped");

    for bad in ["bad key=true", "a.b=true", "x=NaN"] {
        assert!(f.run("jobs", "context", Some(bad)).unwrap_err().contains("invalid"), "{bad}");
    }

    f.run("jobs", "context", Some("connected=")).unwrap();
    assert!(f.host.context_keys(Some("main")).is_empty());

    f.run("jobs", "context", Some("connected=true")).unwrap();
    f.host.set_enabled("jobs", false).unwrap();
    assert!(f.host.context_keys(Some("main")).is_empty(), "cleared when the plugin stops");
}

/// `ui.set-console-rules` (API 1.12) replaces the plugin's rules for every window without a
/// capability; unknown colours are dropped, an invalid rule keeps the previous list.
#[test]
fn plugins_replace_their_console_rules_and_lose_them_when_they_stop() {
    let f = fixture(Limits::default());
    f.install(&sample("jobs"));
    f.take_events();
    f.run("jobs", "console-rules", None).unwrap();
    let changed: Vec<_> = f
        .take_events()
        .into_iter()
        .filter_map(|(client, e)| match e {
            PluginEvent::ConsoleRulesChanged { plugin_id, rules } => Some((client, plugin_id, rules)),
            _ => None,
        })
        .collect();
    assert_eq!(changed.len(), 1);
    let (client, plugin_id, rules) = &changed[0];
    assert_eq!((client.as_deref(), plugin_id.as_str()), (None, "jobs"));
    assert_eq!(rules.iter().map(|r| r.pattern.as_str()).collect::<Vec<_>>(), [r"\[AUDIT\]", r"job-\d+"]);
    assert!(
        rules[0].whole_line && rules[0].styles == ["bold"] && rules[0].foreground.as_deref() == Some("bright-yellow")
    );
    assert!(rules[1].ignore_case && rules[1].foreground.as_deref() == Some("cyan") && rules[1].background.is_none());
    assert_eq!(f.host.console_rules()["jobs"], *rules);

    let err = f.run("jobs", "console-rules", Some("(a+)+b")).unwrap_err();
    assert!(err.contains("invalid") && err.contains("repeated group"), "{err}");
    assert!(f.run("jobs", "console-rules", Some(".*a.*b")).unwrap_err().contains("too long"));
    assert_eq!(f.host.console_rules()["jobs"].len(), 2, "an invalid list keeps the previous one");

    f.run("jobs", "console-rules", Some("")).unwrap();
    assert!(f.host.console_rules().is_empty());

    f.run("jobs", "console-rules", None).unwrap();
    f.take_events();
    f.host.set_enabled("jobs", false).unwrap();
    assert!(f.host.console_rules().is_empty(), "cleared when the plugin stops");
    assert!(f.take_events().iter().any(
        |(_, e)| matches!(e, PluginEvent::ConsoleRulesChanged { plugin_id, rules } if plugin_id == "jobs" && rules.is_empty())
    ));
}

#[test]
fn context_keys_are_capped_and_windows_overlay_global_ones() {
    let f = fixture(Limits::default());
    f.install(&sample("jobs"));
    for i in 0..100 {
        f.run("jobs", "context", Some(&format!("k{i}=1"))).unwrap();
    }
    assert!(f.run("jobs", "context", Some("k100=1")).unwrap_err().contains("invalid"));
    f.run("jobs", "context", Some("k0=2")).unwrap();
    for i in 1..4 {
        f.run("jobs", "context", Some(&format!("k{i}="))).unwrap();
    }

    let global = Invocation { client: None, ..f.inv() };
    f.host.run_command("jobs", "context", Some("g=1"), global.clone()).unwrap();
    f.host.run_command("jobs", "context", Some("w=global"), global).unwrap();
    f.run("jobs", "context", Some("w=window")).unwrap();
    let w = |client| f.host.context_keys(Some(client)).into_iter().find(|k| k.key == "w").map(|k| k.value);
    assert_eq!(w("main").as_deref(), Some("\"window\""));
    assert_eq!(w("other").as_deref(), Some("\"global\""));

    f.run("jobs", "context", Some("w=")).unwrap();
    assert_eq!(w("main").as_deref(), Some("\"global\""), "removing the window key reveals the global one");
}

#[test]
fn context_values_are_stored_as_json_and_bounded() {
    let f = fixture(Limits::default());
    f.install(&sample("jobs"));
    let value = |arg: &str| {
        f.run("jobs", "context", Some(arg)).unwrap();
        f.host.context_keys(Some("main")).into_iter().find(|k| k.key == "x").unwrap().value
    };
    assert_eq!(value("x=true"), "true");
    assert_eq!(value("x=2.5"), "2.5");
    assert_eq!(value("x=say \"hi\""), "\"say \\\"hi\\\"\"");
    assert_eq!(value("x=1"), "1");
    f.take_events();
    f.run("jobs", "context", Some("x=1.0")).unwrap();
    assert!(f.take_events().is_empty(), "the same value emits nothing");
    let long = format!("x={}", "a".repeat(1025));
    assert!(f.run("jobs", "context", Some(&long)).unwrap_err().contains("invalid"));
}

#[test]
fn forgetting_a_window_drops_its_context_keys_silently() {
    let f = fixture(Limits::default());
    f.install(&sample("jobs"));
    f.run("jobs", "context", Some("w=1")).unwrap();
    f.take_events();
    f.host.forget_client("main");
    assert!(f.host.context_keys(Some("main")).is_empty());
    assert!(f.take_events().is_empty());
}

#[test]
fn a_closed_window_ignores_late_context_writes_until_its_label_is_reused() {
    let f = fixture(Limits::default());
    f.install(&sample("jobs"));
    f.host.forget_client("main");
    f.take_events();
    f.run("jobs", "context", Some("late=1")).unwrap();
    assert!(f.host.context_keys(Some("main")).is_empty());
    let events = f.take_events();
    assert!(
        !events.iter().any(|(_, e)| matches!(e, PluginEvent::ContextChanged { .. })),
        "no context event: {events:?}"
    );

    f.host.reopen_client("main");
    f.run("jobs", "context", Some("fresh=1")).unwrap();
    assert_eq!(f.host.context_keys(Some("main"))[0].key, "fresh");
}

#[test]
fn stopping_a_plugin_withdraws_each_context_key_in_its_own_scope() {
    let f = fixture(Limits::default());
    f.install(&sample("jobs"));
    let global = Invocation { client: None, ..f.inv() };
    f.host.run_command("jobs", "context", Some("g=1"), global).unwrap();
    f.run("jobs", "context", Some("w=1")).unwrap();
    f.take_events();
    f.host.set_enabled("jobs", false).unwrap();
    let mut removed: Vec<_> = f
        .take_events()
        .into_iter()
        .filter_map(|(client, e)| match e {
            PluginEvent::ContextChanged { key, value: None, .. } => Some((client, key)),
            _ => None,
        })
        .collect();
    removed.sort();
    assert_eq!(removed, [(None, "g".to_owned()), (Some("main".to_owned()), "w".to_owned())]);
}

/// A data-only package `id` in `dir` whose manifest ends with `extra`, plus `files`.
fn icon_package(dir: &Path, id: &str, extra: &str, files: &[(&str, &str)]) -> PathBuf {
    let pkg = dir.join(id);
    std::fs::create_dir_all(&pkg).unwrap();
    std::fs::write(
        pkg.join("plugin.toml"),
        format!("id = \"{id}\"\nname = \"Iconic\"\nversion = \"1.0.0\"\nengines.openidea = \"^1.2\"\n{extra}"),
    )
    .unwrap();
    for (name, text) in files {
        std::fs::write(pkg.join(name), text).unwrap();
    }
    pkg
}

const RECT: &str = r#"<svg viewBox="0 0 16 16"><rect width="16" height="16"/></svg>"#;
const CIRCLE: &str = r#"<svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="8"/></svg>"#;

#[test]
fn plugin_icons_install_with_the_package() {
    let f = fixture(Limits::default());
    let tmp = tempfile::tempdir().unwrap();
    let pkg = icon_package(
        tmp.path(),
        "iconic",
        "icon = \"icon.svg\"\nicon-dark = \"icon_dark.svg\"\n",
        &[("icon.svg", RECT), ("icon_dark.svg", CIRCLE)],
    );
    let info = f.install(&pkg);
    assert_eq!(info.status, PluginStatus::Static, "{:?}", info.error);
    let icon = info.icon.expect("icon");
    assert!(icon.light.contains("<rect"), "{}", icon.light);
    assert!(icon.dark.unwrap().contains("<circle"));
    assert!(f.installed("iconic").join("icon_dark.svg").is_file());

    f.host.set_enabled("iconic", false).unwrap();
    assert!(f.host.info_of("iconic").unwrap().icon.is_some(), "disabled plugins keep their icon");
}

#[test]
fn invalid_plugin_icons_refuse_the_package() {
    let f = fixture(Limits::default());
    let tmp = tempfile::tempdir().unwrap();
    let big = format!("<svg>{}</svg>", "<path d=\"M0 0h1v1z\"/>".repeat(1000));
    let padded = format!("<svg><!--{}--><rect/></svg>", " ".repeat(20 << 10));
    let cases = [
        ("scripted", "icon = \"icon.svg\"\n", "<svg><script>alert(1)</script></svg>".to_owned(), "icon.svg"),
        ("oversized", "icon = \"icon.svg\"\n", big, "16 KiB"),
        ("padded", "icon = \"icon.svg\"\n", padded, "16 KiB"),
        ("missing", "icon = \"missing.svg\"\n", RECT.to_owned(), "missing.svg"),
    ];
    for (id, extra, svg, expected) in cases {
        let pkg = icon_package(tmp.path(), id, extra, &[("icon.svg", &svg)]);
        let err = f.host.preview_install(&pkg).map(|_| ()).unwrap_err().message;
        assert!(err.contains(expected), "{id}: {err}");
    }
}

#[test]
fn endpoint_scan_can_outlast_two_seconds_within_the_host_budget() {
    let f = fixture(Limits::default());
    std::fs::write(f.project.join("routes.txt"), "/slow\n").unwrap();
    f.install(&sample("endpoints"));
    let (entered, reading) = std::sync::mpsc::channel();
    let (release, released) = std::sync::mpsc::channel();
    *f.workspace.event_read_gate.lock() = Some((entered, released));

    std::thread::scope(|scope| {
        let scan = scope.spawn(|| f.host.endpoints("test.endpoints", &f.project).unwrap());
        // Hold the plugin's project read past the old deadline, before the host validates the list.
        reading.recv_timeout(Duration::from_secs(10)).unwrap();
        std::thread::sleep(Duration::from_millis(2200));
        release.send(()).unwrap();
        let routes = scan.join().unwrap();
        assert_eq!(routes.len(), 1);
        assert_eq!(routes[0].path, "/slow");
    });
}

#[test]
fn endpoint_exports_refresh_matching_files_and_follow_plugin_lifecycle() {
    let f = fixture(Limits { idle_timeout: Some(Duration::from_millis(50)), ..Limits::default() });
    let routes = f.project.join("routes.txt");
    std::fs::write(&routes, "/users/{id}\n").unwrap();
    f.install(&sample("endpoints"));
    let id = "test.endpoints";
    let paths = || f.host.endpoints(id, &f.project).unwrap().iter().map(|e| e.path.clone()).collect::<Vec<_>>();
    let first = f.host.endpoints(id, &f.project).unwrap();
    assert_eq!(first[0].path, "/users/{id}");
    assert!(first[0].method.is_none(), "any method is preserved");
    assert_eq!(first[0].location.path, ide_core::IpcPath::from(to_ipc(&routes)));
    std::thread::sleep(Duration::from_millis(70));
    f.host.tick();
    assert_eq!(f.host.instances(), 0);
    assert_eq!(paths(), ["/users/{id}"]);
    assert_eq!(f.host.instances(), 0, "a cached list doesn't wake the plugin");
    let changed = |f: &Fixture| {
        f.take_events()
            .iter()
            .any(|(_, e)| matches!(e, PluginEvent::EndpointsChanged { plugin_id, .. } if plugin_id == id))
    };
    std::fs::write(&routes, "/updated\n").unwrap();
    f.take_events();
    f.host.invalidate_endpoints(&f.project, &[f.project.join("unrelated.txt")]);
    assert!(!changed(&f));
    assert_eq!(paths(), ["/users/{id}"]);
    f.host.invalidate_endpoints(&f.project, std::slice::from_ref(&routes));
    assert!(changed(&f), "windows are told to ask again");
    assert_eq!(paths(), ["/updated"]);
    std::fs::write(&routes, "not-a-path\n").unwrap();
    f.host.invalidate_endpoints(&f.project, std::slice::from_ref(&routes));
    assert_eq!(paths(), ["/updated"], "an invalid list doesn't replace the last valid one");
    f.host.set_enabled(id, false).unwrap();
    assert!(paths().is_empty());
    std::fs::write(&routes, "/enabled\n").unwrap();
    f.host.set_enabled(id, true).unwrap();
    assert_eq!(paths(), ["/enabled"]);
    // What a window asked for while the plugin was away was empty: it is told again afterwards.
    f.take_events();
    f.host.reload(id).unwrap();
    let events = f.take_events();
    let last = |matches: fn(&PluginEvent) -> bool| events.iter().rposition(|(_, e)| matches(e)).unwrap();
    assert!(
        last(|e| matches!(e, PluginEvent::EndpointsChanged { .. }))
            > last(|e| matches!(e, PluginEvent::CommandsChanged)),
        "{events:?}"
    );
    assert_eq!(paths(), ["/enabled"]);
    f.take_events();
    assert!(f.run(id, "crash", None).is_err());
    assert!(changed(&f), "a crash withdraws the routes");
    f.host.uninstall(id).unwrap();
    assert!(f.host.endpoints(id, &f.project).is_err());
}

struct EndpointWorkspace {
    reads: std::sync::atomic::AtomicUsize,
    inner: Arc<TestWorkspace>,
    roots: Mutex<Vec<PathBuf>>,
    entered: Mutex<Option<std::sync::mpsc::Sender<()>>>,
    release: Mutex<std::sync::mpsc::Receiver<()>>,
}
impl PluginWorkspace for EndpointWorkspace {
    fn projects(&self) -> Vec<PathBuf> {
        self.roots.lock().clone()
    }
    fn buffer_text(&self, path: &Path) -> Option<String> {
        if self.reads.fetch_add(1, std::sync::atomic::Ordering::Relaxed) > 0
            && let Some(entered) = self.entered.lock().take()
        {
            entered.send(()).unwrap();
            self.release.lock().recv().unwrap();
        }
        self.inner.buffer_text(path)
    }
    fn document(&self, path: &Path) -> Option<(u64, String)> {
        self.inner.document(path)
    }
    fn trusted(&self, root: &Path) -> bool {
        self.roots.lock().iter().any(|r| r == root)
    }
    fn project_of(&self, _: &str) -> Option<PathBuf> {
        self.roots.lock().first().cloned()
    }
    fn apply_edits(
        &self,
        path: &Path,
        version: u64,
        edits: &[ide_core::TextEdit],
        background: bool,
    ) -> Result<u64, HostError> {
        self.inner.apply_edits(path, version, edits, background)
    }
    fn publish_diagnostics(
        &self,
        source: &str,
        path: &Path,
        items: Vec<ide_core::Diagnostic>,
    ) -> Result<(), HostError> {
        self.inner.publish_diagnostics(source, path, items)
    }
}

#[test]
fn late_endpoint_results_cannot_restore_a_disabled_plugin_or_closed_project() {
    for close_project in [false, true] {
        let f = fixture(Limits::default());
        std::fs::write(f.project.join("routes.txt"), "/late\n").unwrap();
        f.install(&sample("endpoints"));
        let (entered_tx, entered_rx) = std::sync::mpsc::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel();
        let workspace = Arc::new(EndpointWorkspace {
            reads: std::sync::atomic::AtomicUsize::new(0),
            inner: f.workspace.clone(),
            roots: Mutex::new(vec![f.project.clone()]),
            entered: Mutex::new(Some(entered_tx)),
            release: Mutex::new(release_rx),
        });
        f.host.set_workspace(Some(workspace.clone()));
        let late = std::thread::scope(|scope| {
            // The plugin reads the file, then the host's check reads it again and waits here.
            let query = scope.spawn(|| f.host.endpoints("test.endpoints", &f.project).unwrap());
            entered_rx.recv_timeout(Duration::from_secs(5)).unwrap();
            if close_project {
                workspace.roots.lock().clear();
            } else {
                f.host.set_enabled("test.endpoints", false).unwrap();
            }
            release_tx.send(()).unwrap();
            query.join().unwrap()
        });
        assert!(late.is_empty());
        assert!(f.host.endpoints("test.endpoints", &f.project).unwrap().is_empty());
    }
}

#[test]
fn endpoint_results_are_isolated_per_root_and_withdraw_closed_roots() {
    let f = fixture(Limits::default());
    let other = f.project.parent().unwrap().join("other");
    std::fs::create_dir(&other).unwrap();
    std::fs::write(f.project.join("routes.txt"), "/first\n").unwrap();
    std::fs::write(other.join("routes.txt"), "/second\n").unwrap();
    let (_, release_rx) = std::sync::mpsc::channel();
    let workspace = Arc::new(EndpointWorkspace {
        reads: std::sync::atomic::AtomicUsize::new(0),
        inner: f.workspace.clone(),
        roots: Mutex::new(vec![f.project.clone(), other.clone()]),
        entered: Mutex::new(None),
        release: Mutex::new(release_rx),
    });
    f.host.set_workspace(Some(workspace.clone()));
    f.install(&sample("endpoints"));
    for (root, route) in [(&f.project, "/first"), (&other, "/second")] {
        let list = f.host.endpoints("test.endpoints", root).unwrap();
        assert_eq!(list.iter().map(|e| e.path.as_str()).collect::<Vec<_>>(), [route]);
    }
    workspace.roots.lock().retain(|r| r != &other);
    assert!(f.host.endpoints("test.endpoints", &other).unwrap().is_empty(), "a closed project has no routes");
    assert_eq!(f.host.endpoints("test.endpoints", &f.project).unwrap()[0].path, "/first");
}

#[test]
fn notification_actions_keep_commands_and_window_scope() {
    let f = fixture(Limits::default());
    f.install(&sample("jobs"));
    f.take_events();
    f.host
        .run_command("jobs", "notify-actions", None, Invocation { client: Some("second".into()), ..f.inv() })
        .unwrap();
    let notifications = f
        .take_events()
        .into_iter()
        .filter_map(|(client, event)| match event {
            PluginEvent::Notification { plugin_id, actions, .. } => Some((client, plugin_id, actions)),
            _ => None,
        })
        .collect::<Vec<_>>();
    assert_eq!(notifications.len(), 1);
    assert_eq!(notifications[0].0.as_deref(), Some("second"));
    assert_eq!(notifications[0].1, "jobs");
    assert_eq!(notifications[0].2.len(), 3);
    assert_eq!(notifications[0].2[0].command, "context");
    assert_eq!(notifications[0].2[0].argument.as_deref(), Some("notification-action=1\nvalue"));
    for invalid in ["four", "unknown"] {
        let error = f.run("jobs", "notify-actions", Some(invalid)).unwrap_err();
        assert!(error.contains(if invalid == "four" { "at most 3" } else { "declares no command" }), "{error}");
        assert!(f.take_events().iter().all(|(_, e)| !matches!(e, PluginEvent::Notification { .. })));
    }
    assert_eq!(f.status("jobs"), PluginStatus::Active, "a refused notification leaves the plugin running");
}

#[test]
fn project_notifications_go_to_a_window_of_that_project_only() {
    let f = fixture(Limits::default());
    f.install(&sample("jobs"));
    f.host.set_capability("jobs", "project.read", false).unwrap();
    f.host.forget_client("closing");
    let other = f.project.parent().unwrap().join("other");
    std::fs::create_dir(&other).unwrap();
    f.workspace.other_roots.lock().push(other.clone());
    f.take_events();
    let notifications = |f: &Fixture| {
        f.take_events()
            .into_iter()
            .filter_map(|(client, event)| match event {
                PluginEvent::Notification { title, actions, .. } => Some((client, title, actions)),
                _ => None,
            })
            .collect::<Vec<_>>()
    };
    // A scheduled call has no invoking window; a closing window is skipped.
    let path = f.project.join("notes.txt").to_string_lossy().into_owned();
    f.host.run_command("jobs", "notify-project", Some(&path), Invocation::default()).unwrap();
    let sent = notifications(&f);
    assert_eq!(sent.len(), 1);
    assert_eq!((sent[0].0.as_deref(), sent[0].1.as_str()), (Some("main"), "Project update"));
    assert_eq!((sent[0].2[0].command.as_str(), sent[0].2[0].argument.as_deref()), ("context", Some(path.as_str())));
    // A project without a window fails without falling back to another one, even when invoked from one.
    let path = other.join("notes.txt").to_string_lossy().into_owned();
    let error = f.host.run_command("jobs", "notify-project", Some(&path), f.inv()).unwrap_err().message;
    assert!(error.contains("not open"), "{error}");
    assert!(notifications(&f).is_empty());
    assert_eq!(f.status("jobs"), PluginStatus::Active);
}

#[test]
fn file_prompts_return_the_path_from_the_calling_window_without_a_capability() {
    use ide_plugin::{PluginFileFilter, Prompt};
    let f = fixture(Limits::default());
    f.install(&sample("jobs"));
    f.host.set_capability("jobs", "project.read", false).unwrap();
    for name in [None, Some("result.parquet")] {
        let (result, prompt) = run_and_answer(&f, "pick-file", name, Some(&["C:/data/chosen.parquet"]), Duration::ZERO);
        assert_eq!(result.unwrap().as_deref(), Some("C:/data/chosen.parquet"));
        assert_eq!(
            prompt,
            Prompt::PickFile {
                title: "Data file".into(),
                save: name.is_some(),
                name: name.map(str::to_owned),
                filters: vec![PluginFileFilter { name: "Parquet".into(), extensions: vec!["parquet".into()] }],
            }
        );
    }
    // A suggested name is only a file name, never a directory to start in.
    let (_, prompt) =
        run_and_answer(&f, "pick-file", Some("/etc/out.parquet"), Some(&["C:/data/x.parquet"]), Duration::ZERO);
    assert!(matches!(&prompt, Prompt::PickFile { name: Some(n), .. } if n == "out.parquet"), "{prompt:?}");
    assert_eq!(run_and_answer(&f, "pick-file", None, None, Duration::ZERO).0.unwrap(), None);
    assert!(run_and_answer(&f, "pick-file", None, Some(&["relative"]), Duration::ZERO).0.is_err());
    assert!(f.host.run_command("jobs", "pick-file", None, Invocation::default()).is_err());
}

#[test]
fn directory_prompts_and_project_requests_use_the_calling_window_without_a_capability() {
    use ide_plugin::Prompt;
    let f = fixture(Limits { timeout: Duration::from_millis(500), ..Limits::default() });
    f.install(&sample("jobs"));
    f.host.set_capability("jobs", "project.read", false).unwrap();
    let (result, prompt) =
        run_and_answer(&f, "pick-directory", Some("C:/work"), Some(&["C:/work/repo"]), Duration::from_millis(700));
    assert_eq!(result.unwrap().as_deref(), Some("C:/work/repo"));
    assert_eq!(prompt, Prompt::PickDirectory { title: "Clone target".into(), initial: Some("C:/work".into()) });
    assert_eq!(run_and_answer(&f, "pick-directory", None, None, Duration::ZERO).0.unwrap().as_deref(), Some("none"));
    assert!(run_and_answer(&f, "pick-directory", None, Some(&["relative"]), Duration::ZERO).0.is_err());
    assert!(f.run("jobs", "pick-directory", Some("relative")).is_err());
    for (cmd, new_window) in [("open-project", false), ("open-project-new", true)] {
        f.take_events();
        let inv = Invocation { client: Some("second".into()), ..f.inv() };
        f.host.run_command("jobs", cmd, Some("C:/work/repo"), inv).unwrap();
        let requests = f
            .take_events()
            .into_iter()
            .filter_map(|(client, event)| match event {
                PluginEvent::OpenProject { plugin_id, path, new_window } => Some((client, plugin_id, path, new_window)),
                _ => None,
            })
            .collect::<Vec<_>>();
        assert_eq!(requests, vec![(Some("second".into()), "jobs".into(), "C:/work/repo".into(), new_window)]);
        let error = f.host.run_command("jobs", cmd, Some("/work/repo"), Invocation::default()).unwrap_err();
        assert_eq!(error.kind, ErrorKind::InvalidInput, "{error:?}");
    }
    assert!(f.host.run_command("jobs", "pick-directory", None, Invocation::default()).is_err());
    for path in ["relative", "/bad\npath", ""] {
        f.take_events();
        assert!(f.run("jobs", "open-project", Some(path)).is_err());
        assert!(!f.take_events().iter().any(|(_, event)| matches!(event, PluginEvent::OpenProject { .. })));
    }
}

#[test]
fn plugin_readonly_fields_and_table_row_extensions_round_trip() {
    let f = fixture(Limits::default());
    f.install(&sample("tables"));
    let view = f.host.render_view("tables", "fields", None, f.inv()).unwrap();
    let ide_plugin::ViewBody::Form(fields) = view.body else { panic!("form") };
    assert_eq!(fields[0].value, ide_plugin::FieldValue::Label("Merge request #42".into()));
    assert_eq!(fields[1].value, ide_plugin::FieldValue::ReadonlyText { text: "Ada Lovelace".into(), multiline: false });
    assert_eq!(
        fields[2].value,
        ide_plugin::FieldValue::ReadonlyText { text: "Ready for review\nAll checks passed".into(), multiline: true }
    );
    assert!(matches!(fields[3].value, ide_plugin::FieldValue::Text(_)));
    for (event, status) in [
        (ide_plugin::ViewEvent::TableSelect { row: 2 }, "select:2"),
        (ide_plugin::ViewEvent::TableActivate { row: 2 }, "activate:2"),
    ] {
        f.take_events();
        f.host.view_event("tables", "tables", event, f.inv()).unwrap();
        assert!(f.take_events().iter().any(|(_, e)| matches!(e, PluginEvent::ViewChanged { plugin_id, view } if plugin_id == "tables" && view == "tables")));
        assert_eq!(f.host.render_view("tables", "tables", None, f.inv()).unwrap().status.as_deref(), Some(status));
    }
}

#[test]
fn document_changes_reach_plugins_relative_to_the_project() {
    let f = fixture(Limits::default());
    f.install(&sample("path-events"));
    f.run("test.path-events", "count", None).unwrap();
    let deliver = |path: &str| {
        let change = ide_plugin::DocumentChanged {
            path: to_ipc(&f.project.join(path)),
            project: None,
            base_version: 1,
            version: 2,
            changes: Vec::new(),
        };
        f.host.post_events(Some("main"), vec![WorkbenchEvent::DocumentChanged(change)]);
        f.host.flush_events_at(Instant::now() + Duration::from_secs(3));
        assert!(f.host.wait_events(Duration::from_secs(10)));
    };
    deliver("src/main.rs");
    assert_eq!(f.run("test.path-events", "document", None).unwrap(), None, "outside the subscribed paths");
    // Queued with the absolute path, filtered again at delivery, handed over project-relative.
    deliver("config/app.yaml");
    assert_eq!(f.run("test.path-events", "document", None).unwrap().as_deref(), Some("config/app.yaml"));
    // With the project it is relative to: another open project may hold the same path.
    assert_eq!(f.run("test.path-events", "document-project", None).unwrap(), Some(to_ipc(&f.project)));
}

#[test]
fn path_filtered_events_do_not_wake_idle_plugins_and_recheck_queued_filters() {
    let f = fixture(Limits { idle_timeout: Some(Duration::from_millis(100)), ..Limits::default() });
    f.install(&sample("path-events"));
    f.run("test.path-events", "count", None).unwrap();
    let matched = to_ipc(&f.project.join("config/app.yaml"));
    let other = to_ipc(&f.project.join("src/main.rs"));
    let deliver = |events| {
        f.host.post_events(Some("main"), events);
        f.host.flush_events_at(Instant::now() + Duration::from_secs(3));
        assert!(f.host.wait_events(Duration::from_secs(10)));
    };
    std::thread::sleep(Duration::from_millis(150));
    f.host.tick();
    assert_eq!(f.status("test.path-events"), PluginStatus::Inactive);
    let activations = f.host.info_of("test.path-events").unwrap().stats.activations;
    deliver(vec![WorkbenchEvent::FileOpened(other.clone()), WorkbenchEvent::FileSaved(other.clone())]);
    assert_eq!(f.host.info_of("test.path-events").unwrap().stats.activations, activations);
    deliver(vec![WorkbenchEvent::FileOpened(matched.clone()), WorkbenchEvent::FileSaved(matched.clone())]);
    assert_eq!(f.run("test.path-events", "count", None).unwrap().as_deref(), Some("2"));
    assert!(f.run("test.path-events", "filter", Some("../*")).is_err());
    deliver(vec![WorkbenchEvent::FileOpened(matched.clone())]);
    assert_eq!(
        f.run("test.path-events", "count", None).unwrap().as_deref(),
        Some("3"),
        "invalid filter preserves previous one"
    );

    f.host.post_events(Some("main"), vec![WorkbenchEvent::FileOpened(matched.clone())]);
    f.run("test.path-events", "filter", None).unwrap();
    f.host.flush_events_at(Instant::now() + Duration::from_secs(3));
    assert!(f.host.wait_events(Duration::from_secs(10)));
    assert_eq!(
        f.run("test.path-events", "count", None).unwrap().as_deref(),
        Some("3"),
        "queued event uses current filter"
    );
    deliver(vec![WorkbenchEvent::FileOpened(matched.clone())]);
    assert_eq!(f.run("test.path-events", "count", None).unwrap().as_deref(), Some("3"));
    f.run("test.path-events", "all", None).unwrap();
    deliver(vec![WorkbenchEvent::FileOpened(other.clone())]);
    assert_eq!(f.run("test.path-events", "count", None).unwrap().as_deref(), Some("4"));
    f.host.post_events(Some("main"), vec![WorkbenchEvent::FileOpened(other.clone())]);
    f.run("test.path-events", "off", None).unwrap();
    f.host.flush_events_at(Instant::now() + Duration::from_secs(3));
    assert!(f.host.wait_events(Duration::from_secs(10)));
    deliver(vec![WorkbenchEvent::FileOpened(other)]);
    assert_eq!(f.run("test.path-events", "count", None).unwrap().as_deref(), Some("4"));

    f.host.set_enabled("test.path-events", false).unwrap();
    assert!(!f.host.event_kinds().contains(&WorkbenchEvent::FileOpened(String::new()).kind()));
}

#[test]
fn project_lookup_works_in_commands_and_provider_calls_without_an_invocation_project() {
    let f = fixture(Limits::default());
    f.install(&sample("path-events"));
    let path = f.project.join("src/notes.txt");
    assert_eq!(f.run("test.path-events", "project", Some(&to_ipc(&path))).unwrap(), Some(to_ipc(&f.project)));
    assert_eq!(f.run("test.path-events", "project", Some("src/notes.txt")).unwrap(), None);
    assert_eq!(
        f.run("test.path-events", "project", Some(&to_ipc(&f.project.with_extension("other").join("a")))).unwrap(),
        None
    );
    let doc = ide_plugin::ProviderDocument { path, language: "text".into(), version: 1, text: "one".into() };
    // The hover resolves the project on the host: on a slow runner that can run past the budget.
    let mut hovers = Vec::new();
    assert!(eventually(|| {
        hovers = f.host.provide_hover(&doc, ide_core::Pos::new(0, 0));
        !hovers.is_empty()
    }));
    assert_eq!(hovers.len(), 1);
    assert_eq!(hovers[0].markdown, to_ipc(&f.project));
    let nested = f.project.join("nested");
    std::fs::create_dir(&nested).unwrap();
    f.workspace.other_roots.lock().push(nested.clone());
    assert_eq!(
        f.run("test.path-events", "project", Some(&to_ipc(&nested.join("new.txt")))).unwrap(),
        Some(to_ipc(&nested))
    );
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(&nested, f.project.join("alias")).unwrap();
        assert_eq!(
            f.run("test.path-events", "project", Some(&to_ipc(&f.project.join("alias/new.txt")))).unwrap(),
            Some(to_ipc(&nested))
        );
        std::os::unix::fs::symlink(f._tmp.path(), f.project.join("outside")).unwrap();
        assert_eq!(
            f.run("test.path-events", "project", Some(&to_ipc(&f.project.join("outside/new.txt")))).unwrap(),
            None
        );
    }
    f.host.set_capability("test.path-events", "project.read", false).unwrap();
    assert!(f.run("test.path-events", "project", Some(&to_ipc(&doc.path))).unwrap_err().contains("project.read"));
    f.host.set_capability("test.path-events", "events", false).unwrap();
    assert!(f.run("test.path-events", "filter", Some("*")).unwrap_err().contains("events"));
}

#[test]
fn view_messages_accept_multi_megabyte_snapshots_and_cap_at_8_mib() {
    let f = fixture(Limits::default());
    f.install(&sample("jobs"));
    f.take_events();
    let two_mib = "x".repeat(2 << 20);
    f.host.view_event("jobs", "jobs", ide_plugin::ViewEvent::Message { text: two_mib.clone() }, f.inv()).unwrap();
    let echoed = f
        .take_events()
        .into_iter()
        .find_map(|(_, e)| match e {
            PluginEvent::ViewMessage { view, message, .. } if view == "jobs" => Some(message),
            _ => None,
        })
        .expect("2 MiB view message round-trips");
    assert_eq!(echoed.len(), 2 << 20);

    let too_large = "x".repeat((8 << 20) + 1);
    let err =
        f.host.view_event("jobs", "jobs", ide_plugin::ViewEvent::Message { text: too_large }, f.inv()).unwrap_err();
    assert!(err.message.contains("limited to"), "{}", err.message);
}

/// `post-message` 来自窗口的命令或事件时，消息只进那个窗口（与 `open-terminal`、
/// `reveal`、`set-badge` 一致）；没有调用窗口时（激活、后台任务）保持广播。
#[test]
fn view_message_follows_the_invoking_window() {
    let f = fixture(Limits::default());
    f.install(&sample("jobs"));
    f.take_events();

    // 从窗口 `main` 的命令里推送：事件的目标是 `main`，不再广播
    f.host.view_event("jobs", "jobs", ide_plugin::ViewEvent::Message { text: "waiting".into() }, f.inv()).unwrap();
    let events = f.take_events();
    let hit = events
        .iter()
        .find(|(_, e)| matches!(e, PluginEvent::ViewMessage { view, .. } if view == "jobs"))
        .expect("the view message is emitted");
    assert_eq!(hit.0.as_deref(), Some("main"), "{events:?}");

    // 没有窗口上下文（激活、后台任务）：仍是广播
    let background = Invocation {
        command_chain: Vec::new(),
        client: None,
        workspace_root: Some(f.project.clone()),
        editor: None,
        selected_paths: Vec::new(),
        global_settings: false,
        git_action: None,
        confirmed_tool_call: false,
    };
    f.host.view_event("jobs", "jobs", ide_plugin::ViewEvent::Message { text: "tick".into() }, background).unwrap();
    let events = f.take_events();
    let hit = events
        .iter()
        .find(|(_, e)| matches!(e, PluginEvent::ViewMessage { view, .. } if view == "jobs"))
        .expect("the background view message is emitted");
    assert_eq!(hit.0, None, "{events:?}");
}

#[test]
fn web_content_fixture_installs_and_bridges_view_messages() {
    let f = fixture(Limits::default());
    let info = f.host.install_from_dir(&sample("web-content"), &Consent::default()).unwrap();
    assert_eq!(info.status, PluginStatus::Inactive, "{:?}", info.error);
    assert_eq!(f.run("web-content", "ping", None).unwrap().as_deref(), Some("Web content ready"));
    f.take_events();
    assert_eq!(f.run("web-content", "open", None).unwrap(), None);
    assert!(
        f.take_events().iter().any(|(_, event)| matches!(event, PluginEvent::ViewMessage { plugin_id, view, message }
                if plugin_id == "web-content" && view == "inspector" && message == "open"))
    );
}

#[test]
fn web_log_tabs_use_the_web_pty_permission_boundary() {
    use ide_host::plugins::web::WebPtyCommand;
    let f = fixture(Limits::default());
    let info = f.host.install_from_dir(&sample("web-log"), &Consent::default()).unwrap();
    assert!(info.capabilities.iter().any(|c| c.id == "process:bash" && !c.granted));
    assert_eq!(f.run("web-log", "ping", None).unwrap().as_deref(), Some("Web log ready"));
    for command in ["open", "denied"] {
        f.take_events();
        assert_eq!(f.run("web-log", command, None).unwrap(), None);
        assert!(
            f.take_events()
                .iter()
                .any(|(_, event)| matches!(event, PluginEvent::ViewMessage { plugin_id, view, message }
                if plugin_id == "web-log" && view == "logs" && message == command))
        );
    }
    let command = |program: &str| WebPtyCommand {
        program: program.into(),
        args: vec!["--noprofile".into(), "--norc".into()],
        env: Default::default(),
        cols: 240,
        rows: 40,
    };
    for program in ["bash", "sh", "/bin/bash"] {
        assert_eq!(
            f.host.web_pty_options("web-log", "logs", "main", command(program)).unwrap_err().kind,
            ErrorKind::PermissionDenied
        );
    }
    #[cfg(unix)]
    {
        f.host.set_capability("web-log", "process:bash", true).unwrap();
        let options = f.host.web_pty_options("web-log", "logs", "main", command("bash")).unwrap();
        assert_eq!(options.shell.as_deref(), f.host.program_for("web-log", "bash").unwrap().to_str());
        assert_eq!(options.cwd.0, f.project);
        assert!(options.env.is_empty());
        assert!(!options.shell_integration);
        assert!(f.host.web_pty_options("web-log", "logs", "main", command("sh")).is_err());
        f.host.set_capability("web-log", "process:bash", false).unwrap();
        assert!(f.host.web_pty_options("web-log", "logs", "main", command("bash")).is_err());
    }
}

/// `views.open-log-tab` from the plugin's code: the host remembers what the tab
/// may run, and the tab starts it by key, through the same PTY checks.
#[test]
fn log_tabs_opened_by_code_run_only_what_the_host_approved() {
    let f = fixture(Limits::default());
    f.host.install_from_dir(&sample("web-log"), &Consent::default()).unwrap();
    let err = f.run("web-log", "code", None).unwrap_err();
    assert!(err.contains("process:bash"), "{err}");
    let options = |key: &str, window: &str, on: &[&str]| {
        let on: Vec<String> = on.iter().map(|s| s.to_string()).collect();
        f.host.log_tab_pty_options("web-log", key, window, &on, (240, 40))
    };
    assert_eq!(options("code", "main", &[]).unwrap_err().kind, ErrorKind::NotFound);
    #[cfg(unix)]
    {
        f.host.set_capability("web-log", "process:bash", true).unwrap();
        f.take_events();
        assert_eq!(f.run("web-log", "code", None).unwrap(), None);
        let events = f.take_events();
        let (client, log) = events
            .iter()
            .find_map(|(client, event)| match event {
                PluginEvent::OpenLogTab { plugin_id, key, title, log }
                    if plugin_id == "web-log" && key == "code" && title == "Probe logs (code)" =>
                {
                    Some((client.clone(), log.clone()))
                }
                _ => None,
            })
            .expect("an OpenLogTab event");
        assert_eq!(client.as_deref(), Some("main"));
        assert_eq!((log.program.as_str(), log.toggles[0].id.as_str()), ("bash", "verbose"));

        let got = options("code", "main", &[]).unwrap();
        assert_eq!(got.shell.as_deref(), f.host.program_for("web-log", "bash").unwrap().to_str());
        assert_eq!(got.args, log.args);
        assert_eq!(got.cwd.0, f.project);
        assert!(got.env.is_empty() && !got.shell_integration);
        // Toggles append their arguments; unknown ones add nothing.
        let verbose = options("code", "main", &["verbose", "bogus"]).unwrap();
        assert_eq!(verbose.args.last().map(String::as_str), Some("--verbose"));
        assert_eq!(verbose.args.len(), log.args.len() + 1);
        // Only the window it was opened in, and only that key.
        assert_eq!(options("code", "other", &[]).unwrap_err().kind, ErrorKind::NotFound);
        assert_eq!(options("probe", "main", &[]).unwrap_err().kind, ErrorKind::NotFound);
        // A revoked grant stops it starting, and forgets the tab.
        f.host.set_capability("web-log", "process:bash", false).unwrap();
        assert!(options("code", "main", &[]).is_err());
        f.host.set_capability("web-log", "process:bash", true).unwrap();
        assert_eq!(options("code", "main", &[]).unwrap_err().kind, ErrorKind::NotFound);
    }
}

#[test]
fn web_ptys_require_a_current_exact_program_grant_and_project() {
    use ide_host::plugins::web::WebPtyCommand;
    let f = fixture(Limits::default());
    let info = f.host.install_from_dir(&sample("web-pty"), &Consent::default()).unwrap();
    assert!(info.capabilities.iter().any(|c| c.id == "process:git" && !c.granted));
    let command = || WebPtyCommand {
        program: "git".into(),
        args: vec!["--version".into()],
        env: Default::default(),
        cols: 80,
        rows: 24,
    };
    let options = |cmd| f.host.web_pty_options("web-pty", "terminal", "main", cmd);
    assert_eq!(options(command()).unwrap_err().kind, ErrorKind::PermissionDenied);
    f.host.set_capability("web-pty", "process:git", true).unwrap();
    let approved = f.host.program_for("web-pty", "git").unwrap();
    let got = options(command()).unwrap();
    assert_eq!(got.shell.as_deref(), approved.to_str());
    assert!(approved.is_absolute());
    assert_eq!(got.cwd.0, f.project);
    assert!(!got.shell_integration);
    assert_eq!(f.run("web-pty", "ping", None).unwrap().as_deref(), Some("Web PTY ready"));
    for program in ["sh", "bash", "git-other", "./git", "/tmp/git"] {
        let cmd = WebPtyCommand { program: program.into(), ..command() };
        assert!(options(cmd).is_err(), "{program}");
    }
    for cmd in [
        WebPtyCommand { cols: 0, ..command() },
        WebPtyCommand { rows: 501, ..command() },
        WebPtyCommand { args: vec!["x".repeat(4097)], ..command() },
        WebPtyCommand { args: vec!["x".into(); 257], ..command() },
        WebPtyCommand { args: vec!["\0".into()], ..command() },
        WebPtyCommand { env: [("PATH".into(), "/tmp".into())].into(), ..command() },
        WebPtyCommand { env: [("a=b".into(), "x".into())].into(), ..command() },
        WebPtyCommand { env: [("a".into(), "x".repeat(4097))].into(), ..command() },
    ] {
        assert!(options(cmd).is_err());
    }
    let got = options(WebPtyCommand { env: [("OPENIDEA_WEB_PTY_TEST_NEW".into(), "yes".into())].into(), ..command() })
        .unwrap();
    assert_eq!(got.env["OPENIDEA_WEB_PTY_TEST_NEW"], "yes");
    assert!(f.host.web_pty_options("web-pty", "missing", "main", command()).is_err());
    f.host.set_workspace(None);
    assert!(options(command()).is_err());
    let mut untrusted = TestWorkspace::new(&f.project);
    Arc::get_mut(&mut untrusted).unwrap().trusted = false;
    f.host.set_workspace(Some(untrusted));
    assert_eq!(options(command()).unwrap_err().kind, ErrorKind::PermissionDenied);
    f.host.set_workspace(Some(f.workspace.clone()));
    std::fs::rename(&f.project, f.project.with_extension("moved")).unwrap();
    assert!(options(command()).unwrap_err().message.contains("no longer exists"));
    std::fs::rename(f.project.with_extension("moved"), &f.project).unwrap();
    f.host.set_capability("web-pty", "process:git", false).unwrap();
    assert_eq!(options(command()).unwrap_err().kind, ErrorKind::PermissionDenied);
    f.host.set_enabled("web-pty", false).unwrap();
    assert!(options(command()).is_err());
    f.host.uninstall("web-pty").unwrap();
    assert!(options(command()).is_err());
}

#[cfg(unix)]
#[test]
fn web_ptys_keep_the_approved_file_and_require_api_1_3() {
    use ide_host::plugins::web::WebPtyCommand;
    use std::os::unix::fs::PermissionsExt;
    let f = fixture(Limits::default());
    let bin = f.plugins_dir.parent().unwrap().join("bin");
    std::fs::create_dir_all(&bin).unwrap();
    let executable = bin.join("git");
    std::fs::write(&executable, "#!/bin/sh\nexit 0\n").unwrap();
    std::fs::set_permissions(&executable, std::fs::Permissions::from_mode(0o755)).unwrap();
    let path = bin.clone();
    f.host.set_program_path(Arc::new(move || Some(path.clone().into_os_string())));
    f.install(&sample("web-pty"));
    let command = || WebPtyCommand { program: "git".into(), args: vec![], env: Default::default(), cols: 80, rows: 24 };
    f.host.set_program_path(Arc::new(|| Some("/unapproved-path".into())));
    assert_eq!(
        f.host.web_pty_options("web-pty", "terminal", "main", command()).unwrap().shell.unwrap(),
        executable.canonicalize().unwrap().to_string_lossy()
    );
    std::fs::write(&executable, "#!/bin/sh\nexit 42\n").unwrap();
    assert!(f.host.web_pty_options("web-pty", "terminal", "main", command()).unwrap_err().message.contains("changed"));
    std::fs::remove_file(&executable).unwrap();
    assert!(f.host.web_pty_options("web-pty", "terminal", "main", command()).is_err());

    let old = tempfile::tempdir().unwrap();
    let pkg = old.path().join("old");
    copy_dir(&sample("web-pty"), &pkg);
    let manifest = pkg.join("plugin.toml");
    let text = std::fs::read_to_string(&manifest).unwrap().replace("^1.3", "^1.2");
    std::fs::write(manifest, text).unwrap();
    let f = fixture(Limits::default());
    f.install(&pkg);
    assert!(f.host.web_pty_options("web-pty", "terminal", "main", command()).unwrap_err().message.contains("1.3"));
}

#[tokio::test]
async fn web_ptys_are_capped_across_windows_and_end_with_the_plugin() {
    use ide_host::{Host, HostConfig, plugins::web::WebPtyCommand};
    let f = fixture(Limits::default());
    f.install(&sample("web-pty"));
    let root = tempfile::tempdir().unwrap();
    let host = Arc::new(Host::new(HostConfig {
        local_data_dir: root.path().join("local"),
        ..common::host_config(root.path())
    }));
    let spawn = |window: &str| {
        f.host.spawn_web_pty(
            &host,
            "web-pty",
            "terminal",
            window,
            WebPtyCommand {
                program: "git".into(),
                args: vec!["hash-object".into(), "--stdin".into()],
                env: Default::default(),
                cols: 80,
                rows: 24,
            },
            Arc::new(|_| {}),
        )
    };
    *f.workspace.project_queries_left.lock() = Some(1);
    assert!(spawn("main").is_err(), "project closed while spawning");
    assert!(host.terminals.list().is_empty());
    *f.workspace.project_queries_left.lock() = None;
    let mut ids = Vec::new();
    for i in 0..8 {
        ids.push(spawn(&format!("window-{i}")).unwrap().id);
    }
    assert!(spawn("ninth-window").unwrap_err().message.contains("8 PTYs"));
    host.terminals.kill(ids[0]).unwrap();
    let replacement = spawn("another-window").unwrap();
    f.host.reload("web-pty").unwrap();
    assert!(!host.terminals.contains(replacement.id));
    assert!(ids.into_iter().all(|id| !host.terminals.contains(id)));
    let id = spawn("main").unwrap().id;
    f.host.set_capability("web-pty", "process:git", false).unwrap();
    assert!(!host.terminals.contains(id));
    assert!(spawn("main").is_err());
    f.host.set_capability("web-pty", "process:git", true).unwrap();
    let id = spawn("main").unwrap().id;
    f.host.set_enabled("web-pty", false).unwrap();
    assert!(!host.terminals.contains(id));
    f.host.set_enabled("web-pty", true).unwrap();
    let id = spawn("main").unwrap().id;
    f.host.forget_client("main");
    assert!(!host.terminals.contains(id));
    assert!(spawn("main").is_err());
    f.host.reopen_client("main");
    let id = spawn("main").unwrap().id;
    f.host.uninstall("web-pty").unwrap();
    assert!(!host.terminals.contains(id));
}

#[test]
fn marker_icons_ship_sanitized_light_and_dark_assets() {
    let f = fixture(Limits::default());
    let tmp = tempfile::tempdir().unwrap();
    let pkg = tmp.path().join("plugin");
    std::fs::create_dir_all(pkg.join("icons")).unwrap();
    let manifest = |engine: &str, icon: &str, dark: &str| {
        format!(
            r#"
id = "marker-icons"
name = "Marker Icons"
version = "1.0.0"
engines.openidea = "{engine}"
[[contributes.markerIcons]]
id = "resource"
icon = "{icon}"
iconDark = "{dark}"
"#
        )
    };
    let clean = r#"<svg viewBox="0 0 16 16"><rect width="16" height="16"/></svg>"#;
    std::fs::write(pkg.join("icons/resource.svg"), clean).unwrap();
    std::fs::write(pkg.join("icons/resource_dark.svg"), clean.replace("rect", "circle")).unwrap();
    for (engine, icon, dark) in [
        ("^1.0", "icons/resource.svg", "icons/resource_dark.svg"),
        ("^1.3", "../outside.svg", "icons/resource_dark.svg"),
        ("^1.3", "icons/missing.svg", "icons/resource_dark.svg"),
        ("^1.3", "icons/resource.svg", "icons/missing.svg"),
    ] {
        std::fs::write(pkg.join("plugin.toml"), manifest(engine, icon, dark)).unwrap();
        assert!(f.host.install_from_dir(&pkg, &Consent::all()).is_err());
    }
    std::fs::write(pkg.join("plugin.toml"), manifest("^1.3", "icons/resource.svg", "icons/resource_dark.svg")).unwrap();
    #[cfg(unix)]
    {
        let outside = tmp.path().join("outside.svg");
        std::fs::write(&outside, clean).unwrap();
        std::fs::remove_file(pkg.join("icons/resource_dark.svg")).unwrap();
        std::os::unix::fs::symlink(outside, pkg.join("icons/resource_dark.svg")).unwrap();
        assert!(f.host.install_from_dir(&pkg, &Consent::all()).is_err());
        std::fs::remove_file(pkg.join("icons/resource_dark.svg")).unwrap();
    }
    let mut unsafe_svgs = vec![
        "<svg><script>alert(1)</script></svg>".to_owned(),
        "<svg onload=\"alert(1)\"/>".to_owned(),
        "<svg><foreignObject/></svg>".to_owned(),
        "<svg><rect style=\"fill:url(https://evil/x)\"/></svg>".to_owned(),
        "<svg><rect style=\"background-image:image-set('https://evil/x' 1x)\"/></svg>".to_owned(),
        format!("<svg>{}</svg>", " ".repeat(64 << 10)),
    ];
    for attr in ["href", "xlink:href"] {
        for scheme in ["http://evil/x", "data:image/svg+xml,x", "javascript:alert(1)"] {
            unsafe_svgs.push(format!("<svg><use {attr}=\"{scheme}\"/></svg>"));
        }
    }
    for path in ["icons/resource.svg", "icons/resource_dark.svg"] {
        for svg in &unsafe_svgs {
            std::fs::write(pkg.join(path), svg).unwrap();
            assert!(f.host.install_from_dir(&pkg, &Consent::all()).is_err(), "accepted {path}: {svg}");
        }
        std::fs::write(pkg.join(path), clean).unwrap();
    }
    std::fs::write(pkg.join("icons/resource_dark.svg"), clean.replace("rect", "circle")).unwrap();
    let info = f.install(&pkg);
    assert!(info.error.is_none(), "{:?}", info.error);
    let assets = f.host.assets("marker-icons", "markerIcon/resource/").unwrap();
    assert_eq!(assets.len(), 2);
    assert!(assets.iter().any(|(id, svg)| id.ends_with("/light") && svg.contains("<rect")));
    assert!(assets.iter().any(|(id, svg)| id.ends_with("/dark") && svg.contains("<circle")));
    let revision = f.host.ui_items("markerIcons")[0].decl["revision"].clone();
    std::fs::write(pkg.join("icons/resource.svg"), clean.replace("width=\"16\"", "width=\"14\"")).unwrap();
    let updated = f.install(&pkg);
    assert!(updated.error.is_none(), "{:?}", updated.error);
    assert_ne!(f.host.ui_items("markerIcons")[0].decl["revision"], revision);
    let assets = f.host.assets("marker-icons", "markerIcon/resource/").unwrap();
    assert!(assets.iter().any(|(id, svg)| id.ends_with("/light") && svg.contains("width=\"14\"")));
    std::fs::remove_dir_all(pkg).unwrap();
    assert_eq!(f.host.assets("marker-icons", "markerIcon/resource/").unwrap(), assets);
    f.host.set_enabled("marker-icons", false).unwrap();
    assert!(f.host.assets("marker-icons", "markerIcon/resource/").is_err());
}

#[test]
fn marker_icons_validate_indexed_marker_prefixes_and_tooltips() {
    let f = fixture(Limits::default());
    let tmp = tempfile::tempdir().unwrap();
    let pkg = tmp.path().join("plugin");
    std::fs::create_dir_all(pkg.join("icons")).unwrap();
    std::fs::write(pkg.join("icons/usages.svg"), r#"<svg viewBox="0 0 16 16"><rect width="16" height="16"/></svg>"#)
        .unwrap();
    let manifest = |engine: &str, fields: &str| {
        format!(
            r#"
id = "indexed-marker-icons"
name = "Indexed Marker Icons"
version = "1.0.0"
engines.openidea = "{engine}"
[[contributes.markerIcons]]
id = "usages"
icon = "icons/usages.svg"
{fields}
"#
        )
    };
    let long = "k".repeat(257);
    let many = format!("[{}]", (0..17).map(|i| format!("\"k{i}#\"")).collect::<Vec<_>>().join(", "));
    for (engine, fields) in [
        ("^1.0", r#"markers = ["usages#"]"#.to_owned()),
        ("^1.3", r#"markers = [""]"#.to_owned()),
        ("^1.3", format!(r#"markers = ["{long}"]"#)),
        ("^1.3", format!("markers = {many}")),
        ("^1.3", r#"markers = "usages#""#.to_owned()),
        ("^1.3", r#"tooltip = "Usages""#.to_owned()),
        ("^1.3", "markers = [\"usages#\"]\ntooltip = \" \"".to_owned()),
        ("^1.3", format!("markers = [\"usages#\"]\ntooltip = \"{long}\"")),
    ] {
        std::fs::write(pkg.join("plugin.toml"), manifest(engine, &fields)).unwrap();
        assert!(f.host.install_from_dir(&pkg, &Consent::all()).is_err(), "accepted {fields}");
    }
    std::fs::write(
        pkg.join("plugin.toml"),
        manifest("^1.3", "markers = [\"usages#\", \"scope#\"]\ntooltip = \"Usages\""),
    )
    .unwrap();
    let info = f.install(&pkg);
    assert!(info.error.is_none(), "{:?}", info.error);
    let decl = &f.host.ui_items("markerIcons")[0].decl;
    assert_eq!(decl["markers"], serde_json::json!(["usages#", "scope#"]));
    assert_eq!(decl["tooltip"], "Usages");
}

#[test]
fn marker_providers_preserve_names_and_package_paths() {
    let f = fixture(Limits::default());
    let tmp = tempfile::tempdir().unwrap();
    let pkg = tmp.path().join("plugin");
    copy_dir(&misbehave_pkg(), &pkg);
    let manifest = std::fs::read_to_string(pkg.join("plugin.toml")).unwrap();
    std::fs::write(
        pkg.join("plugin.toml"),
        format!("{manifest}\n[[contributes.providers]]\nkinds = [\"line-markers\"]\nlanguages = [\"text\"]\n"),
    )
    .unwrap();
    f.install(&pkg);
    let doc = ide_plugin::ProviderDocument {
        path: f.project.join("markers.txt"),
        language: "text".into(),
        version: 1,
        text: "marker-icons\nordinary\ncustom\nlegacy".into(),
    };
    assert!(eventually(|| f.host.provide_line_markers(&doc).0.len() == 4));
    let markers = f.host.provide_line_markers(&doc).0;
    assert_eq!(
        markers.iter().map(|(_, m)| m.icon.as_deref().unwrap()).collect::<Vec<_>>(),
        ["run", "database", "icons/very-long-resource-marker-icon.svg", "overriding"]
    );
}

/// The released WIT variant stays unchanged: SDK decodes other(files-changed).
#[test]
fn files_changed_wakes_idle_once_and_keeps_every_delta() {
    let f = fixture(Limits::default());
    f.install(&sample("files-events"));
    assert!(f.host.event_kinds().contains(&EventKind::FilesChanged));
    assert_eq!(f.host.instances(), 0);
    for i in 0..600 {
        f.host.post_events(
            Some("main"),
            vec![WorkbenchEvent::FilesChanged(ide_plugin::FilesChanged {
                created: vec![to_ipc(&f.project.join(format!("新建😀-{i}.rs")))],
                modified: vec![to_ipc(&f.project.join("shared.rs"))],
                removed: vec![to_ipc(&f.project.join("gone.rs"))],
                ..Default::default()
            })],
        );
    }
    // Already debounced by the watcher; no two-second idle delay.
    f.host.flush_events();
    assert!(f.host.wait_events(Duration::from_secs(10)));
    let batches: Vec<ide_plugin::FilesChanged> =
        serde_json::from_str(&f.run("files-events", "events", None).unwrap().unwrap()).unwrap();
    assert_eq!(batches.len(), 1);
    assert_eq!(batches[0].created.len(), 600);
    assert_eq!(batches[0].modified, [to_ipc(&f.project.join("shared.rs"))]);
    assert_eq!(batches[0].removed, [to_ipc(&f.project.join("gone.rs"))]);
    for i in 0..3 {
        f.host.post_events(
            Some("main"),
            vec![WorkbenchEvent::FilesChanged(ide_plugin::FilesChanged {
                modified: vec![to_ipc(&f.project.join(format!("delta-{i}.rs")))],
                ..Default::default()
            })],
        );
        f.host.flush_events();
    }
    assert!(f.host.wait_events(Duration::from_secs(10)));
    let batches: Vec<ide_plugin::FilesChanged> =
        serde_json::from_str(&f.run("files-events", "events", None).unwrap().unwrap()).unwrap();
    let mut later: Vec<_> = batches[1..].iter().flat_map(|b| b.modified.iter().cloned()).collect();
    later.sort();
    assert_eq!(
        later,
        (0..3).map(|i| to_ipc(&f.project.join(format!("delta-{i}.rs")))).collect::<Vec<_>>(),
        "later deltas must not cancel earlier batches"
    );
}

#[test]
fn files_changed_requires_events_capability() {
    let f = fixture(Limits::default());
    let dir = f._tmp.path().join("without-events");
    copy_dir(&sample("files-events"), &dir);
    let manifest = dir.join("plugin.toml");
    std::fs::write(
        &manifest,
        std::fs::read_to_string(&manifest).unwrap().replace("[\"events\", \"storage\"]", "[\"storage\"]"),
    )
    .unwrap();
    f.install(&dir);
    assert!(!f.host.event_kinds().contains(&EventKind::FilesChanged));
    f.host.post_events(Some("main"), vec![WorkbenchEvent::FilesChanged(ide_plugin::FilesChanged::default())]);
    f.host.flush_events();
    assert_eq!(f.host.instances(), 0, "an ungranted plugin must not wake");
}

#[test]
fn files_changed_does_not_cancel_a_batch_blocked_in_a_host_call() {
    let f = fixture(Limits::default());
    f.install(&sample("files-events"));
    std::fs::write(f.project.join("event-barrier.txt"), "ready").unwrap();
    let (entered, waiting) = std::sync::mpsc::channel();
    let (release, released) = std::sync::mpsc::channel();
    *f.workspace.event_read_gate.lock() = Some((entered, released));
    f.host.post_events(
        Some("main"),
        vec![WorkbenchEvent::FilesChanged(ide_plugin::FilesChanged {
            created: vec![to_ipc(&f.project.join("__block__.txt"))],
            ..Default::default()
        })],
    );
    f.host.flush_events();
    waiting.recv_timeout(Duration::from_secs(10)).expect("first event reaches its host call");
    f.host.post_events(
        Some("main"),
        vec![WorkbenchEvent::FilesChanged(ide_plugin::FilesChanged {
            removed: vec![to_ipc(&f.project.join("gone.txt"))],
            ..Default::default()
        })],
    );
    f.host.flush_events();
    release.send(()).unwrap();
    assert!(f.host.wait_events(Duration::from_secs(10)));
    let batches: Vec<ide_plugin::FilesChanged> =
        serde_json::from_str(&f.run("files-events", "events", None).unwrap().unwrap()).unwrap();
    assert_eq!(batches.len(), 2, "a later filesystem delta cannot discard an earlier one");
    assert_eq!(batches[0].created, [to_ipc(&f.project.join("__block__.txt"))]);
    assert_eq!(batches[1].removed, [to_ipc(&f.project.join("gone.txt"))]);
}

#[test]
fn files_changed_rechecks_filters_when_an_actor_batch_starts() {
    for filter in ["", "other/**"] {
        let f = fixture(Limits::default());
        f.install(&sample("files-events"));
        f.run("files-events", "filter-after-event", Some(filter)).unwrap();
        std::fs::write(f.project.join("event-barrier.txt"), "ready").unwrap();
        let (entered, waiting) = std::sync::mpsc::channel();
        let (release, released) = std::sync::mpsc::channel();
        *f.workspace.event_read_gate.lock() = Some((entered, released));
        f.host.post_events(
            Some("main"),
            vec![WorkbenchEvent::FilesChanged(ide_plugin::FilesChanged {
                created: vec![to_ipc(&f.project.join("__block__.txt"))],
                ..Default::default()
            })],
        );
        f.host.flush_events();
        waiting.recv_timeout(Duration::from_secs(10)).expect("first batch blocks before replacing its filter");
        f.host.post_events(
            Some("main"),
            vec![WorkbenchEvent::FilesChanged(ide_plugin::FilesChanged {
                modified: vec![to_ipc(&f.project.join("queued.txt"))],
                ..Default::default()
            })],
        );
        f.host.flush_events();
        release.send(()).unwrap();
        assert!(f.host.wait_events(Duration::from_secs(10)));
        let batches: Vec<ide_plugin::FilesChanged> =
            serde_json::from_str(&f.run("files-events", "events", None).unwrap().unwrap()).unwrap();
        assert_eq!(batches.len(), 1, "filter {filter:?} must suppress the batch waiting in the actor");
    }
}

#[test]
fn files_changed_filters_each_category_before_waking_idle_plugins() {
    let f = fixture(Limits { idle_timeout: Some(Duration::ZERO), ..Limits::default() });
    f.install(&sample("files-events"));
    f.run("files-events", "filter", Some("config/*.yaml")).unwrap();
    assert!(eventually(|| {
        f.host.tick();
        f.host.instances() == 0
    }));
    let path = |relative: &str| to_ipc(&f.project.join(relative));
    f.host.post_events(
        Some("main"),
        vec![WorkbenchEvent::FilesChanged(ide_plugin::FilesChanged {
            created: vec![path("src/unrelated.rs")],
            modified: vec![path("notes.txt")],
            removed: vec![path("elsewhere/a.yaml")],
            ..Default::default()
        })],
    );
    f.host.flush_events();
    assert_eq!(f.host.instances(), 0, "unmatched batches do not wake an idle plugin");
    f.host.post_events(
        Some("main"),
        vec![WorkbenchEvent::FilesChanged(ide_plugin::FilesChanged {
            created: vec![path("config/new.yaml"), path("src/unrelated.rs")],
            modified: vec![path("config/changed.yaml"), path("notes.txt")],
            removed: vec![path("config/gone.yaml"), path("elsewhere/a.yaml")],
            ..Default::default()
        })],
    );
    f.host.flush_events();
    assert!(f.host.wait_events(Duration::from_secs(10)));
    let received: Vec<ide_plugin::FilesChanged> =
        serde_json::from_str(&f.run("files-events", "events", None).unwrap().unwrap()).unwrap();
    assert_eq!(
        received,
        [ide_plugin::FilesChanged {
            created: vec![path("config/new.yaml")],
            modified: vec![path("config/changed.yaml")],
            removed: vec![path("config/gone.yaml")],
            ..Default::default()
        }]
    );
}

#[test]
fn view_header_none_needs_api_1_3_and_an_ungrouped_web_view() {
    let f = fixture(Limits::default());
    let tmp = tempfile::tempdir().unwrap();
    let pkg = tmp.path().join("headerless");
    std::fs::create_dir_all(pkg.join("web")).unwrap();
    std::fs::write(pkg.join("web/index.html"), "<!doctype html><p>hi</p>").unwrap();
    let manifest = |engine: &str, view_fields: &str| {
        format!(
            "id = \"headerless\"\nname = \"Headerless\"\nversion = \"1.0.0\"\nengines.openidea = \"{engine}\"\n[[contributes.views]]\nid = \"panel\"\ntitle = \"Panel\"\nlocation = \"bottom\"\n{view_fields}\n"
        )
    };
    for (engine, fields, expected) in [
        ("^1.2", "web = \"web/index.html\"\nheader = \"none\"", "new in plugin API 1.3"),
        ("^1.3", "web = \"web/index.html\"\nheader = \"custom\"", "default or none"),
        ("^1.3", "header = \"none\"", "give a web page"),
        ("^1.3", "web = \"web/index.html\"\ngroup = \"g\"\nheader = \"none\"", "ungrouped"),
    ] {
        std::fs::write(pkg.join("plugin.toml"), manifest(engine, fields)).unwrap();
        let err = f.host.install_from_dir(&pkg, &Consent::all()).unwrap_err().message;
        assert!(err.contains(expected), "{fields}: {err}");
    }
    std::fs::write(pkg.join("plugin.toml"), manifest("^1.3", "web = \"web/index.html\"\nheader = \"none\"")).unwrap();
    let info = f.install(&pkg);
    assert_eq!(info.status, PluginStatus::Static, "{:?}", info.error);
    assert_eq!(f.host.ui_items("views")[0].decl["header"], "none");

    std::fs::write(pkg.join("plugin.toml"), manifest("^1.2", "web = \"web/index.html\"\nsecondary = true")).unwrap();
    let err = f.host.install_from_dir(&pkg, &Consent::all()).unwrap_err().message;
    assert!(err.contains("new in plugin API 1.3"), "{err}");

    std::fs::write(
        pkg.join("plugin.toml"),
        "id = \"headerless\"\nname = \"Headerless\"\nversion = \"1.0.0\"\nengines.openidea = \"^1.3\"\n[[contributes.views]]\nid = \"panel\"\ntitle = \"Panel\"\nlocation = \"right\"\nsecondary = true\nweb = \"web/index.html\"\nheader = \"none\"\n",
    )
    .unwrap();
    let info = f.install(&pkg);
    assert_eq!(info.status, PluginStatus::Static, "{:?}", info.error);
    assert_eq!(f.host.ui_items("views")[0].decl["secondary"], true);
}

#[test]
fn view_secondary_requires_api_1_3_and_a_boolean_tool_window_placement() {
    let f = fixture(Limits::default());
    for location in ["left", "right", "bottom"] {
        for fields in ["", "secondary = false", "secondary = true", "group = \"g\"\nsecondary = true"] {
            let tmp = tempfile::tempdir().unwrap();
            let pkg = hello_variant(tmp.path(), |t| {
                t.replace("engines.openidea = \"^1.0\"", "engines.openidea = \"^1.3\"")
                    .replace("location = \"right\"", &format!("location = {location:?}\n{fields}"))
            });
            assert!(f.install(&pkg).error.is_none());
            let decl = &f.host.ui_items("views")[0].decl;
            assert_eq!(decl["location"], location);
            let expected = if fields.is_empty() { None } else { Some(!fields.contains("false")) };
            assert_eq!(decl.get("secondary").and_then(|v| v.as_bool()), expected);
        }
    }
    for (api, location, value, message) in [
        ("^1.0", "right", "true", "new in plugin API 1.3"),
        ("^1.2", "right", "false", "new in plugin API 1.3"),
        ("^1.3", "services", "true", "does not apply to a services view"),
        ("^1.3", "services", "false", "does not apply to a services view"),
        ("^1.3", "bottom", "\"yes\"", "boolean"),
        ("^1.3", "left", "1", "boolean"),
    ] {
        let tmp = tempfile::tempdir().unwrap();
        let pkg = hello_variant(tmp.path(), |t| {
            t.replace("engines.openidea = \"^1.0\"", &format!("engines.openidea = {api:?}"))
                .replace("location = \"right\"", &format!("location = {location:?}\nsecondary = {value}"))
        });
        let err = f.host.install_from_dir(&pkg, &Consent::all()).unwrap_err();
        assert!(err.message.contains(message), "{api}, {location}, {value}: {err:?}");
    }
}

#[test]
fn api14_denies_new_privileges_and_requires_an_invoking_window() {
    let f = fixture(Limits::default());
    f.host.install_from_dir(&sample("api14"), &Consent::default()).unwrap();
    for (command, arg, capability) in [
        ("execute", "test.action", "ide.commands"),
        ("execute", "plugin.other.run", "ide.commands"),
        ("execute", "plugin.api14.other.run", "ide.commands"),
        ("open-editors", "", "editor.read"),
        ("open-editor", "a.txt", "project.read"),
        ("search-text", "needle", "project.read"),
        ("read-bytes", "a.txt", "project.read"),
        ("problems", "", "project.read"),
        ("decorations", "a.txt", "project.read"),
        ("clear-decorations", "", "project.read"),
        ("file-decoration", "a.txt", "project.read"),
        ("clear-file-decorations", "", "project.read"),
        ("vcs-log", "", "vcs.read"),
        ("vcs-blame", "a.txt", "vcs.read"),
        ("vcs-diff", "", "vcs.read"),
        ("ipc", "/tmp/api14-no-grant", "ipc:"),
        ("fetch", "http://example.com/", "net.http:"),
        ("secret", "value", "secrets"),
        ("delete-secret", "", "secrets"),
    ] {
        let error = f.run("api14", command, Some(arg)).unwrap_err();
        assert!(error.contains(capability) && error.contains("not granted"), "{error}");
    }
    for command in ["window-status", "remove-window-status", "execute", "oauth", "output"] {
        let error = f.host.run_command("api14", command, Some("value"), Invocation::default()).unwrap_err();
        assert_eq!(error.kind, ErrorKind::InvalidInput, "{command}: {error:?}");
    }
    let own = f.run("api14", "execute", Some("plugin.api14.execute")).unwrap_err();
    assert!(own.contains("recursive") && !own.contains("not granted"), "{own}");
    f.host.set_capability("api14", "secrets", true).unwrap();
    f.run("api14", "secret", Some(" raw value ")).unwrap();
    assert_eq!(f.host.declared_secret(None, "api14", "token"), Some(" raw value ".into()));
    assert!(f.run("api14", "undeclared-secret", Some("value")).unwrap_err().contains("undeclared"));
    f.run("api14", "delete-secret", None).unwrap();
    assert_eq!(f.host.declared_secret(None, "api14", "token"), None);
}

#[test]
fn remote_secret_requests_need_an_enabled_plugin_with_the_secrets_grant() {
    use ide_host::plugins::remote_host::{AuthOperation, AuthRequest, SecretWrite};
    let f = fixture(Limits::default());
    f.host.install_from_dir(&sample("api14"), &Consent::default()).unwrap();
    f.host.set_capability("api14", "secrets", true).unwrap();
    f.run("api14", "secret", Some("stored")).unwrap();
    let write = |value: &str| {
        f.host.remote_secret_write(
            None,
            SecretWrite { plugin: "api14".into(), name: "token".into(), value: Some(value.into()) },
        )
    };
    assert_eq!(f.host.declared_secret(None, "api14", "token").as_deref(), Some("stored"));

    f.host.set_capability("api14", "secrets", false).unwrap();
    assert_eq!(f.host.declared_secret(None, "api14", "token"), None);
    assert!(write("other").is_err());

    f.host.set_capability("api14", "secrets", true).unwrap();
    f.host.set_enabled("api14", false).unwrap();
    assert_eq!(f.host.declared_secret(None, "api14", "token"), None);
    assert!(write("other").is_err());
    let begin = AuthRequest { plugin: "api14".into(), operation: AuthOperation::Begin { path: "/cb".into(), port: 0 } };
    assert!(f.host.remote_auth(None, "main", begin).is_err());

    f.host.set_enabled("api14", true).unwrap();
    assert_eq!(f.host.declared_secret(None, "api14", "token").as_deref(), Some("stored"));
    assert_eq!(f.host.declared_secret(None, "missing", "token"), None);

    // Off for one remote project only: its server gets nothing, another project's still does.
    let (off, on) = (Some("[\"off\",\"/app\"]"), Some("[\"on\",\"/app\"]"));
    f.host.set_enabled_for_project("api14", off.unwrap(), Some(false), false).unwrap();
    assert_eq!(f.host.declared_secret(off, "api14", "token"), None);
    assert_eq!(f.host.declared_secret(on, "api14", "token").as_deref(), Some("stored"));
    let request = || SecretWrite { plugin: "api14".into(), name: "token".into(), value: Some("other".into()) };
    assert!(f.host.remote_secret_write(off, request()).is_err());
    let begin = AuthRequest { plugin: "api14".into(), operation: AuthOperation::Begin { path: "/cb".into(), port: 0 } };
    assert!(f.host.remote_auth(off, "main", begin).is_err());
    assert!(f.host.remote_secret_write(on, request()).is_ok());
}

/// `net.fetch-stream`: the body is read as it arrives, so a plugin gets the
/// first server-sent event while the server is still sending (here it never
/// finishes), and a short body ends with `done`. The same grants as `fetch`.
#[test]
fn fetch_stream_reads_events_before_the_body_ends() {
    use std::io::{BufRead, BufReader, Write};
    let f = fixture(Limits::default());
    f.host.install_from_dir(&sample("api14"), &Consent::default()).unwrap();
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    std::thread::spawn(move || {
        for (n, stream) in listener.incoming().flatten().enumerate() {
            std::thread::spawn(move || {
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let mut line = String::new();
                while reader.read_line(&mut line).unwrap_or(0) > 0 && line != "\r\n" {
                    line.clear();
                }
                let mut stream = stream;
                let chunk = |stream: &mut std::net::TcpStream, s: &str| {
                    write!(stream, "{:x}\r\n{s}\r\n", s.len()).and_then(|()| stream.flush())
                };
                let _ = write!(
                    stream,
                    "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n"
                );
                let _ = chunk(&mut stream, "data: one\n\nevent: delta\ndata: t");
                if n == 0 {
                    // Never ends: only streaming lets the plugin see "one" in time.
                    std::thread::sleep(Duration::from_secs(30));
                    return;
                }
                let _ = chunk(&mut stream, "wo\n\n");
                let _ = write!(stream, "0\r\n\r\n");
            });
        }
    });
    let url = format!("http://localhost:{port}/events");

    let err = f.run("api14", "fetch-stream", Some(&format!("1 {url}"))).unwrap_err();
    assert!(err.contains("net:localhost") && err.contains("not granted"), "{err}");
    f.host.set_capability("api14", "net:localhost", true).unwrap();

    let started = std::time::Instant::now();
    let out = f.run("api14", "fetch-stream", Some(&format!("1 {url}"))).unwrap();
    assert_eq!(out.as_deref(), Some("200|message:one"));
    assert!(started.elapsed() < Duration::from_secs(10), "{:?}", started.elapsed());

    let out = f.run("api14", "fetch-stream", Some(&format!("3 {url}"))).unwrap();
    assert_eq!(out.as_deref(), Some("200|message:one|delta:two|done"));
}

/// A plugin's WebSocket sends `send-text` as a text frame and `send` as a binary one;
/// `send-text` is refused to a plugin declaring an API older than 1.26.
#[test]
fn websocket_text_and_binary_frames_reach_the_server() {
    use tokio_tungstenite::tungstenite::{Message, accept};
    fn frames_server() -> (String, std::thread::JoinHandle<Vec<Message>>) {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("ws://localhost:{}/socket", listener.local_addr().unwrap().port());
        let server = std::thread::spawn(move || {
            let (stream, _) = listener.accept().unwrap();
            stream.set_read_timeout(Some(Duration::from_secs(10))).unwrap();
            let mut socket = accept(stream).unwrap();
            let mut frames = Vec::new();
            while let Ok(message) = socket.read() {
                match message {
                    Message::Text(_) | Message::Binary(_) => frames.push(message),
                    Message::Close(_) => break,
                    _ => {}
                }
            }
            frames
        });
        (url, server)
    }
    fn grant(f: &Fixture) {
        f.host.set_capability("api14", "net:localhost", true).unwrap();
        f.host.set_capability("api14", "project.read", true).unwrap();
    }

    let old = fixture(Limits::default());
    old.host.install_from_dir(&sample("api14"), &Consent::default()).unwrap();
    grant(&old);
    let (url, server) = frames_server();
    let err = old.run("api14", "websocket", Some(&url)).unwrap_err();
    assert!(err.contains("net.websocket.send-text") && err.contains("1.26"), "{err}");
    drop(old);
    assert!(server.join().unwrap().is_empty());

    let f = fixture(Limits::default());
    let copy = f._tmp.path().join("api14-126");
    copy_dir(&sample("api14"), &copy);
    let manifest_path = copy.join("plugin.toml");
    let manifest = std::fs::read_to_string(&manifest_path).unwrap().replace("^1.5", "^1.26");
    std::fs::write(&manifest_path, manifest).unwrap();
    f.host.install_from_dir(&copy, &Consent::default()).unwrap();
    grant(&f);
    let (url, server) = frames_server();
    f.run("api14", "websocket", Some(&url)).unwrap();
    assert_eq!(
        server.join().unwrap(),
        [Message::Text(r#"{"type":"hello"}"#.into()), Message::Binary(b"binary".to_vec().into())]
    );
}

/// `ui.appearance()` reports what the windows last set, without a capability;
/// a plugin declaring an API older than 1.26 gets the default, light.
#[test]
fn appearance_follows_the_windows_theme() {
    let old = fixture(Limits::default());
    old.host.install_from_dir(&sample("api14"), &Consent::default()).unwrap();
    old.host.set_ui_appearance(ide_plugin::Appearance::Dark);
    assert_eq!(old.run("api14", "appearance", None).unwrap().as_deref(), Some("Light"));
    drop(old);

    let f = fixture(Limits::default());
    let copy = f._tmp.path().join("api14-126");
    copy_dir(&sample("api14"), &copy);
    let manifest_path = copy.join("plugin.toml");
    let manifest = std::fs::read_to_string(&manifest_path).unwrap().replace("^1.5", "^1.26");
    std::fs::write(&manifest_path, manifest).unwrap();
    f.host.install_from_dir(&copy, &Consent::default()).unwrap();
    assert_eq!(f.run("api14", "appearance", None).unwrap().as_deref(), Some("Light"));
    f.host.set_ui_appearance(ide_plugin::Appearance::Dark);
    assert_eq!(f.host.ui_appearance(), ide_plugin::Appearance::Dark);
    assert_eq!(f.run("api14", "appearance", None).unwrap().as_deref(), Some("Dark"));
    f.host.set_ui_appearance(ide_plugin::Appearance::Light);
    assert_eq!(f.run("api14", "appearance", None).unwrap().as_deref(), Some("Light"));
}

/// `net:ask`: a first request to a host outside the manifest asks the user
/// from an invoking window ("once" allows this request, "always" remembers
/// the host, refusal and dismissal deny). Background calls are denied without
/// a dialog, plain HTTP still needs `net.http:<host>`, and a remembered host
/// is listed in the permissions, where it can be revoked.
#[test]
fn net_ask_asks_once_remembers_always_and_revokes() {
    use ide_plugin::Prompt;
    let f = fixture(Limits::default());
    f.host.install_from_dir(&sample("api14"), &Consent::default()).unwrap();
    let (port, seen) = http_server("relay ok", |_| Duration::ZERO);
    let url = format!("http://127.0.0.1:{port}/");

    // Merely declaring an optional capability is not enough: the user must grant it.
    let err = f.run("api14", "fetch", Some(&url)).unwrap_err();
    assert!(err.contains("not granted"), "{err}");
    assert!(!f.take_events().iter().any(|(_, e)| matches!(e, PluginEvent::PromptRequested { .. })));
    f.host.set_capability("api14", "net:ask", true).unwrap();

    // Plain HTTP elsewhere stays out of the ask flow entirely.
    let err = f.run("api14", "fetch", Some("http://example.com/")).unwrap_err();
    assert!(err.contains("net.http:example.com") && err.contains("not granted"), "{err}");
    assert!(!f.take_events().iter().any(|(_, e)| matches!(e, PluginEvent::PromptRequested { .. })));

    // Background (no invoking window): denied like before, no dialog.
    let err = f.host.run_command("api14", "fetch", Some(&url), Invocation::default()).unwrap_err();
    assert!(err.message.contains("net:127.0.0.1") && err.message.contains("not granted"), "{err:?}");
    assert!(!f.take_events().iter().any(|(_, e)| matches!(e, PluginEvent::PromptRequested { .. })));
    assert!(seen.lock().is_empty(), "nothing connected");

    // From a window: the question names the full host. "Allow once" lets
    // this request through and remembers nothing.
    let (result, prompt) = net_ask_run_and_answer(&f, &url, Some(&["once"]));
    assert_eq!(result.unwrap().as_deref(), Some("relay ok"));
    assert_eq!(prompt, Prompt::NetPermission { host: "127.0.0.1".into(), session_only: false });
    assert_eq!(f.host.info_of("api14").unwrap().net_hosts, Vec::<String>::new());
    assert_eq!(seen.lock().len(), 1);

    // The next request asks again; "Always allow" remembers the host.
    let (result, prompt) = net_ask_run_and_answer(&f, &url, Some(&["always"]));
    assert_eq!(result.unwrap().as_deref(), Some("relay ok"));
    assert_eq!(prompt, Prompt::NetPermission { host: "127.0.0.1".into(), session_only: false });
    assert_eq!(f.host.info_of("api14").unwrap().net_hosts, ["127.0.0.1".to_owned()]);

    // Remembered: connecting without a dialog from a window and in the background.
    let result = f.host.run_command("api14", "fetch", Some(&url), f.inv()).map_err(|e| e.message).unwrap();
    assert_eq!(result.as_deref(), Some("relay ok"));
    let result =
        f.host.run_command("api14", "fetch", Some(&url), Invocation::default()).map_err(|e| e.message).unwrap();
    assert_eq!(result.as_deref(), Some("relay ok"));
    assert!(!f.take_events().iter().any(|(_, e)| matches!(e, PluginEvent::PromptRequested { .. })));
    assert_eq!(seen.lock().len(), 4);

    // The permissions list the host; revoking it asks again, and refusing denies.
    f.host.revoke_net_host("api14", "127.0.0.1").unwrap();
    assert_eq!(f.host.info_of("api14").unwrap().net_hosts, Vec::<String>::new());
    let (result, prompt) = net_ask_run_and_answer(&f, &url, None);
    assert_eq!(prompt, Prompt::NetPermission { host: "127.0.0.1".into(), session_only: false });
    let err = result.unwrap_err();
    assert!(err.contains("not granted"), "{err}");
    // Refusal throttles even a different host, without making any connection.
    let err = f.run("api14", "fetch", Some("https://other.example/")).unwrap_err();
    assert!(err.contains("not granted"), "{err}");
    assert!(!f.take_events().iter().any(|(_, e)| matches!(e, PluginEvent::PromptRequested { .. })));
    assert_eq!(seen.lock().len(), 4);

    f.host.uninstall("api14").unwrap();
    let ledger = ide_extension::ledger::Ledger::load(&f.plugins_dir);
    assert!(ledger.get(&ide_extension::ledger::Subject::Installed("api14".into())).is_none());
}

#[test]
fn net_ask_session_hosts_are_ephemeral_and_cleared_with_plugin_grants() {
    use ide_extension::ledger::{Ledger, Subject};
    use ide_plugin::Prompt;
    let f = fixture(Limits::default());
    f.host.set_net_hosts_session_only();
    f.host.install_from_dir(&sample("api14"), &Consent::all()).unwrap();
    let (port, seen) = http_server("session ok", |_| Duration::ZERO);
    let url = format!("http://127.0.0.1:{port}/");
    let subject = Subject::Installed("api14".into());

    for (answer, reset) in [("session", "disable"), ("always", "revoke"), ("session", "uninstall")] {
        let err = f.host.run_command("api14", "fetch", Some(&url), Invocation::default()).unwrap_err();
        assert!(err.message.contains("not granted"), "{err:?}");
        assert!(!f.take_events().iter().any(|(_, e)| matches!(e, PluginEvent::PromptRequested { .. })));

        let (result, prompt) = net_ask_run_and_answer(&f, &url, Some(&[answer]));
        assert_eq!(prompt, Prompt::NetPermission { host: "127.0.0.1".into(), session_only: true });
        assert_eq!(result.unwrap().as_deref(), Some("session ok"));
        for invocation in [f.inv(), Invocation::default()] {
            let result = f.host.run_command("api14", "fetch", Some(&url), invocation).unwrap();
            assert_eq!(result.as_deref(), Some("session ok"));
        }
        let err =
            f.host.run_command("api14", "fetch", Some("https://other.example/"), Invocation::default()).unwrap_err();
        assert!(err.message.contains("not granted"), "{err:?}");
        assert!(!f.take_events().iter().any(|(_, e)| matches!(e, PluginEvent::PromptRequested { .. })));
        assert!(f.host.info_of("api14").unwrap().net_hosts.is_empty());
        assert!(Ledger::load(&f.plugins_dir).get(&subject).unwrap().net_hosts.is_empty());

        match reset {
            "disable" => {
                f.host.set_enabled("api14", false).unwrap();
                f.host.set_enabled("api14", true).unwrap();
            }
            "revoke" => {
                f.host.set_capability("api14", "net:ask", false).unwrap();
                f.host.set_capability("api14", "net:ask", true).unwrap();
            }
            "uninstall" => {
                f.host.uninstall("api14").unwrap();
                assert!(Ledger::load(&f.plugins_dir).get(&subject).is_none());
                f.host.install_from_dir(&sample("api14"), &Consent::all()).unwrap();
            }
            _ => unreachable!(),
        }
    }
    let err = f.host.run_command("api14", "fetch", Some(&url), Invocation::default()).unwrap_err();
    assert!(err.message.contains("not granted"), "{err:?}");
    assert_eq!(seen.lock().len(), 9);
}

/// Sets a plugin's global setting value in the test workspace.
fn set_setting(f: &Fixture, plugin: &str, value: &str) {
    set_setting_value(f, plugin, "server", serde_json::Value::String(value.into()));
}

fn set_setting_value(f: &Fixture, plugin: &str, key: &str, value: serde_json::Value) {
    f.workspace.global_settings.lock().entry(plugin.to_owned()).or_default().insert(key.to_owned(), value);
}

fn approved_setting_hosts(f: &Fixture, id: &str) -> Vec<String> {
    f.host.info_of(id).unwrap().net_settings.into_iter().filter(|row| !row.http).filter_map(|row| row.host).collect()
}

fn pending_setting_hosts(f: &Fixture, id: &str) -> Vec<String> {
    f.host.info_of(id).unwrap().net_settings.into_iter().filter(|row| !row.http).filter_map(|row| row.pending).collect()
}

/// A copy of `net-setting` whose `net:setting:` grant names `key` and whose
/// schema is `settings`.
fn net_setting_package(dir: &Path, name: &str, key: &str, settings: &str) -> PathBuf {
    let pkg = dir.join(name);
    copy_dir(&sample("net-setting"), &pkg);
    let manifest = pkg.join("plugin.toml");
    let text = std::fs::read_to_string(&manifest).unwrap();
    std::fs::write(
        &manifest,
        text.replace("net:setting:server", &format!("net:setting:{key}"))
            .replace("net.http:setting:server", &format!("net.http:setting:{key}"))
            .replace("^1.18", "^1.28"),
    )
    .unwrap();
    std::fs::write(pkg.join("settings.json"), settings).unwrap();
    pkg
}

fn net_setting_of<'a>(info: &'a PluginInfo, setting: &str) -> Option<&'a PluginNetSetting> {
    info.net_settings.iter().find(|s| s.setting == setting && !s.http)
}

fn http_setting_of<'a>(info: &'a PluginInfo, setting: &str) -> Option<&'a PluginNetSetting> {
    info.net_settings.iter().find(|s| s.setting == setting && s.http)
}

/// Listing a plugin with `net:setting:` grants while a grant change refreshes the
/// pins must not deadlock: the listing reads the ledger after the plugin's state,
/// the refresh holds the ledger and then reads each plugin's state.
#[test]
fn listing_plugins_while_grants_change_does_not_deadlock() {
    let f = std::sync::Arc::new(fixture(Limits::default()));
    f.install(&sample("net-setting"));
    let (done_tx, done_rx) = std::sync::mpsc::channel();
    let lister = {
        let f = f.clone();
        std::thread::spawn(move || {
            for _ in 0..2000 {
                f.host.list(None);
            }
            done_tx.send(()).unwrap();
        })
    };
    let changer = {
        let f = f.clone();
        std::thread::spawn(move || {
            for i in 0..2000 {
                f.host.set_capability("netsetting", "net:setting:server", i % 2 == 0).unwrap();
            }
        })
    };
    done_rx.recv_timeout(Duration::from_secs(60)).expect("plugin listing deadlocked");
    changer.join().unwrap();
    lister.join().unwrap();
}

#[test]
fn setting_hosts_are_independent_and_removed_hosts_need_fresh_consent() {
    for remote in [false, true] {
        let f = fixture(Limits::default());
        if remote {
            f.host.set_net_hosts_session_only();
        }
        let id = "netsetting";
        f.install(&sample("net-setting"));
        let approved = || {
            f.host
                .info_of(id)
                .unwrap()
                .net_settings
                .into_iter()
                .filter(|row| !row.http)
                .filter_map(|row| row.host)
                .collect::<Vec<_>>()
        };
        let list = "https://A.example/path\nb.example a.example";
        set_setting(&f, id, list);
        assert_eq!(f.host.net_setting_host(id, "server", list).unwrap(), "a.example b.example");
        assert!(f.host.net_setting_host(id, "server", "a.example *").unwrap_err().message.contains("item 2"));
        for host in ["a.example", "b.example"] {
            f.host.approve_net_setting(id, "server", false, host).unwrap();
        }
        set_setting(&f, id, "b.example https://a.example/changed c.example");
        assert_eq!(approved(), ["a.example", "b.example"]);
        assert!(f.host.approve_net_setting(id, "server", false, "d.example").is_err());
        f.host.forget_net_setting(id, "server:a.example", false).unwrap();
        assert_eq!(approved(), ["b.example"]);
        set_setting(&f, id, "c.example");
        assert!(approved().is_empty());
        set_setting(&f, id, list);
        assert!(approved().is_empty());
    }
}

/// `net:setting:` grants: the host is approved in Settings, materializes while
/// the setting holds it, replaces and clears with it, and never asks at
/// request time — a pending host stays denied without a dialog (#3809).
#[test]
fn net_setting_grants_approve_replace_and_clear_with_the_setting() {
    use ide_extension::ledger::{Ledger, Subject};
    let f = fixture(Limits::default());
    f.install(&sample("net-setting"));
    let subject = Subject::Installed("netsetting".into());
    let (port, seen) = http_server("relay ok", |_| Duration::ZERO);
    let url = format!("http://127.0.0.1:{port}/");

    // Unset: denied exactly as today, unattended and attended, no dialog.
    let err = f.run("netsetting", "fetch", Some(&url)).unwrap_err();
    assert!(err.contains("net:127.0.0.1") && err.contains("not granted"), "{err}");
    let err = f.host.run_command("netsetting", "fetch", Some(&url), Invocation::default()).unwrap_err();
    assert!(err.message.contains("not granted"), "{err:?}");
    assert!(!f.take_events().iter().any(|(_, e)| matches!(e, PluginEvent::PromptRequested { .. })));
    assert_eq!(seen.lock().len(), 0);

    // Approved when the value is applied in Settings: the host materializes.
    set_setting(&f, "netsetting", &url);
    // The host the user was shown must still be the setting's value: a value
    // the plugin wrote after the dialog opened is not approved in its place.
    let err = f.host.approve_net_setting("netsetting", "server", false, "jira.corp.example").unwrap_err();
    assert!(err.message.contains("now holds 127.0.0.1"), "{err:?}");
    assert_eq!(net_setting_of(&f.host.info_of("netsetting").unwrap(), "server").unwrap().host, None);
    f.host.approve_net_setting("netsetting", "server", false, "127.0.0.1").unwrap();
    let info = f.host.info_of("netsetting").unwrap();
    let entry = net_setting_of(&info, "server").unwrap();
    assert_eq!(entry.host.as_deref(), Some("127.0.0.1"));
    assert_eq!(entry.pending, None);
    assert_eq!(seen.lock().len(), 0);
    for invocation in [f.inv(), Invocation::default()] {
        let result = f.host.run_command("netsetting", "fetch", Some(&url), invocation).unwrap();
        assert_eq!(result.as_deref(), Some("relay ok"));
    }
    assert_eq!(seen.lock().len(), 2);
    assert!(!f.take_events().iter().any(|(_, e)| matches!(e, PluginEvent::PromptRequested { .. })));
    assert_eq!(
        Ledger::load(&f.plugins_dir)
            .get(&subject)
            .unwrap()
            .setting_hosts
            .get("net:setting:server")
            .and_then(|set| set.first())
            .map(String::as_str),
        Some("127.0.0.1")
    );

    // A value that changed anywhere else is not approved: pending, and a call
    // to it is denied without a dialog — unattended and from a window.
    set_setting(&f, "netsetting", "jira.corp.example");
    let info = f.host.info_of("netsetting").unwrap();
    let entry = net_setting_of(&info, "server").unwrap();
    assert_eq!(entry.host, None);
    assert_eq!(entry.pending.as_deref(), Some("jira.corp.example"));
    let err = f.run("netsetting", "fetch", Some("http://jira.corp.example/")).unwrap_err();
    assert!(err.contains("not granted"), "{err}");
    let err = f
        .host
        .run_command("netsetting", "fetch", Some("http://jira.corp.example/"), Invocation::default())
        .unwrap_err();
    assert!(err.message.contains("not granted"), "{err:?}");
    assert!(!f.take_events().iter().any(|(_, e)| matches!(e, PluginEvent::PromptRequested { .. })));
    assert_eq!(seen.lock().len(), 2);

    // The running actor must not retain a stale setting-derived host.
    let err = f.run("netsetting", "fetch", Some(&url)).unwrap_err();
    assert!(err.contains("not granted"), "{err}");
    // The old host no longer materializes either: it is not the setting's value.
    f.host.set_enabled("netsetting", false).unwrap();
    f.host.set_enabled("netsetting", true).unwrap();
    let err = f.run("netsetting", "fetch", Some(&url)).unwrap_err();
    assert!(err.contains("not granted"), "{err}");
    assert_eq!(seen.lock().len(), 2);

    // The Approve action replaces the approval only after the user confirms it.
    f.host.approve_net_setting("netsetting", "server", false, "jira.corp.example").unwrap();
    let info = f.host.info_of("netsetting").unwrap();
    let entry = net_setting_of(&info, "server").unwrap();
    assert_eq!(entry.host.as_deref(), Some("jira.corp.example"));
    assert_eq!(entry.pending, None);
    assert_eq!(
        Ledger::load(&f.plugins_dir)
            .get(&subject)
            .unwrap()
            .setting_hosts
            .get("net:setting:server")
            .and_then(|set| set.first())
            .map(String::as_str),
        Some("jira.corp.example")
    );
    // And the old loopback host stays denied now.
    let err = f.run("netsetting", "fetch", Some(&url)).unwrap_err();
    assert!(err.contains("not granted"), "{err}");
    assert_eq!(seen.lock().len(), 2);

    // Revoking the manifest grant drops the record; granting it back asks for
    // a fresh approval.
    f.host.set_capability("netsetting", "net:setting:server", false).unwrap();
    assert!(Ledger::load(&f.plugins_dir).get(&subject).unwrap().setting_hosts.is_empty());
    f.host.set_capability("netsetting", "net:setting:server", true).unwrap();
    let info = f.host.info_of("netsetting").unwrap();
    let entry = net_setting_of(&info, "server").unwrap();
    assert_eq!(entry.host, None);
    assert_eq!(entry.pending.as_deref(), Some("jira.corp.example"));

    // Clearing the setting removes the grant.
    f.host.approve_net_setting("netsetting", "server", false, "jira.corp.example").unwrap();
    set_setting(&f, "netsetting", "");
    f.host.forget_net_setting("netsetting", "server", false).unwrap();
    assert!(Ledger::load(&f.plugins_dir).get(&subject).unwrap().setting_hosts.is_empty());
    let info = f.host.info_of("netsetting").unwrap();
    let entry = net_setting_of(&info, "server").unwrap();
    assert_eq!(entry.host, None);
    assert_eq!(entry.pending, None);
    let err = f
        .host
        .run_command("netsetting", "fetch", Some("http://jira.corp.example/"), Invocation::default())
        .unwrap_err();
    assert!(err.message.contains("not granted"), "{err:?}");
    assert_eq!(seen.lock().len(), 2);
}

/// `net.http:setting:` reaches plain HTTP on a non-loopback address; its
/// record is kept per transport, next to the HTTPS one.
#[test]
fn net_http_setting_grants_reach_plain_http_per_transport() {
    use std::io::{BufRead, BufReader, Read, Write};
    let f = fixture(Limits::default());
    f.install(&sample("net-setting"));
    // 127.0.0.2 is this machine's loopback too, but not in the loopback list
    // of `net_capability`: its plain HTTP needs the `net.http:` grant.
    // macOS only configures 127.0.0.1 on lo0 by default.
    let Ok(listener) = std::net::TcpListener::bind("127.0.0.2:0") else {
        eprintln!("skipped: 127.0.0.2 is not bound to a loopback interface here");
        return;
    };
    let port = listener.local_addr().unwrap().port();
    let url = format!("http://127.0.0.2:{port}/");
    let seen: Arc<Mutex<Vec<String>>> = Arc::default();
    {
        let seen = seen.clone();
        std::thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let mut writer = stream;
                let mut line = String::new();
                let mut len = 0;
                loop {
                    let read = reader.read_line(&mut line).unwrap_or(0);
                    if read == 0 || line == "\r\n" {
                        break;
                    }
                    if let Some(v) = line.to_ascii_lowercase().strip_prefix("content-length:") {
                        len = v.trim().parse().unwrap_or(0);
                    }
                    line.clear();
                }
                let mut req = vec![0; len];
                let _ = reader.read_exact(&mut req);
                let body = "plain ok";
                // Recorded before the reply: the client may assert as soon as it reads it.
                seen.lock().push("served".into());
                let _ = writer.write_all(
                    format!(
                        "HTTP/1.1 200 OK\r\ncontent-type: text/plain\r\ncontent-length: {}\r\n\r\n{body}",
                        body.len()
                    )
                    .as_bytes(),
                );
            }
        });
    }

    // Plain HTTP elsewhere stays out of the ask flow entirely, unattended and attended.
    let err = f.run("netsetting", "fetch", Some(&url)).unwrap_err();
    assert!(err.contains("net.http:127.0.0.2") && err.contains("not granted"), "{err}");
    assert!(!f.take_events().iter().any(|(_, e)| matches!(e, PluginEvent::PromptRequested { .. })));

    // Approved for the `net.http:` transport only: the record is its own.
    set_setting(&f, "netsetting", &url);
    f.host.approve_net_setting("netsetting", "server", true, "127.0.0.2").unwrap();
    let info = f.host.info_of("netsetting").unwrap();
    let entry = http_setting_of(&info, "server").unwrap();
    assert_eq!(entry.host.as_deref(), Some("127.0.0.2"));
    assert!(entry.http);
    // The HTTPS transport has no approval of its own: the setting's host is pending there.
    let https = net_setting_of(&info, "server").unwrap();
    assert_eq!(https.host, None);
    assert_eq!(https.pending.as_deref(), Some("127.0.0.2"));
    for invocation in [f.inv(), Invocation::default()] {
        let result = f.host.run_command("netsetting", "fetch", Some(&url), invocation).unwrap();
        assert_eq!(result.as_deref(), Some("plain ok"));
    }
    assert_eq!(seen.lock().len(), 2);
    assert!(!f.take_events().iter().any(|(_, e)| matches!(e, PluginEvent::PromptRequested { .. })));

    // A `net:` grant for the same host would not cover plain HTTP; without the
    // `net.http:` approval the request stays denied (redirect rules unchanged).
    f.host.forget_net_setting("netsetting", "server", true).unwrap();
    let err = f.host.run_command("netsetting", "fetch", Some(&url), Invocation::default()).unwrap_err();
    assert!(err.message.contains("net.http:127.0.0.2") && err.message.contains("not granted"), "{err:?}");
    assert_eq!(seen.lock().len(), 2);
}

/// On a remote host, a setting-derived approval is kept for the session only,
/// like the `net:ask` answers (#3809).
#[test]
fn net_setting_approvals_are_session_only_on_remote_hosts() {
    use ide_extension::ledger::{Ledger, Subject};
    let f = fixture(Limits::default());
    f.host.set_net_hosts_session_only();
    f.install(&sample("net-setting"));
    let subject = Subject::Installed("netsetting".into());
    let (port, seen) = http_server("session ok", |_| Duration::ZERO);
    let url = format!("http://127.0.0.1:{port}/");

    set_setting(&f, "netsetting", &url);
    f.host.approve_net_setting("netsetting", "server", false, "127.0.0.1").unwrap();
    for invocation in [f.inv(), Invocation::default()] {
        let result = f.host.run_command("netsetting", "fetch", Some(&url), invocation).unwrap();
        assert_eq!(result.as_deref(), Some("session ok"));
    }
    assert_eq!(seen.lock().len(), 2);
    assert!(Ledger::load(&f.plugins_dir).get(&subject).unwrap().setting_hosts.is_empty());

    // Nothing was written: the approval dies with the session (disable/enable).
    f.host.set_enabled("netsetting", false).unwrap();
    f.host.set_enabled("netsetting", true).unwrap();
    let err = f.host.run_command("netsetting", "fetch", Some(&url), Invocation::default()).unwrap_err();
    assert!(err.message.contains("not granted"), "{err:?}");
    assert!(!f.take_events().iter().any(|(_, e)| matches!(e, PluginEvent::PromptRequested { .. })));
    assert_eq!(seen.lock().len(), 2);
}

/// A `net:setting:` grant must name a `string` setting in the plugin's own
/// schema; checked at install like the other manifest checks (#3809).
#[test]
fn a_setting_grant_needs_a_string_setting_in_the_own_schema() {
    let f = fixture(Limits::default());
    let dir = tempfile::tempdir().unwrap();
    let pkg = dir.path().join("net-setting-bad");
    copy_dir(&sample("net-setting"), &pkg);
    let manifest = pkg.join("plugin.toml");
    let text = std::fs::read_to_string(&manifest).unwrap();
    std::fs::write(&manifest, text.replace("net:setting:server", "net:setting:missing")).unwrap();
    let err = f.host.install_from_dir(&pkg, &Consent::all()).unwrap_err();
    assert!(err.message.contains("`net:setting:missing`") && err.message.contains("string"), "{err:?}");

    let pkg = dir.path().join("net-setting-number");
    copy_dir(&sample("net-setting"), &pkg);
    let schema = pkg.join("settings.json");
    let text = std::fs::read_to_string(&schema).unwrap();
    std::fs::write(
        &schema,
        text.replace(
            "\"type\":\"string\",\"title\":\"Server\",\"default\":\"\"",
            "\"type\":\"number\",\"title\":\"Server\",\"default\":0",
        ),
    )
    .unwrap();
    let err = f.host.install_from_dir(&pkg, &Consent::all()).unwrap_err();
    assert!(err.message.contains("net:setting:server") && err.message.contains("string"), "{err:?}");
}

/// `net:setting:` may name a string array: each item is one host (#15245).
#[test]
fn net_setting_reads_hosts_from_a_string_array() {
    let f = fixture(Limits::default());
    let dir = tempfile::tempdir().unwrap();
    let pkg = net_setting_package(
        dir.path(),
        "net-setting-array",
        "servers",
        r#"{"properties":{"servers":{"type":"array","title":"Servers","default":[],"items":{"type":"string"}}}}"#,
    );
    f.install(&pkg);
    let list = serde_json::json!(["https://A.example/path", "b.example", "a.example", ""]);
    set_setting_value(&f, "netsetting", "servers", list.clone());
    assert_eq!(f.host.net_setting_host("netsetting", "servers", &list.to_string()).unwrap(), "a.example b.example");
    assert!(
        f.host
            .net_setting_host("netsetting", "servers", r#"["a.example","*"]"#)
            .unwrap_err()
            .message
            .contains("item 2")
    );
    for host in ["a.example", "b.example"] {
        f.host.approve_net_setting("netsetting", "servers", false, host).unwrap();
    }
    assert_eq!(approved_setting_hosts(&f, "netsetting"), ["a.example", "b.example"]);
}

/// Older IDEs refuse an array source, so a plugin that uses one says which API it needs.
#[test]
fn a_setting_grant_from_an_array_needs_api_1_28() {
    let f = fixture(Limits::default());
    let dir = tempfile::tempdir().unwrap();
    let pkg = net_setting_package(
        dir.path(),
        "net-setting-old",
        "servers",
        r#"{"properties":{"servers":{"type":"array","title":"Servers","default":[],"items":{"type":"string"}}}}"#,
    );
    let manifest = pkg.join("plugin.toml");
    let text = std::fs::read_to_string(&manifest).unwrap().replace("^1.28", "^1.27");
    std::fs::write(&manifest, text).unwrap();
    let err = f.host.install_from_dir(&pkg, &Consent::all()).unwrap_err();
    assert!(err.message.contains("1.28"), "{err:?}");
}

/// Object tables take hosts only from `"format": "uri"` columns; username and
/// password are never hosts, and editing them or reordering rows keeps approvals.
#[test]
fn net_setting_reads_uri_columns_and_keeps_approvals_across_other_edits() {
    let f = fixture(Limits::default());
    let dir = tempfile::tempdir().unwrap();
    let pkg = net_setting_package(
        dir.path(),
        "net-setting-table",
        "servers",
        r#"{"properties":{"servers":{"type":"array","title":"Servers","default":[],"items":{"type":"object","properties":{"url":{"type":"string","title":"URL","format":"uri","default":""},"username":{"type":"string","title":"Username","default":""},"password":{"type":"string","title":"Password","default":""}}}}}}"#,
    );
    f.install(&pkg);
    let rows = serde_json::json!([
        {"url": "https://A.example/path", "username": "alice.example", "password": "https://secret.example/"},
        {"url": "b.example", "username": "bob", "password": "p"},
        {"url": "", "username": "empty.example", "password": ""}
    ]);
    set_setting_value(&f, "netsetting", "servers", rows.clone());
    assert_eq!(f.host.net_setting_host("netsetting", "servers", &rows.to_string()).unwrap(), "a.example b.example");
    assert_eq!(pending_setting_hosts(&f, "netsetting"), ["a.example", "b.example"]);
    for host in ["a.example", "b.example"] {
        f.host.approve_net_setting("netsetting", "servers", false, host).unwrap();
    }
    assert_eq!(approved_setting_hosts(&f, "netsetting"), ["a.example", "b.example"]);

    let edited = serde_json::json!([
        {"url": "b.example", "username": "robert", "password": "changed"},
        {"url": "https://a.example/other", "username": "alice.example", "password": "n3w"},
        {"url": "", "username": "empty.example", "password": "x"}
    ]);
    set_setting_value(&f, "netsetting", "servers", edited);
    assert_eq!(approved_setting_hosts(&f, "netsetting"), ["a.example", "b.example"]);
    assert!(pending_setting_hosts(&f, "netsetting").is_empty());
}

/// An object table without a `uri` column cannot supply `net:setting:` hosts.
#[test]
fn a_setting_grant_array_table_needs_a_uri_column() {
    let f = fixture(Limits::default());
    let dir = tempfile::tempdir().unwrap();
    let pkg = net_setting_package(
        dir.path(),
        "net-setting-no-uri",
        "servers",
        r#"{"properties":{"servers":{"type":"array","title":"Servers","default":[],"items":{"type":"object","properties":{"url":{"type":"string","title":"URL","default":""},"username":{"type":"string","default":""}}}}}}"#,
    );
    let err = f.host.install_from_dir(&pkg, &Consent::all()).unwrap_err();
    assert!(err.message.contains("net:setting:servers") && err.message.contains("uri"), "{err:?}");
}

/// `fs.read:setting:<key>` grants: require a `string` setting in the plugin's own schema,
/// materialize into `fs.read:<path>` only while the setting holds the approved folder,
/// and invalidate on change, revoke, or clear (#13621).
#[test]
fn fs_read_setting_grants_approve_replace_and_clear_with_the_setting() {
    use ide_extension::ledger::{Ledger, Subject};
    let f = fixture(Limits::default());
    let dir = tempfile::tempdir().unwrap();
    let allowed_dir = dir.path().join("uploads");
    let other_dir = dir.path().join("other");
    std::fs::create_dir_all(&allowed_dir).unwrap();
    std::fs::create_dir_all(&other_dir).unwrap();
    let allowed_file = allowed_dir.join("sample.txt");
    let other_file = other_dir.join("secret.txt");
    std::fs::write(&allowed_file, "hello").unwrap();
    std::fs::write(&other_file, "secret").unwrap();

    // 1. Manifest must name a `string` setting in the plugin's own schema.
    let bad_pkg = dir.path().join("fs-setting-bad");
    copy_dir(&sample("net-setting"), &bad_pkg);
    let bad_manifest = bad_pkg.join("plugin.toml");
    let bad_text = std::fs::read_to_string(&bad_manifest)
        .unwrap()
        .replace("engines.openidea = \"^1.18\"", "engines.openidea = \"^1.27\"")
        .replace(
            "optional = [\"net:setting:server\", \"net.http:setting:server\"]",
            "optional = [\"fs.read:setting:missing\"]",
        );
    std::fs::write(&bad_manifest, bad_text).unwrap();
    let err = f.host.install_from_dir(&bad_pkg, &Consent::all()).unwrap_err();
    assert!(err.message.contains("`fs.read:setting:missing`") && err.message.contains("string"), "{err:?}");

    // 2. Valid package declaring `fs.read:setting:server` backed by its `string` setting `server`.
    let pkg = dir.path().join("fs-setting-ok");
    copy_dir(&sample("net-setting"), &pkg);
    let manifest = pkg.join("plugin.toml");
    let text = std::fs::read_to_string(&manifest)
        .unwrap()
        .replace("engines.openidea = \"^1.18\"", "engines.openidea = \"^1.27\"")
        .replace(
            "optional = [\"net:setting:server\", \"net.http:setting:server\"]",
            "optional = [\"fs.read:setting:server\"]",
        );
    std::fs::write(&manifest, text).unwrap();
    f.install(&pkg);
    let subject = Subject::Installed("netsetting".into());
    let allowed_str = allowed_dir.to_string_lossy().into_owned();
    let other_str = other_dir.to_string_lossy().into_owned();

    // Validation accepts absolute folder paths and refuses roots / relative / `..`.
    assert_eq!(f.host.fs_read_setting_path("netsetting", "server", &allowed_str).unwrap(), allowed_str);
    assert!(f.host.fs_read_setting_path("netsetting", "server", "/").is_err());
    assert!(f.host.fs_read_setting_path("netsetting", "server", "relative/dir").is_err());

    let approved_caps = |host: &ide_host::plugins::PluginHost| -> Vec<ide_extension::Capability> {
        host.info_of("netsetting")
            .unwrap()
            .fs_read_settings
            .into_iter()
            .filter_map(|entry| entry.path.map(ide_extension::Capability::FsRead))
            .collect()
    };

    // Unset: no folder is materialized, so reading a file outside the project is denied.
    assert!(ide_plugin::resolve_granted(&approved_caps(&f.host), &allowed_file.to_string_lossy()).is_err());

    // Setting written without approval stays pending and denied.
    set_setting(&f, "netsetting", &allowed_str);
    let entry = f.host.info_of("netsetting").unwrap().fs_read_settings.into_iter().next().unwrap();
    assert_eq!(entry.setting, "server");
    assert_eq!(entry.path, None);
    assert_eq!(entry.pending.as_deref(), Some(allowed_str.as_str()));
    assert!(ide_plugin::resolve_granted(&approved_caps(&f.host), &allowed_file.to_string_lossy()).is_err());

    // Approving a mismatched expected value is refused (guards against plugin self-widening).
    let err = f.host.approve_fs_read_setting("netsetting", "server", &other_str).unwrap_err();
    assert!(err.message.contains("now holds"), "{err:?}");

    // Approving the current value grants sandbox access to that folder only.
    f.host.approve_fs_read_setting("netsetting", "server", &allowed_str).unwrap();
    let entry = f.host.info_of("netsetting").unwrap().fs_read_settings.into_iter().next().unwrap();
    assert_eq!(entry.path.as_deref(), Some(allowed_str.as_str()));
    assert_eq!(entry.pending, None);
    assert_eq!(
        Ledger::load(&f.plugins_dir)
            .get(&subject)
            .unwrap()
            .setting_fs_paths
            .get("fs.read:setting:server")
            .map(String::as_str),
        Some(allowed_str.as_str())
    );
    assert!(ide_plugin::resolve_granted(&approved_caps(&f.host), &allowed_file.to_string_lossy()).is_ok());
    assert!(ide_plugin::resolve_granted(&approved_caps(&f.host), &other_file.to_string_lossy()).is_err());

    // Changing the setting immediately invalidates the old approval and requires re-approval.
    set_setting(&f, "netsetting", &other_str);
    let entry = f.host.info_of("netsetting").unwrap().fs_read_settings.into_iter().next().unwrap();
    assert_eq!(entry.path, None);
    assert_eq!(entry.pending.as_deref(), Some(other_str.as_str()));
    assert!(ide_plugin::resolve_granted(&approved_caps(&f.host), &allowed_file.to_string_lossy()).is_err());
    assert!(ide_plugin::resolve_granted(&approved_caps(&f.host), &other_file.to_string_lossy()).is_err());

    // Revoking the capability clears the ledger record; forgetting clears on empty value.
    f.host.approve_fs_read_setting("netsetting", "server", &other_str).unwrap();
    f.host.set_capability("netsetting", "fs.read:setting:server", false).unwrap();
    assert!(Ledger::load(&f.plugins_dir).get(&subject).unwrap().setting_fs_paths.is_empty());
    f.host.set_capability("netsetting", "fs.read:setting:server", true).unwrap();
    f.host.approve_fs_read_setting("netsetting", "server", &other_str).unwrap();
    set_setting(&f, "netsetting", "");
    f.host.forget_fs_read_setting("netsetting", "server").unwrap();
    assert!(Ledger::load(&f.plugins_dir).get(&subject).unwrap().setting_fs_paths.is_empty());
    let entry = f.host.info_of("netsetting").unwrap().fs_read_settings.into_iter().next().unwrap();
    assert_eq!(entry.path, None);
    assert_eq!(entry.pending, None);
}

/// Runs api14's `fetch` in its window; once the `net:ask` question arrives,
/// answers it (`None`: dismisses). Returns the command's result and the prompt.
fn net_ask_run_and_answer(
    f: &Fixture,
    url: &str,
    answer: Option<&[&str]>,
) -> (Result<Option<String>, String>, ide_plugin::Prompt) {
    std::thread::scope(|scope| {
        let running = scope.spawn(|| f.run("api14", "fetch", Some(url)));
        let deadline = Instant::now() + Duration::from_secs(10);
        let (client, prompt_id, prompt) = loop {
            let asked = f.take_events().into_iter().find_map(|(client, e)| match e {
                PluginEvent::PromptRequested { prompt_id, prompt, .. } => Some((client, prompt_id, prompt)),
                _ => None,
            });
            if let Some(asked) = asked {
                break asked;
            }
            assert!(Instant::now() < deadline && !running.is_finished(), "the fetch never asked");
            std::thread::sleep(Duration::from_millis(10));
        };
        assert_eq!(client.as_deref(), Some("main"), "asks in the window that ran the command");
        let answer = answer.map(|a| a.iter().map(|s| (*s).to_owned()).collect());
        assert!(f.host.answer_prompt(&prompt_id, answer));
        assert!(!f.host.answer_prompt(&prompt_id, None), "an answer counts once");
        (running.join().unwrap(), prompt)
    })
}

#[test]
fn api14_window_status_overrides_fall_back_and_are_withdrawn() {
    let f = fixture(Limits::default());
    f.install(&sample("api14"));
    f.run("api14", "global-status", Some("global")).unwrap();
    f.run("api14", "window-status", Some("main")).unwrap();
    let snapshot = f.host.status_snapshot("main");
    assert!(snapshot.iter().any(|i| i.window && i.item.text == "main"));
    assert!(!f.host.status_snapshot("other").iter().any(|i| i.window));
    f.run("api14", "global-status", Some("updated")).unwrap();
    f.run("api14", "remove-window-status", None).unwrap();
    assert_eq!(f.host.status_snapshot("main").len(), 1);
    assert_eq!(f.host.status_snapshot("main")[0].item.text, "updated");
    f.run("api14", "window-status", Some("override")).unwrap();
    f.host.forget_client("main");
    assert!(!f.host.status_snapshot("main").iter().any(|i| i.window));
    f.host.reopen_client("main");
    f.run("api14", "window-status", Some("again")).unwrap();
    f.host.set_enabled("api14", false).unwrap();
    assert!(f.host.status_snapshot("main").is_empty());
    assert!(f.take_events().iter().any(|(window, event)| window.as_deref() == Some("main")
        && matches!(event, PluginEvent::WindowStatusItemChanged { item: None, .. })));
}

#[test]
fn a_status_item_menu_reaches_the_ui_and_names_only_declared_commands() {
    let f = fixture(Limits::default());
    f.install(&sample("api14"));
    f.run("api14", "menu-status", Some("App: running")).unwrap();
    let item = f.host.status_snapshot("main").into_iter().find(|i| i.id == "menu").unwrap().item;
    assert_eq!(item.text, "App: running");
    assert_eq!(
        item.menu,
        [
            ide_plugin::StatusMenuEntry::Header { label: "App".into() },
            ide_plugin::StatusMenuEntry::Action {
                label: "Open".into(),
                description: Some("https://app.test".into()),
                command: "events".into(),
                argument: Some("web".into()),
            },
            ide_plugin::StatusMenuEntry::Separator,
        ]
    );
    let err = f.run("api14", "bad-menu-status", Some("changed")).unwrap_err();
    assert!(err.contains("undeclared"), "{err}");
    let item = f.host.status_snapshot("main").into_iter().find(|i| i.id == "menu").unwrap().item;
    assert_eq!(item.text, "App: running", "a refused menu changes nothing");
}

#[test]
fn api14_command_requests_preserve_window_result_and_reject_cycles() {
    let f = Arc::new(fixture(Limits::default()));
    f.install(&sample("api14"));
    assert!(f.run("api14", "execute", Some("plugin.api14.execute")).unwrap_err().contains("recursive"));
    for answer in [
        CommandAnswer::Value(Some("result".into())),
        CommandAnswer::Value(None),
        CommandAnswer::NotFound,
        CommandAnswer::Failed("action failed".into()),
    ] {
        f.take_events();
        let runner = f.clone();
        let worker = std::thread::spawn(move || runner.run("api14", "execute", Some("test.action")));
        let deadline = Instant::now() + Duration::from_secs(5);
        let request = loop {
            if let Some((window, PluginEvent::ExecuteCommand { request_id, arg, chain, .. })) =
                f.events.lock().iter().find(|(_, e)| matches!(e, PluginEvent::ExecuteCommand { .. })).cloned()
            {
                assert_eq!(window.as_deref(), Some("main"));
                assert_eq!(arg.as_deref(), Some("argument"));
                assert_eq!(chain, ["api14"]);
                break request_id;
            }
            assert!(Instant::now() < deadline);
            std::thread::sleep(Duration::from_millis(5));
        };
        assert!(!f.host.answer_command("other", &request, answer.clone()));
        assert!(f.host.answer_command("main", &request, answer.clone()));
        let result = worker.join().unwrap();
        match answer {
            CommandAnswer::Value(value) => assert_eq!(result.unwrap(), value),
            CommandAnswer::NotFound => assert!(result.unwrap_err().contains("test.action")),
            CommandAnswer::Failed(message) => assert!(result.unwrap_err().contains(&message)),
        }
    }
}

#[test]
fn api14_settings_and_input_events_use_other_and_capture_the_editor() {
    let f = fixture(Limits::default());
    f.install(&sample("api14"));
    use ide_plugin::WorkbenchEvent as E;
    f.host.post_events(Some("main"), vec![E::SettingsChanged(Vec::new())]);
    f.workspace
        .settings
        .lock()
        .insert("api14".into(), serde_json::from_value(serde_json::json!({"enabled": true})).unwrap());
    let path = to_ipc(&f.project.join("src/notes.txt"));
    f.host.post_window_events(
        "main",
        vec![
            E::SettingsChanged(vec!["another-plugin-key".into()]),
            E::FileClosed(path.clone()),
            E::InputModeChanged(ide_plugin::InputMode {
                path: path.clone(),
                mode: "visual".into(),
                sub: Some("linewise".into()),
            }),
            E::CaretMoved(ide_plugin::CaretMoved { path: path.clone(), line: 4, col: 2, settled: true }),
        ],
        Some(PluginEditor {
            path: path.clone(),
            language: "text".into(),
            selections: vec![ide_core::Range::default()],
            visible_lines: Some((10, 52)),
        }),
    );
    assert!(f.host.event_wake().wait(Duration::ZERO), "Vim mode wakes the event pump");
    f.host.flush_events();
    assert_eq!(f.host.instances(), 1, "mode changes bypass the idle batch");
    assert!(f.host.wait_events(Duration::from_secs(5)));
    let received: serde_json::Value = serde_json::from_str(&f.run("api14", "events", None).unwrap().unwrap()).unwrap();
    let events = received.as_array().unwrap();
    assert_eq!(events.len(), 5, "{received}");
    // The first synthetic post hands over the current keys ("enabled": false);
    // the second is a real diff to true. Keys come from the recomputed
    // snapshot, never from the event payload ("another-plugin-key").
    assert_eq!(events[0]["kind"], "settings-changed");
    assert_eq!(events[0]["data"], "[\"enabled\"]");
    assert_eq!(events[1]["kind"], "settings-changed");
    assert_eq!(events[1]["data"], "[\"enabled\"]");
    assert_eq!(events[3]["kind"], "input-mode-changed");
    assert_eq!(events[4]["kind"], "caret-moved");
    let caret: serde_json::Value =
        serde_json::from_str(events[4]["data"].as_str().expect("caret data is JSON")).unwrap();
    assert_eq!(caret["path"], path.as_str());
    assert_eq!(caret["line"], 4);
    assert_eq!(caret["col"], 2);
    assert_eq!(caret["settled"], true);
    assert_eq!(events[4]["editor"][0], path.as_str());
    assert_eq!(events[2]["editor"][0], path);
    assert_eq!(events[2]["editor"][1][0], serde_json::json!([0, 0, 0, 0]));
    assert_eq!(events[2]["editor"][2], serde_json::json!([10, 52]));
}

#[test]
fn input_mode_changed_does_not_wake_or_activate_unsubscribed_plugins() {
    let f = fixture(Limits::default());
    f.install(&sample("checkstyle"));
    use ide_plugin::WorkbenchEvent as E;
    let path = to_ipc(&f.project.join("src/Main.java"));
    let mode = || E::InputModeChanged(ide_plugin::InputMode { path: path.clone(), mode: "normal".into(), sub: None });
    f.host.post_window_events("main", vec![E::FileSaved(path.clone()), mode()], None);
    assert!(!f.host.event_wake().wait(Duration::ZERO), "no input-mode subscriber, so pump stays asleep");
    f.host.flush_events();
    assert_eq!(f.host.instances(), 0, "idle unsubscribed plugin still waits for IDLE_BATCH");

    f.install(&sample("api14"));
    f.host.post_window_events("main", vec![mode()], None);
    assert!(f.host.event_wake().wait(Duration::ZERO), "input-mode subscriber wakes the pump");
    f.host.flush_events();
    assert_eq!(f.host.instances(), 1, "only the input-mode subscriber activates immediately");

    f.host.flush_events_at(Instant::now() + Duration::from_secs(2));
    assert_eq!(f.host.instances(), 2, "ordinary idle plugin still activates after IDLE_BATCH");
    assert!(f.host.wait_events(Duration::from_secs(5)));
}

#[cfg(unix)]
#[test]
fn api14_ipc_echo_checks_the_grant_in_the_wasm_binding() {
    use std::io::{Read, Write};
    let f = fixture(Limits::default());
    let pkg = f._tmp.path().join("api14-package");
    copy_dir(&sample("api14"), &pkg);
    let path = f._tmp.path().join("echo.sock");
    let manifest = pkg.join("plugin.toml");
    let text = std::fs::read_to_string(&manifest)
        .unwrap()
        .replace("ipc:$TMPDIR/api14-*", &format!("ipc:{}", f._tmp.path().join("*.sock").display()));
    std::fs::write(manifest, text).unwrap();
    f.install(&pkg);
    let listener = std::os::unix::net::UnixListener::bind(&path).unwrap();
    let worker = std::thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        let mut bytes = [0; 4];
        stream.read_exact(&mut bytes).unwrap();
        stream.write_all(&bytes).unwrap();
    });
    assert_eq!(f.run("api14", "ipc", path.to_str()).unwrap().as_deref(), Some("echo"));
    worker.join().unwrap();
    f.host.set_capability("api14", &format!("ipc:{}", f._tmp.path().join("*.sock").display()), false).unwrap();
    assert!(f.run("api14", "ipc", path.to_str()).unwrap_err().contains("not granted"));
}

/// A helper that accepts the connection and then never answers: the read waits as long as the
/// call's budget allows and returns empty to the guest, instead of running into the deadline and
/// trapping the instance (which would count as a crash and eventually fail the plugin).
#[cfg(unix)]
#[test]
fn ipc_read_from_a_stalled_peer_returns_to_the_guest_without_a_crash() {
    let f = fixture(Limits {
        timeout: Duration::from_millis(600),
        max_failures: 3,
        restart_backoff: Duration::ZERO,
        ..Limits::default()
    });
    let pkg = f._tmp.path().join("api14-stalled-ipc");
    copy_dir(&sample("api14"), &pkg);
    let manifest = pkg.join("plugin.toml");
    let text = std::fs::read_to_string(&manifest)
        .unwrap()
        .replace("ipc:$TMPDIR/api14-*", &format!("ipc:{}", f._tmp.path().join("*.sock").display()));
    std::fs::write(manifest, text).unwrap();
    f.install(&pkg);
    let path = f._tmp.path().join("stalled.sock");
    let listener = std::os::unix::net::UnixListener::bind(&path).unwrap();
    let held = Arc::new(Mutex::new(Vec::new()));
    let keep = held.clone();
    std::thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            keep.lock().push(stream);
        }
    });
    // The fixture reads with a 2 s timeout, longer than the whole call may take.
    for _ in 0..4 {
        assert_eq!(f.run("api14", "ipc", path.to_str()).unwrap().as_deref(), Some(""));
    }
    let info = f.host.info_of("api14").unwrap();
    assert_eq!(info.status, PluginStatus::Active);
    assert_eq!(info.stats.crashes, 0);
    assert_eq!(held.lock().len(), 4);
}

#[test]
fn api14_oauth_wait_excludes_the_call_budget_and_closes_after_redirect() {
    use std::io::{Read, Write};
    let f = Arc::new(fixture(Limits { timeout: Duration::from_millis(200), ..Limits::default() }));
    f.install(&sample("api14"));
    let runner = f.clone();
    let worker = std::thread::spawn(move || runner.run("api14", "oauth", None));
    let deadline = Instant::now() + Duration::from_secs(5);
    let uri = loop {
        if let Some((_, PluginEvent::OutputChanged { text: Some(text), .. })) = f
            .events
            .lock()
            .iter()
            .find(|(_, e)| matches!(e, PluginEvent::OutputChanged { channel, .. } if channel == "oauth"))
            .cloned()
        {
            break text;
        }
        assert!(Instant::now() < deadline);
        std::thread::sleep(Duration::from_millis(5));
    };
    assert!(uri.starts_with("http://127.0.0.1:"));
    std::thread::sleep(Duration::from_millis(300));
    let authority = uri.strip_prefix("http://").unwrap().split('/').next().unwrap();
    let mut stream = std::net::TcpStream::connect(authority).unwrap();
    stream.write_all(b"GET /oauth/callback?code=a%2Bb&state=test HTTP/1.1\r\nHost: localhost\r\n\r\n").unwrap();
    let mut response = String::new();
    stream.read_to_string(&mut response).unwrap();
    assert!(response.contains("You can close this tab"));
    assert_eq!(worker.join().unwrap().unwrap().as_deref(), Some("code=a%2Bb&state=test"));
    assert!(std::net::TcpStream::connect(authority).is_err());
    f.run("api14", "global-status", Some("still running")).unwrap();
}

#[cfg(unix)]
#[test]
fn settings_reapproves_only_the_reviewed_file_in_its_original_scope() {
    use ide_extension::ledger::{Ledger, Subject};
    use std::os::unix::fs::PermissionsExt;
    let f = fixture(Limits::default());
    let id = "test.checkstyle";
    let program = "checkstyle";
    let cap = "process:checkstyle";
    f.install(&sample("checkstyle"));
    let global = f.project.join("custom-checkstyle");
    let project = f.project.join("project-checkstyle");
    let root = Some(f.project.as_path());
    for (scope, file) in [(None, &global), (root, &project)] {
        std::fs::write(file, "#!/bin/sh\nexit 0\n").unwrap();
        std::fs::set_permissions(file, std::fs::Permissions::from_mode(0o755)).unwrap();
        f.host.choose_program(id, cap, scope, Some(file)).unwrap();
        assert!(matches!(f.host.inspect_program(id, program, scope).unwrap(), Some(PluginProgram::Ready { .. })));
        std::fs::write(file, "#!/bin/sh\nexit 1\n").unwrap();
    }
    let changed = |scope, file: &Path| {
        let Some(PluginProgram::Changed { path, revision, .. }) = f.host.inspect_program(id, program, scope).unwrap()
        else {
            panic!("expected a changed executable")
        };
        assert_eq!(path.as_ref(), file);
        revision
    };
    let global_revision = changed(None, &global);
    let project_revision = changed(root, &project);
    assert!(f.host.reapprove_program(id, program, root, &global_revision).is_err());
    assert!(f.host.reapprove_program(id, program, Some(&f.plugins_dir), &project_revision).is_err());
    assert!(f.host.program_for_project(id, program, root).is_err());
    f.host.reapprove_program(id, program, root, &project_revision).unwrap();
    assert_eq!(f.host.program_for_project(id, program, root).unwrap(), project);
    assert!(f.host.program_for(id, program).is_err());

    // A second replacement invalidates the dialog, even at the same path.
    std::fs::write(&global, "#!/bin/sh\nexit 2\n").unwrap();
    assert!(f.host.reapprove_program(id, program, None, &global_revision).is_err());
    assert!(f.host.program_for(id, program).is_err());
    f.host.reapprove_program(id, program, None, &changed(None, &global)).unwrap();
    let ledger = Ledger::load(&f.plugins_dir);
    let subject = Subject::Installed(id.into());
    let process = ide_extension::Capability::Process(program.into());
    assert_eq!(ledger.program_choice(&subject, &process), Some(global.as_path()));
    assert_eq!(ledger.check_binary(&subject, &process).unwrap(), global);
    assert_eq!(ledger.check_binary_in_project(&subject, &process, root).unwrap(), project);

    std::fs::remove_file(&project).unwrap();
    assert!(matches!(f.host.inspect_program(id, program, root).unwrap(), Some(PluginProgram::Unavailable { .. })));
    assert!(f.host.reapprove_program(id, program, root, &project_revision).is_err());
    std::fs::write(&global, "#!/bin/sh\nexit 3\n").unwrap();
    let pending = changed(None, &global);
    f.host.set_capability(id, cap, false).unwrap();
    assert!(f.host.reapprove_program(id, program, None, &pending).is_err());
    assert!(f.host.inspect_program(id, program, None).unwrap().is_none());
    assert!(f.host.program_for(id, program).is_err());
}

#[cfg(unix)]
#[test]
fn api14_executable_choices_are_pinned_per_project_and_reset_revalidates() {
    use std::os::unix::fs::PermissionsExt;
    let f = fixture(Limits::default());
    let package = f._tmp.path().join("api14-process");
    copy_dir(&sample("api14"), &package);
    let manifest = package.join("plugin.toml");
    let text =
        std::fs::read_to_string(&manifest).unwrap().replace("optional = [", "optional = [\"process:api14-tool\", ");
    std::fs::write(manifest, text).unwrap();
    f.install(&package);
    let executable = |name: &str| {
        let path = f._tmp.path().join(format!("{name}-bin"));
        std::fs::write(&path, format!("#!/bin/sh\nprintf '{name}'\n")).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        path.canonicalize().unwrap()
    };
    let global = executable("global");
    let project = executable("project");
    f.host.choose_program("api14", "process:api14-tool", None, Some(&global)).unwrap();
    f.host.choose_program("api14", "process:api14-tool", Some(&f.project), Some(&project)).unwrap();
    assert_eq!(f.host.program_for("api14", "api14-tool").unwrap(), global);
    assert_eq!(f.host.program_for_project("api14", "api14-tool", Some(&f.project)).unwrap(), project);
    for command in ["process-run", "process-run-command", "process-start"] {
        assert_eq!(f.run("api14", command, None).unwrap().as_deref(), Some("project"));
        let invocation = Invocation { client: Some("global".into()), ..Invocation::default() };
        assert_eq!(f.host.run_command("api14", command, None, invocation).unwrap().as_deref(), Some("global"));
    }
    f.run("api14", "terminal", None).unwrap();
    assert!(
        f.take_events().iter().any(
            |(_, e)| matches!(e, PluginEvent::OpenTerminal { program, .. } if program.as_ref() == project.as_path())
        )
    );
    f.run("api14", "log", None).unwrap();
    assert!(
        f.take_events()
            .iter()
            .any(|(_, e)| matches!(e, PluginEvent::OpenLogTab { log, .. } if log.program == "api14-tool"))
    );
    let unrelated = f._tmp.path().join("unrelated");
    assert_eq!(f.host.program_for_project("api14", "api14-tool", Some(&unrelated)).unwrap(), global);
    std::fs::write(&project, "changed").unwrap();
    assert!(f.host.program_for_project("api14", "api14-tool", Some(&f.project)).is_err());
    f.host.choose_program("api14", "process:api14-tool", Some(&f.project), None).unwrap();
    assert_eq!(f.host.program_for_project("api14", "api14-tool", Some(&f.project)).unwrap(), global);
    f.host.choose_program("api14", "process:api14-tool", Some(&f.project), Some(&project)).unwrap();
    std::fs::write(&global, "changed").unwrap();
    f.host.choose_program("api14", "process:api14-tool", Some(&f.project), None).unwrap();
    assert!(
        !f.host.info_of("api14").unwrap().capabilities.iter().find(|c| c.id == "process:api14-tool").unwrap().granted
    );
}

#[cfg(unix)]
fn execution_fixture() -> Arc<Fixture> {
    use std::os::unix::fs::PermissionsExt;
    let f = Arc::new(fixture(Limits { idle_timeout: Some(Duration::from_millis(50)), ..Limits::default() }));
    f.install(&sample("execution"));
    std::fs::write(f.project.join("execution.marker"), "").unwrap();
    let executable = f._tmp.path().join("execution-bin");
    std::fs::write(&executable, "#!/bin/sh\nprintf '%s\n' \"$@\"\n").unwrap();
    std::fs::set_permissions(&executable, std::fs::Permissions::from_mode(0o755)).unwrap();
    f.host.choose_program("execution", "process:execution-tool", Some(&f.project), Some(&executable)).unwrap();
    f
}

#[cfg(unix)]
fn execution_request(f: &Arc<Fixture>, command: &str) -> (String, WindowRequest) {
    let command = command.to_owned();
    let runner = f.clone();
    let worker = std::thread::spawn(move || runner.run("execution", &command, None));
    let mut request = None;
    assert!(eventually(|| {
        for (client, event) in f.take_events() {
            if let PluginEvent::WindowRequest { request_id, request: r, .. } = event {
                assert_eq!(client.as_deref(), Some("main"));
                request = Some((request_id, r));
            }
        }
        request.is_some()
    }));
    let (request_id, request) = request.unwrap();
    assert!(!f.host.answer_command("second", &request_id, CommandAnswer::Value(None)));
    if !request_id.is_empty() {
        assert!(f.host.answer_command("main", &request_id, CommandAnswer::Value(None)));
    }
    let id = worker.join().unwrap().unwrap().unwrap_or_default();
    (id, request)
}

#[cfg(unix)]
#[test]
fn api14_stage3_runs_and_terminals_deliver_exactly_one_exit_after_idle_reclamation() {
    let f = execution_fixture();
    let (run, request) = execution_request(&f, "run");
    assert!(matches!(request, WindowRequest::Run { config, .. } if config.args == ["test", "appended"]));
    assert!(f.run("execution", "debug", None).unwrap_err().contains("debugger"));
    let (terminal, _) = execution_request(&f, "terminal");
    assert_eq!(execution_request(&f, "terminal").0, terminal);
    assert!(f.run("execution", "write", None).unwrap_err().contains("running terminal"));
    std::thread::sleep(Duration::from_millis(100));
    f.host.tick();
    assert_eq!(f.host.instances(), 0);
    assert!(!f.host.finish_operation("second", &run, Some(2), false));
    assert!(f.host.finish_operation("main", &run, Some(2), true));
    assert!(!f.host.finish_operation("main", &run, Some(2), true));
    assert!(f.host.finish_operation("main", &terminal, None, true));
    assert!(!f.host.finish_operation("main", &terminal, Some(0), false));
    f.host.flush_events_at(Instant::now() + Duration::from_secs(3));
    assert!(eventually(|| f.host.wait_events(Duration::from_secs(1))));
    let events: serde_json::Value =
        serde_json::from_str(&f.run("execution", "events", None).unwrap().unwrap()).unwrap();
    let events = events.as_array().unwrap();
    assert_eq!(events.len(), 2);
    assert_eq!(events[0]["kind"], "run-exited");
    let data: serde_json::Value = serde_json::from_str(events[0]["data"].as_str().unwrap()).unwrap();
    assert_eq!(data["id"], run);
    assert_eq!(data["killed"], true);
    assert_eq!(events[1]["kind"], "terminal-exited");
    assert!(f.run("execution", "write", None).unwrap_err().contains("running terminal"));
}

#[cfg(unix)]
#[test]
fn api14_stage3_configurations_test_results_and_content_actions_use_real_exports() {
    let f = execution_fixture();
    f.host.refresh_run_configurations(&f.project);
    let configs = f.host.run_detection().detect(&f.project);
    assert!(configs.iter().any(|c| c.id == "plugin:execution:dynamic"
        && c.is_test
        && c.extras.params.get("framework").map(String::as_str) == Some("plugin")
        && c.env.get("OPENIDEA_EXECUTION_FIXTURE").map(String::as_str) == Some("1")
        && c.extras.params.get("debugLanguage").map(String::as_str) == Some("python")));
    let worker = configs.iter().find(|c| c.id == "plugin:execution:worker").unwrap();
    assert_eq!(worker.extras.params.get("debugAttach").map(String::as_str), Some("dotnet"));
    assert_eq!(worker.extras.params.get("debugAttachContains").map(String::as_str), Some("Worker.dll"));
    assert!(worker.env.is_empty() && !worker.is_test);
    let built = configs.iter().find(|c| c.id == "plugin:execution:built").unwrap();
    assert_eq!(built.command, "execution-tool");
    assert_eq!(built.args, ["run", "app"]);
    assert_eq!(built.debug_adapter.as_deref(), Some("codelldb"));
    let prepared = f.host.prepare_debug_run("main", built.clone()).unwrap();
    assert_eq!(prepared.command, f.project.join("build/app").to_string_lossy());
    let plan: serde_json::Value = serde_json::from_str(&prepared.extras.params["plugin.launchBuilt"]).unwrap();
    assert_eq!(plan["program"], "execution-tool");
    assert_eq!(plan["args"], serde_json::json!(["build", "app"]));
    assert!(prepared.args.is_empty());

    assert_eq!(
        f.host.parse_test_results("main", "plugin:execution:dynamic", "batch".into()).unwrap().unwrap().len(),
        3
    );
    let (_, request) = execution_request(&f, "content");
    assert!(matches!(request, WindowRequest::ContentTab { tab } if tab.key == "config"));
    f.take_events();
    let action = ide_plugin::ContentTabAction {
        request_id: "ct-1".into(),
        key: "config".into(),
        action: "save".into(),
        content: "edited".into(),
    };
    assert!(f.host.content_tab_action("second", "execution", action.clone()).is_err());
    f.host.content_tab_action("main", "execution", action).unwrap();
    f.host.flush_events_at(Instant::now() + Duration::from_secs(3));
    assert!(eventually(|| {
        f.events.lock().iter().any(|(client, event)| client.as_deref() == Some("main") && matches!(event, PluginEvent::ContentTabReply { request_id, reply, .. } if request_id == "ct-1" && reply.saved == Some(true)))
    }));
    assert!(f.host.parse_test_results("main", "plugin:execution:dynamic", "trap".into()).unwrap().is_none());
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn a_standalone_diff_keeps_the_plugin_alive_until_its_last_session_closes() {
    let f = execution_fixture();
    let open = |key| {
        f.run("execution", "review", Some(key)).unwrap();
        f.take_events()
            .into_iter()
            .find_map(|(_, event)| match event {
                PluginEvent::OpenReviewDiff { session, .. } => Some(session),
                _ => None,
            })
            .unwrap()
    };
    let first = open("revision-1");
    let second = open("revision-2");
    f.host.close_diff_review("main", &first);
    tokio::time::sleep(Duration::from_millis(120)).await;
    f.host.tick();
    assert_eq!(f.host.instances(), 1);
    f.host.close_diff_review("main", &second);
    f.host.tick();
    assert_eq!(f.host.instances(), 0);
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn opening_the_same_review_diff_again_reuses_its_session() {
    use ide_plugin::{DiffReviewAction, ReviewSide};

    let f = execution_fixture();
    f.take_events();
    let open = |arg| {
        f.run("execution", "review", Some(arg)).unwrap();
        f.take_events()
            .into_iter()
            .find_map(|(_, event)| match event {
                PluginEvent::OpenReviewDiff { session, review, .. } => Some((session, review.threads.len())),
                _ => None,
            })
            .unwrap()
    };
    let (first, threads) = open("revision-1");
    assert_eq!(threads, 0);
    // The same key, path and diff: the same session, so the desktop reuses its tab.
    assert_eq!(open("revision-1").0, first);
    // A new revision, or a different diff under the same key, gets its own session.
    let (other, _) = open("revision-2");
    assert_ne!(other, first);
    let (changed, _) = open("revision-1:first\nchanged");
    assert!(changed != first && changed != other);

    let host = &f.host;
    let send = |session: String, action| async move {
        let response = host.diff_review_action("main", &session, action);
        tokio::pin!(response);
        loop {
            tokio::select! {
                result = &mut response => break result.unwrap(),
                _ = tokio::time::sleep(Duration::from_millis(10)) => {
                    host.flush_events_at(Instant::now() + Duration::from_secs(3));
                }
            }
        }
    };
    let comment = DiffReviewAction::Comment { side: ReviewSide::Left, start: 0, end: 0, body: "Why?".into() };
    send(first.clone(), comment).await;
    // Reopening carries the plugin's new threads, and the session accepts actions on them.
    assert_eq!(open("revision-1"), (first.clone(), 1));
    let resolved = send(first.clone(), DiffReviewAction::SetResolved { thread: "0".into(), resolved: true }).await;
    assert!(resolved.threads[0].resolved);

    // Once its tab is closed, the next open starts a new session.
    f.host.close_diff_review("main", &first);
    assert_ne!(open("revision-1").0, first);
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn a_review_diff_routes_only_valid_actions_to_its_owner() {
    use ide_plugin::{DiffReviewAction, ReviewSide};

    let f = execution_fixture();
    f.take_events();
    f.run("execution", "review", None).unwrap();
    let session = f
        .take_events()
        .into_iter()
        .find_map(|(client, event)| {
            let PluginEvent::OpenReviewDiff { plugin_id, session, path, review, .. } = event else { return None };
            assert_eq!(client.as_deref(), Some("main"));
            assert_eq!(plugin_id, "execution");
            assert_eq!(path, "src/review.rs");
            assert!(review.can_comment);
            Some(session)
        })
        .unwrap();
    let comment =
        |end| DiffReviewAction::Comment { side: ReviewSide::Left, start: 0, end, body: "Check both lines".into() };
    assert!(f.host.diff_review_action("other", &session, comment(1)).await.is_err());
    assert!(f.host.diff_review_action("main", &session, comment(2)).await.is_err());
    f.host.close_diff_review("other", &session);
    let resolve = DiffReviewAction::SetResolved { thread: "0".into(), resolved: true };
    assert!(f.host.diff_review_action("main", &session, resolve.clone()).await.is_err());

    // Drive the same event queue as the desktop while waiting for the Wasm reply.
    let send = |action| async {
        let response = f.host.diff_review_action("main", &session, action);
        tokio::pin!(response);
        loop {
            tokio::select! {
                result = &mut response => break result.unwrap(),
                _ = tokio::time::sleep(Duration::from_millis(10)) => {
                    f.host.flush_events_at(Instant::now() + Duration::from_secs(3));
                }
            }
        }
    };
    let created = send(comment(1)).await;
    let t = &created.threads[0];
    assert_eq!((t.side, t.start, t.end), (ReviewSide::Left, 0, 1));
    assert_eq!(t.comments[0].body, "Check both lines");
    let replied = send(DiffReviewAction::Reply { thread: "0".into(), body: "Done".into() }).await;
    assert_eq!(replied.threads[0].comments[1].body, "Done");
    assert!(send(resolve.clone()).await.threads[0].resolved);
    assert!(f.host.diff_review_action("main", &session, resolve).await.is_err());
    // Closing the tab cancels queued work before it reaches the plugin's persistent store.
    let pending = f.host.diff_review_action("main", &session, comment(0));
    tokio::pin!(pending);
    tokio::select! {
        biased;
        result = &mut pending => panic!("action should be pending: {result:?}"),
        _ = std::future::ready(()) => {}
    }
    assert!(f.host.diff_review_action("main", &session, comment(0)).await.is_err());
    f.host.close_diff_review("main", &session);
    assert!(pending.await.is_err());
    assert!(f.host.diff_review_action("main", &session, comment(0)).await.is_err());
    assert!(f.host.wait_events(Duration::from_secs(3)));
    f.run("execution", "review", None).unwrap();
    assert!(f.take_events().into_iter().any(|(_, e)| {
        matches!(e, PluginEvent::OpenReviewDiff { review, at: None, .. } if review.threads.len() == 1)
    }));
}

#[cfg(unix)]
#[test]
fn a_review_diff_can_open_at_a_line_and_requires_api_1_25() {
    let f = execution_fixture();
    f.take_events();
    f.run("execution", "review-at", None).unwrap();
    assert!(f.take_events().into_iter().any(|(client, event)| {
        client.as_deref() == Some("main")
            && matches!(
                event,
                PluginEvent::OpenReviewDiff {
                    plugin_id,
                    path,
                    at: Some(ide_plugin::DiffPosition { line: 1, side: ide_plugin::ReviewSide::Left }),
                    ..
                } if plugin_id == "execution" && path == "src/review.rs"
            )
    }));

    // A plugin declaring API 1.24 is rejected on `views.open-review-diff-at`, while `open-review-diff` still works.
    let old = fixture(Limits::default());
    let copy = old._tmp.path().join("execution-124");
    copy_dir(&sample("execution"), &copy);
    let manifest_path = copy.join("plugin.toml");
    let manifest = std::fs::read_to_string(&manifest_path).unwrap().replace("^1.25", "^1.24");
    std::fs::write(&manifest_path, manifest).unwrap();
    let info = old.install(&copy);
    assert!(info.error.is_none(), "{:?}", info.error);
    let err = old.run("execution", "review-at", None).unwrap_err();
    assert!(err.contains("views.open-review-diff-at") && err.contains("1.25"), "{err}");
    old.run("execution", "review", None).unwrap();
}

#[cfg(unix)]
#[test]
fn a_plugin_command_opens_a_diff_in_its_window() {
    let f = execution_fixture();
    f.take_events();
    f.run("execution", "diff", None).unwrap();
    f.host.flush_events_at(Instant::now() + Duration::from_secs(3));
    assert!(eventually(|| {
        f.events.lock().iter().any(|(client, event)| {
            client.as_deref() == Some("main")
                && matches!(event, PluginEvent::OpenDiff { plugin_id, diff, file_name, .. }
                    if plugin_id == "execution"
                        && diff.left.as_deref() == Some("before\n")
                        && diff.right.as_deref() == Some("after\n")
                        && diff.title.as_deref() == Some("Review")
                        && file_name.as_deref() == Some("src/review.rs"))
        })
    }));
}

#[test]
fn api14_fixture_exports_test_selection() {
    let f = fixture(Limits::default());
    f.install(&sample("api14"));
    assert_eq!(
        f.host.select_tests("main", "plugin:api14:tests", vec![vec!["Suite".into(), "Test".into()]]).unwrap(),
        Some(vec!["Suite::Test".into()])
    );
}

#[cfg(unix)]
#[test]
fn api14_test_selection_uses_owned_config_ids_and_name_paths() {
    let f = execution_fixture();
    f.host.refresh_run_configurations(&f.project);
    for id in ["dynamic", "detected"] {
        assert_eq!(
            f.host
                .select_tests(
                    "main",
                    &format!("plugin:execution:{id}"),
                    vec![vec!["Suite".into(), "Test".into()], vec!["Other".into()]]
                )
                .unwrap(),
            Some(vec![id.into(), "Suite::Test".into(), "Other".into()])
        );
    }
    assert_eq!(f.host.select_tests("main", "plugin:execution:dynamic", vec![vec!["none".into()]]).unwrap(), None);
    assert_eq!(f.host.select_tests("main", "cargo:test", vec![vec!["Test".into()]]).unwrap(), None);
    assert_eq!(f.host.select_tests("main", "plugin:execution:dynamic", vec![]).unwrap(), None);
}

#[cfg(unix)]
#[test]
fn api14_test_selection_traps_and_timeouts_are_unsupported() {
    for failure in ["trap", "timeout"] {
        let f = execution_fixture();
        f.host.refresh_run_configurations(&f.project);
        let started = Instant::now();
        assert_eq!(f.host.select_tests("main", "plugin:execution:dynamic", vec![vec![failure.into()]]).unwrap(), None);
        // Selection is a user action: bounded by the command budget, not the edit path.
        assert!(started.elapsed() < Limits::default().timeout + Duration::from_secs(2));
    }
}

#[cfg(unix)]
#[test]
fn api14_stage3_terminal_calls_are_denied_without_process_grants() {
    let f = execution_fixture();
    f.host.set_capability("execution", "process:execution-tool", false).unwrap();
    assert!(f.run("execution", "terminal", None).unwrap_err().contains("not granted"));
}

/// API 1.15: a plugin pushes line-end labels whose hover is Markdown, and clears them.
#[test]
fn markdown_decorations_publish_a_hover_card_and_clear() {
    let f = fixture(Limits::default());
    f.install(&sample("decorations"));
    f.run("decorations", "publish", Some("src/notes.txt")).unwrap();
    let sets = f.host.decoration_sets();
    let set = &sets["decorations"][0];
    assert_eq!((set.set_id.as_str(), set.tree), ("example", false));
    assert_eq!(set.items.len(), 1);
    assert_eq!(set.items[0].style, "highlight");
    assert_eq!(set.items[0].after.as_deref(), Some(" + model-x"));
    assert_eq!(
        set.items[0].markdown_hover.as_deref(),
        Some("**model-x** generated this line\n\n- prompt: add a greeting")
    );
    f.run("decorations", "clear", None).unwrap();
    assert!(f.host.decoration_sets()["decorations"].is_empty());
}

/// API 1.17: `set-styled` items carry their own colors, normalized by the host, and replace
/// the set's earlier kind of items.
#[test]
fn styled_decorations_carry_normalized_colors() {
    let f = fixture(Limits::default());
    f.install(&sample("decorations"));
    f.run("decorations", "publish", Some("src/notes.txt")).unwrap();
    f.run("decorations", "styled", Some("src/notes.txt")).unwrap();
    let sets = f.host.decoration_sets();
    let set = &sets["decorations"][0];
    assert_eq!(set.set_id, "example");
    let colors: Vec<_> = set.items.iter().map(|d| (d.style.as_str(), d.colors.clone().unwrap())).collect();
    assert_eq!(
        colors,
        [
            (
                "",
                ide_plugin::DecorationColors { foreground: Some("#1a1a1a".into()), background: Some("#ffeb3b".into()) }
            ),
            ("", ide_plugin::DecorationColors { foreground: None, background: Some("#00e5ff80".into()) }),
        ]
    );
    f.run("decorations", "clear", None).unwrap();
}

/// API 1.21: a missing `project.read` grant is an error the plugin can handle, not a trap.
#[test]
fn ungranted_actionable_decoration_is_denied_not_trapped() {
    let f = fixture(Limits::default());
    let pkg = f._tmp.path().join("decorations-no-project-read");
    copy_dir(&sample("decorations"), &pkg);
    let manifest = pkg.join("plugin.toml");
    let text = std::fs::read_to_string(&manifest).unwrap();
    let text = text.replace("required = [\"project.read\"]", "required = []");
    std::fs::write(&manifest, text).unwrap();
    f.install(&pkg);
    let err = f.host.run_command("decorations", "actionable", Some("src/notes.txt"), f.inv()).unwrap_err();
    assert_eq!(err.kind, ErrorKind::PermissionDenied, "{err:?}");
    assert!(err.message.contains("project.read"), "{err:?}");
    let info = f.host.info_of("decorations").unwrap();
    assert_eq!((info.status, info.stats.crashes), (PluginStatus::Active, 0), "the instance lives on");
    assert_eq!(info.stats.errors, 0, "a missing grant is not the plugin failing");
}

#[test]
fn editor_notices_follow_files_and_do_not_collide_with_range_decorations() {
    let f = fixture(Limits::default());
    f.install(&sample("decorations"));
    let run = |command, path| f.run("decorations", command, path).unwrap();
    let sets = || f.host.decoration_sets().remove("decorations").unwrap_or_default();
    let a = Some("src/notes.txt");
    let b = Some("other.txt");
    std::fs::write(f.project.join("other.txt"), "other").unwrap();
    assert!(f.run("decorations", "notice", Some("../escape")).is_err());
    run("publish", a);
    run("notice", a);
    run("notice", b);
    assert_eq!(sets().len(), 3);
    run("clear", None);
    assert_eq!(sets().len(), 2);
    f.take_events();
    run("clear-notice", a);
    let current = sets();
    assert_eq!(current.len(), 1);
    assert_eq!(current[0].path.0, f.project.join("other.txt"));
    let notice = current[0].notice.as_ref().unwrap();
    assert_eq!(notice.source, "Decoration example");
    assert_eq!(notice.content.actions[0].command, "continue");
    assert_eq!(notice.content.actions[0].argument.as_deref(), b);
    assert!(
        f.take_events().iter().any(|(window, e)| window.is_none()
            && matches!(e, PluginEvent::DecorationsChanged { sets, .. } if sets == &current))
    );
    run("notice", a);
    run("clear-notice", None);
    assert!(sets().is_empty());
    run("notice", a);
    f.host.reload("decorations").unwrap();
    assert!(sets().is_empty());
    run("notice", a);
    f.host.set_enabled("decorations", false).unwrap();
    assert!(sets().is_empty());
    f.host.set_enabled("decorations", true).unwrap();
    run("notice", a);
    f.host.uninstall("decorations").unwrap();
    assert!(sets().is_empty());
}

#[test]
fn editor_notices_require_api_1_27_and_project_read() {
    let old = fixture(Limits::default());
    install_decorations_for_api(&old, "^1.26");
    let denied = fixture(Limits::default());
    let pkg = denied._tmp.path().join("notice-gate");
    copy_dir(&sample("decorations"), &pkg);
    let path = pkg.join("plugin.toml");
    let mut manifest: toml::Table = std::fs::read_to_string(&path).unwrap().parse().unwrap();
    manifest["capabilities"]["required"] = toml::Value::Array(Vec::new());
    std::fs::write(path, toml::to_string(&manifest).unwrap()).unwrap();
    denied.install(&pkg);
    for (f, expected) in [(old, "new in plugin API 1.27"), (denied, "project.read")] {
        for cmd in ["notice", "clear-notice"] {
            let err = f.run("decorations", cmd, Some("src/notes.txt")).unwrap_err();
            assert!(err.contains(expected), "{err}");
        }
        assert!(f.host.decoration_sets().is_empty());
    }
}

/// API 1.21: with the grant the actionable set reaches storage and `DecorationsChanged`
/// carries the actions, each naming a command the plugin declares.
#[test]
fn actionable_decorations_reach_storage_and_carry_actions() {
    let f = fixture(Limits::default());
    f.install(&sample("decorations"));
    f.take_events();
    f.run("decorations", "actionable", Some("src/notes.txt")).unwrap();
    let sets = f.host.decoration_sets();
    let set = &sets["decorations"][0];
    assert_eq!((set.set_id.as_str(), set.tree), ("example", false));
    assert_eq!(set.items.len(), 1);
    assert_eq!(set.items[0].actions.len(), 1);
    let action = &set.items[0].actions[0];
    assert_eq!((action.label.as_str(), action.command.as_str()), ("Continue", "continue"));
    assert_eq!(action.argument.as_deref(), Some("more"));
    let carried = f
        .take_events()
        .into_iter()
        .find_map(|(_, e)| match e {
            PluginEvent::DecorationsChanged { plugin_id, sets } if plugin_id == "decorations" => Some(sets),
            _ => None,
        })
        .expect("DecorationsChanged emitted");
    assert_eq!(carried[0].items[0].actions[0].command, "continue");
}

/// API 1.25: the EasyMotion example labels every word on screen over the text, then
/// jumps to the chosen one and withdraws the labels.
#[test]
fn inline_labels_mark_word_starts_then_clear_after_the_jump() {
    let f = fixture(Limits::default());
    f.install(&sample("easymotion"));
    let editor = f.workspace.open("src/notes.txt", &[(0, 0, 0, 0)]);
    f.take_events();
    let inv = Invocation { editor: Some(editor.clone()), ..f.inv() };
    let at = f.host.run_command("easymotion", "jump", Some("s"), inv).map_err(|e| e.message).unwrap();
    assert_eq!(at.as_deref(), Some("0:4"), "the second label is the second word");
    let shown = f
        .take_events()
        .into_iter()
        .find_map(|(_, e)| match e {
            PluginEvent::DecorationsChanged { plugin_id, sets } if plugin_id == "easymotion" && !sets.is_empty() => {
                Some(sets)
            }
            _ => None,
        })
        .expect("labels were shown");
    let labels: Vec<_> = shown[0]
        .items
        .iter()
        .map(|d| (d.label.as_deref().unwrap(), d.range.start.line, d.range.start.col, d.range.start == d.range.end))
        .collect();
    assert_eq!(labels, [("a", 0, 0, true), ("s", 0, 4, true), ("d", 0, 8, true), ("f", 1, 0, true), ("g", 1, 5, true)]);
    assert!(f.host.decoration_sets().get("easymotion").is_none_or(|s| s.is_empty()), "cleared after the jump");
}

/// The labels point into the text they were drawn on: an edit while the input box is open cancels the jump.
#[test]
fn inline_label_jump_is_cancelled_when_the_text_changes_while_asking() {
    let f = fixture(Limits::default());
    f.install(&sample("easymotion"));
    let editor = f.workspace.open("src/notes.txt", &[(0, 0, 0, 0)]);
    f.take_events();
    let err = std::thread::scope(|scope| {
        let running = scope.spawn(|| f.run_in(&editor, "easymotion", "jump"));
        let (id, prompt) = prompt_in_window(&f, "main");
        assert!(matches!(prompt, ide_plugin::Prompt::Input { multiline: false, .. }));
        f.workspace.type_text("src/notes.txt", "typed ");
        assert!(f.host.answer_prompt(&id, Some(vec!["s".into()])));
        running.join().unwrap().unwrap_err()
    });
    assert!(err.contains("document changed"), "{err}");
    assert!(f.host.decoration_sets().get("easymotion").is_none_or(|s| s.is_empty()), "cleared");
}

/// API 1.21: an action whose command the plugin does not declare fails the whole call.
#[test]
fn actionable_decoration_with_undeclared_command_fails() {
    let f = fixture(Limits::default());
    f.install(&sample("decorations"));
    let err = f.run("decorations", "actionable-bad", Some("undeclared src/notes.txt")).unwrap_err();
    assert!(err.contains("no-such-command"), "{err}");
    assert!(f.host.decoration_sets().get("decorations").is_none_or(|s| s.is_empty()), "nothing is stored");
}

/// API 1.21: action bounds (count, label, tooltip, argument) fail the whole call and change nothing.
#[test]
fn actionable_decoration_bounds_are_enforced() {
    let f = fixture(Limits::default());
    f.install(&sample("decorations"));
    for (mode, needle) in [
        ("9", "at most 8 actions"),
        ("empty-label", "label"),
        ("big-label", "label"),
        ("control-label", "label"),
        ("big-tooltip", "tooltip"),
        ("big-arg", "argument"),
    ] {
        let err = f.run("decorations", "actionable-bad", Some(&format!("{mode} src/notes.txt"))).unwrap_err();
        assert!(err.contains(needle), "{mode}: {err}");
        assert!(f.host.decoration_sets().get("decorations").is_none_or(|s| s.is_empty()), "{mode}: nothing is stored");
    }
}

/// API 1.21: a pre-1.21 `engines.openidea` is refused by `require_api`, not trapped.
#[test]
fn actionable_decoration_requires_api_1_21() {
    let f = fixture(Limits::default());
    install_decorations_for_api(&f, "^1.17");
    let err = f.run("decorations", "actionable", Some("src/notes.txt")).unwrap_err();
    assert!(err.contains("set engines.openidea"), "{err}");
    assert!(err.contains("1.21"), "{err}");
    let info = f.host.info_of("decorations").unwrap();
    assert_eq!((info.status, info.stats.crashes), (PluginStatus::Active, 0), "the instance lives on");
}

/// API 1.26: font decorations carry typography overrides; unset dimensions stay
/// unset, an empty override is dropped, and a style may be empty when font is set.
#[test]
fn font_decorations_carry_typography_and_partial_overrides() {
    let f = fixture(Limits::default());
    f.install(&sample("decorations"));
    f.take_events();
    f.run("decorations", "fonts", Some("src/notes.txt")).unwrap();
    let sets = f.host.decoration_sets();
    let set = &sets["decorations"][0];
    assert_eq!((set.set_id.as_str(), set.tree), ("example", false));
    assert_eq!(set.items.len(), 3);
    let full = ide_plugin::DecorationFont {
        family: Some(ide_plugin::DecorationFontFamily::Editor),
        size_percent: Some(150),
        weight: Some(ide_plugin::DecorationFontWeight::Bold),
        style: Some(ide_plugin::DecorationFontStyle::Italic),
    };
    assert_eq!(set.items[0].font, Some(full.clone()));
    assert_eq!(set.items[1].style, "", "an empty style is allowed when the item carries a font");
    assert_eq!(
        set.items[1].font,
        Some(ide_plugin::DecorationFont {
            weight: Some(ide_plugin::DecorationFontWeight::Semibold),
            ..Default::default()
        })
    );
    assert_eq!(set.items[2].font, None, "an empty font override is dropped");
    let carried = f
        .take_events()
        .into_iter()
        .find_map(|(_, e)| match e {
            PluginEvent::DecorationsChanged { plugin_id, sets } if plugin_id == "decorations" => Some(sets),
            _ => None,
        })
        .expect("DecorationsChanged emitted");
    assert_eq!(carried[0].items[0].font, Some(full));
    f.run("decorations", "clear", None).unwrap();
    assert!(f.host.decoration_sets()["decorations"].is_empty());
}

/// API 1.26: inline labels carry typography overrides and their colors normalize as usual.
#[test]
fn label_fonts_carry_typography_and_colors() {
    let f = fixture(Limits::default());
    f.install(&sample("decorations"));
    f.run("decorations", "label-fonts", Some("src/notes.txt")).unwrap();
    let sets = f.host.decoration_sets();
    let set = &sets["decorations"][0];
    assert_eq!(set.items.len(), 2);
    assert_eq!(set.items[0].label.as_deref(), Some("a"));
    assert_eq!(set.items[0].range.start, ide_core::Pos { line: 0, col: 0 });
    assert_eq!(set.items[0].range.start, set.items[0].range.end);
    assert_eq!(
        set.items[0].colors,
        Some(ide_plugin::DecorationColors { foreground: Some("#101010".into()), background: Some("#fafafa".into()) })
    );
    assert_eq!(
        set.items[0].font,
        Some(ide_plugin::DecorationFont {
            family: Some(ide_plugin::DecorationFontFamily::Ui),
            size_percent: Some(80),
            weight: Some(ide_plugin::DecorationFontWeight::Medium),
            style: Some(ide_plugin::DecorationFontStyle::Normal),
        })
    );
    assert_eq!(set.items[1].label.as_deref(), Some("s"));
    assert_eq!(set.items[1].range.start, ide_core::Pos { line: 0, col: 4 });
    assert_eq!(set.items[1].colors, None);
    assert_eq!(
        set.items[1].font,
        Some(ide_plugin::DecorationFont { style: Some(ide_plugin::DecorationFontStyle::Italic), ..Default::default() })
    );
}

/// API 1.26: a font size outside 50-200% fails the whole call and stores nothing.
#[test]
fn font_decoration_size_bounds_are_enforced() {
    let f = fixture(Limits::default());
    f.install(&sample("decorations"));
    for mode in ["small", "large"] {
        let err = f.run("decorations", "fonts-bad", Some(&format!("{mode} src/notes.txt"))).unwrap_err();
        assert!(err.contains("50-200"), "{mode}: {err}");
        assert!(f.host.decoration_sets().get("decorations").is_none_or(|s| s.is_empty()), "{mode}: nothing is stored");
    }
}

/// API 1.26: a pre-1.26 `engines.openidea` is refused by `require_api` for font calls, not trapped.
#[test]
fn font_decorations_require_api_1_26() {
    let f = fixture(Limits::default());
    install_decorations_for_api(&f, "^1.25");
    let err = f.run("decorations", "fonts", Some("src/notes.txt")).unwrap_err();
    assert!(err.contains("set engines.openidea"), "{err}");
    assert!(err.contains("1.26"), "{err}");
    let info = f.host.info_of("decorations").unwrap();
    assert_eq!((info.status, info.stats.crashes), (PluginStatus::Active, 0), "the instance lives on");
}

// ─── Project window groups ────────────────────────────────────────────────────
// A group's container root holds only `.openidea` metadata; the files live in
// the member projects. The plugin surface reaches them like the editor and the
// language servers do.

/// A real host over a project window group with the members `alpha` (holding a
/// nested `inner` member, for deepest resolution) and `beta`.
struct GroupFixture {
    base: PathBuf,
    host: Arc<Host>,
    plugins: Arc<PluginHost>,
    root: PathBuf,
    alpha: PathBuf,
    inner: PathBuf,
    beta: PathBuf,
    _runtime: tokio::runtime::Runtime,
    _tmp: tempfile::TempDir,
}

impl GroupFixture {
    fn new() -> Self {
        Self::with(false)
    }

    /// `alpha` opened as a project with `beta` attached to it: `root` is `alpha`.
    fn attached() -> Self {
        Self::with(true)
    }

    fn with(attached: bool) -> Self {
        let tmp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(tmp.path()).unwrap();
        let (alpha, beta) = (base.join("alpha"), base.join("beta"));
        let root = if attached { alpha.clone() } else { base.join("workspace") };
        let inner = alpha.join("inner");
        for dir in [alpha.join("src"), inner.join("mappers"), beta.join("src")] {
            std::fs::create_dir_all(dir).unwrap();
        }
        if attached {
            ide_workspace::workspace::Workspace::attach(&root, "Alpha", vec![alpha.clone(), beta.clone()])
        } else {
            let members = vec![alpha.clone(), inner.clone(), beta.clone()];
            ide_workspace::workspace::Workspace::save(&root, "Group", members, true)
        }
        .unwrap();
        std::fs::write(alpha.join("src/needle.php"), "alpha needle\n").unwrap();
        std::fs::write(inner.join("mappers/route.idx"), "def route:item\nref route:item\n").unwrap();
        std::fs::write(beta.join("src/Notes.txt"), "beta needle\n").unwrap();
        std::fs::write(base.join("secret.txt"), "top secret").unwrap();

        let runtime = tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build().unwrap();
        let host = Arc::new(Host::new(HostConfig {
            config_dir: base.join("config"),
            data_dir: base.join("data"),
            local_data_dir: base.join("data"),
            languages: Arc::new(ide_language::LanguageRegistry::load(None).unwrap()),
            syntax: Arc::default(),
            sink_for: Box::new(|_| Arc::new(ide_core::NullSink)),
            owner: |w| w,
            runtime: runtime.handle().clone(),
            project_environment: false,
        }));
        for dir in [&root, &alpha, &beta] {
            host.trust.decide(dir, true, false).unwrap();
        }
        {
            let _guard = runtime.enter();
            let project = host.open_project("main", &root).unwrap();
            assert!(project.index.wait_idle(Duration::from_secs(30)));
        }
        let plugins = Arc::new(
            PluginHost::new(base.join("plugins"), Arc::new(|_: Option<&str>, _| {}), Limits::default()).unwrap(),
        );
        plugins.set_workspace(Some(Arc::new(HostWorkspace(Arc::downgrade(&host)))));
        plugins.set_project_policy(Arc::new(|_| true));
        Self { base, host, plugins, root, alpha, inner, beta, _runtime: runtime, _tmp: tmp }
    }

    /// Runs an installed plugin's `command` with `root` (default: the group
    /// container) as the invoking project.
    fn run(&self, id: &str, command: &str, arg: Option<&str>, root: Option<&Path>) -> Result<Option<String>, String> {
        let inv = Invocation {
            client: Some("main".into()),
            workspace_root: Some(ide_core::canonicalize(root.unwrap_or(&self.root)).unwrap()),
            ..Default::default()
        };
        self.plugins.run_command(id, command, arg, inv).map_err(|e| e.message)
    }

    /// Installs `dir` with everything granted.
    fn install(&self, dir: &Path) {
        self.plugins.install_from_dir(dir, &Consent::all()).unwrap();
    }

    /// The roots the plugin surface lists, sorted and deduplicated.
    fn listed_roots(&self) -> Vec<PathBuf> {
        HostWorkspace(Arc::downgrade(&self.host)).projects()
    }
}

impl Drop for GroupFixture {
    fn drop(&mut self) {
        self.host.close_project("main");
    }
}

/// `projects()` lists the members with their own roots, and the member roots of
/// the container are exactly the workspace manifest's.
#[test]
fn projects_list_the_workspace_members() {
    let f = GroupFixture::new();
    assert_eq!(
        f.listed_roots(),
        [f.alpha.clone(), f.inner.clone(), f.beta.clone(), f.root.clone()]
            .iter()
            .map(|p| ide_core::canonicalize(p).unwrap())
            .collect::<Vec<_>>()
    );
    assert_eq!(
        HostWorkspace(Arc::downgrade(&f.host)).member_roots(&f.root),
        [f.alpha.clone(), f.inner.clone(), f.beta.clone()]
            .iter()
            .map(|p| ide_core::canonicalize(p).unwrap())
            .collect::<Vec<_>>()
    );
    // A member has no members of its own.
    assert!(HostWorkspace(Arc::downgrade(&f.host)).member_roots(&f.alpha).is_empty());
}

/// `project-of(path)` resolves to the deepest member project containing the
/// path, where the container and every member appear.
#[test]
fn project_of_resolves_to_the_deepest_workspace_member() {
    let f = GroupFixture::new();
    f.install(&sample("path-events"));
    let project =
        |path: &Path| f.run("test.path-events", "project", Some(path.to_str().unwrap()), None).unwrap().unwrap();
    assert_eq!(project(&f.alpha.join("src/needle.php")), to_ipc(&f.alpha));
    // The nested member, not its containing member.
    assert_eq!(project(&f.inner.join("mappers/route.idx")), to_ipc(&f.inner));
    assert_eq!(project(&f.beta.join("src/Notes.txt")), to_ipc(&f.beta));
    // The container itself is still a project.
    assert_eq!(project(&f.root), to_ipc(&f.root));
    // And a path in no project resolves to none.
    assert!(
        f.run("test.path-events", "project", Some(f.base.join("secret.txt").to_str().unwrap()), None)
            .unwrap()
            .is_none()
    );
}

/// `project.read` and `project.write` reach the member files through the
/// group's project, and never leave the group's roots.
#[test]
fn project_reads_and_writes_reach_workspace_members() {
    let f = GroupFixture::new();
    f.install(&misbehave_with(f._tmp.path(), "misbehave-group-writer", "project.write"));
    let notes = f.beta.join("src/Notes.txt");
    assert_eq!(f.run("misbehave", "read", Some(notes.to_str().unwrap()), None).unwrap().unwrap(), "beta needle\n");
    // Writing into a member creates its missing parent directories.
    let fresh = f.beta.join("src/generated/mapper.xml");
    f.run("misbehave", "projwrite", Some(fresh.to_str().unwrap()), None).unwrap();
    assert_eq!(std::fs::read_to_string(&fresh).unwrap(), "written inside the project\n");
    // `ctx.project()` is still the group's project.
    assert_eq!(f.run("misbehave", "root", None, None).unwrap().unwrap(), to_ipc(&f.root));
    // What is outside every root of the group stays refused, unwritten.
    let outside = f.base.join("secret.txt");
    let err = f.run("misbehave", "read", Some(outside.to_str().unwrap()), None).unwrap_err();
    assert!(err.contains("outside the project root"), "{err}");
    let err = f.run("misbehave", "projwrite", Some(outside.to_str().unwrap()), None).unwrap_err();
    assert!(err.contains("outside the project root"), "{err}");
    assert_eq!(std::fs::read_to_string(outside).unwrap(), "top secret");
    // A member-scoped project reads its own files only: its root is the member.
    assert_eq!(f.run("misbehave", "read", Some("src/Notes.txt"), Some(&f.beta)).unwrap().unwrap(), "beta needle\n");
}

/// Find in Files covers the members: search from the container finds member
/// matches, a member-scoped project sees only its own.
#[test]
fn project_search_reaches_workspace_members() {
    let f = GroupFixture::new();
    f.install(&sample("api14"));
    let search = |root: &Path, needle: &str| f.run("api14", "search-text", Some(needle), Some(root)).unwrap().unwrap();
    // From the container: matches in the members come through.
    let all = search(&f.root, "needle");
    assert!(all.contains("needle.php"), "{all}");
    assert!(all.contains("Notes.txt"), "{all}");
    // The container holds no sources: `.openidea` metadata never matches.
    assert!(!all.contains("workspace.json"), "{all}");
    // From a member: only that member's matches.
    let own = search(&f.beta, "needle");
    assert!(own.contains("Notes.txt"), "{own}");
    assert!(!own.contains("needle.php"), "{own}");
    // What is outside every root is never found.
    assert!(!search(&f.root, "top secret").contains("secret.txt"));
}

/// The same holds for projects attached to an open one, whose own root comes first in
/// the workspace.
#[test]
fn attached_projects_are_reached_like_workspace_members() {
    let f = GroupFixture::attached();
    let host = HostWorkspace(Arc::downgrade(&f.host));
    assert_eq!(f.listed_roots(), [f.alpha.clone(), f.beta.clone()]);
    assert_eq!(host.member_roots(&f.root), std::slice::from_ref(&f.beta));

    f.install(&sample("path-events"));
    let notes = f.beta.join("src/Notes.txt");
    let project =
        |path: &Path| f.run("test.path-events", "project", Some(path.to_str().unwrap()), None).unwrap().unwrap();
    assert_eq!(project(&f.alpha.join("src/needle.php")), to_ipc(&f.alpha));
    assert_eq!(project(&notes), to_ipc(&f.beta));

    f.install(&misbehave_pkg());
    assert_eq!(f.run("misbehave", "read", Some(notes.to_str().unwrap()), None).unwrap().unwrap(), "beta needle\n");
    let outside = f.base.join("secret.txt");
    let err = f.run("misbehave", "read", Some(outside.to_str().unwrap()), None).unwrap_err();
    assert!(err.contains("outside the project root"), "{err}");

    f.install(&sample("api14"));
    let search = |root: &Path| f.run("api14", "search-text", Some("needle"), Some(root)).unwrap().unwrap();
    let all = search(&f.root);
    assert!(all.contains("needle.php") && all.contains("Notes.txt"), "{all}");
    assert!(!search(&f.beta).contains("needle.php"));
}

/// The document-indexer covers member files: discovery offers them, indexing
/// one publishes its navigation, and files outside the group stay out.
#[test]
fn document_indexer_covers_workspace_members() {
    let f = GroupFixture::new();
    f.install(&sample("indexer"));
    let mapping = f.inner.join("mappers/route.idx");
    // Discovery: the member file is in the window's project scope.
    let files = f
        ._runtime
        .block_on(ide_host::plugins::index_ops::plugin_navigation_files(&f.host, &f.plugins, "main"))
        .unwrap();
    assert!(files.paths.iter().any(|p| p.0 == mapping), "{:?}", files.paths);
    // Indexing the member file through the window's project publishes it: the
    // open document is indexed at its version, like an editor click resolves.
    let project = f.host.project("main").unwrap();
    let doc = project.documents.open(&mapping).unwrap();
    f._runtime
        .block_on(ide_host::plugins::index_ops::plugin_navigation_index(
            &f.host,
            &f.plugins,
            "main",
            vec![mapping.clone()],
            ide_core::RequestId::next(),
        ))
        .unwrap();
    let result = f
        .plugins
        .navigation_at(&f.root, &mapping, doc.version, ide_core::Pos::new(1, 5), Some("main"), |_| None)
        .unwrap();
    assert_eq!(result.targets[0].path.0, mapping);
    // A file outside the group is never offered, and indexing skips it.
    let outside = f.base.join("escape.idx");
    std::fs::write(&outside, "def outside:item\n").unwrap();
    let files = f
        ._runtime
        .block_on(ide_host::plugins::index_ops::plugin_navigation_files(&f.host, &f.plugins, "main"))
        .unwrap();
    assert!(!files.paths.iter().any(|p| p.0 == outside), "{:?}", files.paths);
    f._runtime
        .block_on(ide_host::plugins::index_ops::plugin_navigation_index(
            &f.host,
            &f.plugins,
            "main",
            vec![outside.clone()],
            ide_core::RequestId::next(),
        ))
        .unwrap();
    assert!(f.plugins.navigation_at(&f.root, &outside, 1, ide_core::Pos::new(0, 4), Some("main"), |_| None).is_none());
}

/// Advisory #4: `project.write` (Medium) must not reach VCS metadata such as `.git/hooks` or
/// `.git/config`, which git runs as code; the `.git` is inside the project root, so root
/// confinement alone does not stop it.
#[test]
fn project_write_cannot_reach_git_metadata() {
    let f = fixture(Limits::default());
    let init = std::process::Command::new("git").current_dir(&f.project).args(["init", "-q"]).output().unwrap();
    assert!(init.status.success(), "git init");
    f.install(&misbehave_with(f._tmp.path(), "misbehave-project-writer", "project.write"));
    // The grant works for an ordinary path, so each refusal below is the `.git` rule and nothing else.
    assert_eq!(f.run("misbehave", "projwrite", Some("src/fresh.txt")).unwrap(), None);
    for rel in [".git/hooks/pre-commit", ".git/config", ".GIT/config", "src/../.git/config"] {
        let before = std::fs::read(f.project.join(rel)).ok();
        let err = f.run("misbehave", "projwrite", Some(rel)).unwrap_err();
        assert!(err.contains("git's own files"), "{rel}: {err}");
        assert_eq!(std::fs::read(f.project.join(rel)).ok(), before, "{rel}");
    }
}

/// In a linked worktree or a submodule `.git` is a file naming the real git folder. Replacing it,
/// under any name that opens it, would point git at a folder of the plugin's choosing or leave the
/// checkout without a repository.
#[test]
fn project_write_cannot_replace_the_git_file_of_a_linked_worktree() {
    let f = fixture(Limits::default());
    let pointer = f.project.join(".git");
    let gitdir = "gitdir: /elsewhere/.git/worktrees/project\n";
    std::fs::write(&pointer, gitdir).unwrap();
    f.install(&misbehave_with(f._tmp.path(), "misbehave-project-writer", "project.write"));
    assert_eq!(f.run("misbehave", "projwrite", Some("src/fresh.txt")).unwrap(), None);
    let mut spellings = vec![".git", ".GIT", ".git.", ".git ", ".git::$DATA"];
    // Windows opens a file by its short name too, on a volume that keeps them.
    if cfg!(windows) && f.project.join("GIT~1").exists() {
        spellings.extend(["GIT~1", "git~1", "GIT~1.", "GIT~1 ", "GIT~1::$DATA"]);
    } else {
        eprintln!("short name not tried: this volume keeps none");
    }
    for rel in spellings {
        let err = f.run("misbehave", "projwrite", Some(rel)).unwrap_err();
        // On Windows a stream name is refused before the path is looked at at all; elsewhere a colon
        // is an ordinary character and the `.git` rule applies.
        let refused =
            if cfg!(windows) && rel.contains(':') { "file streams are not allowed" } else { "git's own files" };
        assert!(err.contains(refused), "{rel}: {err}");
        assert_eq!(std::fs::read_to_string(&pointer).unwrap(), gitdir, "{rel}");
    }
}

#[cfg(unix)]
#[test]
fn process_timeout_returns_guest_error_without_disabling_plugin() {
    use std::os::unix::fs::PermissionsExt;
    let f = fixture(Limits {
        timeout: Duration::from_millis(120),
        max_failures: 3,
        restart_backoff: Duration::ZERO,
        ..Limits::default()
    });
    let package = f._tmp.path().join("api14-slow-proc");
    copy_dir(&sample("api14"), &package);
    let manifest = package.join("plugin.toml");
    let text =
        std::fs::read_to_string(&manifest).unwrap().replace("optional = [", "optional = [\"process:api14-tool\", ");
    std::fs::write(manifest, text).unwrap();
    f.install(&package);

    let slow = f._tmp.path().join("slow-tool");
    std::fs::write(&slow, "#!/bin/sh\nsleep 5\n").unwrap();
    std::fs::set_permissions(&slow, std::fs::Permissions::from_mode(0o755)).unwrap();
    let slow = slow.canonicalize().unwrap();
    f.host.choose_program("api14", "process:api14-tool", Some(&f.project), Some(&slow)).unwrap();

    // Even past `max_failures` (3), external subprocess timeouts unwind as guest errors
    // instead of poisoning the Wasm instance and disabling the plugin for the session.
    for _ in 0..4 {
        let err = f.run("api14", "process-run", None).unwrap_err();
        assert!(err.contains("api14-tool timed out"), "{err}");
    }
    let info = f.host.info_of("api14").unwrap();
    assert_eq!(info.status, PluginStatus::Active);
    assert_eq!(info.stats.crashes, 0);
}

#[cfg(unix)]
#[test]
fn process_stdout_accepts_large_payloads_and_reports_overflow_explicitly() {
    use std::os::unix::fs::PermissionsExt;
    let f = fixture(Limits { timeout: Duration::from_secs(10), ..Limits::default() });
    let package = f._tmp.path().join("api14-large-proc");
    copy_dir(&sample("api14"), &package);
    let manifest = package.join("plugin.toml");
    let text =
        std::fs::read_to_string(&manifest).unwrap().replace("optional = [", "optional = [\"process:api14-tool\", ");
    std::fs::write(manifest, text).unwrap();
    f.install(&package);

    let medium_bytes = 5 * 1024 * 1024;
    let medium = f._tmp.path().join("medium-tool");
    std::fs::write(&medium, "#!/bin/sh\ndd if=/dev/zero bs=1048576 count=5 2>/dev/null | tr '\\0' 'x'\n").unwrap();
    std::fs::set_permissions(&medium, std::fs::Permissions::from_mode(0o755)).unwrap();
    let medium = medium.canonicalize().unwrap();
    f.host.choose_program("api14", "process:api14-tool", Some(&f.project), Some(&medium)).unwrap();
    let out = f.run("api14", "process-run", None).unwrap().unwrap();
    assert_eq!(out.len(), medium_bytes);

    let huge = f._tmp.path().join("huge-tool");
    std::fs::write(&huge, "#!/bin/sh\ndd if=/dev/zero bs=1048576 count=17 2>/dev/null | tr '\\0' 'x'\n").unwrap();
    std::fs::set_permissions(&huge, std::fs::Permissions::from_mode(0o755)).unwrap();
    let huge = huge.canonicalize().unwrap();
    f.host.choose_program("api14", "process:api14-tool", Some(&f.project), Some(&huge)).unwrap();
    let err = f.run("api14", "process-run", None).unwrap_err();
    assert!(err.contains("stdout exceeded 16 MiB limit"), "{err}");
    assert_eq!(f.host.info_of("api14").unwrap().stats.crashes, 0);
}

/// A link already in the project is written through, so it is judged by where it points.
#[cfg(unix)]
#[test]
fn project_write_judges_a_link_by_its_target() {
    let f = fixture(Limits::default());
    let config = f.project.join(".git").join("config");
    std::fs::create_dir(f.project.join(".git")).unwrap();
    std::fs::write(&config, "[core]\n").unwrap();
    let secret = f._tmp.path().join("secret.txt");
    std::os::unix::fs::symlink(&config, f.project.join("alias")).unwrap();
    std::os::unix::fs::symlink(&secret, f.project.join("escape")).unwrap();
    f.install(&misbehave_with(f._tmp.path(), "misbehave-project-writer", "project.write"));

    // A folder that is not there, in front of the link, does not keep it from being followed.
    for rel in ["alias", "missing/../alias"] {
        let err = f.run("misbehave", "projwrite", Some(rel)).unwrap_err();
        assert!(err.contains("git's own files"), "{rel}: {err}");
        assert_eq!(std::fs::read_to_string(&config).unwrap(), "[core]\n", "{rel}");
    }
    for rel in ["escape", "missing/../escape"] {
        let err = f.run("misbehave", "projwrite", Some(rel)).unwrap_err();
        assert!(err.contains("outside the project root"), "{rel}: {err}");
        assert_eq!(std::fs::read_to_string(&secret).unwrap(), "top secret", "{rel}");
    }
}

/// A plugin reaches a running language server only with `lsp:<server>`, in a trusted
/// project, and only with the server's own methods (API 1.9).
#[test]
fn language_server_requests_need_the_servers_grant_and_its_own_methods() {
    use serde_json::json;
    let f = fixture(Limits::default());
    let pkg = repo().join("crates/ide-plugin/tests/fixtures/lsp-requests");
    let id = "test.lsp-requests";
    let info = f.install(&pkg);
    assert!(info.capabilities.iter().any(|c| c.id == "lsp:mock" && c.granted && c.risk == ide_extension::Risk::High));

    // The request and its JSON params reach the server; its answer comes back as JSON.
    let answer = f.run(id, "request", Some(r#"{"verb":"GET"}"#)).unwrap().unwrap();
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&answer).unwrap(),
        json!({ "method": "mock/routes", "params": { "verb": "GET" } })
    );
    assert_eq!(f.run(id, "notify", None).unwrap(), None);
    assert_eq!(
        *f.workspace.server_messages.lock(),
        [("mock/routes".to_owned(), Some(json!({ "verb": "GET" })), false), ("mock/changed".to_owned(), None, true)]
    );

    // Params that are not JSON and LSP's own methods stop at the host.
    assert!(f.run(id, "request", Some("{")).unwrap_err().contains("params are not JSON"));
    assert!(f.run(id, "standard", None).unwrap_err().contains("not one of the server's own methods"));
    assert_eq!(f.workspace.server_messages.lock().len(), 2);

    // The grant names one server: another one is denied, not merely absent.
    let err = f.host.run_command(id, "ungranted", None, f.inv()).unwrap_err();
    assert_eq!(err.kind, ErrorKind::PermissionDenied, "{err:?}");
    assert!(err.message.contains("lsp:other"), "{err:?}");

    // Without the grant the call is denied and nothing is sent.
    f.host.set_capability(id, "lsp:mock", false).unwrap();
    let err = f.host.run_command(id, "request", None, f.inv()).unwrap_err();
    assert_eq!(err.kind, ErrorKind::PermissionDenied, "{err:?}");
    assert!(err.message.contains("lsp:mock"), "{err:?}");
    f.host.set_capability(id, "lsp:mock", true).unwrap();
    f.run(id, "request", None).unwrap();

    // A server acts on the project's files: not in an untrusted project.
    let mut untrusted = TestWorkspace::new(&f.project);
    Arc::get_mut(&mut untrusted).unwrap().trusted = false;
    f.host.set_workspace(Some(untrusted.clone()));
    let err = f.host.run_command(id, "request", None, f.inv()).unwrap_err();
    assert_eq!(err.kind, ErrorKind::PermissionDenied, "{err:?}");
    assert!(untrusted.server_messages.lock().is_empty());
    assert_eq!(f.host.info_of(id).unwrap().stats.crashes, 0);
}

/// The grant is new in API 1.9: an older `engines.openidea` can't ask for it.
#[test]
fn the_language_server_grant_needs_api_1_9() {
    let f = fixture(Limits::default());
    let tmp = tempfile::tempdir().unwrap();
    let pkg = tmp.path().join("lsp-requests");
    copy_dir(&repo().join("crates/ide-plugin/tests/fixtures/lsp-requests"), &pkg);
    let manifest = std::fs::read_to_string(pkg.join("plugin.toml")).unwrap();
    std::fs::write(pkg.join("plugin.toml"), manifest.replace("\"^1.9\"", "\"^1.8\"")).unwrap();
    let err = f.host.install_from_dir(&pkg, &Consent::all()).unwrap_err();
    assert!(err.message.contains("new in plugin API 1.9"), "{err:?}");
}

/// `build.dependencies` hands a plugin the resolved Maven / Gradle graph as a flat list, each
/// module a root, with `build.read` in a trusted project (API 1.10).
#[test]
fn build_dependencies_need_the_grant_and_a_trusted_project() {
    let f = fixture(Limits::default());
    let id = "test.build-graph";
    let info = f.install(&sample("build-graph"));
    assert!(info.capabilities.iter().any(|c| c.id == "build.read" && c.granted && c.risk == ide_extension::Risk::Low));

    // `parent group:artifact:version scope status requested`, as the fixture prints them.
    assert_eq!(
        f.run(id, "dependencies", None).unwrap().unwrap(),
        "- com.example:app:1.0  resolved -\n\
         0 org.apache.commons:commons-text:1.11.0 compile resolved -\n\
         1 org.apache.commons:commons-lang3:3.14.0 compile conflict 3.12.0\n\
         - ::web:  resolved -\n\
         3 org.yaml:snakeyaml:2.2 runtimeClasspath resolved -"
    );
    assert_eq!(
        f.run(id, "dependencies", Some(":web")).unwrap().unwrap(),
        "- ::web:  resolved -\n0 org.yaml:snakeyaml:2.2 runtimeClasspath resolved -"
    );
    let err = f.host.run_command(id, "dependencies", Some("app"), f.inv()).unwrap_err();
    assert_eq!(err.kind, ErrorKind::NotFound, "{err:?}");

    f.host.set_capability(id, "build.read", false).unwrap();
    let err = f.host.run_command(id, "dependencies", None, f.inv()).unwrap_err();
    assert_eq!(err.kind, ErrorKind::PermissionDenied, "{err:?}");
    assert!(err.message.contains("build.read"), "{err:?}");
    f.host.set_capability(id, "build.read", true).unwrap();

    // The graph comes from running the project's build: not in an untrusted project.
    let mut untrusted = TestWorkspace::new(&f.project);
    Arc::get_mut(&mut untrusted).unwrap().trusted = false;
    f.host.set_workspace(Some(untrusted));
    let err = f.host.run_command(id, "dependencies", None, f.inv()).unwrap_err();
    assert_eq!(err.kind, ErrorKind::PermissionDenied, "{err:?}");
    assert_eq!(f.host.info_of(id).unwrap().stats.crashes, 0);
}

/// The grant is new in API 1.10: an older `engines.openidea` can't ask for it.
#[test]
fn the_build_grant_needs_api_1_10() {
    let f = fixture(Limits::default());
    let tmp = tempfile::tempdir().unwrap();
    let pkg = tmp.path().join("build-graph");
    copy_dir(&sample("build-graph"), &pkg);
    let manifest = std::fs::read_to_string(pkg.join("plugin.toml")).unwrap();
    std::fs::write(pkg.join("plugin.toml"), manifest.replace("\"^1.10\"", "\"^1.9\"")).unwrap();
    let err = f.host.install_from_dir(&pkg, &Consent::all()).unwrap_err();
    assert!(err.message.contains("new in plugin API 1.10"), "{err:?}");
}

/// The UI's synthetic post-install `SettingsChanged([])` reaches a plugin that
/// subscribes to `on-event:settings-changed`, though it carries no keys.
#[test]
fn a_freshly_installed_plugin_gets_the_post_install_settings_event() {
    let f = fixture(Limits::default());
    f.install(&sample("api14"));
    use ide_plugin::WorkbenchEvent as E;
    // What refreshEventKinds() posts right after commandsChanged (install).
    f.host.post_events(Some("main"), vec![E::SettingsChanged(Vec::new())]);
    f.host.flush_events_at(Instant::now() + Duration::from_secs(2));
    assert!(f.host.wait_events(Duration::from_secs(5)));
    let received: serde_json::Value = serde_json::from_str(&f.run("api14", "events", None).unwrap().unwrap()).unwrap();
    let events = received.as_array().unwrap();
    assert!(
        events.iter().any(|e| e["kind"] == "settings-changed"),
        "freshly installed plugin got no post-install event: {received}"
    );
}

#[test]
fn contributes_skills_installs_discovers_and_tracks_plugin_lifecycle() {
    let f = fixture(Limits::default());
    let info = f.install(&sample("agent-skills"));
    assert_eq!(info.status, PluginStatus::Static);
    assert!(info.warnings.is_empty(), "{:?}", info.warnings);
    assert!(info.contributions.iter().any(|c| c.point == "skills" && c.label == "/release-notes"));

    let dirs = f.host.skill_dirs(Some(&f.project), true);
    assert_eq!(dirs.len(), 1);
    assert!(dirs[0].join("SKILL.md").is_file(), "SKILL.md copied to install dir");
    assert!(
        dirs[0].join("references/template.md").is_file(),
        "bundled supporting files in the skill folder copied to install dir"
    );

    let discovered = ide_agent::skills::discover_skills_with_plugins(std::slice::from_ref(&f.project), None, &dirs);
    assert_eq!(discovered.len(), 1);
    assert_eq!(discovered[0].name, "release-notes");
    assert_eq!(discovered[0].source, ide_agent::AgentSkillSource::Plugin);
    assert_eq!(discovered[0].hint.as_deref(), Some("[tag]"));

    // Workspace skill with the same name wins; the plugin skill is never silently renamed.
    let ws_skill = f.project.join(".agents/skills/release-notes");
    std::fs::create_dir_all(&ws_skill).unwrap();
    std::fs::write(ws_skill.join("SKILL.md"), "---\nname: release-notes\ndescription: workspace override\n---\n")
        .unwrap();
    let clashed = ide_agent::skills::discover_skills_with_plugins(std::slice::from_ref(&f.project), None, &dirs);
    assert_eq!(clashed.len(), 1);
    assert_eq!(clashed[0].source, ide_agent::AgentSkillSource::Workspace);
    assert_eq!(clashed[0].description, "workspace override");

    // Disabling or uninstalling removes the plugin's skill directories immediately.
    f.host.set_enabled("test.agent-skills", false).unwrap();
    assert!(f.host.skill_dirs(Some(&f.project), true).is_empty());
    f.host.set_enabled("test.agent-skills", true).unwrap();
    assert_eq!(f.host.skill_dirs(Some(&f.project), true).len(), 1);
    f.host.uninstall("test.agent-skills").unwrap();
    assert!(f.host.skill_dirs(Some(&f.project), true).is_empty());
}

#[test]
fn contributes_skills_needs_api_1_15_and_warns_without_failing_plugin_on_bad_entries() {
    let f = fixture(Limits::default());
    let tmp = tempfile::tempdir().unwrap();

    // Older `engines.openidea` is refused at the manifest check.
    let old_api = tmp.path().join("old-api");
    copy_dir(&sample("agent-skills"), &old_api);
    let manifest = std::fs::read_to_string(old_api.join("plugin.toml")).unwrap();
    std::fs::write(old_api.join("plugin.toml"), manifest.replace("\"^1.15\"", "\"^1.14\"")).unwrap();
    let err = f.host.install_from_dir(&old_api, &Consent::all()).unwrap_err();
    assert!(err.message.contains("new in plugin API 1.15"), "{err:?}");

    // Invalid skill entries emit load warnings while valid skills and the plugin itself still load.
    let pkg = tmp.path().join("mixed-skills");
    std::fs::create_dir_all(pkg.join("skills/good-skill")).unwrap();
    std::fs::write(pkg.join("skills/good-skill/SKILL.md"), "---\nname: good-skill\ndescription: valid skill\n---\n")
        .unwrap();
    std::fs::create_dir_all(pkg.join("skills/wrong-name")).unwrap();
    std::fs::write(
        pkg.join("skills/wrong-name/SKILL.md"),
        "---\nname: mismatched\ndescription: bad frontmatter name\n---\n",
    )
    .unwrap();
    std::fs::create_dir_all(pkg.join("skills/not-skill-md")).unwrap();
    std::fs::write(pkg.join("skills/not-skill-md/README.md"), "nope\n").unwrap();
    std::fs::create_dir_all(pkg.join("skills/oversize")).unwrap();
    std::fs::write(pkg.join("skills/oversize/SKILL.md"), "---\nname: oversize\ndescription: too big\n---\n").unwrap();
    std::fs::write(pkg.join("skills/oversize/blob.bin"), vec![b'x'; (2 << 20) + 16]).unwrap();

    #[allow(unused_mut)]
    let mut manifest = String::from(
        "id = \"acme.mixed-skills\"\n\
         name = \"Mixed Skills\"\n\
         version = \"1.0.0\"\n\
         engines.openidea = \"^1.18\"\n\n\
         [[contributes.skills]]\npath = \"skills/good-skill/SKILL.md\"\n\
         [[contributes.skills]]\npath = \"../outside/SKILL.md\"\n\
         [[contributes.skills]]\npath = \"skills/not-skill-md/README.md\"\n\
         [[contributes.skills]]\npath = \"skills/wrong-name/SKILL.md\"\n\
         [[contributes.skills]]\npath = \"skills/oversize/SKILL.md\"\n",
    );
    #[cfg(unix)]
    {
        let outside = tmp.path().join("outside.txt");
        std::fs::write(&outside, "secret\n").unwrap();
        std::fs::create_dir_all(pkg.join("skills/escape-link")).unwrap();
        std::fs::write(
            pkg.join("skills/escape-link/SKILL.md"),
            "---\nname: escape-link\ndescription: has escaping symlink\n---\n",
        )
        .unwrap();
        std::os::unix::fs::symlink(&outside, pkg.join("skills/escape-link/leak.txt")).unwrap();
        manifest.push_str("[[contributes.skills]]\npath = \"skills/escape-link/SKILL.md\"\n");
    }
    std::fs::write(pkg.join("plugin.toml"), manifest).unwrap();

    let info = f.install(&pkg);
    assert_eq!(info.status, PluginStatus::Static, "bad skill entries must not fail the plugin");
    let expected_warnings = if cfg!(unix) { 5 } else { 4 };
    assert_eq!(info.warnings.len(), expected_warnings, "{:?}", info.warnings);
    assert!(info.warnings.iter().all(|w| w.starts_with("contributes.skills[")), "{:?}", info.warnings);

    let dirs = f.host.skill_dirs(Some(&f.project), true);
    assert_eq!(dirs.len(), 1);
    assert!(dirs[0].ends_with("skills/good-skill"), "{dirs:?}");
}

#[test]
fn restricting_a_project_without_its_plugins_announces_nothing() {
    let tmp = tempfile::tempdir().unwrap();
    let events: Events = Arc::default();
    let sink = {
        let events = events.clone();
        move |client: Option<&str>, e: PluginEvent| events.lock().push((client.map(str::to_owned), e))
    };
    let host = PluginHost::new(tmp.path().join("plugins"), Arc::new(sink), Limits::default()).unwrap();
    host.load_all();
    events.lock().clear();
    // A restricted window lists the plugins, which restricts its project again each time.
    host.restrict_project(tmp.path());
    host.restrict_project(tmp.path());
    assert!(!events.lock().iter().any(|(_, e)| matches!(e, PluginEvent::CommandsChanged)));
}

#[test]
fn run_config_types_serve_web_pages_assets_and_view_messages() {
    let f = fixture(Limits::default());
    let tmp = tempfile::tempdir().unwrap();
    let pkg = tmp.path().join("custom-run");
    copy_dir(&sample("jobs"), &pkg);
    std::fs::create_dir_all(pkg.join("web/assets")).unwrap();
    std::fs::create_dir_all(pkg.join("icons")).unwrap();
    std::fs::write(pkg.join("web/form.html"), "<html><body>Form</body></html>").unwrap();
    std::fs::write(pkg.join("web/assets/app.js"), "console.log('run-config');").unwrap();
    let svg = r#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><rect width="16" height="16"/></svg>"#;
    std::fs::write(pkg.join("icons/run.svg"), svg).unwrap();
    std::fs::write(pkg.join("icons/run_dark.svg"), svg).unwrap();
    std::fs::write(
        pkg.join("plugin.toml"),
        r#"id = "jobs"
name = "Custom Run"
version = "0.1.0"
engines.openidea = "^1.20"
wasm = "dist/plugin.wasm"
activation = ["on-view:jobs", "on-command:*"]

[capabilities]
required = ["process:jobs"]

[[contributes.runConfigTypes]]
id = "jobs"
label = "Custom Job"
group = "Servers"
icon = "icons/run.svg"
iconDark = "icons/run_dark.svg"
web = "web/form.html"
layout = "full"
prepareCommand = "prepare"

[[contributes.commands]]
id = "prepare"
title = "Prepare"
"#,
    )
    .unwrap();

    let info = f.install(&pkg);
    assert_eq!(info.status, PluginStatus::Inactive, "{:?}", info.error);

    let items = f.host.ui_items("runConfigTypes");
    assert_eq!(items.len(), 1);
    assert_eq!((items[0].plugin_id.as_str(), items[0].key.as_str()), ("jobs", "jobs"));
    assert_eq!(items[0].decl["label"], "Custom Job");
    assert_eq!(items[0].decl["layout"], "full");

    let light = f.host.assets("jobs", "runConfigIcon/jobs").unwrap();
    assert_eq!(light.len(), 1);
    assert!(light[0].1.contains("<rect"));
    let dark = f.host.assets("jobs", "runConfigIconDark/jobs").unwrap();
    assert_eq!(dark.len(), 1);

    let page = f.host.web_page("jobs", "jobs").unwrap();
    let (rev, entry) = page.path.strip_prefix("jobs/").unwrap().split_once('/').unwrap();
    assert_eq!(entry, "web/form.html");
    let html = f.host.web_file("jobs", &format!("{rev}/web/form.html")).unwrap();
    assert_eq!(html.mime, "text/html; charset=utf-8");
    let js = f.host.web_file("jobs", &format!("{rev}/web/assets/app.js")).unwrap();
    assert_eq!(js.mime, "text/javascript; charset=utf-8");

    f.take_events();
    f.host.view_event("jobs", "jobs", ide_plugin::ViewEvent::Message { text: "sync-form".into() }, f.inv()).unwrap();
    let reply = f.take_events().into_iter().find_map(|(_, e)| match e {
        PluginEvent::ViewMessage { plugin_id, view, message } if plugin_id == "jobs" && view == "jobs" => Some(message),
        _ => None,
    });
    assert_eq!(reply.as_deref(), Some("sync-form"));

    f.host.set_enabled("jobs", false).unwrap();
    assert!(f.host.web_page("jobs", "jobs").is_err());
}

/// A clone source is a page the Clone Repository dialog lists: its key carries
/// the point's name, its page is served like a view's, and it needs a `web`
/// entry plus API 1.21.
#[test]
fn clone_sources_are_web_pages_under_a_namespaced_key() {
    let f = fixture(Limits::default());
    let tmp = tempfile::tempdir().unwrap();
    let pkg = tmp.path().join("gitee-demo");
    std::fs::create_dir_all(pkg.join("clone")).unwrap();
    std::fs::write(pkg.join("clone/index.html"), "<!doctype html><html><body>repos</body></html>").unwrap();
    std::fs::write(
        pkg.join("plugin.toml"),
        r#"id = "gitee-demo"
name = "Gitee Demo"
version = "1.0.0"
engines.openidea = "^1.21"

[[contributes.cloneSources]]
id = "gitee"
label = "Gitee"
icon = "branch"
web = "clone/index.html"
"#,
    )
    .unwrap();
    let info = f.install(&pkg);
    assert_eq!(info.status, PluginStatus::Static, "{:?}", info.error);

    let item = f.host.ui_items("cloneSources").into_iter().find(|i| i.plugin_id == "gitee-demo").expect("the source");
    assert_eq!(item.key, "cloneSources/gitee");
    assert_eq!((item.decl["label"].as_str(), item.decl["icon"].as_str()), (Some("Gitee"), Some("branch")));
    // A source is not a tool window.
    assert!(f.host.ui_items("views").iter().all(|i| i.plugin_id != "gitee-demo"));

    let page = f.host.web_page("gitee-demo", "cloneSources/gitee").unwrap();
    let (rev, entry) = page.path.strip_prefix("gitee-demo/").unwrap().split_once('/').unwrap();
    assert_eq!(entry, "clone/index.html");
    assert!(f.host.web_file("gitee-demo", &format!("{rev}/clone/index.html")).is_ok());
    assert!(f.host.web_page("gitee-demo", "cloneSources/nope").is_err());

    // Refused: no page, a bad id, and an engine older than the point.
    for (name, body, message) in [
        ("no-page", "id = \"gitee\"\nlabel = \"Gitee\"\nweb = \"clone/missing.html\"", "no such file"),
        ("bad-id", "id = \"Gitee\"\nlabel = \"Gitee\"\nweb = \"clone/index.html\"", "invalid clone source id"),
        ("no-web", "id = \"gitee\"\nlabel = \"Gitee\"", "missing field `web`"),
    ] {
        let dir = tempfile::tempdir().unwrap();
        let pkg = dir.path().join(name);
        std::fs::create_dir_all(pkg.join("clone")).unwrap();
        std::fs::write(pkg.join("clone/index.html"), "<p>repos</p>").unwrap();
        std::fs::write(
            pkg.join("plugin.toml"),
            format!(
                "id = \"gitee-{name}\"\nname = \"Gitee\"\nversion = \"1.0.0\"\nengines.openidea = \"^1.21\"\n\n[[contributes.cloneSources]]\n{body}\n"
            ),
        )
        .unwrap();
        let err = f.host.install_from_dir(&pkg, &Consent::all()).unwrap_err();
        assert!(err.message.contains(message), "{name}: {}", err.message);
    }

    let dir = tempfile::tempdir().unwrap();
    let old = dir.path().join("old");
    std::fs::create_dir_all(old.join("clone")).unwrap();
    std::fs::write(old.join("clone/index.html"), "<p>repos</p>").unwrap();
    std::fs::write(
        old.join("plugin.toml"),
        "id = \"gitee-old\"\nname = \"Gitee\"\nversion = \"1.0.0\"\nengines.openidea = \"^1.20\"\n\n[[contributes.cloneSources]]\nid = \"gitee\"\nlabel = \"Gitee\"\nweb = \"clone/index.html\"\n",
    )
    .unwrap();
    let err = f.host.install_from_dir(&old, &Consent::all()).unwrap_err();
    assert!(err.message.contains("new in plugin API 1.21"), "{}", err.message);
}

#[test]
fn custom_editor_toolbar_installs_and_validates_manifest() {
    let f = fixture(Limits::default());
    let sample = repo().join("crates/ide-plugin/tests/fixtures/custom-editor-toolbar");
    let info = f.install(&sample);
    assert_eq!(info.status, PluginStatus::Inactive, "{:?}", info.error);

    let menus: Vec<_> =
        f.host.ui_items("menus").into_iter().filter(|i| i.plugin_id == "custom-editor-toolbar").collect();
    let keys: Vec<_> = menus.iter().map(|i| i.key.as_str()).collect();
    assert_eq!(
        keys,
        vec![
            "customEditor.toolbar/statement/run",
            "customEditor.toolbar/statement/submit",
            "customEditor.toolbar/statement/inspect",
        ]
    );
    assert_eq!(menus[0].decl["view"], "statement");
    assert_eq!(menus[2].decl["when"], "editorLang == python");
    assert!(
        f.host
            .assets("custom-editor-toolbar", "commandIcon/run")
            .unwrap()
            .iter()
            .any(|(id, svg)| id == "commandIcon/run" && svg.contains("<svg"))
    );

    // Running a toolbar command receives the active editor context.
    std::fs::write(f.project.join("two_sum.problem.py"), "def solve():\n    return 42\n").unwrap();
    let editor = f.workspace.open("two_sum.problem.py", &[(0, 0, 0, 0)]);
    let out = f.run_in(&editor, "custom-editor-toolbar", "run").unwrap();
    assert_eq!(out.as_deref(), Some(format!("run:{}:2", to_ipc(&f.project.join("two_sum.problem.py"))).as_str()));

    // Install-time validation rejects tab layout, missing/unknown view, unknown command, and older engines.
    let invalid = |name: &str, api: &str, layout: &str, menu_block: &str| {
        let dir = tempfile::tempdir().unwrap();
        let pkg = dir.path().join(name);
        std::fs::create_dir_all(pkg.join("web")).unwrap();
        std::fs::write(pkg.join("web/index.html"), "<!doctype html><p>ok</p>").unwrap();
        std::fs::write(
            pkg.join("plugin.toml"),
            format!(
                "id = \"toolbar-{name}\"\nname = \"Toolbar\"\nversion = \"1.0.0\"\nengines.openidea = \"{api}\"\n\
                 [[contributes.commands]]\nid = \"run\"\ntitle = \"Run\"\n\
                 [[contributes.customEditors]]\nid = \"statement\"\ntitle = \"Statement\"\npatterns = [\"*.p\"]\nlayout = \"{layout}\"\nweb = \"web/index.html\"\n\
                 [[contributes.menus]]\n{menu_block}\n"
            ),
        )
        .unwrap();
        f.host.install_from_dir(&pkg, &Consent::all()).unwrap_err().message
    };

    assert!(
        invalid("old", "^1.20", "split", "menu = \"customEditor.toolbar\"\nview = \"statement\"\ncommand = \"run\"")
            .contains("1.21")
    );
    assert!(
        invalid("tab", "^1.21", "tab", "menu = \"customEditor.toolbar\"\nview = \"statement\"\ncommand = \"run\"")
            .contains("layout = \"tab\"")
    );
    assert!(
        invalid("no-view", "^1.21", "split", "menu = \"customEditor.toolbar\"\ncommand = \"run\"")
            .contains("needs `view`")
    );
    assert!(
        invalid("bad-view", "^1.21", "split", "menu = \"customEditor.toolbar\"\nview = \"nope\"\ncommand = \"run\"")
            .contains("[[contributes.customEditors]]")
    );
    assert!(
        invalid(
            "bad-cmd",
            "^1.21",
            "split",
            "menu = \"customEditor.toolbar\"\nview = \"statement\"\ncommand = \"nope\""
        )
        .contains("[[contributes.commands]]")
    );
}

/// `misbehave` as `id`, a `line-markers` provider for `text`; with `spin`, also its `spin`
/// command, which keeps its instance busy until cancelled.
fn install_marker_provider(f: &Fixture, tmp: &Path, id: &str, spin: bool) {
    let pkg = tmp.join(id);
    copy_dir(&misbehave_pkg(), &pkg);
    let command = if spin { "[[contributes.commands]]\nid = \"spin\"\ntitle = \"spin\"\n" } else { "" };
    std::fs::write(
        pkg.join("plugin.toml"),
        format!(
            "id = \"{id}\"\nname = \"{id}\"\nversion = \"0.0.1\"\nengines.openidea = \"^1.0\"\n\
             wasm = \"dist/plugin.wasm\"\nactivation = [\"on-language:text\"]\n{command}\
             [[contributes.providers]]\nkinds = [\"line-markers\"]\nlanguages = [\"text\"]\n"
        ),
    )
    .unwrap();
    f.install(&pkg);
}

fn markers_doc(f: &Fixture) -> ide_plugin::ProviderDocument {
    ide_plugin::ProviderDocument {
        path: f.project.join("markers.txt"),
        language: "text".into(),
        version: 1,
        text: "marker-icons\nordinary\ncustom\nlegacy".into(),
    }
}

/// A call dropped by the edit-path budget is reported by plugin, not answered as "no markers";
/// a disabled plugin is not asked, so it is not reported.
#[test]
fn line_markers_report_the_plugins_too_late_to_answer() {
    let f = fixture(Limits { edit_soft: Duration::ZERO, ..Limits::default() });
    let tmp = tempfile::tempdir().unwrap();
    install_marker_provider(&f, tmp.path(), "late-a", false);
    install_marker_provider(&f, tmp.path(), "late-b", false);
    let (markers, mut late) = f.host.provide_line_markers(&markers_doc(&f));
    late.sort();
    assert!(markers.is_empty());
    assert_eq!(late, ["late-a", "late-b"]);
    f.host.set_enabled("late-a", false).unwrap();
    assert_eq!(f.host.provide_line_markers(&markers_doc(&f)), (Vec::new(), vec!["late-b".to_owned()]));
}

/// A call queued behind a busy instance past the budget is reported as late; the plugins that
/// answered in time keep their markers.
#[test]
fn line_markers_too_late_from_one_provider_keep_the_others() {
    // A budget no runner misses, so only the call queued behind `spin` is late.
    let f = fixture(Limits {
        edit_soft: Duration::from_secs(1),
        edit_hard: Duration::from_secs(30),
        timeout: Duration::from_secs(60),
        fuel: u64::MAX,
        ..Limits::default()
    });
    let tmp = tempfile::tempdir().unwrap();
    install_marker_provider(&f, tmp.path(), "busy", true);
    install_marker_provider(&f, tmp.path(), "on-time", false);
    let doc = markers_doc(&f);
    assert!(eventually(|| f.host.provide_line_markers(&doc).0.len() == 8));
    std::thread::scope(|scope| {
        scope.spawn(|| f.run("busy", "spin", None));
        // Answered in time until `spin` runs; late from then on.
        let mut answer = (Vec::new(), Vec::new());
        let late_seen = eventually(|| {
            answer = f.host.provide_line_markers(&doc);
            !answer.1.is_empty()
        });
        f.host.cancel("busy");
        assert!(late_seen, "never late: {answer:?}");
        let (markers, late) = answer;
        assert_eq!(late, ["busy"]);
        assert_eq!(markers.len(), 4);
        assert!(markers.iter().all(|(id, _)| id == "on-time"));
    });
}

#[test]
fn line_markers_refresh_from_a_timer_and_a_window_command_in_every_window() {
    let f = fixture(Limits::default());
    f.install(&sample("timers"));
    let doc = ide_plugin::ProviderDocument { language: "plaintext".into(), ..markers_doc(&f) };
    // A timer armed during activation has no invoking window.
    f.run("timers", "arm-on-activate", Some("markers:markers.txt 300")).unwrap();
    f.host.reload("timers").unwrap();
    f.run("timers", "fired", None).unwrap();
    assert!(eventually(|| f.host.provide_line_markers(&doc) == (vec![], vec![])));
    f.host.flush_events_at(Instant::now() + Duration::from_secs(2));
    assert!(f.host.wait_events(Duration::from_secs(10)));
    let refreshed = |file: Option<&Path>| {
        f.events.lock().iter().any(|(client, event)| {
            let PluginEvent::LineMarkersChanged { plugin_id, root, path, languages } = event else { return false };
            client.is_none()
                && plugin_id == "timers"
                && root == &f.project
                && path.as_deref() == file
                && languages == &["plaintext"]
                && remote_host::forwarded(event)
        })
    };
    assert!(refreshed(Some(&doc.path)));
    assert!(eventually(|| f.host.provide_line_markers(&doc).0.len() == 1));
    f.run("timers", "refresh-markers", None).unwrap();
    assert!(refreshed(None));
    assert!(eventually(|| f.host.provide_line_markers(&doc) == (vec![], vec![])));
}

#[test]
fn line_marker_refresh_requires_a_provider_a_relative_path_and_project_trust() {
    let f = fixture(Limits::default());
    for id in ["no-provider", "old-api"] {
        let pkg = f._tmp.path().join(id);
        copy_dir(&sample("timers"), &pkg);
        let manifest = pkg.join("plugin.toml");
        let mut plugin: toml::Table = std::fs::read_to_string(&manifest).unwrap().parse().unwrap();
        plugin["id"] = id.into();
        if id == "old-api" {
            plugin["engines"]["openidea"] = "^1.23".into();
        } else {
            plugin["contributes"]["providers"][0]["kinds"][0] = "definition".into();
        }
        std::fs::write(&manifest, toml::to_string(&plugin).unwrap()).unwrap();
        f.install(&pkg);
    }
    f.install(&sample("timers"));
    let rejected = |plugin, path| f.host.run_command(plugin, "refresh-markers", path, f.inv()).unwrap_err();
    assert!(rejected("old-api", None).message.contains("new in plugin API 1.24"));
    let err = rejected("no-provider", None);
    assert_eq!(err.kind, ErrorKind::InvalidInput);
    assert!(err.message.contains("line-markers"));
    for path in ["", "../other", "/absolute"] {
        assert_eq!(rejected("timers", Some(path)).kind, ErrorKind::InvalidInput);
    }
    let mut untrusted = TestWorkspace::new(&f.project);
    Arc::get_mut(&mut untrusted).unwrap().trusted = false;
    f.host.set_workspace(Some(untrusted));
    assert_eq!(rejected("timers", None).kind, ErrorKind::PermissionDenied);
    assert!(!f.events.lock().iter().any(|(_, event)| matches!(event, PluginEvent::LineMarkersChanged { .. })));
}

#[test]
fn inlay_hint_refresh_names_a_file_or_the_project_and_needs_a_provider_and_trust() {
    let f = fixture(Limits::default());
    for id in ["no-provider", "old-api"] {
        let pkg = f._tmp.path().join(id);
        copy_dir(&sample("inlay-hints"), &pkg);
        let manifest = pkg.join("plugin.toml");
        let mut plugin: toml::Table = std::fs::read_to_string(&manifest).unwrap().parse().unwrap();
        plugin["id"] = id.into();
        if id == "old-api" {
            plugin["engines"]["openidea"] = "^1.26".into();
        } else {
            plugin["contributes"]["providers"][0]["kinds"][0] = "definition".into();
        }
        std::fs::write(&manifest, toml::to_string(&plugin).unwrap()).unwrap();
        f.install(&pkg);
    }
    f.install(&sample("inlay-hints"));
    let id = "test.inlay-hints";
    let refreshes = || {
        let events = f.events.lock();
        let of = |(client, event): &(Option<String>, PluginEvent)| match event {
            PluginEvent::InlayHintsChanged { plugin_id, root, path, languages } => {
                assert!(client.is_none() && plugin_id == id && root == &f.project && languages == &["php"]);
                assert!(remote_host::forwarded(event));
                Some(path.as_deref().map(Path::to_path_buf))
            }
            _ => None,
        };
        events.iter().filter_map(of).collect::<Vec<_>>()
    };
    f.run(id, "refresh", Some("src/a.php")).unwrap();
    f.run(id, "refresh", None).unwrap();
    assert_eq!(refreshes(), [Some(f.project.join("src/a.php")), None]);

    let rejected = |plugin, path| f.host.run_command(plugin, "refresh", path, f.inv()).unwrap_err();
    assert!(rejected("old-api", None).message.contains("new in plugin API 1.27"));
    let err = rejected("no-provider", None);
    assert_eq!(err.kind, ErrorKind::InvalidInput);
    assert!(err.message.contains("inlay-hints"));
    for path in ["", "../other", "/absolute"] {
        assert_eq!(rejected(id, Some(path)).kind, ErrorKind::InvalidInput);
    }
    let mut untrusted = TestWorkspace::new(&f.project);
    Arc::get_mut(&mut untrusted).unwrap().trusted = false;
    f.host.set_workspace(Some(untrusted));
    assert_eq!(rejected(id, None).kind, ErrorKind::PermissionDenied);
    assert_eq!(refreshes().len(), 2);
}

/// A disabled plugin's languages don't make a save ask for line markers again.
#[test]
fn line_marker_languages_leave_out_disabled_plugins() {
    let f = fixture(Limits::default());
    let tmp = tempfile::tempdir().unwrap();
    let pkg = tmp.path().join("markers");
    copy_dir(&misbehave_pkg(), &pkg);
    std::fs::write(
        pkg.join("plugin.toml"),
        "id = \"markers\"\nname = \"Markers\"\nversion = \"0.0.1\"\nengines.openidea = \"^1.0\"\n\
         wasm = \"dist/plugin.wasm\"\nactivation = [\"on-language:java\"]\n\
         [[contributes.providers]]\nkinds = [\"line-markers\"]\nlanguages = [\"java\", \"xml\"]\n\
         [[contributes.providers]]\nkinds = [\"line-markers\"]\nlanguages = [\"kotlin\"]\n",
    )
    .unwrap();
    f.install(&pkg);
    assert_eq!(f.host.line_marker_languages_with("xml").len(), 3);
    f.host.set_enabled("markers", false).unwrap();
    assert!(f.host.line_marker_languages_with("xml").is_empty());
}

/// Another plugin's languages don't count: only one plugin declaring both links two files.
#[test]
fn line_marker_languages_come_from_the_plugins_covering_the_saved_language() {
    let f = fixture(Limits::default());
    let tmp = tempfile::tempdir().unwrap();
    let install = |id: &str, languages: &str| {
        let pkg = tmp.path().join(id);
        copy_dir(&misbehave_pkg(), &pkg);
        std::fs::write(
            pkg.join("plugin.toml"),
            format!(
                "id = \"{id}\"\nname = \"{id}\"\nversion = \"0.0.1\"\nengines.openidea = \"^1.0\"\n\
                 wasm = \"dist/plugin.wasm\"\nactivation = [\"on-language:text\"]\n\
                 [[contributes.providers]]\nkinds = [\"line-markers\"]\nlanguages = {languages}\n"
            ),
        )
        .unwrap();
        f.install(&pkg);
    };
    install("text-markers", r#"["text"]"#);
    install("md-markers", r#"["markdown"]"#);
    // Another plugin's languages don't come along.
    assert_eq!(f.host.line_marker_languages_with("text"), ["text"]);
    assert_eq!(f.host.line_marker_languages_with("markdown"), ["markdown"]);
    assert!(f.host.line_marker_languages_with("java").is_empty());
    install("any-markers", r#"["*"]"#);
    // `any-markers` covers every language, so every save reaches its editors.
    let mut languages = f.host.line_marker_languages_with("text");
    languages.sort();
    assert_eq!(languages, ["*", "text"]);
    assert_eq!(f.host.line_marker_languages_with("java"), ["*"]);
}

/// API 1.23 (`build.run`, `on-event:build-synced`):
/// validates API version gating and high-risk grant surfacing through installation.
#[test]
fn api23_maven_helper_manifest_points_and_gating() {
    let f = fixture(Limits::default());
    let tmp = tempfile::tempdir().unwrap();
    let pkg = tmp.path().join("maven-api23");
    copy_dir(&misbehave_pkg(), &pkg);

    // Older engines version (`^1.22`) must reject API 1.23 capabilities and events.
    std::fs::write(
        pkg.join("plugin.toml"),
        r#"
id = "test.api23"
name = "API 23"
version = "0.1.0"
engines.openidea = "^1.22"
wasm = "dist/plugin.wasm"
activation = ["on-event:build-synced"]
[capabilities]
required = ["build.run"]
[capabilities.reasons]
"build.run" = "Run goals"
"#,
    )
    .unwrap();
    assert!(f.host.install_from_dir(&pkg, &Consent::all()).is_err());

    // `^1.23` installs cleanly and marks `build.run` high risk.
    std::fs::write(
        pkg.join("plugin.toml"),
        r#"
id = "test.api23"
name = "API 23"
version = "0.1.0"
engines.openidea = "^1.23"
wasm = "dist/plugin.wasm"
activation = ["on-event:build-synced"]
[capabilities]
required = ["build.run", "build.read"]
[capabilities.reasons]
"build.run" = "Run Maven goals"
"build.read" = "Read Maven dependencies"
"#,
    )
    .unwrap();
    let installed = f.install(&pkg);
    let build_run = installed.capabilities.iter().find(|c| c.id == "build.run").expect("build.run grant");
    assert!(build_run.granted);
    assert_eq!(build_run.risk, ide_extension::Risk::High);
}

#[test]
fn body_secret_stream_checks_grants_and_masks_the_reflected_value() {
    use std::io::{Read, Write};
    let f = fixture(Limits::default());
    f.host.install_from_dir(&sample("net-secrets"), &Consent::default()).unwrap();
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}/token", listener.local_addr().unwrap());

    let run = || f.run("net-secrets", "fetch", Some(&url));
    let err = run().unwrap_err();
    assert!(err.contains("net:127.0.0.1"), "{err}");
    f.host.set_capability("net-secrets", "net:127.0.0.1", true).unwrap();
    let err = run().unwrap_err();
    assert!(err.contains("secrets"), "{err}");
    f.host.set_capability("net-secrets", "secrets", true).unwrap();
    f.host.set_secret("net-secrets", "refresh", Some("token+/")).unwrap();

    let server = std::thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        stream.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
        let mut request = Vec::new();
        let mut bytes = [0; 1024];
        while !request.ends_with(b"refresh_token=token%2B%2F") {
            let n = stream.read(&mut bytes).unwrap();
            assert_ne!(n, 0);
            request.extend_from_slice(&bytes[..n]);
        }
        stream
            .write_all(b"HTTP/1.1 200 OK\r\nX-Echo: token+/\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n")
            .unwrap();
        stream.write_all(b"6\r\ntoken%\r\n").unwrap();
        stream.write_all(b"5\r\n2B%2F\r\n0\r\n\r\n").unwrap();
    });
    assert_eq!(run().unwrap().as_deref(), Some("{{secret:refresh}}|{{secret:refresh}}"));
    server.join().unwrap();
    let events = serde_json::to_string(&f.take_events()).unwrap();
    assert!(!events.contains("token+/") && !events.contains("token%2B%2F"));
}

#[test]
fn per_project_plugin_enablement_scopes_ui_commands_remote_sync_and_persistence() {
    let f = fixture(Limits::default());
    let proj_a = f.project.clone();
    let proj_b = f._tmp.path().join("project-b");
    std::fs::create_dir_all(&proj_b).unwrap();
    f.workspace.other_roots.lock().push(proj_b.clone());
    let key_a = local_project_key(&proj_a);
    let key_b = local_project_key(&proj_b);

    f.host.install_from_dir(&sample("hello"), &Consent::default()).unwrap();
    f.host.sync_project(&proj_a);
    f.host.sync_project(&proj_b);

    let find_hello = |snap: &PluginsSnapshot| snap.plugins.iter().find(|p| p.id == "hello").unwrap().clone();
    let has_hello_ui = |snap: &PluginsSnapshot| snap.ui.iter().any(|u| u.plugin_id == "hello");

    // Initially globally enabled: both projects see hello live and can invoke its commands.
    let snap_a = f.host.list(Some(&proj_a));
    let snap_b = f.host.list(Some(&proj_b));
    assert!(find_hello(&snap_a).enabled && find_hello(&snap_a).global_enabled);
    assert_eq!(find_hello(&snap_a).project_override, None);
    assert!(has_hello_ui(&snap_a) && has_hello_ui(&snap_b));

    std::fs::write(proj_a.join("a.txt"), "hello world").unwrap();
    std::fs::write(proj_b.join("b.txt"), "other project").unwrap();
    let editor_a = f.workspace.open("a.txt", &[(0, 0, 0, 0)]);
    f.workspace.documents.open(&proj_b.join("b.txt")).unwrap();
    let editor_b = EditorContext {
        path: proj_b.join("b.txt"),
        language: "text".into(),
        selections: vec![ide_core::Range::new(ide_core::Pos::new(0, 0), ide_core::Pos::new(0, 0))],
        visible_lines: None,
    };
    let inv_for = |root: &Path, editor: &EditorContext| Invocation {
        client: Some("main".into()),
        workspace_root: Some(root.to_path_buf()),
        editor: Some(editor.clone()),
        ..Default::default()
    };
    assert!(f.host.run_command("hello", "word-count", None, inv_for(&proj_a, &editor_a)).is_ok());
    assert!(f.host.run_command("hello", "word-count", None, inv_for(&proj_b, &editor_b)).is_ok());

    // 1. "Enable Only for This Project" on proj_a: disables globally and enables only in proj_a.
    f.host.set_enabled_for_project("hello", &key_a, Some(true), true).unwrap();

    let snap_a = f.host.list(Some(&proj_a));
    let snap_b = f.host.list(Some(&proj_b));
    let hello_a = find_hello(&snap_a);
    let hello_b = find_hello(&snap_b);
    assert!(hello_a.enabled);
    assert!(!hello_a.global_enabled);
    assert_eq!(hello_a.project_override, Some(true));
    assert!(hello_a.status.is_live());
    assert!(has_hello_ui(&snap_a));

    assert!(!hello_b.enabled);
    assert!(!hello_b.global_enabled);
    assert_eq!(hello_b.project_override, None);
    assert_eq!(hello_b.status, PluginStatus::Disabled);
    assert!(!has_hello_ui(&snap_b));

    // Commands succeed in proj_a and are refused in proj_b.
    assert!(f.host.run_command("hello", "word-count", None, inv_for(&proj_a, &editor_a)).is_ok());
    let err_b = f.host.run_command("hello", "word-count", None, inv_for(&proj_b, &editor_b)).unwrap_err();
    assert_eq!(err_b.kind, ErrorKind::Unavailable);
    assert!(err_b.message.contains("disabled for this project"), "{}", err_b.message);

    // Remote package sync respects the per-project scope as well.
    let remote_a = f.host.remote_packages_for(Some(&key_a));
    let remote_b = f.host.remote_packages_for(Some(&key_b));
    assert_eq!(remote_a.iter().find(|p| p.id == "hello").map(|p| p.enabled), Some(true));
    assert_eq!(remote_b.iter().find(|p| p.id == "hello").map(|p| p.enabled), Some(false));

    // 2. Restart PluginHost over the same plugins dir: state.json preserves project_overrides,
    //    and hello stays stopped when only proj_b is open, then starts when proj_a opens!
    let plugins_dir = f.host.plugins_dir().to_path_buf();
    let restarted =
        PluginHost::new(plugins_dir, Arc::new(|_: Option<&str>, _: PluginEvent| {}), Limits::default()).unwrap();
    restarted.set_project_policy(Arc::new(|_| true));
    restarted.load_all();
    restarted.sync_project(&proj_b);
    let snap_b2 = restarted.list(Some(&proj_b));
    assert!(!find_hello(&snap_b2).enabled);
    assert_eq!(find_hello(&snap_b2).status, PluginStatus::Disabled);
    assert!(!has_hello_ui(&snap_b2));
    assert_eq!(restarted.instances(), 0);

    restarted.sync_project(&proj_a);
    let snap_a2 = restarted.list(Some(&proj_a));
    assert!(find_hello(&snap_a2).enabled);
    assert_eq!(find_hello(&snap_a2).project_override, Some(true));
    assert!(has_hello_ui(&snap_a2));

    // Closing proj_a while only proj_b remains open stops hello completely.
    restarted.project_closed(&proj_a, "win-a");
    let snap_b3 = restarted.list(Some(&proj_b));
    assert_eq!(find_hello(&snap_b3).status, PluginStatus::Disabled);
    assert_eq!(restarted.instances(), 0);

    // 3. Symmetric case: enable globally, then disable only for proj_b.
    f.host.set_enabled_in_scope("hello", true, Some(&key_a)).unwrap();
    let hello_a = find_hello(&f.host.list(Some(&proj_a)));
    assert!(hello_a.enabled && hello_a.global_enabled && hello_a.project_override.is_none());

    f.host.set_enabled_for_project("hello", &key_b, Some(false), false).unwrap();
    let snap_a = f.host.list(Some(&proj_a));
    let snap_b = f.host.list(Some(&proj_b));
    assert!(find_hello(&snap_a).enabled && has_hello_ui(&snap_a));
    assert!(!find_hello(&snap_b).enabled && !has_hello_ui(&snap_b));
    assert_eq!(find_hello(&snap_b).project_override, Some(false));

    // Clearing the override (matching global true) restores clean inheritance.
    f.host.set_enabled_for_project("hello", &key_b, Some(true), false).unwrap();
    let hello_b = find_hello(&f.host.list(Some(&proj_b)));
    assert!(hello_b.enabled && hello_b.project_override.is_none());
}

#[test]
fn project_overrides_filter_mcp_tools_and_separate_remote_targets() {
    let f = fixture(Limits::default());
    let a = &f.project;
    let b = f._tmp.path().join("second");
    std::fs::create_dir_all(&b).unwrap();
    f.workspace.other_roots.lock().push(b.clone());
    f.host.sync_project(a);
    f.host.sync_project(&b);
    let id = "test.data-tools";
    f.host.install_from_dir(&sample("data-tools"), &Consent::default()).unwrap();
    let has_echo = |root: &Path| f.host.mcp_tools(root).iter().any(|(p, name, _)| p == id && name == "echo");
    assert!(has_echo(a) && has_echo(&b));
    f.host.set_enabled_for_project(id, &local_project_key(a), Some(false), false).unwrap();
    assert!(!has_echo(a) && has_echo(&b));
    let first = ide_host::trust::remote_key(r#""first""#, "/app");
    let second = ide_host::trust::remote_key(r#""second""#, "/app");
    f.host.set_enabled_for_project(id, &first, Some(false), false).unwrap();
    let enabled = |key: &str| f.host.remote_packages_for(Some(key)).iter().any(|p| p.id == id && p.enabled);
    assert!(!enabled(&first) && enabled(&second));
}

#[cfg(unix)]
#[test]
fn disabled_project_loses_plugin_language_and_server_while_other_project_keeps_both() {
    use ide_core::LanguageId;
    use ide_language::LanguageRegistry;
    use std::os::unix::fs::PermissionsExt;
    let f = fixture(Limits::default());
    let a = &f.project;
    let b = f._tmp.path().join("second");
    std::fs::create_dir_all(&b).unwrap();
    f.workspace.other_roots.lock().push(b.clone());
    let host = Arc::new(f.host);
    host.sync_project(a);
    host.sync_project(&b);
    let bin = f._tmp.path().join("bin");
    std::fs::create_dir(&bin).unwrap();
    std::fs::write(bin.join("toylsp"), "#!/bin/sh\n").unwrap();
    std::fs::set_permissions(bin.join("toylsp"), std::fs::Permissions::from_mode(0o755)).unwrap();
    host.set_program_path(Arc::new(move || Some(bin.clone().into_os_string())));
    let pkg = f._tmp.path().join("pkg");
    copy_dir(&sample("language-toy"), &pkg);
    let lang = pkg.join("languages/toy.toml");
    let text = std::fs::read_to_string(&lang).unwrap();
    std::fs::write(&lang, format!("{text}\n[[language-servers]]\nname = \"toylsp\"\ncommand = \"toylsp\"\n")).unwrap();
    host.install_from_dir(&pkg, &Consent::default()).unwrap();
    host.set_capability("language-toy", "process:toylsp", true).unwrap();
    let registry = LanguageRegistry::load(None).unwrap();
    registry.attach_plugins(host.language_store().clone());
    let first = host.project_languages(&registry, a);
    let second = host.project_languages(&registry, &b);
    let toy = LanguageId::new("toy");
    let has_server = |reg: &LanguageRegistry| reg.get(&toy).is_some_and(|lang| !lang.language_servers.is_empty());
    assert!(has_server(&first) && has_server(&second));
    let key = local_project_key(a);
    host.set_enabled_for_project("language-toy", &key, Some(false), false).unwrap();
    assert!(!has_server(&first), "disabled project still has toylsp");
    assert_eq!(first.detect(&a.join("a.toy"), None), LanguageId::plain_text());
    assert!(has_server(&second));
    host.set_enabled_for_project("language-toy", &key, None, false).unwrap();
    assert!(has_server(&first));
}

#[test]
fn document_sessions_fixture_loads_saves_and_releases_slot_on_close() {
    let f = Arc::new(fixture(Limits::default()));
    f.host.install_from_dir(&sample("document-sessions"), &Consent::default()).unwrap();
    let sessions = f.host.ui_items("documentSessions");
    let decl = sessions
        .iter()
        .find(|item| item.plugin_id == "document-sessions")
        .expect("documentSessions UI contribution should be registered");
    assert_eq!(decl.decl["loadAction"], "fetch");
    assert_eq!(decl.decl["closeAction"], "release");
    assert_eq!(decl.decl["label"]["suffix"], ".packed");

    f.take_events();
    let runner = f.clone();
    let worker = std::thread::spawn(move || runner.run("document-sessions", "open", Some("session-1")));
    let mut opened = None;
    assert!(eventually(|| {
        for (client, event) in f.take_events() {
            if let PluginEvent::WindowRequest { request_id, request, .. } = event {
                assert_eq!(client.as_deref(), Some("main"));
                opened = Some((request_id, request));
            }
        }
        opened.is_some()
    }));
    let (request_id, request) = opened.unwrap();
    assert!(matches!(
        request,
        WindowRequest::ContentTab { tab } if tab.key == "session-1" && tab.read_only && tab.content.is_empty()
    ));
    assert!(f.host.answer_command("main", &request_id, CommandAnswer::Value(None)));
    assert_eq!(worker.join().unwrap().unwrap(), None);

    let send = |request_id: &str, action: &str, content: &str| {
        f.host.content_tab_action(
            "main",
            "document-sessions",
            ide_plugin::ContentTabAction {
                request_id: request_id.into(),
                key: "session-1".into(),
                action: action.into(),
                content: content.into(),
            },
        )
    };

    send("req-load", "fetch", "").unwrap();
    f.host.flush_events_at(Instant::now() + Duration::from_secs(3));
    assert!(eventually(|| {
        f.events.lock().iter().any(|(client, event)| {
            client.as_deref() == Some("main")
                && matches!(
                    event,
                    PluginEvent::ContentTabReply { request_id, reply, .. }
                        if request_id == "req-load"
                            && reply.content.as_deref() == Some("loaded body")
                            && reply.read_only == Some(false)
                )
        })
    }));

    send("req-save", "save", "edited body").unwrap();
    f.host.flush_events_at(Instant::now() + Duration::from_secs(3));
    assert!(eventually(|| {
        f.events.lock().iter().any(|(client, event)| {
            client.as_deref() == Some("main")
                && matches!(
                    event,
                    PluginEvent::ContentTabReply { request_id, reply, .. }
                        if request_id == "req-save" && reply.saved == Some(true)
                )
        })
    }));

    send("req-close", "release", "").unwrap();
    f.host.flush_events_at(Instant::now() + Duration::from_secs(3));
    assert!(eventually(|| {
        f.events.lock().iter().any(|(client, event)| {
            client.as_deref() == Some("main")
                && matches!(
                    event,
                    PluginEvent::ContentTabReply { request_id, reply, .. }
                        if request_id == "req-close" && reply.saved == Some(true)
                )
        })
    }));

    // The close action must release the content tab slot.
    assert!(send("req-after-close", "save", "stale").is_err());
}

#[cfg(unix)]
fn run_attach_fixture() -> Arc<Fixture> {
    use std::os::unix::fs::PermissionsExt;
    let f = Arc::new(fixture(Limits::default()));
    f.install(&sample("run-attach"));
    std::fs::write(f.project.join("run-attach.marker"), "").unwrap();
    let executable = f._tmp.path().join("attach-bin");
    std::fs::write(&executable, "#!/bin/sh\nprintf '%s\\n' \"$@\"\n").unwrap();
    std::fs::set_permissions(&executable, std::fs::Permissions::from_mode(0o755)).unwrap();
    f.host.choose_program("test.run-attach", "process:attach-tool", Some(&f.project), Some(&executable)).unwrap();
    f
}

#[cfg(unix)]
fn run_attach_request(
    f: &Arc<Fixture>,
    command: &str,
    arg: Option<&str>,
    answer: Option<CommandAnswer>,
) -> Result<(String, WindowRequest), String> {
    let command = command.to_owned();
    let cmd = command.clone();
    let arg = arg.map(str::to_owned);
    let runner = f.clone();
    let worker = std::thread::spawn(move || runner.run("test.run-attach", &command, arg.as_deref()));
    let mut request = None;
    assert!(eventually(|| {
        for (client, event) in f.take_events() {
            if client.as_deref() == Some("main")
                && let PluginEvent::WindowRequest { request_id, request: req, .. } = event
            {
                request = Some((request_id, req));
            }
        }
        request.is_some() || worker.is_finished()
    }));
    if request.is_none() {
        let res = worker.join().unwrap();
        panic!("command {cmd} finished without WindowRequest: {res:?}");
    }
    let (request_id, request) = request.unwrap();
    assert!(!f.host.answer_command("second", &request_id, CommandAnswer::Value(None)));
    if !request_id.is_empty() {
        let reply = answer.unwrap_or(CommandAnswer::Value(None));
        assert!(f.host.answer_command("main", &request_id, reply));
    }
    let result = worker.join().unwrap();
    match result {
        Ok(id) => Ok((id.unwrap_or_default(), request)),
        Err(e) => {
            let _ = request;
            Err(e)
        }
    }
}

#[cfg(unix)]
#[test]
fn run_attach_fixture_attaches_to_own_run_and_refuses_foreign_stopped_and_invalid_calls() {
    let f = run_attach_fixture();
    let (run, request) = run_attach_request(&f, "run", Some("server --debug-port 8000"), None).unwrap();
    assert!(
        matches!(request, WindowRequest::Run { config, debug: false, .. } if config.args == ["test", "--debug-port", "8000"])
    );

    let (_, req) = run_attach_request(&f, "attach", Some(&format!("{run} java 8000 30000 src/main")), None).unwrap();
    let WindowRequest::AttachDebugger { run: attach_run, debugger, port, timeout_ms, module } = req else {
        panic!("expected AttachDebugger request, got {req:?}");
    };
    assert_eq!(attach_run, run);
    assert_eq!((debugger.as_str(), port, timeout_ms, module.as_deref()), ("java", 8000, Some(30000), Some("src/main")));

    let (_, req) = run_attach_request(&f, "attach", Some(&format!("{run} python 5678")), None).unwrap();
    assert!(matches!(
        req,
        WindowRequest::AttachDebugger { debugger, port: 5678, timeout_ms: None, module: None, .. }
            if debugger == "python"
    ));

    let (_, req) = run_attach_request(&f, "attach", Some(&format!("{run} go 2345 15000")), None).unwrap();
    assert!(matches!(
        req,
        WindowRequest::AttachDebugger { debugger, port: 2345, timeout_ms: Some(15000), module: None, .. }
            if debugger == "go"
    ));

    let err = run_attach_request(
        &f,
        "attach",
        Some(&format!("{run} go 2345 15000")),
        Some(CommandAnswer::Failed("Nothing is listening on 127.0.0.1:2345".into())),
    )
    .unwrap_err();
    assert!(err.contains("Nothing is listening on 127.0.0.1:2345"), "{err}");

    assert!(f.run("test.run-attach", "attach", Some("missing java 8000")).unwrap_err().contains("no active run"));

    let foreign_pkg = f._tmp.path().join("run-attach-foreign");
    copy_dir(&sample("run-attach"), &foreign_pkg);
    let foreign_manifest = foreign_pkg.join("plugin.toml");
    let foreign_toml =
        std::fs::read_to_string(&foreign_manifest).unwrap().replace("test.run-attach", "test.run-attach-other");
    std::fs::write(&foreign_manifest, foreign_toml).unwrap();
    f.install(&foreign_pkg);
    let foreign = f
        .host
        .run_command(
            "test.run-attach-other",
            "attach",
            Some(&format!("{run} java 8000")),
            Invocation { client: Some("main".into()), ..f.inv() },
        )
        .unwrap_err();
    assert!(foreign.message.contains("no active run"), "{:?}", foreign.message);

    let other_window = f
        .host
        .run_command(
            "test.run-attach",
            "attach",
            Some(&format!("{run} java 8000")),
            Invocation { client: Some("second".into()), ..f.inv() },
        )
        .unwrap_err();
    assert!(other_window.message.contains("no active run"), "{:?}", other_window.message);

    let no_window = f
        .host
        .run_command(
            "test.run-attach",
            "attach",
            Some(&format!("{run} java 8000")),
            Invocation { client: None, ..f.inv() },
        )
        .unwrap_err();
    assert!(no_window.message.contains("window"), "{:?}", no_window.message);

    for bad in [
        format!("{run} dotnet 8000"),
        format!("{run} java 0"),
        format!("{run} java 8000 500"),
        format!("{run} java 8000 60001"),
        format!("{run} java 8000 5000 /etc"),
        format!("{run} java 8000 5000 ../outside"),
    ] {
        let err = f.run("test.run-attach", "attach", Some(&bad)).unwrap_err();
        assert!(err.contains("invalid") || err.contains("unknown") || err.contains("timeout"), "{bad}: {err}");
    }

    let mut untrusted = TestWorkspace::new(&f.project);
    Arc::get_mut(&mut untrusted).unwrap().trusted = false;
    f.host.set_workspace(Some(untrusted));
    let denied = f.run("test.run-attach", "attach", Some(&format!("{run} java 8000"))).unwrap_err();
    assert!(denied.contains("not trusted"), "{denied}");
    f.host.set_workspace(Some(f.workspace.clone()));

    run_attach_request(&f, "stop", Some(&run), None).unwrap();
    assert!(f.host.finish_operation("main", &run, Some(0), true));
    let stopped = f.run("test.run-attach", "attach", Some(&format!("{run} java 8000"))).unwrap_err();
    assert!(stopped.contains("no active run"), "{stopped}");
}

#[test]
fn attach_debugger_requires_api_1_28() {
    let f = fixture(Limits::default());
    let pkg = f._tmp.path().join("run-attach-127");
    copy_dir(&sample("run-attach"), &pkg);
    let manifest = pkg.join("plugin.toml");
    let text = std::fs::read_to_string(&manifest).unwrap();
    let text = text.replace("engines.openidea = \"^1.28\"", "engines.openidea = \"^1.27\"");
    std::fs::write(&manifest, text).unwrap();
    f.install(&pkg);
    let err = f.run("test.run-attach", "attach", Some("x java 8000")).unwrap_err();
    assert!(err.contains("set engines.openidea"), "{err}");
    assert!(err.contains("1.28"), "{err}");
    let info = f.host.info_of("test.run-attach").unwrap();
    assert_eq!((info.status, info.stats.crashes), (PluginStatus::Active, 0), "the instance lives on");
}
