//! Logcat tool window: Android devices, iOS Simulators and their logs (`ide-android`).

use crate::state::AppState;
use ide_android::{
    AndroidDebugTarget, AndroidDevice, AndroidRunTargets, AndroidWebViewProcess, BootedSimulator, LogcatLine,
};
use ide_command::desktop_command;
use ide_core::{IdeError, IdeResult, RequestId};
use ide_host::ops::webview::{AndroidWebViewEndpoint, JsCdpDiscovery, discover_cdp_targets};
use std::path::Path;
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

/// Runs `f` with the Android SDK of `window`'s project, found on each call so a changed setting
/// takes effect.
async fn with_sdk<T: Send + 'static>(
    state: &AppState,
    window: &WebviewWindow,
    f: impl FnOnce(Option<&Path>) -> IdeResult<T> + Send + 'static,
) -> IdeResult<T> {
    let project = state.project(window.label()).ok();
    blocking(move || f(project.and_then(|p| ide_host::android_env::tools_sdk(&p)).as_deref())).await
}

/// Devices and AVDs for the run device chooser; running AVDs carry their emulator's serial.
#[desktop_command(trust = trusted)]
#[tauri::command]
#[specta::specta]
pub async fn android_run_targets(state: State<'_, AppState>, window: WebviewWindow) -> IdeResult<AndroidRunTargets> {
    with_sdk(&state, &window, ide_android::run_targets).await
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
    with_sdk(&state, &window, move |sdk| ide_android::launch_avd(sdk, &avd, cold_boot)).await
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
    with_sdk(&state, &window, move |sdk| ide_android::stop_emulator(sdk, &serial)).await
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
    with_sdk(&state, &window, move |sdk| ide_android::pair_wifi(sdk, &pairing_address, &code, &address)).await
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
    let result = with_sdk(&state, &window, move |sdk| {
        ide_android::debug_start(sdk, &serial, &application_id, activity.as_deref(), pid, stop_app, &cancel)
    })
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
    with_sdk(&state, &window, move |sdk| ide_android::debug_stop(sdk, &serial, &application_id, port)).await
}

/// Pages/targets exposed by a Chromium DevTools Protocol endpoint (`host:port`, `http(s)://…`
/// or a `ws(s)://…/devtools/page/<id>` URL). Used by Attach JavaScript Debugger's CDP tab.
#[desktop_command(trust = trusted)]
#[tauri::command]
#[specta::specta]
pub async fn js_cdp_targets(endpoint: String) -> IdeResult<JsCdpDiscovery> {
    discover_cdp_targets(&endpoint).await
}

/// Running processes on `serial` that expose a WebView DevTools socket. `filter` matches an
/// application id and its sub-processes; empty lists every debuggable WebView process.
#[desktop_command(trust = trusted)]
#[tauri::command]
#[specta::specta]
pub async fn android_webview_processes(
    state: State<'_, AppState>,
    window: WebviewWindow,
    request: RequestId,
    serial: String,
    filter: Option<String>,
) -> IdeResult<Vec<AndroidWebViewProcess>> {
    let cancel = state.begin_request(request);
    let result = with_sdk(&state, &window, move |sdk| {
        ide_android::webview_processes(sdk, &serial, filter.as_deref().unwrap_or(""), &cancel)
    })
    .await;
    state.end_request(request);
    result
}

/// Forwards a discovered WebView DevTools socket to a local port and returns that port plus the
/// pages it exposes. The forward stays until [`android_webview_close`] or a session ends.
#[desktop_command(trust = trusted)]
#[tauri::command]
#[specta::specta]
pub async fn android_webview_open(
    state: State<'_, AppState>,
    window: WebviewWindow,
    request: RequestId,
    serial: String,
    socket: String,
) -> IdeResult<AndroidWebViewEndpoint> {
    let cancel = state.begin_request(request);
    let result = async {
        let project = state.project(window.label()).ok();
        let sdk = project.and_then(|p| ide_host::android_env::tools_sdk(&p));
        let port = {
            let sdk = sdk.clone();
            let serial = serial.clone();
            let cancel = cancel.clone();
            blocking(move || ide_android::webview_forward(sdk.as_deref(), &serial, &socket, &cancel)).await?
        };
        let opened: IdeResult<AndroidWebViewEndpoint> = async {
            if cancel.is_cancelled() {
                return Err(IdeError::cancelled());
            }
            let discovery = discover_cdp_targets(&format!("127.0.0.1:{port}")).await?;
            if cancel.is_cancelled() {
                return Err(IdeError::cancelled());
            }
            if discovery.targets.is_empty() {
                return Err(IdeError::unavailable(
                    "The WebView DevTools endpoint has no debuggable pages yet. Load a page in the app's WebView and try again.",
                ));
            }
            Ok(AndroidWebViewEndpoint { port, targets: discovery.targets })
        }
        .await;
        if opened.is_err() {
            let sdk = sdk.clone();
            let _ = blocking(move || {
                ide_android::webview_forward_remove(sdk.as_deref(), port);
                Ok(())
            })
            .await;
        }
        opened
    }
    .await;
    state.end_request(request);
    result
}

/// Removes the WebView forward opened for local `port` ([`android_webview_open`]).
#[desktop_command(trust = trusted)]
#[tauri::command]
#[specta::specta]
pub async fn android_webview_close(state: State<'_, AppState>, window: WebviewWindow, port: u16) -> IdeResult<()> {
    let project = state.project(window.label()).ok();
    let sdk = project.and_then(|p| ide_host::android_env::tools_sdk(&p));
    blocking(move || {
        ide_android::webview_forward_remove(sdk.as_deref(), port);
        Ok(())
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
    android_uninstall,
    android_debug_start,
    android_debug_stop,
    js_cdp_targets,
    android_webview_processes,
    android_webview_open,
    android_webview_close,
    ios_booted_simulators,
    ios_simulator_log
);
