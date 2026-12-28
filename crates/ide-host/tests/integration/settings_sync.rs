//! Settings Sync between two machines through a local bare repository.

use crate::common;

use ide_host::Host;
use ide_host::ops::settings_sync::{
    SettingsSyncAnswer, SettingsSyncMode, SettingsSyncResult, has_local_changes, sync_now,
};
use ide_ssh::secrets::testing::use_memory_store;
use std::collections::BTreeMap;
use std::path::Path;

type Storage = BTreeMap<String, BTreeMap<String, String>>;

fn machine(dir: &Path, remote: &Path, settings: &str) -> Host {
    std::fs::create_dir_all(dir.join("config")).unwrap();
    let repository = format!("[settingsSync]\nrepository = {:?}\n", remote.to_str().unwrap());
    std::fs::write(dir.join("config/settings.toml"), format!("{repository}{settings}")).unwrap();
    Host::new(common::host_config(dir))
}

fn storage(entries: &[(&str, &str, &str)]) -> Storage {
    let mut out = Storage::new();
    for (category, key, value) in entries {
        out.entry((*category).into()).or_default().insert((*key).into(), (*value).into());
    }
    out
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn two_machines_sync_through_a_bare_repository() {
    use_memory_store();
    let tmp = tempfile::tempdir().unwrap();
    let remote = tmp.path().join("settings.git");
    assert!(std::process::Command::new("git").args(["init", "--bare", "-q"]).arg(&remote).status().unwrap().success());

    let a = machine(
        &tmp.path().join("a"),
        &remote,
        "[general]\nconfirmExit = false\nlastRunVersion = \"a\"\n[editor]\nfontSize = 15\n\
         [languages.python]\ninterpreter = \"/a/bin/python\"\n[proxy]\npassword = \"p\"\n[terminal.env]\nAWS_ACCESS_KEY_ID = \"AKIA-SECRET\"\n",
    );
    let b = machine(
        &tmp.path().join("b"),
        &remote,
        "[general]\nlastRunVersion = \"b\"\n[editor]\ntabSize = 2\n[languages.python]\ninterpreter = \"/b/bin/python\"\n",
    );
    let macros = storage(&[("macros", "openidea.macros.v1", "[\"a\"]")]);
    let a_storage = storage(&[("macros", "openidea.macros.v1", "[\"a\"]"), ("plugins", "acme.minimap", "Minimap")]);

    // A pushes first; B finds settings it never synced with and is asked.
    assert_eq!(sync_now(&a, &a_storage, None, false).unwrap(), SettingsSyncResult::default());
    let asked = sync_now(&b, &Storage::new(), None, false).unwrap();
    assert!(asked.needs_choice);
    let merged = sync_now(&b, &Storage::new(), answer(&asked, SettingsSyncMode::Merge), false).unwrap();
    assert!(merged.settings_changed);
    assert_eq!(merged.storage, macros);
    let minimap = BTreeMap::from([("acme.minimap".to_owned(), "Minimap".to_owned())]);
    assert_eq!(merged.plugins_elsewhere, minimap, "offered, not installed");
    let settings = b.global_settings.effective();
    assert_eq!((settings.editor.font_size, settings.editor.tab_size), (15.0, 2));
    assert_eq!(settings.languages.python.interpreter, "/b/bin/python", "machine paths stay");
    assert_eq!((settings.general.confirm_exit, settings.general.last_run_version.as_str()), (false, "b"));

    // A picks up B's change; nothing secret or machine-specific reached the repository.
    assert!(sync_now(&a, &macros, None, false).unwrap().settings_changed);
    assert_eq!(a.global_settings.effective().editor.tab_size, 2);
    assert_eq!(a.global_settings.effective().languages.python.interpreter, "/a/bin/python");
    let log = std::process::Command::new("git").current_dir(&remote).args(["log", "-p", "main"]).output().unwrap();
    let log = String::from_utf8(log.stdout).unwrap();
    assert!(
        log.contains("\"fontSize\": 15")
            && !log.contains("python")
            && !log.contains("password")
            && !log.contains("lastRunVersion")
            && !log.contains("AKIA-SECRET"),
        "{log}"
    );

    // Nothing changed since: the check after a settings change stays off the network.
    assert!(!has_local_changes(&a, &macros).unwrap());
    assert!(has_local_changes(&a, &a_storage).unwrap(), "a newly installed plugin counts");
    a.global_settings
        .set(ide_workspace::settings::SettingsScope::Global, "languages.python.interpreter", "/a/py2".into())
        .unwrap();
    assert!(!has_local_changes(&a, &macros).unwrap(), "machine paths do not count");

    // Both change the font size: each machine's own value wins where it syncs, and is reported.
    a.global_settings.set(ide_workspace::settings::SettingsScope::Global, "editor.fontSize", 16.into()).unwrap();
    assert!(has_local_changes(&a, &macros).unwrap());
    b.global_settings.set(ide_workspace::settings::SettingsScope::Global, "editor.fontSize", 17.into()).unwrap();
    sync_now(&a, &macros, None, false).unwrap();
    let late = sync_now(&b, &macros, None, false).unwrap();
    assert_eq!(late.overwritten, ["editor.fontSize"]);
    sync_now(&a, &macros, None, false).unwrap();
    assert_eq!(a.global_settings.effective().editor.font_size, 17.0);
}

fn answer(asked: &SettingsSyncResult, mode: SettingsSyncMode) -> Option<SettingsSyncAnswer> {
    Some(SettingsSyncAnswer { mode, target: asked.target.clone().expect("the question names its repository") })
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_answer_applies_only_to_the_repository_it_was_asked_about() {
    use_memory_store();
    let tmp = tempfile::tempdir().unwrap();
    let init = |name: &str| {
        let remote = tmp.path().join(name);
        assert!(
            std::process::Command::new("git").args(["init", "--bare", "-q"]).arg(&remote).status().unwrap().success()
        );
        remote
    };
    let (first, second) = (init("first.git"), init("second.git"));
    sync_now(&machine(&tmp.path().join("o1"), &first, "[editor]\nfontSize = 11\n"), &Storage::new(), None, false)
        .unwrap();
    sync_now(&machine(&tmp.path().join("o2"), &second, "[editor]\nfontSize = 22\n"), &Storage::new(), None, false)
        .unwrap();
    let editor = || {
        let out =
            std::process::Command::new("git").current_dir(&second).args(["show", "main:editor.json"]).output().unwrap();
        String::from_utf8(out.stdout).unwrap()
    };
    let before = editor();

    // Asked about the first repository; another window points to the second before the answer.
    let me = machine(&tmp.path().join("me"), &first, "[editor]\nfontSize = 15\n");
    let asked = sync_now(&me, &Storage::new(), None, false).unwrap();
    assert!(asked.needs_choice);
    me.global_settings
        .set(ide_workspace::settings::SettingsScope::Global, "settingsSync.repository", second.to_str().unwrap().into())
        .unwrap();
    let error = sync_now(&me, &Storage::new(), answer(&asked, SettingsSyncMode::ReplaceRemote), false).unwrap_err();
    assert!(error.message.contains("changed since you were asked"), "{}", error.message);
    assert_eq!(editor(), before, "the second repository keeps its settings");

    // The second repository gets its own question, and that answer applies.
    let asked = sync_now(&me, &Storage::new(), None, false).unwrap();
    assert!(asked.needs_choice);
    sync_now(&me, &Storage::new(), answer(&asked, SettingsSyncMode::ReplaceRemote), false).unwrap();
    assert!(editor().contains("\"fontSize\": 15"), "{}", editor());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_overwrite_names_the_repository_configured_now() {
    use_memory_store();
    let tmp = tempfile::tempdir().unwrap();
    let remote = tmp.path().join("settings.git");
    assert!(std::process::Command::new("git").args(["init", "--bare", "-q"]).arg(&remote).status().unwrap().success());
    let a = machine(&tmp.path().join("a"), &remote, "[editor]\nfontSize = 15\n");
    sync_now(&a, &Storage::new(), None, false).unwrap();
    let b = machine(&tmp.path().join("b"), &remote, "[editor]\nfontSize = 22\n");
    let overwrite = |mode| Some(SettingsSyncAnswer { mode, target: String::new() });

    // No merge base yet: an overwrite skips the first-sync question, in both directions.
    let pulled = sync_now(&b, &Storage::new(), overwrite(SettingsSyncMode::ReplaceLocal), false).unwrap();
    assert!(!pulled.needs_choice);
    assert_eq!(b.global_settings.effective().editor.font_size, 15.0);
    b.global_settings.set(ide_workspace::settings::SettingsScope::Global, "editor.fontSize", 33.into()).unwrap();
    sync_now(&b, &Storage::new(), overwrite(SettingsSyncMode::ReplaceRemote), false).unwrap();
    sync_now(&a, &Storage::new(), None, false).unwrap();
    assert_eq!(a.global_settings.effective().editor.font_size, 33.0);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_folder_of_the_repository_holds_the_settings() {
    use_memory_store();
    let tmp = tempfile::tempdir().unwrap();
    let remote = tmp.path().join("settings.git");
    assert!(std::process::Command::new("git").args(["init", "--bare", "-q"]).arg(&remote).status().unwrap().success());
    // "<path> <blob>" per file, so a file kept in place keeps its line.
    let tree = || {
        let out =
            std::process::Command::new("git").current_dir(&remote).args(["ls-tree", "-r", "main"]).output().unwrap();
        assert!(out.status.success());
        let listing = String::from_utf8(out.stdout).unwrap();
        listing
            .lines()
            .filter_map(|l| l.split_once('\t'))
            .map(|(meta, path)| format!("{path} {}\n", meta.rsplit(' ').next().unwrap()))
            .collect::<String>()
    };
    let in_folder = |folder: &str, settings: &str| {
        format!(
            "repositoryFolder = {folder:?}
{settings}"
        )
    };
    let macros = storage(&[("macros", "openidea.macros.v1", "[\"a\"]")]);

    // A machine left at the root (settings from before the folder existed) syncs as before.
    let root = machine(&tmp.path().join("root"), &remote, "[editor]\nfontSize = 13\n");
    sync_now(&root, &Storage::new(), None, false).unwrap();
    let root_tree = tree();
    assert!(root_tree.lines().all(|f| !f.contains('/')) && root_tree.contains("editor.json"), "{root_tree}");

    // A writes into its folder only; the root's files stay as they are.
    let a = machine(&tmp.path().join("a"), &remote, &in_folder("ide/openidea", "[editor]\nfontSize = 15\n"));
    sync_now(&a, &macros, None, false).unwrap();
    let after = tree();
    let (inside, outside): (Vec<_>, Vec<_>) = after.lines().partition(|f| f.starts_with("ide/openidea/"));
    assert_eq!(outside.join("\n") + "\n", root_tree);
    assert!(
        inside.iter().any(|f| f.starts_with("ide/openidea/editor.json "))
            && inside.iter().any(|f| f.starts_with("ide/openidea/macros.json ")),
        "{after}"
    );

    // A fresh machine with the same folder gets A's settings, not the root's.
    let b = machine(&tmp.path().join("b"), &remote, &in_folder("ide/openidea/", ""));
    let asked = sync_now(&b, &Storage::new(), None, false).unwrap();
    assert!(asked.needs_choice);
    let pulled = sync_now(&b, &Storage::new(), answer(&asked, SettingsSyncMode::ReplaceLocal), false).unwrap();
    assert_eq!(pulled.storage, macros);
    assert_eq!(b.global_settings.effective().editor.font_size, 15.0);
    sync_now(&root, &Storage::new(), None, false).unwrap();
    assert_eq!(root.global_settings.effective().editor.font_size, 13.0, "the root keeps its own settings");

    // Moving to a folder that holds settings asks first, as a new repository does.
    root.global_settings
        .set(ide_workspace::settings::SettingsScope::Global, "settingsSync.repositoryFolder", "ide/openidea".into())
        .unwrap();
    let before_choice = tree();
    let asked = sync_now(&root, &Storage::new(), None, false).unwrap();
    assert!(asked.needs_choice);
    assert_eq!(tree(), before_choice);
    assert_eq!(root.global_settings.effective().editor.font_size, 13.0);

    // The folder changes again before the answer: the answer was about the other folder.
    root.global_settings
        .set(ide_workspace::settings::SettingsScope::Global, "settingsSync.repositoryFolder", "".into())
        .unwrap();
    let error = sync_now(&root, &Storage::new(), answer(&asked, SettingsSyncMode::ReplaceRemote), false).unwrap_err();
    assert!(error.message.contains("changed since you were asked"), "{}", error.message);
    assert_eq!(tree(), before_choice);

    // Moving A to an empty folder uploads its settings there; the old folder is left alone.
    let old = tree();
    a.global_settings
        .set(ide_workspace::settings::SettingsScope::Global, "settingsSync.repositoryFolder", "moved".into())
        .unwrap();
    assert!(has_local_changes(&a, &macros).unwrap(), "no merge base for the new folder");
    assert_eq!(sync_now(&a, &macros, None, false).unwrap(), SettingsSyncResult::default());
    let moved = tree();
    assert!(old.lines().all(|f| moved.contains(f)) && moved.contains("moved/editor.json"), "{moved}");

    // An invalid folder stops the sync, naming the folder, before anything is written.
    a.global_settings
        .set(ide_workspace::settings::SettingsScope::Global, "settingsSync.repositoryFolder", "../up".into())
        .unwrap();
    let error = sync_now(&a, &macros, None, false).unwrap_err();
    assert!(error.message.contains("../up") && error.message.contains("relative path"), "{}", error.message);
    assert_eq!(tree(), moved);
}

/// Commits `contents` over `name` in the repository (`None` deletes it), as another tool would.
fn edit_remote(remote: &Path, work: &Path, name: &str, contents: Option<&str>) {
    let git = |dir: &Path, args: &[&str]| {
        let mut command = std::process::Command::new("git");
        command.current_dir(dir).args(["-c", "user.name=t", "-c", "user.email=t@example.test"]).args(args);
        assert!(command.status().unwrap().success(), "{args:?}");
    };
    let _ = std::fs::remove_dir_all(work);
    git(remote.parent().unwrap(), &["clone", "-q", remote.to_str().unwrap(), work.to_str().unwrap()]);
    match contents {
        Some(text) => std::fs::write(work.join(name), text).unwrap(),
        None => std::fs::remove_file(work.join(name)).unwrap(),
    }
    git(work, &["commit", "-qam", "edit"]);
    git(work, &["push", "-q", "origin", "HEAD:main"]);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_broken_or_missing_file_never_clears_this_computers_settings() {
    use_memory_store();
    let tmp = tempfile::tempdir().unwrap();
    let remote = tmp.path().join("settings.git");
    assert!(
        std::process::Command::new("git")
            .args(["init", "--bare", "-q", "-b", "main"])
            .arg(&remote)
            .status()
            .unwrap()
            .success()
    );
    let a = machine(&tmp.path().join("a"), &remote, "[editor]\nfontSize = 15\n");
    let macros = storage(&[("macros", "openidea.macros.v1", "[\"a\"]")]);
    sync_now(&a, &macros, None, false).unwrap();
    let show = |name: &str| {
        let spec = format!("main:{name}");
        let out = std::process::Command::new("git").current_dir(&remote).args(["show", &spec]).output().unwrap();
        String::from_utf8(out.stdout).unwrap()
    };

    // Conflict markers or another shape: the sync stops, naming the file, and changes nothing.
    for (name, broken) in [("editor.json", "<<<<<<< theirs\n{}\n"), ("macros.json", "[]\n")] {
        let good = show(name);
        edit_remote(&remote, &tmp.path().join("work"), name, Some(broken));
        let error = sync_now(&a, &macros, None, false).unwrap_err();
        assert!(error.message.contains(name), "{}", error.message);
        assert_eq!(a.global_settings.effective().editor.font_size, 15.0, "{name}");
        assert_eq!(show(name), broken, "{name} is left for the user to repair");
        edit_remote(&remote, &tmp.path().join("work"), name, Some(&good));
        let repaired = sync_now(&a, &macros, None, false).unwrap();
        assert!(!repaired.settings_changed && repaired.storage.is_empty(), "{repaired:?}");
    }

    // An unreadable plugin list is left alone; the rest still syncs.
    let good = show("plugins.json");
    edit_remote(&remote, &tmp.path().join("work"), "plugins.json", Some("<<<<<<< theirs\n"));
    let with_plugin = storage(&[("macros", "openidea.macros.v1", "[\"a\"]"), ("plugins", "acme.minimap", "Minimap")]);
    assert!(sync_now(&a, &with_plugin, None, false).unwrap().plugins_elsewhere.is_empty());
    assert_eq!(show("plugins.json"), "<<<<<<< theirs\n");
    edit_remote(&remote, &tmp.path().join("work"), "plugins.json", Some(&good));

    // A deleted file is written again from this computer's settings.
    edit_remote(&remote, &tmp.path().join("work"), "editor.json", None);
    let result = sync_now(&a, &macros, None, false).unwrap();
    assert!(!result.settings_changed, "{result:?}");
    assert_eq!(a.global_settings.effective().editor.font_size, 15.0);
    assert!(show("editor.json").contains("\"fontSize\": 15"));
}
