use super::*;
use ide_core::IdeError;
use ide_dap::adapter::{AdapterLauncher, AdapterSpec, LaunchFuture};
use ide_workspace::SettingsScope;
use parking_lot::Mutex;
use std::sync::Arc;

#[derive(Default)]
struct CaptureAdapter(Mutex<Option<AdapterSpec>>);

impl AdapterLauncher for CaptureAdapter {
    fn launch(&self, spec: AdapterSpec, _: Option<u16>) -> LaunchFuture {
        *self.0.lock() = Some(spec);
        Box::pin(async { Err(IdeError::cancelled()) })
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cpp_debugger_paths_override_adapter_commands() {
    let dir = tempfile::tempdir().unwrap();
    let base = ide_core::canonicalize(dir.path()).unwrap();
    let root = base.join("project");
    let cwd = root.join("build");
    std::fs::create_dir_all(&cwd).unwrap();
    let capture = Arc::new(CaptureAdapter::default());
    let mut host = Host::new(crate::HostConfig::for_test(&base));
    host.debugger = DebugManager::with_launcher(host.languages.clone(), capture.clone());
    host.open_project("main", &root).unwrap();
    host.set_project_trust(&root, true, false).await.unwrap();
    let project = host.project("main").unwrap();

    for (adapter, key, configured) in [
        ("gdb", "gdbExecutable", root.join("custom gdb").to_str().unwrap().to_owned()),
        ("lldb-dap", "lldbDapExecutable", "tools/lldb-dap-custom".into()),
    ] {
        let config = LaunchConfig {
            name: "C++".into(),
            adapter: adapter.into(),
            request: "attach".into(),
            program: None,
            args: vec![],
            cwd: Some(cwd.clone().into()),
            env: Default::default(),
            extra_json: Some(r#"{"pid":1}"#.into()),
            elevated: false,
        };
        let _ = debug_start(&host, "main", config.clone()).await.unwrap_err();
        assert_eq!(capture.0.lock().take().unwrap().command, adapter);

        project
            .settings
            .set(SettingsScope::Project, &format!("debugger.cpp.{key}"), serde_json::json!(configured))
            .unwrap();
        let mut config = config;
        config.request = "launch".into();
        config.program = Some(cwd.join("app").to_str().unwrap().to_owned());
        config.extra_json = None;
        let _ = debug_start(&host, "main", config).await.unwrap_err();
        let spec = capture.0.lock().take().unwrap();
        assert_eq!(spec.adapter, adapter);
        assert_eq!(Path::new(&spec.command), root.join(configured));
        assert_eq!(spec.cwd, cwd);
    }
}
