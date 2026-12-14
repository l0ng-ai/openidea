use ide_core::settings::InheritedFrom;
use ide_workspace::{
    SettingsScope::{Global, Project},
    SettingsStore,
};
use serde_json::{Value, json};
use std::fs;

const METHOD: &str = "vcs.git.updateMethod";
const SHARED: &str = "# team settings\n[vcs.git]\nupdateMethod = \"merge\"\n";

#[test]
fn local_overrides_shared_in_store_and_project_reader() {
    let dir = tempfile::tempdir().unwrap();
    let project = dir.path().join("project");
    let config = dir.path().join("config");
    let settings = project.join(".openidea");
    fs::create_dir_all(&settings).unwrap();
    fs::create_dir_all(&config).unwrap();
    fs::write(config.join("settings.toml"), "[editor]\nfontSize = 15\ntabSize = 2\n").unwrap();
    let shared = settings.join("settings.toml");
    fs::write(&shared, format!("{SHARED}[editor]\ntabSize = 3\n[files]\nexclude = ['team']\n")).unwrap();
    let local = settings.join("settings.local.toml");
    fs::write(&local, "[vcs.git]\nupdateMethod = 'rebase'\n[files]\nexclude = ['scratch']\n").unwrap();
    let store = SettingsStore::load(&config, Some(&project));
    let mut reader = store.reader();
    for value in [store.effective(), reader.effective(&project), store.for_project(&project).effective()] {
        assert_eq!(value.vcs.git.update_method, "rebase");
        assert_eq!(value.files.exclude, ["scratch"]);
        assert_eq!((value.editor.font_size, value.editor.tab_size), (15.0, 3));
    }
    let layer = store.layer(Project);
    assert_eq!(layer.vcs.git.update_method, "rebase");
    assert_eq!(layer.editor.tab_size, 3);
    assert_eq!(store.layer(Global).editor.tab_size, 2);
    assert_eq!(reader.effective(&dir.path().join("other")).vcs.git.update_method, "merge");

    fs::write(&shared, "[editor]\ntabSize = 'wide'").unwrap();
    assert_eq!(reader.effective(&project).vcs.git.update_method, "rebase");
    assert_eq!(store.reload().editor.tab_size, 2);
    fs::write(&shared, SHARED).unwrap();
    for invalid in ["[bad", "[editor]\ntabSize = 'wide'\n[vcs.git]\nupdateMethod = 'rebase'"] {
        fs::write(&local, invalid).unwrap();
        assert_eq!(reader.effective(&project).vcs.git.update_method, "merge");
        assert!(!store.personal_settings()[METHOD].overridden);
        assert!(store.set(Project, METHOD, json!("rebase")).is_err());
        assert_eq!(fs::read_to_string(&local).unwrap(), invalid);
        store.set(Project, "editor.tabSize", json!(5)).unwrap();
        assert_eq!(store.reload().editor.tab_size, 5);
    }
}

#[test]
fn project_write_preserves_shared_settings_and_creates_personal_file() {
    let dir = tempfile::tempdir().unwrap();
    let project = dir.path().join("project");
    let config = dir.path().join("config");
    let settings = project.join(".openidea");
    fs::create_dir_all(&settings).unwrap();
    let shared = settings.join("settings.toml");
    let local = settings.join("settings.local.toml");
    let ignore = settings.join(".gitignore");
    fs::write(&ignore, "# mine\n/changelists.json").unwrap();
    let store = SettingsStore::load(&config, Some(&project));
    assert_eq!(store.personal_settings()[METHOD].inherited_from, InheritedFrom::Default);
    store.set(Global, METHOD, json!("rebase")).unwrap();
    assert_eq!(store.personal_settings()[METHOD].inherited_from, InheritedFrom::Global);
    fs::write(&shared, SHARED).unwrap();
    assert_eq!(store.reload().vcs.git.update_method, "merge");
    store.set(Project, METHOD, Value::Null).unwrap();
    assert!(store.set(Project, METHOD, json!(42)).is_err());
    assert!(!local.exists());
    store.set(Project, METHOD, json!("rebase")).unwrap();
    assert_eq!(fs::read_to_string(&shared).unwrap(), SHARED);
    assert!(fs::read_to_string(&local).unwrap().contains("rebase"));
    let store = SettingsStore::load(&config, Some(&project));
    assert_eq!(store.effective().vcs.git.update_method, "rebase");
    let info = &store.personal_settings()[METHOD];
    assert!(info.overridden);
    assert_eq!(info.inherited_from, InheritedFrom::Shared);
    assert_eq!(info.inherited, "merge");
    store.set(Project, METHOD, json!("merge")).unwrap();
    assert!(store.personal_settings()[METHOD].overridden);
    assert_eq!(store.set(Project, METHOD, Value::Null).unwrap().vcs.git.update_method, "merge");
    assert!(!store.personal_settings()[METHOD].overridden);
    assert_eq!(fs::read_to_string(&shared).unwrap(), SHARED);
    assert_eq!(fs::read_to_string(ignore).unwrap(), "# mine\n/changelists.json\n/settings.local.toml\n");
}

#[test]
fn repository_exclusions_and_build_links_are_personal() {
    let dir = tempfile::tempdir().unwrap();
    let project = dir.path().join("project");
    let store = SettingsStore::load(&dir.path().join("config"), Some(&project));
    for (key, value) in [
        ("vcs.mappings.excluded", json!(["scratch"])),
        ("languages.java.maven.unlinkedProjects", json!(["scratch/pom.xml"])),
        ("languages.java.maven.linkedProjects", json!(["../tools/pom.xml"])),
        ("languages.java.gradle.linkedProjects", json!([])),
    ] {
        store.set(Project, key, value).unwrap();
        assert!(store.personal_settings()[key].overridden);
    }
    let shared = project.join(".openidea/settings.toml");
    assert!(!shared.exists());
    store.set(Project, "vcs.mappings.added", json!(["vendor"])).unwrap();
    let value = store.reload();
    assert_eq!(value.vcs.mappings.excluded, ["scratch"]);
    assert_eq!(value.vcs.mappings.added, ["vendor"]);
    assert_eq!(value.languages.java.maven.unlinked_projects, ["scratch/pom.xml"]);
    assert_eq!(value.languages.java.gradle.linked_projects, Some(vec![]));
    assert!(!fs::read_to_string(shared).unwrap().contains("excluded"));
    assert!(
        store
            .set(Project, "languages.java.gradle.linkedProjects", Value::Null)
            .unwrap()
            .languages
            .java
            .gradle
            .linked_projects
            .is_none()
    );
}

#[test]
fn neither_project_file_can_relax_user_policy() {
    let dir = tempfile::tempdir().unwrap();
    let project = dir.path().join("project");
    let settings = project.join(".openidea");
    fs::create_dir_all(&settings).unwrap();
    let store = SettingsStore::load(&dir.path().join("config"), Some(&project));
    store.set(Global, "agentSecurity.blockedCommands", json!(["one"])).unwrap();
    fs::write(settings.join("settings.toml"), "[agentSecurity]\nblockedCommands = ['two']").unwrap();
    fs::write(settings.join("settings.local.toml"), "[mcpServer]\nenabled = true\n[agents.defaults.codex]\nmode = 'full-access'\n[agentSecurity]\nallowedCommands = ['one']\nblockedCommands = ['two','three']\n").unwrap();
    for value in [store.reload(), store.reader().effective(&project), store.layer(Project)] {
        assert!(!value.mcp_server.enabled);
        assert!(value.agents.defaults.is_empty());
        assert!(value.agent_security.allowed_commands.is_empty());
        assert!(value.agent_security.blocked_commands.ends_with(&["two".into(), "three".into()]));
    }
    assert_eq!(store.effective().agent_security.blocked_commands, ["one", "two", "three"]);
}

#[test]
fn parent_writes_validate_both_files_before_saving() {
    let dir = tempfile::tempdir().unwrap();
    let project = dir.path().join("project");
    let store = SettingsStore::load(&dir.path().join("config"), Some(&project));
    let settings = project.join(".openidea");
    assert!(store.set(Project, "vcs.mappings", json!({"added":["sdk"], "excluded":42})).is_err());
    assert!(!settings.exists());
    store.set(Project, "vcs.mappings", json!({"added":["sdk"], "excluded":["private"]})).unwrap();
    let shared = fs::read_to_string(settings.join("settings.toml")).unwrap();
    let local = fs::read_to_string(settings.join("settings.local.toml")).unwrap();
    assert!(shared.contains("sdk") && !shared.contains("private"));
    assert!(local.contains("private") && !local.contains("sdk"));
    store.set_map_entry(Project, "vcs.git", "updateMethod", json!("rebase")).unwrap();
    assert!(store.personal_settings()[METHOD].overridden);
}

#[test]
fn clearing_a_table_clears_its_personal_entries_too() {
    let dir = tempfile::tempdir().unwrap();
    let project = dir.path().join("project");
    let store = SettingsStore::load(&dir.path().join("config"), Some(&project));
    store.set(Project, METHOD, json!("rebase")).unwrap();
    for clear in [Value::Null, json!({})] {
        store.set(Project, "vcs.mappings", json!({"added":["sdk"], "excluded":["private"]})).unwrap();
        let value = store.set(Project, "vcs.mappings", clear).unwrap();
        assert!(value.vcs.mappings.is_empty());
        assert!(store.reader().effective(&project).vcs.mappings.is_empty());
        assert_eq!(value.vcs.git.update_method, "rebase");
    }
}

#[cfg(unix)]
#[test]
fn a_failed_second_write_leaves_the_store_and_files_ready_for_retry() {
    let dir = tempfile::tempdir().unwrap();
    let project = dir.path().join("project");
    let settings = project.join(".openidea");
    fs::create_dir_all(&settings).unwrap();
    let store = SettingsStore::load(&dir.path().join("config"), Some(&project));
    let shared = settings.join("settings.toml");
    let local = settings.join("settings.local.toml");
    store.set(Project, "vcs.mappings.added", json!(["old"])).unwrap();
    let original = fs::read_to_string(&shared).unwrap();
    std::os::unix::fs::symlink("missing", &local).unwrap();
    let save = || store.set(Project, "vcs.mappings", json!({"added":["sdk"], "excluded":["private"]}));
    assert!(save().is_err());
    assert_eq!(fs::read_to_string(&shared).unwrap(), original);
    assert_eq!(store.effective().vcs.mappings, store.reader().effective(&project).vcs.mappings);
    fs::remove_file(&local).unwrap();
    let saved = save().unwrap();
    assert_eq!(saved.vcs.mappings.added, ["sdk"]);
    assert_eq!(saved.vcs.mappings.excluded, ["private"]);
}
