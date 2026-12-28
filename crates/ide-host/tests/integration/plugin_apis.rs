//! Calls between plugins (API 1.27): the permission of each API, what the plugin that answers
//! may do, and what the caller sees when the other plugin is missing or fails.
use ide_extension::Risk;
use ide_host::plugins::{
    Consent, ConsentedPackage, PluginEvent, PluginHost, PluginInfo, PluginStatus, PluginWorkspace,
};
use ide_plugin::{HostError, Invocation, Limits};
use parking_lot::Mutex;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

const NOTES: &str = "acme.notes.list";

struct Window {
    root: PathBuf,
    trusted: AtomicBool,
}

impl PluginWorkspace for Window {
    fn projects(&self) -> Vec<PathBuf> {
        vec![self.root.clone()]
    }
    fn buffer_text(&self, _: &Path) -> Option<String> {
        None
    }
    fn document(&self, _: &Path) -> Option<(u64, String)> {
        None
    }
    fn apply_edits(&self, _: &Path, _: u64, _: &[ide_core::TextEdit], _: bool) -> Result<u64, HostError> {
        Err(HostError::NotFound("not open".into()))
    }
    fn trusted(&self, _: &Path) -> bool {
        self.trusted.load(Ordering::Relaxed)
    }
    fn project_of(&self, _: &str) -> Option<PathBuf> {
        Some(self.root.clone())
    }
    fn publish_diagnostics(&self, _: &str, _: &Path, _: Vec<ide_core::Diagnostic>) -> Result<(), HostError> {
        Ok(())
    }
}

/// Plugins the user was asked about, with the APIs still to answer for.
type Asked = Arc<Mutex<Vec<(String, Vec<String>)>>>;

struct Setup {
    tmp: tempfile::TempDir,
    host: Arc<PluginHost>,
    window: Arc<Window>,
    asked: Asked,
}

fn setup() -> Setup {
    let tmp = tempfile::tempdir().unwrap();
    let root = ide_core::canonicalize(tmp.path()).unwrap().join("project");
    std::fs::create_dir_all(&root).unwrap();
    let asked: Asked = Arc::default();
    let seen = asked.clone();
    let sink = move |_: Option<&str>, event: PluginEvent| {
        if let PluginEvent::ConsentRequested { plugin_id, capabilities } = event {
            let open = capabilities.into_iter().filter(|c| c.api.is_some() && !c.granted).map(|c| c.id).collect();
            seen.lock().push((plugin_id, open));
        }
    };
    let limits = Limits { timeout: Duration::from_secs(2), idle_timeout: None, ..Limits::default() };
    let host = Arc::new(PluginHost::new(tmp.path().join("plugins"), Arc::new(sink), limits).unwrap());
    host.connect_plugins();
    let window = Arc::new(Window { root, trusted: AtomicBool::new(true) });
    host.set_workspace(Some(window.clone()));
    host.load_all();
    Setup { tmp, host, window, asked }
}

/// An `[[exports]]` entry with every method of the fixture.
fn export(id: &str, version: &str, uses: &str) -> String {
    format!(
        "[[exports]]\nid = \"{id}\"\nversion = \"{version}\"\ndescription = \"The notes\"\nuses = [{uses}]\n\
         methods = [\"echo\", \"read\", \"feed\", \"forward\", \"refuse\", \"text\", \"crash\", \"hang\"]\n"
    )
}

fn depends(id: &str, optional: bool, apis: &str) -> String {
    format!("[[depends]]\nid = \"{id}\"\noptional = {optional}\napis = {{ {apis} }}\n")
}

impl Setup {
    /// The fixture's code under another id.
    fn package(&self, id: &str, version: &str, capabilities: &str, rest: &str) -> PathBuf {
        let dir = self.tmp.path().join(format!("src-{id}-{version}"));
        std::fs::create_dir_all(dir.join("dist")).unwrap();
        let wasm =
            Path::new(env!("CARGO_MANIFEST_DIR")).join("../ide-plugin/tests/fixtures/plugin-apis/dist/plugin.wasm");
        std::fs::copy(wasm, dir.join("dist/plugin.wasm")).unwrap();
        let manifest = format!(
            "id = \"{id}\"\nname = \"{id}\"\nversion = \"{version}\"\nengines.openidea = \"^1.27\"\n\
             wasm = \"dist/plugin.wasm\"\ncapabilities.required = [{capabilities}]\n{rest}\n\
             [[contributes.commands]]\nid = \"call\"\ntitle = \"Call\"\n\
             [[contributes.commands]]\nid = \"start\"\ntitle = \"Start\"\n"
        );
        std::fs::write(dir.join("plugin.toml"), manifest).unwrap();
        dir
    }

    fn install(&self, dir: &Path, consent: &Consent) -> PluginInfo {
        self.host.install_from_dir(dir, consent).unwrap()
    }

    /// `acme.notes` exposing [`NOTES`].
    fn notes(&self, version: &str, uses: &str) -> PathBuf {
        self.package("acme.notes", version, "\"storage\", \"project.read\"", &export(NOTES, "1.2", uses))
    }

    fn reader(&self, optional: bool) -> PathBuf {
        let apis = format!("\"{NOTES}\" = \"^1.0\"");
        self.package("acme.reader", "1.0.0", "", &depends("acme.notes", optional, &apis))
    }

    fn both(&self) {
        self.install(&self.notes("1.0.0", "\"storage\""), &Consent::all());
        self.install(&self.reader(false), &Consent::all());
    }

    fn run(&self, id: &str, command: &str, arg: &str) -> Result<Option<String>, String> {
        let invocation = Invocation {
            client: Some("main".into()),
            workspace_root: Some(self.window.root.clone()),
            ..Default::default()
        };
        self.host.run_command(id, command, Some(arg), invocation).map_err(|e| e.message)
    }

    /// What the caller's code got: the answer, or its error.
    fn call(&self, id: &str, line: &str) -> String {
        self.run(id, "call", line).unwrap().unwrap()
    }

    fn read(&self, method: &str) -> String {
        self.call("acme.reader", &format!("{NOTES} {method}"))
    }

    fn info(&self, id: &str) -> PluginInfo {
        self.host.list(None).plugins.into_iter().find(|p| p.id == id).unwrap()
    }

    /// The permission of [`NOTES`] as Settings › Plugins lists it: whether it is granted.
    fn listed(&self) -> Option<bool> {
        self.info("acme.reader").capabilities.iter().find(|c| c.id == format!("plugin:{NOTES}")).map(|c| c.granted)
    }

    fn questions(&self) -> Vec<(String, Vec<String>)> {
        self.host.flush_events();
        std::mem::take(&mut *self.asked.lock())
    }
}

#[test]
fn a_plugin_calls_another_ones_api() {
    let s = setup();
    s.install(&s.notes("1.0.0", "\"storage\", \"project.read\""), &Consent::all());
    s.install(&s.reader(false), &Consent::all());
    let answer: serde_json::Value =
        serde_json::from_str(&s.call("acme.reader", &format!("{NOTES} echo [1, 2]"))).unwrap();
    assert_eq!(answer["caller"], "acme.reader");
    assert_eq!(answer["api"], NOTES);
    assert_eq!(answer["root"], ide_core::ipc_path::to_ipc(&s.window.root));
    assert_eq!(answer["params"], serde_json::json!([1, 2]));
    // Started by the call.
    assert_eq!(s.info("acme.notes").status, PluginStatus::Active);
    assert_eq!(s.read("read"), "\"kept\"");
}

#[test]
fn the_other_plugins_errors_reach_the_caller_and_leave_it_running() {
    let s = setup();
    s.both();
    assert_eq!(s.read("refuse"), r#"Invalid("not today")"#);
    assert!(s.read("text").contains("is not JSON"));
    assert!(s.read("nope").starts_with("NotFound"), "a method the export does not list");
    assert!(s.call("acme.reader", &format!("{NOTES} echo {{")).starts_with("Invalid(\"params are not JSON"));
    let crash = s.read("crash");
    assert!(crash.starts_with("Failed") && crash.contains("crashed on purpose"), "{crash}");
    assert_eq!(s.info("acme.reader").status, PluginStatus::Active);
    assert_eq!(s.info("acme.reader").stats.crashes, 0);
}

#[test]
fn a_call_ends_with_the_callers_time_budget() {
    let s = setup();
    s.both();
    let started = Instant::now();
    let answer = s.read("hang");
    assert!(answer.starts_with("Failed"), "{answer}");
    assert!(started.elapsed() < Duration::from_secs(4), "{:?}", started.elapsed());
    assert_eq!(s.info("acme.reader").stats.crashes, 0);
    // The one that hung starts again on the next call.
    assert!(s.read("echo").contains("acme.reader"));
}

#[test]
fn cancelling_or_stopping_the_caller_ends_the_call() {
    let s = setup();
    s.both();
    s.read("echo");
    let during_a_call = |act: &dyn Fn()| {
        std::thread::scope(|scope| {
            let call = scope.spawn(|| s.run("acme.reader", "call", &format!("{NOTES} hang")));
            std::thread::sleep(Duration::from_millis(300));
            let started = Instant::now();
            act();
            let _ = call.join().unwrap();
            started.elapsed()
        })
    };
    let took = during_a_call(&|| s.host.cancel("acme.reader"));
    assert!(took < Duration::from_secs(1), "{took:?}");
    // Stopping waits for the call, which its time budget bounds.
    let took = during_a_call(&|| {
        s.host.set_enabled("acme.reader", false).unwrap();
    });
    assert!(took < Duration::from_secs(4), "{took:?}");
}

#[test]
fn only_listed_apis_in_trusted_projects() {
    let s = setup();
    s.both();
    s.install(&s.package("acme.other", "1.0.0", "", &export("acme.other.things", "1.0", "")), &Consent::all());
    assert_eq!(s.call("acme.reader", "acme.other.things echo"), r#"Denied("plugin:acme.other.things")"#);
    s.window.trusted.store(false, Ordering::Relaxed);
    assert_eq!(s.read("echo"), r#"Denied("project is not trusted")"#);
}

#[test]
fn while_answering_a_plugin_has_only_what_the_api_uses() {
    let s = setup();
    // The plugin has `storage`; this API does not list it.
    s.install(&s.notes("1.0.0", "\"project.read\""), &Consent::all());
    s.install(&s.reader(false), &Consent::all());
    assert_eq!(s.read("read"), r#"Denied("storage")"#);
    // Its own commands still do, right after.
    s.run("acme.notes", "call", "x y").unwrap();
    s.host.reload("acme.notes").unwrap();
    assert!(s.run("acme.notes", "call", "x y").unwrap().unwrap().contains("plugin:x"));
}

#[test]
#[cfg(unix)]
fn a_handle_opened_before_is_no_way_around_uses() {
    let s = setup();
    let dir = s.package("acme.notes", "1.0.0", "\"storage\", \"process:cat\"", &export(NOTES, "1.0", ""));
    s.install(&dir, &Consent::all());
    s.install(&s.reader(false), &Consent::all());
    s.run("acme.notes", "start", "").unwrap();
    assert_eq!(s.read("feed"), r#"Denied("process:cat")"#);

    let dir =
        s.package("acme.notes", "1.0.1", "\"storage\", \"process:cat\"", &export(NOTES, "1.0", "\"process:cat\""));
    s.install(&dir, &Consent::all());
    s.host.grant("acme.reader", &Consent::all()).unwrap();
    s.run("acme.notes", "start", "").unwrap();
    assert_eq!(s.read("feed"), "true");
}

#[test]
fn an_api_answered_with_another_one_must_list_it() {
    let s = setup();
    s.install(&s.notes("1.0.0", "\"storage\""), &Consent::all());
    let link = depends("acme.notes", false, &format!("\"{NOTES}\" = \"^1.0\""));
    let middle = |version: &str, uses: &str| {
        s.package("acme.middle", version, "", &format!("{link}{}", export("acme.middle.all", "1.0", uses)))
    };
    s.install(&middle("1.0.0", ""), &Consent::all());
    let top = depends("acme.middle", false, "\"acme.middle.all\" = \"^1.0\"");
    s.install(&s.package("acme.top", "1.0.0", "", &top), &Consent::all());
    let forward = || s.call("acme.top", &format!("acme.middle.all forward \"{NOTES} read\""));
    assert_eq!(forward(), format!("Denied(\"plugin:{NOTES}\")"));

    s.install(&middle("1.1.0", &format!("\"plugin:{NOTES}\"")), &Consent::all());
    s.host.grant("acme.top", &Consent::all()).unwrap();
    assert_eq!(forward(), "\"kept\"");
}

#[test]
fn an_optional_plugins_api_is_asked_for_when_it_comes() {
    let s = setup();
    s.install(&s.reader(true), &Consent::all());
    assert_eq!(s.listed(), None, "there is nothing to describe yet");
    assert!(s.read("echo").starts_with("NotFound"));
    assert!(s.questions().is_empty());

    s.install(&s.notes("1.0.0", "\"storage\""), &Consent::all());
    let cap = format!("plugin:{NOTES}");
    assert_eq!(s.questions(), [("acme.reader".to_owned(), vec![cap.clone()])]);
    assert_eq!(s.listed(), Some(false));
    assert_eq!(s.read("echo"), format!("Denied({cap:?})"));
    // Closing the dialog is an answer for this session.
    s.host.reload("acme.notes").unwrap();
    assert!(s.questions().is_empty());

    s.host.grant("acme.reader", &Consent { optional: vec![cap.clone()], ..Consent::default() }).unwrap();
    assert!(s.read("echo").contains("acme.reader"));

    // Taken back in Settings: denied, and not asked for again.
    s.host.set_capability("acme.reader", &cap, false).unwrap();
    assert_eq!(s.read("echo"), format!("Denied({cap:?})"));
    assert!(s.questions().is_empty());
    s.host.set_capability("acme.reader", &cap, true).unwrap();
    assert!(s.read("echo").contains("acme.reader"));

    s.host.set_enabled("acme.notes", false).unwrap();
    assert!(s.read("echo").starts_with("NotFound"));
    s.host.set_enabled("acme.notes", true).unwrap();
    assert!(s.read("echo").contains("acme.reader"));
}

#[test]
fn an_update_that_lets_an_api_do_more_needs_a_new_approval() {
    let s = setup();
    s.both();
    // Same or less: nothing to ask.
    s.install(&s.notes("1.1.0", ""), &Consent::all());
    assert!(s.questions().is_empty());
    assert!(s.read("echo").contains("acme.reader"));

    s.install(&s.notes("1.2.0", "\"storage\", \"project.read\""), &Consent::all());
    assert_eq!(s.info("acme.reader").status, PluginStatus::NeedsConsent);
    assert_eq!(s.questions(), [("acme.reader".to_owned(), vec![format!("plugin:{NOTES}")])]);
    s.host.grant("acme.reader", &Consent::default()).unwrap();
    assert!(s.read("echo").contains("acme.reader"));
}

#[test]
fn a_version_the_caller_does_not_accept_is_not_found() {
    let s = setup();
    s.install(&s.package("acme.notes", "1.0.0", "\"storage\"", &export(NOTES, "2.0", "")), &Consent::all());
    s.install(&s.reader(true), &Consent::all());
    assert_eq!(s.listed(), None);
    assert!(s.read("echo").starts_with("NotFound"));
}

#[test]
fn plugins_that_depend_on_each_other_get_no_api_but_run() {
    let s = setup();
    let ends = |id: &str, other: &str| {
        let apis = format!("\"{other}.api\" = \"^1.0\"");
        let rest = format!("{}{}", depends(other, true, &apis), export(&format!("{id}.api"), "1.0", ""));
        s.package(id, "1.0.0", "", &rest)
    };
    s.install(&ends("acme.a", "acme.b"), &Consent::all());
    s.install(&ends("acme.b", "acme.a"), &Consent::all());
    for (id, other) in [("acme.a", "acme.b"), ("acme.b", "acme.a")] {
        assert!(s.call(id, &format!("{other}.api echo")).starts_with("NotFound"));
        assert!(s.info(id).capabilities.is_empty());
    }
    assert!(s.questions().is_empty());
}

#[test]
fn a_set_shows_the_apis_of_the_plugins_that_come_with_it() {
    let s = setup();
    let (notes, reader) = (s.notes("1.0.0", "\"storage\""), s.reader(false));
    assert!(s.host.preview_install(&reader).unwrap().capabilities.is_empty());
    let preview = s.host.preview_install_with(&reader, &[&notes, &reader]).unwrap();
    let cap = &preview.capabilities[0];
    assert_eq!((cap.id.as_str(), cap.risk, cap.optional), ("plugin:acme.notes.list", Risk::Low, false));
    let api = cap.api.as_ref().unwrap();
    assert_eq!((api.plugin.as_str(), api.description.as_str()), ("acme.notes", "The notes"));

    let package = |dir: PathBuf| ConsentedPackage { path: ide_core::IpcPath(dir), consent: Consent::default() };
    s.host.install_set(&[package(notes), package(reader)]).unwrap();
    assert!(s.questions().is_empty());
    assert!(s.read("echo").contains("acme.reader"));
}

/// Approvals and the plugin they are for survive a restart.
#[test]
fn an_approval_is_kept_for_the_next_start() {
    let s = setup();
    s.both();
    let host = PluginHost::new(s.tmp.path().join("plugins"), Arc::new(|_: Option<&str>, _| {}), Limits::default());
    let host = host.unwrap();
    host.load_all();
    let reader = host.list(None).plugins.into_iter().find(|p| p.id == "acme.reader").unwrap();
    assert_eq!(reader.status, PluginStatus::Inactive);
    assert!(reader.capabilities[0].granted);
}
