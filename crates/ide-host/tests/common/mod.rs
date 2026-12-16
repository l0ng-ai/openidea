//! Shared by the integration tests (each declares `mod common;`).

use ide_host::HostConfig;
use std::path::Path;
use std::sync::Arc;

/// A host under `base`: `config`, `data` and `data` again for the machine-local directory,
/// built-in languages, no grammars, a sink that drops events, the window as its own owner, the
/// current tokio runtime and no project environment. Override fields with
/// `HostConfig { sink_for: .., ..common::host_config(base) }`. Call it inside a runtime.
pub fn host_config(base: &Path) -> HostConfig {
    HostConfig {
        config_dir: base.join("config"),
        data_dir: base.join("data"),
        local_data_dir: base.join("data"),
        languages: Arc::new(ide_language::LanguageRegistry::load(None).unwrap()),
        syntax: Arc::default(),
        sink_for: Box::new(|_| Arc::new(ide_core::NullSink)),
        owner: |w| w,
        runtime: tokio::runtime::Handle::current(),
        project_environment: false,
    }
}

/// Held by a test for as long as it uses the process-wide editor plugin host.
#[allow(dead_code)]
pub struct EditorProvidersGuard(#[allow(dead_code)] std::sync::MutexGuard<'static, ()>);

/// `set_editor_providers` is process-wide: tests that set it must not overlap under `cargo test`,
/// which runs them as threads of one process (nextest gives each test its own process). The guard
/// is held across `.await`s on purpose: it is the whole point. Tests that only read the host (plugin
/// lookups in `ops/lsp.rs`, formatters, plugin diagnostics) do not take it; nothing depends on that
/// today.
#[allow(dead_code)]
pub fn editor_providers_guard() -> EditorProvidersGuard {
    static LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
    EditorProvidersGuard(LOCK.lock().unwrap_or_else(std::sync::PoisonError::into_inner))
}

/// The address a diff's revision pane gives `path` at `revision` of the repository `repo`.
#[allow(dead_code)]
pub fn revision_uri(repo: &Path, revision: &str, path: &Path) -> String {
    let payload = serde_json::to_vec(&serde_json::json!({ "repo": repo, "revision": revision, "path": path })).unwrap();
    let hex: String = payload.iter().map(|b| format!("{b:02x}")).collect();
    format!("git-revision:{hex}/{}", path.file_name().unwrap().to_string_lossy())
}
