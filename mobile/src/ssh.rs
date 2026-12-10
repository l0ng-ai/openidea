//! Direct SSH & Direct VM iroh companion commands wired into `openidea-mobile`.

use ide_mobile::{
    CompanionStateSnapshot, DemoAgentDetail, DemoEditorBuffer, DemoRunBuffer, DemoTerminalBuffer, DirEntry,
    FileKeyVault, HubNotificationSink, HubSnapshot, MobileCompanionManager, MobileResult, PairedMachineConfig,
    ProjectTabSnapshot, SearchHit,
};
use serde_json::{Value, json};
use std::path::PathBuf;
use std::sync::Arc;
use tauri::{AppHandle, Emitter, State};

pub struct SshCompanionState {
    manager: Arc<MobileCompanionManager>,
}

impl SshCompanionState {
    pub fn init(data_dir: PathBuf) -> Result<Self, std::io::Error> {
        let ssh_dir = data_dir.join("ssh-companion");
        let vault = FileKeyVault::new(&ssh_dir);
        let manager = MobileCompanionManager::new(ssh_dir, &vault).map_err(|e| std::io::Error::other(e.message))?;
        Ok(Self { manager: Arc::new(manager) })
    }
}

#[tauri::command]
pub fn ssh_mobile_state(state: State<'_, SshCompanionState>) -> CompanionStateSnapshot {
    state.manager.state_snapshot()
}

#[tauri::command]
pub fn ssh_mobile_set_demo_mode(state: State<'_, SshCompanionState>, enabled: bool) -> CompanionStateSnapshot {
    state.manager.set_demo_mode(enabled);
    state.manager.state_snapshot()
}

#[tauri::command]
pub async fn ssh_mobile_pair_qr(
    state: State<'_, SshCompanionState>,
    qr_uri: String,
    device_name: String,
) -> MobileResult<PairedMachineConfig> {
    state.manager.pair_via_qr(&qr_uri, &device_name).await
}

#[tauri::command]
pub async fn ssh_mobile_pair_desktop_qr(
    state: State<'_, SshCompanionState>,
    ticket: String,
    device_name: String,
) -> MobileResult<Vec<PairedMachineConfig>> {
    state.manager.pair_via_desktop_qr(&ticket, &device_name).await
}

#[tauri::command]
pub async fn ssh_mobile_connect_machine(
    app: AppHandle,
    state: State<'_, SshCompanionState>,
    machine_id: String,
) -> MobileResult<HubSnapshot> {
    let mid = machine_id.clone();
    let sink: HubNotificationSink = Arc::new(move |method, params| {
        let _ = app.emit("mobile://hub-event", json!({ "machineId": mid, "method": method, "params": params }));
    });
    state.manager.connect_machine(&machine_id, Some(sink)).await
}

#[tauri::command]
pub fn ssh_mobile_remove_machine(state: State<'_, SshCompanionState>, machine_id: String) -> MobileResult<bool> {
    state.manager.remove_machine(&machine_id)
}

#[tauri::command]
pub fn ssh_mobile_toggle_pin(state: State<'_, SshCompanionState>, task_id: String) -> bool {
    state.manager.toggle_pin(&task_id)
}

#[tauri::command]
pub fn ssh_mobile_mark_read(state: State<'_, SshCompanionState>, task_id: String) {
    state.manager.mark_read(&task_id);
}

#[tauri::command]
pub async fn ssh_mobile_open_project(
    state: State<'_, SshCompanionState>,
    machine_id: String,
    path: String,
) -> MobileResult<ProjectTabSnapshot> {
    state.manager.open_project(&machine_id, &path).await
}

#[tauri::command]
pub async fn ssh_mobile_list_dir(
    state: State<'_, SshCompanionState>,
    machine_id: String,
    path: String,
) -> MobileResult<Vec<DirEntry>> {
    state.manager.list_dir(&machine_id, &path).await
}

#[tauri::command]
pub async fn ssh_mobile_invoke_project(
    state: State<'_, SshCompanionState>,
    machine_id: String,
    project_path: String,
    cmd: String,
    args: Value,
) -> MobileResult<Value> {
    state.manager.invoke_project(&machine_id, &project_path, &cmd, args).await
}

#[tauri::command]
pub fn ssh_mobile_search(state: State<'_, SshCompanionState>, query: String) -> Vec<SearchHit> {
    state.manager.search_everywhere(&query)
}

#[tauri::command]
pub fn ssh_mobile_demo_agent_detail(state: State<'_, SshCompanionState>, task_id: String) -> Option<DemoAgentDetail> {
    state.manager.demo().agent_detail(&task_id)
}

#[tauri::command]
pub fn ssh_mobile_demo_respond_permission(
    state: State<'_, SshCompanionState>,
    machine_id: String,
    task_id: String,
    decision: String,
) -> Option<DemoAgentDetail> {
    state.manager.demo().respond_permission(&machine_id, &task_id, &decision)
}

#[tauri::command]
pub fn ssh_mobile_demo_send_agent(
    state: State<'_, SshCompanionState>,
    task_id: String,
    text: String,
) -> Option<DemoAgentDetail> {
    state.manager.demo().send_agent_message(&task_id, &text)
}

#[tauri::command]
pub fn ssh_mobile_demo_terminal_buffer(
    state: State<'_, SshCompanionState>,
    terminal_id: u32,
) -> Option<DemoTerminalBuffer> {
    state.manager.demo().terminal_buffer(terminal_id)
}

#[tauri::command]
pub fn ssh_mobile_demo_write_terminal(
    state: State<'_, SshCompanionState>,
    terminal_id: u32,
    data: String,
) -> Option<DemoTerminalBuffer> {
    state.manager.demo().write_terminal(terminal_id, &data)
}

#[tauri::command]
pub fn ssh_mobile_demo_run_buffer(state: State<'_, SshCompanionState>, run_id: u32) -> Option<DemoRunBuffer> {
    state.manager.demo().run_buffer(run_id)
}

#[tauri::command]
pub fn ssh_mobile_demo_stop_run(
    state: State<'_, SshCompanionState>,
    machine_id: String,
    run_id: u32,
) -> Option<DemoRunBuffer> {
    state.manager.demo().stop_run(&machine_id, run_id)
}

#[tauri::command]
pub fn ssh_mobile_demo_rerun(
    state: State<'_, SshCompanionState>,
    machine_id: String,
    run_id: u32,
) -> Option<DemoRunBuffer> {
    state.manager.demo().rerun(&machine_id, run_id)
}

#[tauri::command]
pub fn ssh_mobile_demo_editor_buffer(state: State<'_, SshCompanionState>, path: String) -> Option<DemoEditorBuffer> {
    state.manager.demo().editor_buffer(&path)
}

#[tauri::command]
pub fn ssh_mobile_demo_save_editor(
    state: State<'_, SshCompanionState>,
    machine_id: String,
    path: String,
    text: String,
) -> Option<DemoEditorBuffer> {
    state.manager.demo().save_editor(&machine_id, &path, &text)
}
