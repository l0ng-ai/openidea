//! Logcat tool window: Android devices, iOS Simulators and their logs (`ide-android`).

use crate::state::AppState;
use ide_android::{AndroidDebugTarget, AndroidDevice, AndroidProcess, AndroidRunTargets, BootedSimulator, LogcatLine};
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

/// Devices and AVDs for the run device chooser; running AVDs carry their emulator's serial.
#[desktop_command(trust = trusted)]
#[tauri::command]
#[specta::specta]
pub async fn android_run_targets() -> IdeResult<AndroidRunTargets> {
    blocking(ide_android::run_targets).await
}

/// Starts AVD `avd`; `cold_boot` ignores its saved snapshot. Returns once the emulator process
/// is running, not when the device is online.
#[desktop_command(trust = trusted)]
#[tauri::command]
#[specta::specta]
pub async fn android_launch_avd(avd: String, cold_boot: bool) -> IdeResult<()> {
    blocking(move || ide_android::launch_avd(&avd, cold_boot)).await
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
pub async fn android_stop_emulator(serial: String) -> IdeResult<()> {
    blocking(move || ide_android::stop_emulator(&serial)).await
}

/// Wi-Fi debugging: `adb pair` with the pairing code (skipped when `code` is empty), then
/// `adb connect` to `address` (skipped when empty). Returns what adb answered.
#[desktop_command(trust = trusted)]
#[tauri::command]
#[specta::specta]
pub async fn android_pair_wifi(pairing_address: String, code: String, address: String) -> IdeResult<Vec<String>> {
    blocking(move || {
        let mut answers = Vec::new();
        if !code.trim().is_empty() {
            answers.push(ide_android::pair(&pairing_address, &code)?);
        }
        if !address.trim().is_empty() {
            answers.push(ide_android::connect(&address)?);
        }
        Ok(answers)
    })
    .await
}

/// Uninstalls `application_id` from `serial`: what an Android App run offers, after the user
/// confirmed, when the installed app's signature or version blocks the install.
#[desktop_command(trust = trusted)]
#[tauri::command]
#[specta::specta]
pub async fn android_uninstall(serial: String, application_id: String) -> IdeResult<()> {
    blocking(move || ide_android::run::uninstall(&serial, &application_id)).await
}

/// Debug (E1): with `activity`, starts `application_id` on `serial` waiting for a debugger
/// (`am start -D`); else attaches to its running process.
/// Waits for the app's VM in `adb jdwp` and forwards a local port to it, which the JDWP debug
/// adapter attaches to. Cancelling the request (Stop while waiting) stops an app it started.
/// `stop_app`: the session's end force-stops the app though this didn't start it (a run did).
#[desktop_command(trust = trusted)]
#[tauri::command]
#[specta::specta]
pub async fn android_debug_start(
    state: State<'_, AppState>,
    request: RequestId,
    serial: String,
    application_id: String,
    activity: Option<String>,
    stop_app: bool,
) -> IdeResult<AndroidDebugTarget> {
    let cancel = state.begin_request(request);
    let result =
        blocking(move || ide_android::debug_start(&serial, &application_id, activity.as_deref(), stop_app, &cancel))
            .await;
    state.end_request(request);
    result
}

/// The processes on `serial` a debugger can attach to (`adb jdwp`), with their packages.
#[desktop_command(trust = trusted)]
#[tauri::command]
#[specta::specta]
pub async fn android_debuggable_processes(serial: String) -> IdeResult<Vec<AndroidProcess>> {
    blocking(move || ide_android::debuggable_processes(&serial)).await
}

/// Attach Debugger to Android Process (E2): forwards a local port to the VM of `process`, which
/// already runs on `serial`. Fails when it exited or another debugger holds it. End it with
/// [`android_debug_stop`] and the process's package; the app keeps running.
#[desktop_command(trust = trusted)]
#[tauri::command]
#[specta::specta]
pub async fn android_debug_attach(
    state: State<'_, AppState>,
    request: RequestId,
    serial: String,
    process: AndroidProcess,
) -> IdeResult<AndroidDebugTarget> {
    let cancel = state.begin_request(request);
    let result = blocking(move || ide_android::debug_attach(&serial, &process, &cancel)).await;
    state.end_request(request);
    result
}

/// Ends the debug session [`android_debug_start`] or [`android_debug_attach`] set up for `application_id` on `serial` at
/// `port`: removes its forward and force-stops the app when it was started for the session. Only
/// what the backend recorded is undone. Succeeds when the device is gone.
#[desktop_command(trust = trusted)]
#[tauri::command]
#[specta::specta]
pub async fn android_debug_stop(serial: String, application_id: String, port: u16) -> IdeResult<()> {
    blocking(move || ide_android::debug_stop(&serial, &application_id, port)).await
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
    android_uninstall,
    android_debug_start,
    android_debuggable_processes,
    android_debug_attach,
    android_debug_stop,
    ios_booted_simulators,
    ios_simulator_log
);
