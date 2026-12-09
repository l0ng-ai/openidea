//! OpenIDEA Mobile Companion Tauri 2 shell (iOS, iPadOS, Android, and desktop preview).

use ide_core::{IdeResult, TerminalId};
use ide_host::mobile_hub::{HubSnapshot, ProjectTabSnapshot};
use ide_mobile::{
    CompanionStateSnapshot, DemoAgentDetail, DemoEditorBuffer, DemoTerminalBuffer, FileKeyVault,
    MobileCompanionManager, PairedMachineConfig, SearchHit,
};
use std::path::PathBuf;
use std::sync::Arc;
use tauri::{Manager, State};

struct MobileState {
    manager: Arc<MobileCompanionManager>,
}

#[tauri::command]
fn mobile_state(state: State<'_, MobileState>) -> CompanionStateSnapshot {
    state.manager.state_snapshot()
}

#[tauri::command]
fn mobile_set_demo_mode(state: State<'_, MobileState>, enabled: bool) -> CompanionStateSnapshot {
    state.manager.set_demo_mode(enabled);
    state.manager.state_snapshot()
}

#[tauri::command]
async fn mobile_pair_qr(
    state: State<'_, MobileState>,
    qr_uri: String,
    device_name: String,
) -> IdeResult<PairedMachineConfig> {
    state.manager.pair_via_qr(&qr_uri, &device_name).await
}

#[tauri::command]
async fn mobile_connect_machine(state: State<'_, MobileState>, machine_id: String) -> IdeResult<HubSnapshot> {
    state.manager.connect_machine(&machine_id, None).await
}

#[tauri::command]
fn mobile_remove_machine(state: State<'_, MobileState>, machine_id: String) -> IdeResult<bool> {
    state.manager.remove_machine(&machine_id)
}

#[tauri::command]
fn mobile_toggle_pin(state: State<'_, MobileState>, task_id: String) -> bool {
    state.manager.toggle_pin(&task_id)
}

#[tauri::command]
fn mobile_mark_read(state: State<'_, MobileState>, task_id: String) {
    state.manager.mark_read(&task_id);
}

#[tauri::command]
async fn mobile_open_project(
    state: State<'_, MobileState>,
    machine_id: String,
    path: String,
) -> IdeResult<ProjectTabSnapshot> {
    state.manager.open_project(&machine_id, &path).await
}

#[tauri::command]
fn mobile_search(state: State<'_, MobileState>, query: String) -> Vec<SearchHit> {
    state.manager.search_everywhere(&query)
}

#[tauri::command]
fn mobile_demo_agent_detail(state: State<'_, MobileState>, task_id: String) -> Option<DemoAgentDetail> {
    state.manager.demo().agent_detail(&task_id)
}

#[tauri::command]
fn mobile_demo_respond_permission(
    state: State<'_, MobileState>,
    machine_id: String,
    task_id: String,
    decision: String,
) -> Option<DemoAgentDetail> {
    state.manager.demo().respond_permission(&machine_id, &task_id, &decision)
}

#[tauri::command]
fn mobile_demo_send_agent(state: State<'_, MobileState>, task_id: String, text: String) -> Option<DemoAgentDetail> {
    state.manager.demo().send_agent_message(&task_id, &text)
}

#[tauri::command]
fn mobile_demo_terminal_buffer(state: State<'_, MobileState>, terminal_id: u32) -> Option<DemoTerminalBuffer> {
    state.manager.demo().terminal_buffer(TerminalId(terminal_id))
}

#[tauri::command]
fn mobile_demo_write_terminal(
    state: State<'_, MobileState>,
    terminal_id: u32,
    data: String,
) -> Option<DemoTerminalBuffer> {
    state.manager.demo().write_terminal(TerminalId(terminal_id), &data)
}

#[tauri::command]
fn mobile_demo_editor_buffer(state: State<'_, MobileState>, path: String) -> Option<DemoEditorBuffer> {
    state.manager.demo().editor_buffer(&path)
}

#[tauri::command]
fn mobile_demo_save_editor(
    state: State<'_, MobileState>,
    machine_id: String,
    path: String,
    text: String,
) -> Option<DemoEditorBuffer> {
    state.manager.demo().save_editor(&machine_id, &path, &text)
}

fn resolve_data_dir(app: &tauri::App) -> PathBuf {
    app.path()
        .app_data_dir()
        .ok()
        .or_else(|| dirs::data_local_dir().map(|d| d.join("openidea-mobile")))
        .unwrap_or_else(|| std::env::temp_dir().join("openidea-mobile"))
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .setup(|app| {
            let data_dir = resolve_data_dir(app);
            let vault = FileKeyVault::new(&data_dir);
            let manager =
                Arc::new(MobileCompanionManager::new(data_dir, &vault).map_err(|e| std::io::Error::other(e.message))?);
            app.manage(MobileState { manager });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            mobile_state,
            mobile_set_demo_mode,
            mobile_pair_qr,
            mobile_connect_machine,
            mobile_remove_machine,
            mobile_toggle_pin,
            mobile_mark_read,
            mobile_open_project,
            mobile_search,
            mobile_demo_agent_detail,
            mobile_demo_respond_permission,
            mobile_demo_send_agent,
            mobile_demo_terminal_buffer,
            mobile_demo_write_terminal,
            mobile_demo_editor_buffer,
            mobile_demo_save_editor,
        ])
        .run(tauri::generate_context!())
        .expect("error while running OpenIDEA Mobile");
}
