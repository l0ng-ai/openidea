//! Logcat tool window: Android devices, iOS Simulators and their logs (`ide-android`).

use crate::state::AppState;
use ide_android::{AndroidDevice, AndroidRunTargets, BootedSimulator, LogcatLine};
use ide_command::desktop_command;
use ide_core::{IdeError, IdeResult, RequestId};
use std::path::PathBuf;
use tauri::ipc::Channel;
use tauri::{State, WebviewWindow};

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

/// The Android SDK of `window`'s project (settings, `local.properties`, environment, default
/// folder), resolved on each call so a changed setting takes effect; only for a trusted project,
/// since `local.properties` could otherwise pick the adb that runs.
fn project_sdk(state: &AppState, window: &WebviewWindow) -> Option<PathBuf> {
    let project = state.project(window.label()).ok().filter(|p| p.is_trusted() && !p.light)?;
    let setting = project.settings.effective().languages.android.sdk;
    ide_android::resolve_sdk(&setting, &project.root, |k| ide_core::process::host_var_os(k))
        .map(|(dir, _)| dir)
        .filter(|dir| dir.is_dir())
}

/// Devices and AVDs for the run device chooser; running AVDs carry their emulator's serial.
#[desktop_command(trust = trusted)]
#[tauri::command]
#[specta::specta]
pub async fn android_run_targets(state: State<'_, AppState>, window: WebviewWindow) -> IdeResult<AndroidRunTargets> {
    let sdk = project_sdk(&state, &window);
    blocking(move || ide_android::run_targets(sdk.as_deref())).await
}

/// Starts AVD `avd`; `cold_boot` ignores its saved snapshot. Returns once the emulator process
/// is running, not when the device is online.
#[desktop_command(trust = trusted)]
#[tauri::command]
#[specta::specta]
pub async fn android_launch_avd(
    state: State<'_, AppState>,
    window: WebviewWindow,
    avd: String,
    cold_boot: bool,
) -> IdeResult<()> {
    let sdk = project_sdk(&state, &window);
    blocking(move || ide_android::launch_avd(sdk.as_deref(), &avd, cold_boot)).await
}

/// Why the emulator this IDE last started for `avd` has ended (its last output); `None` while it runs.
#[desktop_command(trust = trusted)]
#[tauri::command]
#[specta::specta]
pub async fn android_emulator_exit(avd: String) -> IdeResult<Option<String>> {
    Ok(ide_android::emulator_exit(&avd))
}

/// Asks emulator `serial` (`emulator-5554`) to quit.
#[desktop_command(trust = trusted)]
#[tauri::command]
#[specta::specta]
pub async fn android_stop_emulator(state: State<'_, AppState>, window: WebviewWindow, serial: String) -> IdeResult<()> {
    let sdk = project_sdk(&state, &window);
    blocking(move || ide_android::stop_emulator(sdk.as_deref(), &serial)).await
}

/// Wi-Fi debugging: `adb pair` with the pairing code (skipped when `code` is empty), then
/// `adb connect` to `address` (skipped when empty). Returns what adb answered.
#[desktop_command(trust = trusted)]
#[tauri::command]
#[specta::specta]
pub async fn android_pair_wifi(
    state: State<'_, AppState>,
    window: WebviewWindow,
    pairing_address: String,
    code: String,
    address: String,
) -> IdeResult<Vec<String>> {
    let sdk = project_sdk(&state, &window);
    blocking(move || {
        let sdk = sdk.as_deref();
        let mut answers = Vec::new();
        if !code.trim().is_empty() {
            answers.push(ide_android::pair(sdk, &pairing_address, &code)?);
        }
        if !address.trim().is_empty() {
            answers.push(ide_android::connect(sdk, &address)?);
        }
        Ok(answers)
    })
    .await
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

ide_command::desktop_domain!(
    android_devices,
    android_logcat,
    android_run_targets,
    android_launch_avd,
    android_emulator_exit,
    android_stop_emulator,
    android_pair_wifi,
    ios_booted_simulators,
    ios_simulator_log
);
