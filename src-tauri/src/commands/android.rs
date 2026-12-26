//! Logcat tool window: Android devices, iOS Simulators and their logs (`ide-android`).
//! Android commands follow the project's Remote ADB setting: local adb by default, or the adb
//! server on its SSH host through a tunnel.

use crate::state::AppState;
use ide_android::{
    Adb, AdbEndpoint, AndroidDebugTarget, AndroidDevice, AndroidRunTargets, BootedSimulator, LogcatLine,
};
use ide_command::desktop_command;
use ide_core::{IdeError, IdeResult, RequestId};
use ide_host::Project;
use std::path::PathBuf;
use tauri::ipc::Channel;
use tauri::{State, WebviewWindow};

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> IdeResult<T> + Send + 'static) -> IdeResult<T> {
    tauri::async_runtime::spawn_blocking(f).await.map_err(|e| IdeError::internal(e.to_string()))?
}

/// The window's project, its SDK, and the adb endpoint its Android commands use.
async fn resolve(
    state: &AppState,
    window: &WebviewWindow,
) -> IdeResult<(Option<std::sync::Arc<Project>>, Option<PathBuf>, AdbEndpoint)> {
    let project = state.project(window.label()).ok();
    let sdk = project.as_ref().and_then(|project| ide_host::android_env::tools_sdk(project));
    let endpoint = match &project {
        Some(project) => state.host.remote_adb.endpoint(&state.host, project).await?,
        None => AdbEndpoint::local(),
    };
    Ok((project, sdk, endpoint))
}

/// Resolves the project's adb endpoint and runs `f` with its adb client off the async workers.
async fn with_adb<T: Send + 'static>(
    state: &AppState,
    window: &WebviewWindow,
    f: impl FnOnce(Adb) -> IdeResult<T> + Send + 'static,
) -> IdeResult<T> {
    let (_, sdk, endpoint) = resolve(state, window).await?;
    let adb = Adb::with_sdk(sdk.as_deref(), endpoint)?;
    blocking(move || f(adb)).await
}

/// Devices `adb` knows about, online ones first.
#[desktop_command(trust = trusted)]
#[tauri::command]
#[specta::specta]
pub async fn android_devices(state: State<'_, AppState>, window: WebviewWindow) -> IdeResult<Vec<AndroidDevice>> {
    with_adb(&state, &window, |adb| ide_android::devices_on(&adb)).await
}

/// Follows `serial`'s log until the request is cancelled, in batches of lines.
/// `clear` empties the device's buffers first.
#[desktop_command(trust = trusted)]
#[tauri::command]
#[specta::specta]
pub async fn android_logcat(
    state: State<'_, AppState>,
    window: WebviewWindow,
    request: RequestId,
    serial: String,
    clear: bool,
    on_lines: Channel<Vec<LogcatLine>>,
) -> IdeResult<()> {
    let cancel = state.begin_request(request);
    let result = async {
        let adb = {
            let (_, sdk, endpoint) = resolve(&state, &window).await?;
            Adb::with_sdk(sdk.as_deref(), endpoint)?
        };
        let running = cancel.clone();
        blocking(move || {
            ide_android::logcat_on(&adb, &serial, clear, &running, &mut |batch| {
                let _ = on_lines.send(batch);
            })
        })
        .await
    }
    .await;
    state.end_request(request);
    result
}

/// Devices and AVDs for the run device chooser; running AVDs carry their emulator's serial.
#[desktop_command(trust = trusted)]
#[tauri::command]
#[specta::specta]
pub async fn android_run_targets(state: State<'_, AppState>, window: WebviewWindow) -> IdeResult<AndroidRunTargets> {
    let (_, sdk, endpoint) = resolve(&state, &window).await?;
    blocking(move || ide_android::run_targets_at(sdk.as_deref(), endpoint)).await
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
    let (_, sdk, endpoint) = resolve(&state, &window).await?;
    if !endpoint.is_local() {
        return Err(IdeError::invalid(
            "Android Virtual Devices on this computer are not available while Remote ADB is enabled: \
             start the emulator on the remote host instead",
        ));
    }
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
    let (_, sdk, endpoint) = resolve(&state, &window).await?;
    blocking(move || ide_android::stop_emulator_at(sdk.as_deref(), endpoint, &serial)).await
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
    let (_, sdk, endpoint) = resolve(&state, &window).await?;
    blocking(move || ide_android::pair_wifi_at(sdk.as_deref(), endpoint, &pairing_address, &code, &address)).await
}

/// Uninstalls `application_id` from `serial`: what an Android App run offers, after the user
/// confirmed, when the installed app's signature or version blocks the install.
#[desktop_command(trust = trusted)]
#[tauri::command]
#[specta::specta]
pub async fn android_uninstall(
    state: State<'_, AppState>,
    window: WebviewWindow,
    serial: String,
    application_id: String,
) -> IdeResult<()> {
    with_adb(&state, &window, move |adb| ide_android::run::uninstall_on(&adb, &serial, &application_id)).await
}

/// Debug (E1): with `activity`, starts `application_id` on `serial` waiting for a debugger
/// (`am start -D`); else attaches to its running process (`pid`, or one of the app's).
/// Waits for the app's VM in `adb jdwp` and forwards a local port to it, which the JDWP debug
/// adapter attaches to. Cancelling the request (Stop while waiting) stops an app it started.
/// `stop_app`: the session's end force-stops the app though this didn't start it (a run did).
#[desktop_command(trust = trusted)]
#[tauri::command]
#[specta::specta]
#[allow(clippy::too_many_arguments)]
pub async fn android_debug_start(
    state: State<'_, AppState>,
    window: WebviewWindow,
    request: RequestId,
    serial: String,
    application_id: String,
    activity: Option<String>,
    pid: Option<u32>,
    stop_app: bool,
) -> IdeResult<AndroidDebugTarget> {
    let cancel = state.begin_request(request);
    let result = async {
        let (project, sdk, _) = resolve(&state, &window).await?;
        match project {
            Some(project) => {
                state
                    .host
                    .remote_adb
                    .debug_start(
                        &state.host,
                        &project,
                        sdk.as_deref(),
                        &serial,
                        &application_id,
                        activity.as_deref(),
                        pid,
                        stop_app,
                        &cancel,
                    )
                    .await
            }
            None => {
                blocking(move || {
                    let adb = Adb::with_sdk(sdk.as_deref(), AdbEndpoint::local())?;
                    ide_android::debug_start_on(
                        &adb,
                        &serial,
                        &application_id,
                        activity.as_deref(),
                        pid,
                        stop_app,
                        &cancel,
                    )
                })
                .await
            }
        }
    }
    .await;
    state.end_request(request);
    result
}

/// Ends the debug session [`android_debug_start`] set up for `application_id` on `serial` at
/// `port`: removes its forward and force-stops the app when it was started for the session. Only
/// what the backend recorded is undone. Succeeds when the device is gone.
#[desktop_command(trust = trusted)]
#[tauri::command]
#[specta::specta]
pub async fn android_debug_stop(
    state: State<'_, AppState>,
    window: WebviewWindow,
    serial: String,
    application_id: String,
    port: u16,
) -> IdeResult<()> {
    let project = state.project(window.label()).ok();
    let sdk = project.as_ref().and_then(|project| ide_host::android_env::tools_sdk(project));
    state
        .host
        .remote_adb
        .debug_stop(&state.host, project.as_deref(), sdk.as_deref(), &serial, &application_id, port)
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
    android_uninstall,
    android_debug_start,
    android_debug_stop,
    ios_booted_simulators,
    ios_simulator_log
);
