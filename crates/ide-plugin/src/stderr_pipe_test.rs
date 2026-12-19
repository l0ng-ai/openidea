use super::*;
use crate::{Limits, PluginEngine, Runtime, RuntimeSetup};
use ide_extension::Capability;
use std::sync::Arc;

struct NullHost;

impl HostApi for NullHost {
    fn database_upsert(&self, _root: &Path, _source: crate::PluginDataSource) -> Result<(), HostError> {
        Err(HostError::Failed("unused".into()))
    }

    fn database_remove(&self, _root: &Path, _id: &str) -> Result<(), HostError> {
        Err(HostError::Failed("unused".into()))
    }

    fn database_sources(&self, _root: &Path) -> Result<Vec<String>, HostError> {
        Err(HostError::Failed("unused".into()))
    }

    fn database_credential(&self, _root: &Path, _id: &str, _password: String) -> Result<(), HostError> {
        Err(HostError::Failed("unused".into()))
    }

    fn database_connect(
        &self,
        _root: &Path,
        _client: &str,
        _id: &str,
        _cancel: &CancellationToken,
        _timeout: Duration,
    ) -> Result<(), HostError> {
        Err(HostError::Failed("unused".into()))
    }

    fn lsp_request(
        &self,
        _root: &Path,
        _server: &str,
        _method: &str,
        _params: Option<String>,
        _notify: bool,
        _cancel: &CancellationToken,
        _timeout: Duration,
    ) -> Result<String, HostError> {
        Err(HostError::Failed("unused".into()))
    }

    fn build_dependencies(&self, _root: &Path, _module: Option<&str>) -> Result<Vec<crate::DependencyNode>, HostError> {
        Err(HostError::Failed("unused".into()))
    }

    fn build_sdks(&self, _root: &Path, _kind: Option<&str>) -> Result<Vec<crate::SdkInfo>, HostError> {
        Err(HostError::Failed("unused".into()))
    }

    fn build_artifacts(&self, _root: &Path) -> Result<Vec<crate::ArtifactInfo>, HostError> {
        Err(HostError::Failed("unused".into()))
    }

    fn mcp_stdio_command(&self, _client: &str) -> Option<Vec<String>> {
        None
    }

    fn extension_contributions(&self, _point: &str) -> Result<Vec<(String, String)>, HostError> {
        Err(HostError::Failed("unused".into()))
    }

    fn register_run_target(
        &self,
        _root: &Path,
        _target: crate::PluginRunTarget,
        _generation: Option<u64>,
    ) -> Result<(), HostError> {
        Err(HostError::Failed("unused".into()))
    }

    fn unregister_run_target(&self, _root: &Path, _id: &str) {}

    fn start_run(
        &self,
        _client: &str,
        _config: &str,
        _args: Vec<String>,
        _options: crate::PluginRunStartOptions,
        _cancel: &CancellationToken,
        _timeout: Duration,
    ) -> Result<String, HostError> {
        Err(HostError::Failed("unused".into()))
    }

    fn open_terminal_session(
        &self,
        _client: &str,
        _key: String,
        _title: String,
        _cmd: ProcessCommand,
        _cwd: Option<String>,
        _cancel: &CancellationToken,
        _timeout: Duration,
    ) -> Result<String, HostError> {
        Err(HostError::Failed("unused".into()))
    }

    fn write_terminal(
        &self,
        _client: &str,
        _key: &str,
        _text: String,
        _cancel: &CancellationToken,
        _timeout: Duration,
    ) -> Result<(), HostError> {
        Err(HostError::Failed("unused".into()))
    }

    fn open_content_tab(
        &self,
        _client: &str,
        _tab: crate::ContentTab,
        _cancel: &CancellationToken,
        _timeout: Duration,
    ) -> Result<(), HostError> {
        Err(HostError::Failed("unused".into()))
    }

    fn register_diff_review(
        &self,
        _client: &str,
        _diff: &crate::FileDiff,
        _key: String,
        _path: &str,
        _review: &crate::DiffReview,
    ) -> Result<String, HostError> {
        Err(HostError::Failed("unused".into()))
    }

    fn show_diff_review(
        &self,
        _client: &str,
        _session: String,
        _diff: crate::FileDiff,
        _path: String,
        _review: crate::DiffReview,
    ) {
    }

    fn close_diff_review(&self, _client: &str, _session: &str) {}

    fn reply_diff_review(
        &self,
        _client: &str,
        _request: &str,
        _reply: Result<crate::DiffReview, String>,
    ) -> Result<(), HostError> {
        Err(HostError::Failed("unused".into()))
    }

    fn open_diff(
        &self,
        _client: &str,
        _diff: crate::FileDiff,
        _file_name: Option<String>,
        _at: Option<crate::DiffPosition>,
    ) -> Result<(), HostError> {
        Err(HostError::Failed("unused".into()))
    }

    fn reply_content_tab(
        &self,
        _client: &str,
        _request: &str,
        _reply: crate::ContentTabReply,
    ) -> Result<(), HostError> {
        Err(HostError::Failed("unused".into()))
    }

    fn open_editors(&self, _client: &str) -> Result<Vec<crate::OpenEditor>, HostError> {
        Err(HostError::Failed("unused".into()))
    }

    fn editor_open(
        &self,
        _client: &str,
        _path: &Path,
        _selection: Option<ide_core::Range>,
        _as_text: bool,
    ) -> Result<(), HostError> {
        Err(HostError::Failed("unused".into()))
    }

    fn editor_ranges(
        &self,
        _client: &str,
        _path: &Path,
        _ranges: Vec<ide_core::Range>,
        _reveal: bool,
    ) -> Result<(), HostError> {
        Err(HostError::Failed("unused".into()))
    }

    fn search_text(
        &self,
        _client: Option<&str>,
        _root: &Path,
        _query: crate::TextQuery,
        _limit: u32,
        _cancel: &CancellationToken,
        _deadline: Instant,
    ) -> Result<crate::TextSearch, HostError> {
        Err(HostError::Failed("unused".into()))
    }

    fn problems(&self, _client: &str, _path: Option<&Path>) -> Result<Vec<crate::FileProblems>, HostError> {
        Err(HostError::Failed("unused".into()))
    }

    fn decorations(&self, _path: Option<&Path>, _set: &str, _items: Vec<crate::Decoration>) -> Result<(), HostError> {
        Err(HostError::Failed("unused".into()))
    }

    fn file_decorations(
        &self,
        _path: Option<&Path>,
        _set: &str,
        _item: Option<crate::FileDecoration>,
    ) -> Result<(), HostError> {
        Err(HostError::Failed("unused".into()))
    }

    fn file_icon_decorations(&self, _set: &str, _items: Vec<(PathBuf, String)>) -> Result<(), HostError> {
        Err(HostError::Failed("unused".into()))
    }

    fn fork_agent_session(
        &self,
        _client: &str,
        _agent: &str,
        _session_id: &str,
        _cwd: &Path,
    ) -> Result<String, HostError> {
        Err(HostError::Failed("unused".into()))
    }

    fn start_agent_task(
        &self,
        _client: &str,
        _provider: &str,
        _prompt: &str,
        _fork: Option<(&str, &Path)>,
    ) -> Result<String, HostError> {
        Err(HostError::Failed("unused".into()))
    }

    fn vcs_log(
        &self,
        _root: &Path,
        _path: Option<&str>,
        _limit: u32,
        _cancel: &CancellationToken,
    ) -> Result<Vec<crate::CommitInfo>, HostError> {
        Err(HostError::Failed("unused".into()))
    }

    fn vcs_blame(&self, _client: Option<&str>, _root: &Path, _path: &str) -> Result<Vec<crate::BlameLine>, HostError> {
        Err(HostError::Failed("unused".into()))
    }

    fn vcs_diff(
        &self,
        _root: &Path,
        _path: Option<&str>,
        _against: Option<&str>,
        _cancel: &CancellationToken,
    ) -> Result<Option<String>, HostError> {
        Err(HostError::Failed("unused".into()))
    }

    fn notify(
        &self,
        _client: Option<&str>,
        _level: NotificationLevel,
        _title: String,
        _body: String,
        _actions: Vec<crate::NotificationAction>,
    ) -> Result<(), HostError> {
        Err(HostError::Failed("unused".into()))
    }

    fn notify_project(
        &self,
        _root: &Path,
        _level: NotificationLevel,
        _title: String,
        _body: String,
        _actions: Vec<crate::NotificationAction>,
    ) -> Result<(), HostError> {
        Err(HostError::Failed("unused".into()))
    }

    fn copy_to_clipboard(&self, _client: Option<&str>, _text: String) -> Result<(), HostError> {
        Err(HostError::Failed("unused".into()))
    }

    fn read_clipboard(&self, _client: &str, _cancel: &CancellationToken) -> Result<crate::ClipboardContent, HostError> {
        Err(HostError::Failed("unused".into()))
    }

    fn open_url(&self, _client: Option<&str>, _url: String) -> Result<(), HostError> {
        Err(HostError::Failed("unused".into()))
    }

    fn open_project(&self, _client: Option<&str>, _path: String, _new_window: bool) -> Result<(), HostError> {
        Err(HostError::Failed("unused".into()))
    }

    fn ask(
        &self,
        _client: Option<&str>,
        _prompt: Prompt,
        _cancel: &CancellationToken,
    ) -> Result<Option<Vec<String>>, HostError> {
        Err(HostError::Failed("unused".into()))
    }

    fn reveal_view(&self, _client: Option<&str>, _view: &str, _allow_dialogs: bool) -> Result<(), HostError> {
        Err(HostError::Failed("unused".into()))
    }

    fn set_view_badge(&self, _client: Option<&str>, _view: &str, _badge: Option<String>) -> Result<(), HostError> {
        Err(HostError::Failed("unused".into()))
    }

    fn open_settings(&self, _client: Option<&str>, _target: SettingsTarget) -> Result<(), HostError> {
        Err(HostError::Failed("unused".into()))
    }

    fn owns_command(&self, _id: &str) -> bool {
        false
    }

    fn execute_command(
        &self,
        _invocation: &Invocation,
        _id: &str,
        _arg: Option<String>,
        _cancel: &CancellationToken,
        _timeout: Duration,
    ) -> Result<Option<String>, HostError> {
        Err(HostError::Failed("unused".into()))
    }

    fn output_write(&self, _channel: &str, _text: Option<&str>) -> Result<(), HostError> {
        Err(HostError::Failed("unused".into()))
    }

    fn output_reveal(&self, _client: &str, _channel: &str) -> Result<(), HostError> {
        Err(HostError::Failed("unused".into()))
    }

    fn require_api(&self, _what: &str, _minor: u64) -> Result<(), HostError> {
        Err(HostError::Failed("unused".into()))
    }

    fn status_item(&self, _id: &str, _item: Option<StatusItem>) {}

    fn check_status_menu(&self, _menu: &[crate::StatusMenuEntry]) -> Result<(), HostError> {
        Err(HostError::Failed("unused".into()))
    }

    fn window_status_item(&self, _client: &str, _id: &str, _item: Option<StatusItem>) -> Result<(), HostError> {
        Err(HostError::Failed("unused".into()))
    }

    fn console_rules(&self, _rules: Vec<crate::ConsoleRule>) -> Result<(), HostError> {
        Err(HostError::Failed("unused".into()))
    }

    fn set_context(&self, _client: Option<&str>, _key: &str, _value: Option<String>) -> Result<(), HostError> {
        Err(HostError::Failed("unused".into()))
    }

    fn projects(&self) -> Vec<std::path::PathBuf> {
        Vec::new()
    }

    fn member_roots(&self, _root: &Path) -> Vec<std::path::PathBuf> {
        Vec::new()
    }

    fn symbols(
        &self,
        _root: &Path,
        _query: &str,
        _limit: usize,
        _cancel: &CancellationToken,
        _deadline: Instant,
    ) -> Result<Vec<crate::SymbolInfo>, HostError> {
        Err(HostError::Failed("unused".into()))
    }

    fn buffer_text(&self, _path: &Path) -> Option<String> {
        None
    }

    fn document(&self, _path: &Path) -> Option<(u64, String)> {
        None
    }

    fn refresh_line_markers(&self, _root: &Path, _path: Option<&Path>) -> Result<(), HostError> {
        Err(HostError::Failed("unused".into()))
    }

    fn apply_edits(
        &self,
        _client: Option<&str>,
        _path: &Path,
        _version: u64,
        _edits: Vec<ide_core::TextEdit>,
    ) -> Result<u64, HostError> {
        Err(HostError::Failed("unused".into()))
    }

    fn storage_get(&self, _key: &str) -> Result<Option<String>, HostError> {
        Err(HostError::Failed("unused".into()))
    }

    fn storage_set(&self, _key: &str, _value: Option<String>) -> Result<(), HostError> {
        Err(HostError::Failed("unused".into()))
    }

    fn storage_keys(&self, _prefix: &str) -> Result<Vec<String>, HostError> {
        Err(HostError::Failed("unused".into()))
    }

    fn vcs_status(&self, _root: &Path) -> Result<Option<RepositoryStatus>, HostError> {
        Err(HostError::Failed("unused".into()))
    }

    fn vcs_remotes(&self, _root: &Path) -> Result<Vec<(String, String)>, HostError> {
        Err(HostError::Failed("unused".into()))
    }

    fn vcs_roots(&self, _root: &Path) -> Result<Vec<String>, HostError> {
        Err(HostError::Failed("unused".into()))
    }

    fn vcs_repository_at(&self, _root: &Path, _path: &str) -> Result<Option<crate::RepositoryInfo>, HostError> {
        Err(HostError::Failed("unused".into()))
    }

    fn vcs_fetch(&self, _root: &Path, _cancel: &CancellationToken) -> Result<(), HostError> {
        Err(HostError::Failed("unused".into()))
    }

    fn pending_commit(
        &self,
        _client: Option<&str>,
        _cancel: &CancellationToken,
    ) -> Result<Option<CommitDraft>, HostError> {
        Err(HostError::Failed("unused".into()))
    }

    fn set_commit_message(&self, _client: Option<&str>, _revision: u64, _message: String) -> Result<(), HostError> {
        Err(HostError::Failed("unused".into()))
    }

    fn find_files(
        &self,
        _root: &Path,
        _glob: &str,
        _limit: usize,
        _cancel: &CancellationToken,
        _deadline: Instant,
    ) -> Result<Vec<String>, HostError> {
        Err(HostError::Failed("unused".into()))
    }

    fn publish_diagnostics(&self, _path: &Path, _items: Vec<ide_core::Diagnostic>) -> Result<(), HostError> {
        Err(HostError::Failed("unused".into()))
    }

    fn fetch(&self, _request: HttpRequest, _cancel: &CancellationToken) -> Result<HttpResponse, HostError> {
        Err(HostError::Failed("unused".into()))
    }

    fn fetch_stream(&self, _request: HttpRequest, _cancel: &CancellationToken) -> Result<HttpStreamHead, HostError> {
        Err(HostError::Failed("unused".into()))
    }

    fn http_stream_read(
        &self,
        _id: u64,
        _max: usize,
        _timeout: Duration,
        _cancel: &CancellationToken,
    ) -> Result<(Vec<u8>, bool), HostError> {
        Err(HostError::Failed("unused".into()))
    }

    fn http_stream_close(&self, _id: u64) {}

    fn websocket_connect(
        &self,
        _root: &Path,
        _request: crate::WebSocketRequest,
        _timeout: Duration,
    ) -> Result<u64, HostError> {
        Err(HostError::Failed("unused".into()))
    }

    fn websocket_send(&self, _connection: u64, _bytes: Vec<u8>) -> Result<(), HostError> {
        Err(HostError::Failed("unused".into()))
    }

    fn websocket_drain(&self, _connection: u64, _limit: usize) -> Result<crate::WebSocketBatch, HostError> {
        Err(HostError::Failed("unused".into()))
    }

    fn websocket_close(&self, _connection: u64) {}

    fn net_ask(
        &self,
        _subject: &ide_extension::ledger::Subject,
        _client: Option<&str>,
        _host: &str,
        _cancel: &CancellationToken,
    ) -> Result<Option<bool>, HostError> {
        Err(HostError::Failed("unused".into()))
    }

    fn secret_is_set(&self, _name: &str) -> bool {
        false
    }

    fn secret_set(&self, _name: &str, _value: Option<&str>) -> Result<(), HostError> {
        Err(HostError::Failed("unused".into()))
    }

    fn begin_loopback(&self, _client: &str, _path: &str) -> Result<(u64, String), HostError> {
        Err(HostError::Failed("unused".into()))
    }

    fn begin_loopback_port(&self, _client: &str, _path: &str, _port: u16) -> Result<(u64, String), HostError> {
        Err(HostError::Failed("unused".into()))
    }

    fn wait_loopback(
        &self,
        _client: &str,
        _id: u64,
        _timeout: Duration,
        _cancel: &CancellationToken,
    ) -> Result<Option<String>, HostError> {
        Err(HostError::Failed("unused".into()))
    }

    fn close_loopback(&self, _id: u64) {}

    fn ipc_connect(&self, _name: &str, _cancel: &CancellationToken, _timeout: Duration) -> Result<u64, HostError> {
        Err(HostError::Failed("unused".into()))
    }

    fn ipc_write(
        &self,
        _id: u64,
        _bytes: Vec<u8>,
        _cancel: &CancellationToken,
        _timeout: Duration,
    ) -> Result<(), HostError> {
        Err(HostError::Failed("unused".into()))
    }

    fn ipc_read(
        &self,
        _id: u64,
        _max: usize,
        _timeout: Duration,
        _cancel: &CancellationToken,
    ) -> Result<Vec<u8>, HostError> {
        Err(HostError::Failed("unused".into()))
    }

    fn ipc_close(&self, _id: u64) {}

    fn run_process(
        &self,
        _cmd: ProcessCommand,
        _cwd: Option<&Path>,
        _stdin: Option<String>,
        _cancel: &CancellationToken,
        _timeout: Duration,
    ) -> Result<ProcessOutput, HostError> {
        Err(HostError::Failed("unused".into()))
    }

    fn run_process_with_options(
        &self,
        _cmd: ProcessCommand,
        _cwd: Option<&Path>,
        _stdin: Option<String>,
        _cancel: &CancellationToken,
        _timeout: Duration,
        _options: Option<crate::types::ProcessOptions>,
    ) -> Result<ProcessOutput, HostError> {
        Err(HostError::Failed("unused".into()))
    }

    fn subscribe(&self, _kind: EventKind) {}

    fn subscribe_paths_with_options(
        &self,
        _kind: &str,
        _globs: Vec<String>,
        _debounce_ms: Option<u32>,
    ) -> Result<(), HostError> {
        Err(HostError::Failed("unused".into()))
    }

    fn project_generation(&self, _root: &Path) -> Result<u64, HostError> {
        Err(HostError::Failed("unused".into()))
    }

    fn unsubscribe(&self, _kind: &str) {}

    fn start_process(
        &self,
        _cmd: ProcessCommand,
        _cwd: Option<&Path>,
        _client: Option<&str>,
    ) -> Result<u64, HostError> {
        Err(HostError::Failed("unused".into()))
    }

    fn start_process_stream(
        &self,
        _cmd: ProcessCommand,
        _cwd: Option<&Path>,
        _client: Option<&str>,
        _options: Option<crate::types::ProcessOptions>,
    ) -> Result<u64, HostError> {
        Err(HostError::Failed("unused".into()))
    }

    fn poll_process(&self, _id: u64, _max: usize) -> Result<ProcessChunk, HostError> {
        Err(HostError::Failed("unused".into()))
    }

    fn write_process(
        &self,
        _id: u64,
        _text: &str,
        _cancel: &CancellationToken,
        _timeout: Duration,
    ) -> Result<(), HostError> {
        Err(HostError::Failed("unused".into()))
    }

    fn close_process_stdin(&self, _id: u64) -> Result<(), HostError> {
        Err(HostError::Failed("unused".into()))
    }

    fn kill_process(&self, _id: u64) -> Result<(), HostError> {
        Err(HostError::Failed("unused".into()))
    }

    fn release_process(&self, _id: u64) {}

    fn wait_process(
        &self,
        _id: u64,
        _max: usize,
        _timeout: Duration,
        _cancel: &CancellationToken,
    ) -> Result<ProcessChunk, HostError> {
        Err(HostError::Failed("unused".into()))
    }

    fn task_begin(&self, _client: Option<&str>, _title: String, _cancellable: bool, _cancel: CancellationToken) -> u64 {
        0
    }

    fn task_report(&self, _id: u64, _done: u32, _total: Option<u32>, _message: Option<String>) {}

    fn task_cancelled(&self, _id: u64) -> bool {
        false
    }

    fn task_end(&self, _id: u64) {}

    fn refresh_view(&self, _view: &str) {}

    fn refresh_project_view(
        &self,
        _client: Option<&str>,
        _root: Option<&Path>,
        _view: &str,
        _directory: Option<String>,
    ) -> Result<(), HostError> {
        Err(HostError::Failed("unused".into()))
    }

    fn select_in_project_view(&self, _client: &str, _view: &str, _path: String, _focus: bool) -> Result<(), HostError> {
        Err(HostError::Failed("unused".into()))
    }

    fn post_view_message(&self, _client: Option<&str>, _view: &str, _message: String) -> Result<(), HostError> {
        Err(HostError::Failed("unused".into()))
    }

    fn open_terminal(
        &self,
        _client: Option<&str>,
        _title: String,
        _program: &str,
        _args: Vec<String>,
        _cwd: Option<&Path>,
    ) -> Result<(), HostError> {
        Err(HostError::Failed("unused".into()))
    }

    fn open_location(&self, _client: Option<&str>, _path: &Path, _line: u32, _column: u32) -> Result<(), HostError> {
        Err(HostError::Failed("unused".into()))
    }

    fn open_log_tab(&self, _client: &str, _key: String, _title: String, _log: ServiceLog) -> Result<(), HostError> {
        Err(HostError::Failed("unused".into()))
    }

    fn open_web_tab(&self, _client: &str, _tab: crate::WebTab) -> Result<(), HostError> {
        Err(HostError::Failed("unused".into()))
    }

    fn update_web_tab(
        &self,
        _client: Option<&str>,
        _tab_id: &str,
        _key: &str,
        _patch: crate::WebTabPatch,
    ) -> Result<(), HostError> {
        Err(HostError::Failed("unused".into()))
    }

    fn close_web_tab(&self, _client: &str, _tab_id: &str, _key: &str) -> Result<(), HostError> {
        Err(HostError::Failed("unused".into()))
    }

    fn post_tab_message(
        &self,
        _client: Option<&str>,
        _tab_id: &str,
        _key: &str,
        _message: String,
    ) -> Result<(), HostError> {
        Err(HostError::Failed("unused".into()))
    }

    fn locale(&self) -> String {
        "en".into()
    }

    fn setting(&self, _root: Option<&Path>, _key: &str) -> Option<String> {
        None
    }

    fn read_text_file(&self, _real: &Path, _max: usize) -> Result<String, HostError> {
        Err(HostError::Failed("unused".into()))
    }

    fn plugin_dir(&self) -> Result<PathBuf, HostError> {
        Err(HostError::Failed("unused".into()))
    }

    fn install_dir(&self) -> Result<PathBuf, HostError> {
        Err(HostError::Failed("unused".into()))
    }

    fn write_text_file(&self, _real: &Path, _text: &str) -> Result<(), HostError> {
        Err(HostError::Failed("unused".into()))
    }

    fn write_bytes_file(&self, _real: &Path, _bytes: &[u8]) -> Result<(), HostError> {
        Err(HostError::Failed("unused".into()))
    }
}

fn misbehave_runtime() -> Runtime {
    let engine = PluginEngine::new().unwrap();
    let wasm = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/misbehave/dist/plugin.wasm");
    let component = engine.compile(&wasm).unwrap();
    let mut runtime = Runtime::instantiate(
        &engine,
        &component,
        RuntimeSetup {
            plugin_id: "misbehave".into(),
            version: "0.0.2".into(),
            granted: vec![Capability::ProjectRead],
            subject: ide_extension::ledger::Subject::Installed("misbehave".into()),
            host: Arc::new(NullHost),
            limits: Limits::default(),
        },
    )
    .unwrap();
    runtime.activate().unwrap();
    runtime
}

/// A long-lived plugin that writes stderr on every call must keep working, and
/// the host must not keep the lifetime total of that output.
#[test]
fn chatty_stderr_across_calls_stays_bounded() {
    let mut runtime = misbehave_runtime();
    assert_eq!(runtime.stderr_retained_len(), 0, "activate should not leave stderr buffered");
    for i in 1..=100 {
        match runtime.run_command("stderr", Some("4"), Invocation::default()) {
            Ok(value) => assert_eq!(value.as_deref(), Some("4")),
            Err(e) => panic!("stderr call {i} failed: {e}"),
        }
        let retained = runtime.stderr_retained_len();
        assert_eq!(retained, 0, "after call {i} retained stderr is {retained} bytes");
    }
}

#[test]
fn panic_trap_still_includes_stderr_detail() {
    let mut runtime = misbehave_runtime();
    let err = runtime.run_command("panic", None, Invocation::default()).unwrap_err();
    let msg = err.to_string();
    assert!(msg.contains("boom"), "stderr panic message is surfaced: {msg}");
}
