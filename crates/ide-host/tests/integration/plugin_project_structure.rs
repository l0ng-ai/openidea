//! API 1.24 `project-structure.set`: Project Structure a plugin contributes applies without a
//! reopen, stays out of the settings file, yields to the user's own marks and goes with the plugin.
use crate::common;

use ide_core::ipc_path::to_ipc;
use ide_host::plugins::{Consent, HostWorkspace, PluginHost};
use ide_host::{Host, ops};
use ide_plugin::{Invocation, Limits};
use ide_workspace::settings::SettingsScope;
use ide_workspace::{RootKind, SourceFolder};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

const ID: &str = "test.project-structure";

fn fixture() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../ide-plugin/tests/fixtures/project-structure")
}

async fn setup(tmp: &Path, consent: &Consent) -> (Arc<Host>, Arc<PluginHost>, PathBuf) {
    let root = ide_core::canonicalize(tmp).unwrap().join("project");
    for file in ["java/app/App.java", "javatests/app/AppTest.java", "out/gen.txt", "lib/guava.jar"] {
        let file = root.join(file);
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(file, "needle\n").unwrap();
    }
    let host = Arc::new(Host::new(common::host_config(tmp)));
    host.open_project("main", &root).unwrap();
    ops::project::project_trust_set(&host, root.clone(), true, false).await.unwrap();
    let plugins =
        Arc::new(PluginHost::new(tmp.join("plugins"), Arc::new(|_: Option<&str>, _| {}), Limits::default()).unwrap());
    plugins.set_workspace(Some(Arc::new(HostWorkspace(Arc::downgrade(&host)))));
    plugins.install_from_dir(&fixture(), consent).unwrap();
    (host, plugins, root)
}

fn set(plugins: &PluginHost, root: &Path, lines: &str) -> Result<(), String> {
    let inv =
        Invocation { client: Some("main".into()), workspace_root: Some(root.to_path_buf()), ..Default::default() };
    plugins.run_command(ID, "set", Some(lines), inv).map(|_| ()).map_err(|e| e.message)
}

/// The roots the project has, by path.
fn roots(host: &Host) -> Vec<(String, RootKind)> {
    host.project("main").unwrap().roots().roots.into_iter().map(|r| (r.path, r.kind)).collect()
}

fn indexed(host: &Host, name: &str) -> usize {
    let project = host.project("main").unwrap();
    assert!(project.index.wait_idle(Duration::from_secs(20)));
    project.index.files_named(name).len()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_contribution_applies_live_and_stays_out_of_the_settings_file() {
    let tmp = tempfile::tempdir().unwrap();
    let (host, plugins, root) = setup(tmp.path(), &Consent::all()).await;
    assert_eq!(indexed(&host, "gen.txt"), 1);
    let guava = to_ipc(&root.join("lib/guava.jar"));
    let structure = format!(
        "source java/app\ntest javatests/app\nexcluded out\nlibrary guava|{guava}||compile\nmodule java/app||17|library:guava,module:javatests/app\n"
    );
    set(&plugins, &root, &structure).unwrap();

    let expected = [
        ("java/app".to_owned(), RootKind::Source),
        ("javatests/app".to_owned(), RootKind::Test),
        ("out".to_owned(), RootKind::Excluded),
    ];
    assert_eq!(roots(&host), expected);
    let project = host.project("main").unwrap();
    let effective = project.settings.effective().project_structure;
    assert_eq!(effective.libraries.iter().map(|l| l.name.as_str()).collect::<Vec<_>>(), ["guava"]);
    assert_eq!(effective.modules["java/app"].language_level, "17");
    let deps: Vec<_> =
        effective.modules["java/app"].dependencies.iter().map(|d| (d.kind.as_str(), d.target.as_str())).collect();
    assert_eq!(deps, [("library", "guava"), ("module", "javatests/app")]);
    // The windows see the folders as detected from the plugin, and not in their settings.
    let detected = project.roots().detected;
    let from_plugin =
        SourceFolder { path: "out".into(), kind: RootKind::Excluded, detected_from: Some(format!("plugin:{ID}")) };
    assert!(detected.contains(&from_plugin), "{detected:?}");
    let shown = ops::project::settings_get(&host, "main").await.project_structure;
    assert!(shown.source_roots.is_empty() && shown.excluded.is_empty() && shown.libraries.is_empty());
    assert!(!root.join(".openidea/settings.toml").exists(), "nothing is written to the settings file");
    // The excluded folder leaves the index without a reopen.
    let mut gone = false;
    for _ in 0..100 {
        if indexed(&host, "gen.txt") == 0 {
            gone = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert!(gone, "out/gen.txt is still indexed");

    // The user unmarks a contributed folder: it stays unmarked after the next `set`.
    ops::project::set_settings(&host, "main", SettingsScope::Project, "projectStructure.unmarked", r#"["java/app"]"#)
        .unwrap();
    set(&plugins, &root, &structure).unwrap();
    assert!(!roots(&host).iter().any(|(path, _)| path == "java/app"), "{:?}", roots(&host));

    // An invalid contribution changes nothing.
    let err = set(&plugins, &root, "source ../outside\n").unwrap_err();
    assert!(err.contains("not a folder inside the project"), "{err}");
    let err = set(&plugins, &root, "module java/app|/no/such/jdk|17\n").unwrap_err();
    assert!(err.contains("not a JDK"), "{err}");
    assert!(roots(&host).contains(&("out".to_owned(), RootKind::Excluded)));

    // Replaced, then cleared by an empty contribution.
    set(&plugins, &root, "excluded java\n").unwrap();
    assert_eq!(roots(&host), [("java".to_owned(), RootKind::Excluded)]);
    set(&plugins, &root, "").unwrap();
    assert!(roots(&host).is_empty(), "{:?}", roots(&host));

    // Disabling the plugin removes what it contributed.
    set(&plugins, &root, &structure).unwrap();
    assert!(!roots(&host).is_empty());
    plugins.set_enabled(ID, false).unwrap();
    assert!(roots(&host).is_empty(), "{:?}", roots(&host));
    assert!(host.project("main").unwrap().settings.effective().project_structure.libraries.is_empty());
    host.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn without_the_grant_or_trust_nothing_is_contributed() {
    let tmp = tempfile::tempdir().unwrap();
    let declined = Consent { optional: Vec::new(), signer_change: false };
    let (host, plugins, root) = setup(tmp.path(), &declined).await;
    let err = set(&plugins, &root, "excluded out\n").unwrap_err();
    assert!(err.contains("project.structure"), "{err}");
    assert!(roots(&host).is_empty());

    let tmp = tempfile::tempdir().unwrap();
    let (host, plugins, root) = setup(tmp.path(), &Consent::all()).await;
    ops::project::project_trust_set(&host, root.clone(), false, false).await.unwrap();
    let err = set(&plugins, &root, "excluded out\n").unwrap_err();
    assert!(err.contains("not trusted"), "{err}");
    assert!(roots(&host).is_empty());
    host.shutdown().await;
}
