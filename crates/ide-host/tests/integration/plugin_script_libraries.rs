//! API 1.26 `project-structure.set-script-libraries`: a plugin's files reach the project's
//! language servers, only ones it may read, and leave with the plugin, not with its idle instance.
use crate::common;

use ide_core::ipc_path::to_ipc;
use ide_host::plugins::{Consent, HostWorkspace, PluginHost};
use ide_host::{Host, ops};
use ide_lsp::ScriptLibraries;
use ide_plugin::{Invocation, Limits};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

const ID: &str = "test.script-libraries";

async fn setup(tmp: &Path, consent: &Consent) -> (Arc<Host>, Arc<PluginHost>, PathBuf) {
    let tmp = ide_core::canonicalize(tmp).unwrap();
    let root = tmp.join("project");
    std::fs::create_dir_all(&root).unwrap();
    std::fs::write(root.join("shim.js"), "function shim() {}\n").unwrap();
    std::fs::write(root.join("notes.txt"), "notes\n").unwrap();
    std::fs::write(tmp.join("outside.d.ts"), "declare const secret: string;\n").unwrap();
    let host = Arc::new(Host::new(common::host_config(&tmp)));
    host.open_project("main", &root).unwrap();
    ops::project::project_trust_set(&host, root.clone(), true, false).await.unwrap();
    let limits = Limits { idle_timeout: Some(Duration::from_millis(50)), ..Limits::default() };
    let plugins = Arc::new(PluginHost::new(tmp.join("plugins"), Arc::new(|_: Option<&str>, _| {}), limits).unwrap());
    plugins.set_workspace(Some(Arc::new(HostWorkspace(Arc::downgrade(&host)))));
    let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("../ide-plugin/tests/fixtures/script-libraries");
    plugins.install_from_dir(&fixture, consent).unwrap();
    (host, plugins, root)
}

fn run(plugins: &PluginHost, root: &Path, command: &str, files: &str) -> Result<Option<String>, String> {
    let inv =
        Invocation { client: Some("main".into()), workspace_root: Some(root.to_path_buf()), ..Default::default() };
    plugins.run_command(ID, command, Some(files), inv).map_err(|e| e.message)
}

fn libraries(host: &Host) -> ScriptLibraries {
    host.project("main").unwrap().lsp.script_libraries()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn libraries_outlive_the_idle_instance_and_leave_with_the_plugin() {
    let tmp = tempfile::tempdir().unwrap();
    let (host, plugins, root) = setup(tmp.path(), &Consent::all()).await;
    assert_eq!(libraries(&host), ScriptLibraries::default());
    let shim = to_ipc(&root.join("shim.js"));
    let types = PathBuf::from(run(&plugins, &root, "set", &shim).unwrap().unwrap());
    let set = libraries(&host);
    assert_eq!(set.files, [ide_core::canonicalize(&types).unwrap(), root.join("shim.js")]);
    assert_eq!((set.lib.clone(), set.shared_globals), (vec!["lib.es2020.d.ts".to_owned()], true));

    // Files the plugin may not read, or that are no libraries, change nothing.
    for (path, error) in [
        (to_ipc(&root.parent().unwrap().join("outside.d.ts")), "fs.read"),
        (to_ipc(&root.join("missing.d.ts")), "no such file"),
        (to_ipc(&root.join("notes.txt")), "not a .d.ts or .js file"),
        (to_ipc(&root), "not a file"),
        ("shim.js".to_owned(), "not an absolute path"),
    ] {
        let err = run(&plugins, &root, "set", &path).unwrap_err();
        assert!(err.contains(error), "{path}: {err}");
        assert_eq!(libraries(&host), set);
    }

    // Reclaiming the idle instance keeps them.
    tokio::time::sleep(Duration::from_millis(100)).await;
    plugins.tick();
    assert_eq!(plugins.instances(), 0);
    assert_eq!(libraries(&host), set);

    run(&plugins, &root, "clear", "").unwrap();
    assert_eq!(libraries(&host), ScriptLibraries::default());

    run(&plugins, &root, "set", &shim).unwrap();
    plugins.set_enabled(ID, false).unwrap();
    assert_eq!(libraries(&host), ScriptLibraries::default());

    // Disabled for this project only, it stays available to others.
    plugins.set_enabled(ID, true).unwrap();
    run(&plugins, &root, "set", &shim).unwrap();
    let key = ide_host::plugins::local_project_key(&root);
    plugins.set_enabled_for_project(ID, &key, Some(false), false).unwrap();
    assert_eq!(libraries(&host), ScriptLibraries::default());

    plugins.set_enabled_for_project(ID, &key, Some(true), false).unwrap();
    run(&plugins, &root, "set", &shim).unwrap();
    plugins.uninstall(ID).unwrap();
    assert_eq!(libraries(&host), ScriptLibraries::default());
    host.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn without_the_grant_or_trust_no_library_is_added() {
    let tmp = tempfile::tempdir().unwrap();
    let declined = Consent { optional: Vec::new(), signer_change: false };
    let (host, plugins, root) = setup(tmp.path(), &declined).await;
    let err = run(&plugins, &root, "set", "").unwrap_err();
    assert!(err.contains("project.structure"), "{err}");
    assert_eq!(libraries(&host), ScriptLibraries::default());
    host.shutdown().await;

    let tmp = tempfile::tempdir().unwrap();
    let (host, plugins, root) = setup(tmp.path(), &Consent::all()).await;
    ops::project::project_trust_set(&host, root.clone(), false, false).await.unwrap();
    let err = run(&plugins, &root, "set", "").unwrap_err();
    assert!(err.contains("not trusted"), "{err}");
    assert_eq!(libraries(&host), ScriptLibraries::default());
    host.shutdown().await;
}
