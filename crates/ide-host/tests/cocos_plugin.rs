//! Exercise the optional Creator Tools package with an isolated profile. The desktop works without it.

use ide_core::{Diagnostic, Pos, TextEdit, ipc_path::to_ipc};
use ide_host::plugins::{
    Consent, PluginEvent, PluginHost, PluginSource, PluginStatus, PluginWorkspace, navigation::Snapshot,
};
use ide_plugin::{HostError, Invocation, Limits, ProviderDocument, WorkbenchEvent};
use parking_lot::Mutex;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

const PLUGIN: &str = "cocos.creator";

struct Workspace {
    creator: PathBuf,
    unity: PathBuf,
    web: PathBuf,
}

impl PluginWorkspace for Workspace {
    fn projects(&self) -> Vec<PathBuf> {
        vec![self.creator.clone(), self.unity.clone(), self.web.clone()]
    }

    fn open_project_roots(&self) -> Vec<PathBuf> {
        self.projects()
    }

    fn trusted(&self, root: &Path) -> bool {
        root == self.creator || root == self.unity || root == self.web
    }

    fn project_of(&self, window: &str) -> Option<PathBuf> {
        match window {
            "creator" => Some(self.creator.clone()),
            "unity" => Some(self.unity.clone()),
            "web" => Some(self.web.clone()),
            _ => None,
        }
    }

    fn project_windows(&self, root: &Path) -> Vec<String> {
        ["creator", "unity", "web"]
            .into_iter()
            .filter(|window| self.project_of(window).as_deref() == Some(root))
            .map(str::to_owned)
            .collect()
    }

    fn buffer_text(&self, _: &Path) -> Option<String> {
        None
    }

    fn document(&self, _: &Path) -> Option<(u64, String)> {
        None
    }

    fn apply_edits(&self, _: &Path, _: u64, _: &[TextEdit], _: bool) -> Result<u64, HostError> {
        Err(HostError::Failed("No editor is open".into()))
    }

    fn publish_diagnostics(&self, _: &str, _: &Path, _: Vec<Diagnostic>) -> Result<(), HostError> {
        Ok(())
    }
}

fn sources(root: &Path, window: &str) -> PathBuf {
    root.join(if window == "web" { "src" } else { "assets" })
}

fn project(base: &Path, name: &str) -> PathBuf {
    let root = base.join(name);
    let dir = sources(&root, name);
    let kit = dir.join("Kit");
    fs::create_dir_all(&kit).unwrap();
    let manifest = if name == "web" { r#"{"name":"web"}"# } else { r#"{"creator":{"version":"3.8.8"}}"# };
    fs::write(root.join("package.json"), manifest).unwrap();
    fs::write(root.join("tsconfig.json"), "{}").unwrap();
    fs::write(dir.join("Kit.meta"), r#"{"uuid":"a7a8b9aa-21b7-4031-ba2c-728964cc3097"}"#).unwrap();
    fs::write(kit.join("Player.ts"), "@ccclass('Player')\nexport class Player extends Component {}").unwrap();
    fs::write(dir.join("Query.ts"), "node.getComponent(Player)").unwrap();
    fs::write(kit.join("Player.ts.meta"), r#"{"uuid":"4bf8b77d-d2b7-40fa-891a-c96fcf777b26"}"#).unwrap();
    fs::write(kit.join("Level.scene"), r#"[{"__type__":"4bf8bd90rdA+okayW/Pd3sm"}]"#).unwrap();
    fs::write(kit.join("Level.scene.meta"), r#"{"uuid":"4d96e6e0-724b-4523-9df5-82fd9751f230"}"#).unwrap();
    ide_core::canonicalize(root).unwrap()
}

fn invocation(root: &Path, window: &str) -> Invocation {
    Invocation { client: Some(window.into()), workspace_root: Some(root.into()), ..Invocation::default() }
}

fn check_navigation(host: &PluginHost, root: &Path, window: &str, creator: bool) {
    let file = |path: PathBuf, language: &str| {
        let text = fs::read_to_string(&path).unwrap();
        let snapshot = Snapshot { path: &path, text: &text, symbols: &[], scope: "", version: Some(1) };
        host.index_navigation(root, snapshot, invocation(root, window)).unwrap();
        ProviderDocument { path, text, language: language.into(), version: 1 }
    };
    let kit = sources(root, window).join("Kit");
    let script = kit.join("Player.ts");
    let component = file(script.clone(), "typescript");
    let class = Pos::new(1, "export class Pl".len() as u32);
    assert_eq!(host.indexed_symbol_at(root, &script, class, Some(window)).is_some(), creator, "{window} index");

    let path = sources(root, window).join("Query.ts");
    let text = fs::read_to_string(&path).unwrap();
    let mut query = ProviderDocument { path, language: "typescript".into(), version: 1, text };
    let at = Pos::new(0, "node.getComponent(Pl".len() as u32);
    let targets = host.provide_definition(&query, at);
    if creator {
        assert!(targets.iter().any(|target| target.path == script && target.range.start.line == 1), "{targets:?}");
    } else {
        assert!(targets.is_empty(), "{window} received Creator definitions: {targets:?}");
    }

    query.text = "node.getComponent(Play".into();
    query.version += 1;
    let end = Pos::new(0, query.text.len() as u32);
    // The host may discard the first answer that misses the editor's soft deadline.
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let items = host.provide_completion(&query, end, None);
        if !creator {
            assert!(items.is_empty(), "{window} received Creator completions");
            break;
        }
        if items.iter().any(|(plugin, item)| plugin == PLUGIN && item.label == "Player") {
            break;
        }
        assert!(Instant::now() < deadline, "Creator completion did not return Player");
        std::thread::sleep(Duration::from_millis(25));
    }
    let linked = |folder: &Path, name: &str, doc: &ProviderDocument| {
        let scene = file(folder.join("Level.scene"), "json");
        file(folder.join(format!("{name}.meta")), "json");
        let at = Pos::new(0, r#"[{"__type__":""#.len() as u32);
        let targets = host.provide_definition(&scene, at);
        let lenses = host.language_code_lenses(doc);
        if creator {
            assert_eq!(targets.len(), 1);
            assert_eq!(targets[0].path, doc.path);
            assert!(lenses.iter().any(|(id, lens)| id == PLUGIN
                && lens.command == "cocos.find-usages"
                && lens.title == "1 Cocos asset reference"));
        } else {
            assert!(targets.is_empty() && lenses.is_empty());
        }
    };
    linked(&kit, "Player.ts", &component);
    if creator {
        let copy = root.join("assets/Copy");
        ide_workspace::file_ops::copy(&kit, &copy).unwrap();
        ide_workspace::file_ops::rename(&copy.join("Player.ts"), &copy.join("Moved.ts")).unwrap();
        let moved = file(copy.join("Moved.ts"), "typescript");
        linked(&copy, "Moved.ts", &moved);
        linked(&kit, "Player.ts", &component);
    }
}

fn check_shader(host: &PluginHost, dir: &Path, creator: bool) {
    let doc = ProviderDocument {
        path: dir.join("Surface.effect"),
        language: "cocos-effect".into(),
        version: 1,
        text: "CCProgram surface %{\nuniform vec4 tint;\nvec4 main () { return tint; }\n}%".into(),
    };
    fs::write(&doc.path, &doc.text).unwrap();
    let at = Pos::new(2, "vec4 main () { return ti".len() as u32);
    let targets = host.provide_definition(&doc, at);
    if !creator {
        assert!(targets.is_empty() && host.provide_hover(&doc, at).is_empty());
        return;
    }
    assert_eq!(targets.len(), 1, "{targets:?}");
    assert_eq!(targets[0].path, doc.path);
    assert_eq!(targets[0].range.start, Pos::new(1, "uniform vec4 ".len() as u32));
    let deadline = Instant::now() + Duration::from_secs(5);
    while !host.provide_hover(&doc, at).iter().any(|hover| hover.markdown.contains("vec4")) {
        assert!(Instant::now() < deadline, "Missing Creator shader hover");
        std::thread::sleep(Duration::from_millis(25));
    }
}

fn profile_host(profile: &Path) -> PluginHost {
    PluginHost::new(profile.join("plugins"), Arc::new(|_: Option<&str>, _: PluginEvent| {}), Limits::default()).unwrap()
}

fn fixture(root: &Path) -> Arc<Workspace> {
    let creator = project(root, "creator");
    // Keep the Creator version, assets and scripts. Unity markers must take precedence.
    let unity = project(root, "unity");
    fs::create_dir_all(unity.join("ProjectSettings")).unwrap();
    fs::write(unity.join("ProjectSettings/ProjectVersion.txt"), "m_EditorVersion: 6000.0.0f1").unwrap();
    let web = project(root, "web");
    Arc::new(Workspace { creator, unity, web })
}

fn connect(host: &PluginHost, workspace: &Arc<Workspace>) {
    host.set_workspace(Some(workspace.clone()));
    let trusted = workspace.clone();
    host.set_project_policy(Arc::new(move |root| trusted.trusted(root)));
    host.load_all();
}

fn package() -> Option<PathBuf> {
    let value = std::env::var_os("OPENIDEA_COCOS_PLUGIN").filter(|value| !value.is_empty())?;
    let path = ide_core::canonicalize(value).expect("OPENIDEA_COCOS_PLUGIN must identify a local plugin");
    let dir = if path.ends_with("dist/plugin.wasm") { path.parent()?.parent()?.to_owned() } else { path };
    assert!(
        dir.join("plugin.toml").is_file(),
        "Set OPENIDEA_COCOS_PLUGIN to the plugin directory or its dist/plugin.wasm"
    );
    assert!(dir.join("dist/plugin.wasm").is_file(), "Build the optional plugin before running its tests");
    Some(dir)
}

#[test]
fn local_creator_project_keeps_native_asset_operations_without_a_plugin() {
    let temp = tempfile::tempdir().unwrap();
    let workspace = fixture(temp.path());
    let host = profile_host(temp.path());
    connect(&host, &workspace);
    host.startup_finished();
    host.sync_project(&workspace.creator);
    assert!(host.info_of(PLUGIN).is_err());
    assert!(host.list(Some(&workspace.creator)).ui.iter().all(|item| item.plugin_id != PLUGIN));
    assert!(ide_workspace::cocos::detect(&workspace.creator).is_some());
    assert!(!ide_workspace::cocos::is_project(&workspace.unity));
    assert!(!ide_workspace::cocos::is_project(&workspace.web));
    let kit = workspace.creator.join("assets/Kit");
    ide_workspace::file_ops::rename(&kit.join("Player.ts"), &kit.join("Moved.ts")).unwrap();
    assert!(kit.join("Moved.ts.meta").is_file());
    assert!(!kit.join("Player.ts.meta").exists());
    assert!(!workspace.creator.join("extensions").exists());
}

#[test]
fn creator_tools_is_optional_scoped_and_uninstallable() {
    let Some(package) = package() else { return };
    let temp = tempfile::tempdir().unwrap();
    let workspace = fixture(temp.path());
    let notifications = Arc::new(Mutex::new(Vec::new()));
    let sink = {
        let notifications = notifications.clone();
        move |window: Option<&str>, event: PluginEvent| {
            if let PluginEvent::Notification { plugin_id, actions, .. } = event
                && plugin_id == PLUGIN
            {
                for action in actions {
                    notifications.lock().push((window.map(str::to_owned), action.command));
                }
            }
        }
    };
    let host = Arc::new(PluginHost::new(temp.path().join("plugins"), Arc::new(sink), Limits::default()).unwrap());
    connect(&host, &workspace);
    let installed = host.install_from_dir(&package, &Consent::default()).unwrap();
    assert_eq!(installed.id, PLUGIN);
    assert_eq!(installed.source, PluginSource::Installed);
    assert_eq!(
        fs::read(installed.path.join("dist/plugin.wasm")).unwrap(),
        fs::read(package.join("dist/plugin.wasm")).unwrap()
    );
    let mut capabilities: Vec<_> = installed.capabilities.iter().map(|cap| cap.id.as_str()).collect();
    capabilities.sort_unstable();
    assert_eq!(capabilities, ["events", "project.read"]);
    assert!(installed.capabilities.iter().all(|cap| cap.granted && !cap.optional));
    host.startup_finished();
    for root in workspace.projects() {
        host.sync_project(&root);
    }
    let info = host.info_of(PLUGIN).unwrap();
    assert_eq!(info.status, PluginStatus::Active, "{:?}", info.error);
    assert_eq!(info.stats.activations, 1);
    assert!(host.list(None).plugins.iter().any(|p| p.id == PLUGIN));
    let available = host.list(Some(&workspace.creator));
    let mut commands: Vec<_> = available
        .ui
        .iter()
        .filter(|item| item.plugin_id == PLUGIN && item.point == "commands")
        .map(|item| item.key.as_str())
        .collect();
    commands.sort_unstable();
    assert_eq!(commands, ["cocos.find-usages", "cocos.reindex", "cocos.settings"]);
    for window in ["creator", "unity", "web"] {
        let root = workspace.project_of(window).unwrap();
        let path = sources(&root, window).join("Query.ts");
        host.post_window_events(window, vec![WorkbenchEvent::FileOpened(to_ipc(&path))], None);
    }
    assert!(host.wait_events(Duration::from_secs(10)));
    assert!(notifications.lock().is_empty());
    for window in ["creator", "unity", "web"] {
        let root = workspace.project_of(window).unwrap();
        let eligible = window == "creator";
        check_navigation(&host, &root, window, eligible);
        check_shader(&host, &sources(&root, window), eligible);
        assert!(host.status_snapshot(window).iter().all(|s| s.plugin_id != PLUGIN));
        let result = host.run_command(PLUGIN, "cocos.reindex", None, invocation(&root, window));
        assert_eq!(result.is_ok(), eligible, "{window} reindex: {result:?}");
        assert!(!root.join("extensions").exists());
        assert!(!root.join(".openidea/settings.toml").exists());
    }
    let languages = ide_language::LanguageRegistry::load(None).unwrap();
    languages.attach_plugins(host.language_store().clone());
    for (file, id, text) in [
        (
            "Light.effect",
            "cocos-effect",
            "CCEffect %{\n  techniques: []\n}%\nCCProgram surf %{\nuniform vec4 tint;\n}%",
        ),
        ("Shading.chunk", "cocos-program", "// tint\nuniform vec4 tint;\nvoid main () { }"),
    ] {
        let path = workspace.creator.join("assets").join(file);
        fs::write(&path, text).unwrap();
        let lang = languages.detect(&path, None);
        assert_eq!(lang.as_str(), id);
        let until = Instant::now() + Duration::from_secs(5);
        loop {
            if let Some(tokens) = host.syntax_provider().highlights(&lang, text)
                && !tokens.is_empty()
            {
                assert!(tokens.iter().all(|token| token.start < token.end && token.end as usize <= text.len()));
                break;
            }
            assert!(Instant::now() < until, "No highlights for {file}");
            std::thread::sleep(Duration::from_millis(20));
        }
    }
    host.set_enabled(PLUGIN, false).unwrap();
    assert_eq!(host.info_of(PLUGIN).unwrap().status, PluginStatus::Disabled);
    host.set_enabled(PLUGIN, true).unwrap();
    host.uninstall(PLUGIN).unwrap();
    assert!(host.info_of(PLUGIN).is_err());
    assert!(host.language_store().with_owners().iter().all(|(owner, _)| owner != PLUGIN));
    assert!(ide_workspace::cocos::is_project(&workspace.creator));
    drop(host);
    let reopened = profile_host(temp.path());
    connect(&reopened, &workspace);
    reopened.startup_finished();
    assert!(reopened.info_of(PLUGIN).is_err());
}
