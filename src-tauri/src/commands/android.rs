//! Logcat tool window: Android devices, iOS Simulators and their logs (`ide-android`).
//! Android commands use the source of the selected device: this computer's adb server, or the
//! adb server of a configured SSH source (Settings - Languages & Frameworks - Android - ADB
//! sources) through a local tunnel.

use crate::state::AppState;
use ide_android::{
    Adb, AdbEndpoint, AndroidDebugTarget, AndroidDevice, AndroidRunTargets, BootedSimulator, LogcatLine,
};
use ide_command::desktop_command;
use ide_core::{IdeError, IdeResult, RequestId};
use ide_host::Project;
use std::path::PathBuf;
use std::sync::Arc;
use tauri::ipc::Channel;
use tauri::{State, WebviewWindow};

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> IdeResult<T> + Send + 'static) -> IdeResult<T> {
    tauri::async_runtime::spawn_blocking(f).await.map_err(|e| IdeError::internal(e.to_string()))?
}

/// The window's project and its SDK.
fn project_sdk(state: &AppState, window: &WebviewWindow) -> (Option<Arc<Project>>, Option<PathBuf>) {
    let project = state.project(window.label()).ok();
    let sdk = project.as_ref().and_then(|project| ide_host::android_env::tools_sdk(project));
    (project, sdk)
}

/// The window's project, its SDK, and the adb endpoint of `source`.
async fn resolve_source(
    state: &AppState,
    window: &WebviewWindow,
    source: &str,
) -> IdeResult<(Option<Arc<Project>>, Option<PathBuf>, AdbEndpoint)> {
    let (project, sdk) = project_sdk(state, window);
    let endpoint = match &project {
        Some(project) => state.host.remote_adb.endpoint_for_source(&state.host, project, source).await?,
        None if source.is_empty() || source == ide_host::ops::remote_adb::LOCAL_SOURCE => AdbEndpoint::local(),
        None => return Err(IdeError::invalid(format!("Unknown adb source '{source}'"))),
    };
    Ok((project, sdk, endpoint))
}

fn stamp_sources(targets: &mut AndroidRunTargets, source: &str) {
    for device in &mut targets.devices {
        device.source = source.to_owned();
    }
    for avd in &mut targets.avds {
        avd.source = source.to_owned();
    }
}

/// Devices from every enabled adb source: this computer's adb server and each enabled SSH source.
/// A remote source that fails to list is skipped; its error is logged.
#[desktop_command(trust = trusted)]
#[tauri::command]
#[specta::specta]
pub async fn android_devices(state: State<'_, AppState>, window: WebviewWindow) -> IdeResult<Vec<AndroidDevice>> {
    let (project, sdk) = project_sdk(&state, &window);
    let mut out: Vec<AndroidDevice> = Vec::new();
    let mut first_error: Option<IdeError> = None;
    match Adb::with_sdk(sdk.as_deref(), AdbEndpoint::local()) {
        Ok(local_adb) => match blocking(move || ide_android::devices_on(&local_adb)).await {
            Ok(mut devices) => {
                for device in &mut devices {
                    device.source = ide_host::ops::remote_adb::LOCAL_SOURCE.to_owned();
                }
                out.extend(devices);
            }
            Err(error) => {
                tracing::warn!("Android source local: {error}");
                first_error = Some(error);
            }
        },
        Err(error) => {
            tracing::warn!("Android source local: {error}");
            first_error = Some(error);
        }
    }
    if let Some(project) = project {
        for source in ide_host::ops::remote_adb::remote_source_keys(&project) {
            let endpoint = match state.host.remote_adb.endpoint_for_source(&state.host, &project, &source).await {
                Ok(endpoint) => endpoint,
                Err(error) => {
                    tracing::warn!("Android source {source}: {error}");
                    if first_error.is_none() {
                        first_error = Some(error);
                    }
                    continue;
                }
            };
            let adb = match Adb::with_sdk(sdk.as_deref(), endpoint) {
                Ok(adb) => adb,
                Err(error) => {
                    tracing::warn!("Android source {source}: {error}");
                    if first_error.is_none() {
                        first_error = Some(error);
                    }
                    continue;
                }
            };
            let key = source.clone();
            match blocking(move || ide_android::devices_on(&adb)).await {
                Ok(mut devices) => {
                    for device in &mut devices {
                        device.source = key.clone();
                    }
                    out.extend(devices);
                }
                Err(error) => {
                    tracing::warn!("Android source {source}: {error}");
                    if first_error.is_none() {
                        first_error = Some(error);
                    }
                }
            }
        }
    }
    if out.is_empty()
        && let Some(error) = first_error
    {
        return Err(error);
    }
    out.sort_by_key(|device| !device.is_online());
    Ok(out)
}

/// Follows `serial`'s log on its adb `source` until the request is cancelled, in batches of lines.
/// `clear` empties the device's buffers first.
#[desktop_command(trust = trusted)]
#[tauri::command]
#[specta::specta]
pub async fn android_logcat(
    state: State<'_, AppState>,
    window: WebviewWindow,
    request: RequestId,
    serial: String,
    source: String,
    clear: bool,
    on_lines: Channel<Vec<LogcatLine>>,
) -> IdeResult<()> {
    let cancel = state.begin_request(request);
    let result = async {
        let (_, sdk, endpoint) = resolve_source(&state, &window, &source).await?;
        let adb = Adb::with_sdk(sdk.as_deref(), endpoint)?;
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

/// Devices and AVDs for the run device chooser from every enabled adb source; running remote
/// emulators keep their AVD names and source.
#[desktop_command(trust = trusted)]
#[tauri::command]
#[specta::specta]
pub async fn android_run_targets(state: State<'_, AppState>, window: WebviewWindow) -> IdeResult<AndroidRunTargets> {
    let (project, sdk) = project_sdk(&state, &window);
    let mut out = AndroidRunTargets { devices: Vec::new(), avds: Vec::new(), avd_error: None };
    match blocking({
        let sdk = sdk.clone();
        move || ide_android::run_targets_at(sdk.as_deref(), AdbEndpoint::local())
    })
    .await
    {
        Ok(mut local) => {
            stamp_sources(&mut local, ide_host::ops::remote_adb::LOCAL_SOURCE);
            out.devices.extend(local.devices);
            out.avds.extend(local.avds);
            out.avd_error = local.avd_error;
        }
        Err(error) => out.avd_error = Some(error.message),
    }
    if let Some(project) = project {
        for source in ide_host::ops::remote_adb::remote_source_keys(&project) {
            let endpoint = match state.host.remote_adb.endpoint_for_source(&state.host, &project, &source).await {
                Ok(endpoint) => endpoint,
                Err(error) => {
                    tracing::warn!("Android source {source}: {error}");
                    continue;
                }
            };
            let key = source.clone();
            let run_sdk = sdk.clone();
            match blocking(move || ide_android::run_targets_at(run_sdk.as_deref(), endpoint)).await {
                Ok(mut targets) => {
                    stamp_sources(&mut targets, &key);
                    out.devices.extend(targets.devices);
                    out.avds.extend(targets.avds);
                }
                Err(error) => tracing::warn!("Android source {source}: {error}"),
            }
        }
    }
    Ok(out)
}

/// Starts AVD `avd` on this computer; `cold_boot` ignores its saved snapshot. Returns once the
/// emulator process is running, not when the device is online.
#[desktop_command(trust = trusted)]
#[tauri::command]
#[specta::specta]
pub async fn android_launch_avd(
    state: State<'_, AppState>,
    window: WebviewWindow,
    avd: String,
    cold_boot: bool,
) -> IdeResult<()> {
    let (_, sdk) = project_sdk(&state, &window);
    blocking(move || ide_android::launch_avd(sdk.as_deref(), &avd, cold_boot)).await
}

/// Why the emulator this IDE last started for `avd` has ended (its last output); `None` while it runs.
#[desktop_command(trust = trusted)]
#[tauri::command]
#[specta::specta]
pub async fn android_emulator_exit(avd: String) -> IdeResult<Option<String>> {
    Ok(ide_android::emulator_exit(&avd))
}

/// Asks emulator `serial` (`emulator-5554`) on its adb `source` to quit.
#[desktop_command(trust = trusted)]
#[tauri::command]
#[specta::specta]
pub async fn android_stop_emulator(
    state: State<'_, AppState>,
    window: WebviewWindow,
    serial: String,
    source: String,
) -> IdeResult<()> {
    let (_, sdk, endpoint) = resolve_source(&state, &window, &source).await?;
    blocking(move || ide_android::stop_emulator_at(sdk.as_deref(), endpoint, &serial)).await
}

/// Wi-Fi debugging on this computer's adb: `adb pair` with the pairing code (skipped when `code`
/// is empty), then `adb connect` to `address` (skipped when empty). Returns what adb answered.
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
    let (_, sdk) = project_sdk(&state, &window);
    blocking(move || ide_android::pair_wifi_at(sdk.as_deref(), AdbEndpoint::local(), &pairing_address, &code, &address))
        .await
}

/// Uninstalls `application_id` from `serial` on its adb `source`: what an Android App run offers,
/// after the user confirmed, when the installed app's signature or version blocks the install.
#[desktop_command(trust = trusted)]
#[tauri::command]
#[specta::specta]
pub async fn android_uninstall(
    state: State<'_, AppState>,
    window: WebviewWindow,
    serial: String,
    application_id: String,
    source: String,
) -> IdeResult<()> {
    let (_, sdk, endpoint) = resolve_source(&state, &window, &source).await?;
    let adb = Adb::with_sdk(sdk.as_deref(), endpoint)?;
    blocking(move || ide_android::run::uninstall_on(&adb, &serial, &application_id)).await
}

/// Debug (E1): with `activity`, starts `application_id` on `serial` waiting for a debugger
/// (`am start -D`); else attaches to its running process (`pid`, or one of the app's).
/// Waits for the app's VM in `adb jdwp` and forwards a local port to it, which the JDWP debug
/// adapter attaches to. A debug run (or a start with `activity`) returns a placeholder port at
/// once and starts the app only after the adapter connects, so a cold adapter does not hit
/// Android's content provider timeout. Cancelling the request (Stop while waiting) stops an app
/// it started. `stop_app`: the session's end force-stops the app though this didn't start it.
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
    source: String,
) -> IdeResult<AndroidDebugTarget> {
    let cancel = state.begin_request(request);
    let result = async {
        let (project, sdk, _) = resolve_source(&state, &window, &source).await?;
        match project {
            Some(project) => {
                state
                    .host
                    .remote_adb
                    .debug_start(
                        &state.host,
                        &project,
                        sdk.as_deref(),
                        &source,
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
    source: String,
) -> IdeResult<()> {
    let project = state.project(window.label()).ok();
    let sdk = project.as_ref().and_then(|project| ide_host::android_env::tools_sdk(project));
    state
        .host
        .remote_adb
        .debug_stop(&state.host, project.as_deref(), sdk.as_deref(), &source, &serial, &application_id, port)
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
