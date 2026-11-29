//! Logcat tool window: Android devices, iOS Simulators and their logs (`ide-android`).

use crate::state::AppState;
use ide_android::{AndroidDevice, BootedSimulator, LogcatLine};
use ide_command::desktop_command;
use ide_core::{IdeError, IdeResult, RequestId};
use tauri::State;
use tauri::ipc::Channel;

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> IdeResult<T> + Send + 'static) -> IdeResult<T> {
    tauri::async_runtime::spawn_blocking(f).await.map_err(|e| IdeError::internal(e.to_string()))?
}

/// Devices `adb` knows about, online ones first.
#[desktop_command(trust = trusted)]
#[tauri::command]
#[specta::specta]
pub async fn android_devices() -> IdeResult<Vec<AndroidDevice>> {
    blocking(ide_android::devices).await
}

/// Follows `serial`'s log until the request is cancelled, in batches of lines.
/// `clear` empties the device's buffers first.
#[desktop_command(trust = trusted)]
#[tauri::command]
#[specta::specta]
pub async fn android_logcat(
    state: State<'_, AppState>,
    request: RequestId,
    serial: String,
    clear: bool,
    on_lines: Channel<Vec<LogcatLine>>,
) -> IdeResult<()> {
    let cancel = state.begin_request(request);
    let result = blocking(move || {
        ide_android::logcat(&serial, clear, &cancel, &mut |batch| {
            let _ = on_lines.send(batch);
        })
    })
    .await;
    state.end_request(request);
    result
}

/// Booted iOS Simulators; always empty off macOS.
#[desktop_command(trust = trusted)]
#[tauri::command]
#[specta::specta]
pub async fn ios_booted_simulators() -> IdeResult<Vec<BootedSimulator>> {
    blocking(ide_android::booted_simulators).await
}

/// Follows simulator `udid`'s unified log until the request is cancelled or it shuts down.
#[desktop_command(trust = trusted)]
#[tauri::command]
#[specta::specta]
pub async fn ios_simulator_log(
    state: State<'_, AppState>,
    request: RequestId,
    udid: String,
    on_lines: Channel<Vec<LogcatLine>>,
) -> IdeResult<()> {
    let cancel = state.begin_request(request);
    let result = blocking(move || {
        ide_android::simulator_log(&udid, &cancel, &mut |batch| {
            let _ = on_lines.send(batch);
        })
    })
    .await;
    state.end_request(request);
    result
}

ide_command::desktop_domain!(android_devices, android_logcat, ios_booted_simulators, ios_simulator_log);
