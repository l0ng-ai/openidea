//! Native recovery for WebView2 failures. A dead browser process can no longer show its own UI:
//! not the prompt, not the title bar's close button (the window draws its own), and it never
//! answers a close request. So the prompt is a native message box on its own thread, and the
//! windows close without asking the page.
//!
//! A page that stopped running fails the close handshake in a narrower way: Tauri prevents the
//! native close while the page listens for it, and the page is what destroys the window afterwards.
//! A page that stopped running never gets there, leaving the window impossible to close. The
//! watchdog probes a closing page until it answers. When the page leaves every probe unanswered, a
//! native confirmation asks whether to wait or to force the window closed: a busy page can still
//! recover and finish the close, so the window is never destroyed without the user's explicit
//! choice, and a page that answers again while the confirmation shows resumes its own close
//! handling.

use parking_lot::Mutex;
use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;
use tauri::{AppHandle, Manager, Webview, WebviewWindow, Wry, plugin};
use webview2_com::{
    Microsoft::Web::WebView2::Win32::{
        COREWEBVIEW2_PROCESS_FAILED_KIND, COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED,
        COREWEBVIEW2_PROCESS_FAILED_KIND_FRAME_RENDER_PROCESS_EXITED,
        COREWEBVIEW2_PROCESS_FAILED_KIND_GPU_PROCESS_EXITED, COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED,
        COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_UNRESPONSIVE, COREWEBVIEW2_PROCESS_FAILED_REASON,
        ICoreWebView2, ICoreWebView2ProcessFailedEventArgs2, ICoreWebView2ProcessFailedEventArgs3,
    },
    ProcessFailedEventHandler,
};
use windows::core::Interface;

/// How long Restart waits for the event loop to restart the app before restarting the process
/// itself (a main thread stuck in a call to the dead browser never handles the request).
const RESTART_GRACE: Duration = Duration::from_secs(10);

/// How long a closing window's page gets to finish closing on its own.
const CLOSE_GRACE: Duration = Duration::from_secs(3);
/// How long the page gets to answer one probe.
const PROBE_TIMEOUT: Duration = Duration::from_secs(4);
/// How many probes a page may leave unanswered before the user is asked whether to force its
/// window closed: a live page can be busy on its main thread, or reloading, for a moment.
const PROBE_ATTEMPTS: usize = 2;
/// How long the watchdog waits before probing the page again.
const PROBE_RETRY_DELAY: Duration = Duration::from_secs(2);
/// What the page returns as JSON (`"openidea-close-probe"`) when its main thread runs a script.
const PROBE_MARKER: &str = "openidea-close-probe";

/// The confirmation's buttons: waiting is the default, and only the explicit Force Close button
/// closes the window without its page.
const BUTTON_WAIT: i32 = 100;
const BUTTON_FORCE_CLOSE: i32 = 101;
/// The button Enter selects.
const DEFAULT_PROMPT_BUTTON: i32 = BUTTON_WAIT;
const WAIT_LABEL: &str = "Wait";
const FORCE_CLOSE_LABEL: &str = "Force Close";
const PROMPT_INSTRUCTION: &str = "This window is not responding";
const PROMPT_CONTENT: &str =
    "Closing it now may lose unsaved changes.\n\nWait for the window to respond, or force it to close.";

/// The trivial expression whose JSON result carries `PROBE_MARKER`.
fn probe_script() -> String {
    format!("'{PROBE_MARKER}'")
}

#[derive(Default)]
struct Recovery {
    announced_browsers: Mutex<HashSet<u32>>,
    /// A browser process exited: the pages can't answer close requests any more.
    failed: AtomicBool,
    /// Destroyed windows per label: a watchdog started before the destruction must not close a
    /// window that took the label since.
    generations: Mutex<HashMap<String, u64>>,
    /// The generation of the window a close confirmation shows for, per label: repeated close
    /// requests for the same window share that one prompt.
    prompts: Mutex<HashMap<String, u64>>,
}

impl Recovery {
    fn announce(&self, browser_pid: u32) -> bool {
        self.failed.store(true, Ordering::SeqCst);
        self.announced_browsers.lock().insert(browser_pid)
    }

    fn generation(&self, label: &str) -> u64 {
        self.generations.lock().get(label).copied().unwrap_or(0)
    }

    fn forget(&self, label: &str) {
        *self.generations.lock().entry(label.to_owned()).or_insert(0) += 1;
    }

    /// Claims the close confirmation for the window `label` at `generation`: false when a
    /// confirmation already shows for that window, so the close request shares it.
    fn begin_prompt(&self, label: &str, generation: u64) -> bool {
        let mut prompts = self.prompts.lock();
        if prompts.get(label) == Some(&generation) {
            return false;
        }
        prompts.insert(label.to_owned(), generation);
        true
    }

    /// The confirmation for the window `label` at `generation` ended, so later close requests ask
    /// again. A confirmation for a window that took the label since keeps its claim.
    fn end_prompt(&self, label: &str, generation: u64) {
        let mut prompts = self.prompts.lock();
        if prompts.get(label) == Some(&generation) {
            prompts.remove(label);
        }
    }

    fn prompting(&self, label: &str, generation: u64) -> bool {
        self.prompts.lock().get(label) == Some(&generation)
    }
}

/// Whether the web engine has failed, so a window must close without asking its page.
pub fn browser_failed(app: &AppHandle) -> bool {
    app.try_state::<Recovery>().is_some_and(|r| r.failed.load(Ordering::SeqCst))
}

/// A window was destroyed: watchdogs from before must not close a window reusing its label.
pub fn window_destroyed(app: &AppHandle, label: &str) {
    if let Some(recovery) = app.try_state::<Recovery>() {
        recovery.forget(label);
    }
}

/// Closes a window whose page does not answer its close request, after asking the user. Tauri
/// prevents the native close while the page listens for the close event and leaves destroying
/// the window to the page. A page that does not answer a probe can still recover and finish the
/// close itself, so a native confirmation asks before the window is destroyed without it: Wait is
/// the default, and Force Close destroys the window only after the page is probed once more.
pub fn watch_close(app: &AppHandle, label: &str) {
    let Some(recovery) = app.try_state::<Recovery>() else { return };
    let generation = recovery.generation(label);
    // A confirmation already asks for this window: the close request shares it.
    if recovery.prompting(label, generation) {
        return;
    }
    // Read on the window's own (main) thread: GetWindowTextW from another thread waits on a busy owner.
    let title = app
        .get_webview_window(label)
        .and_then(|window| window.title().ok())
        .filter(|title| !title.trim().is_empty())
        .unwrap_or_else(|| "OpenIDEA".to_owned());
    let app = app.clone();
    let label = label.to_owned();
    tauri::async_runtime::spawn(async move {
        if !probes_unanswered(&app, &label, generation).await {
            return;
        }
        let Some(recovery) = app.try_state::<Recovery>() else { return };
        if !recovery.begin_prompt(&label, generation) {
            return;
        }
        tracing::error!(
            window = %label,
            recent_ipc = %crate::ipc_trace::recent(),
            "window page stopped answering; asking whether to force the window closed"
        );
        confirm_close(&app, &label, generation, &title).await;
        recovery.end_prompt(&label, generation);
    });
}

/// Waits for the closing page to finish on its own, then probes whether it still runs. False when
/// the page answers a probe (its normal close handling resumes) or the window is gone or replaced.
async fn probes_unanswered(app: &AppHandle, label: &str, generation: u64) -> bool {
    tokio::time::sleep(CLOSE_GRACE).await;
    for attempt in 0..PROBE_ATTEMPTS {
        if attempt > 0 {
            tokio::time::sleep(PROBE_RETRY_DELAY).await;
        }
        // The page may have closed the window, or a new one may have taken the label.
        let Some(window) = same_window(app, label, generation) else { return false };
        if page_answers(&window).await {
            return false;
        }
    }
    // The page may have closed the window, or a new one may have taken the label, while probing.
    same_window(app, label, generation).is_some()
}

/// What the probes made of the page while the confirmation asks the user.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ProbeTick {
    /// The page still does not answer, and this is still the window being closed.
    StillHung,
    /// The page answers again: its own close handling finishes the close.
    Answered,
    /// The window is gone, or another window took its label.
    Gone,
}

/// The user's answer to the close confirmation. Only the explicit Force Close button closes the
/// window without its page; Wait, Esc, the title bar's close button and a failed or dismissed
/// dialog all leave it open.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PromptAnswer {
    Wait,
    ForceClose,
}

/// The answer a prompt button stands for.
fn prompt_answer(button: i32) -> PromptAnswer {
    if button == BUTTON_FORCE_CLOSE { PromptAnswer::ForceClose } else { PromptAnswer::Wait }
}

/// What an answer to the confirmation does once the window and its page were checked again.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CloseAction {
    /// Leave the window open.
    Wait,
    /// The window was destroyed or replaced while the prompt showed: the answer is stale.
    Stale,
    /// The page answers again: its normal close handling finishes the close.
    PageAnswers,
    /// Destroy the window.
    Destroy,
}

/// The action for an answer: Force Close only destroys the window the prompt was shown for, and
/// only when its page still does not answer.
fn close_action(answer: PromptAnswer, same_window: bool, page_answers: bool) -> CloseAction {
    match answer {
        PromptAnswer::Wait => CloseAction::Wait,
        PromptAnswer::ForceClose if !same_window => CloseAction::Stale,
        PromptAnswer::ForceClose if page_answers => CloseAction::PageAnswers,
        PromptAnswer::ForceClose => CloseAction::Destroy,
    }
}

/// Shows the native confirmation for a closing window and acts on the answer. The page is probed
/// while the prompt shows: one that answers again dismisses the prompt and resumes its normal
/// close handling. A Force Close is checked again before acting: a stale prompt closes nothing,
/// and a page that recovered keeps its close handling.
async fn confirm_close(app: &AppHandle, label: &str, generation: u64, title: &str) {
    if same_window(app, label, generation).is_none() {
        return;
    }
    let (tx, rx) = tokio::sync::oneshot::channel();
    let dismissed = Arc::new(AtomicBool::new(false));
    let flag = dismissed.clone();
    let title = title.to_owned();
    // Its own thread, independent of the WebView: the event loop may be stuck on the hung page.
    let spawned = std::thread::Builder::new().name("webview-close-confirm".into()).spawn(move || {
        let _ = tx.send(ask_force_close(&title, &flag));
    });
    if let Err(error) = spawned {
        tracing::error!(%error, "cannot show the close confirmation");
        return;
    }
    let flag = dismissed.clone();
    let answer = wait_for_prompt(
        rx,
        PROBE_RETRY_DELAY,
        move || flag.store(true, Ordering::SeqCst),
        move || async move {
            let Some(window) = same_window(app, label, generation) else { return ProbeTick::Gone };
            if page_answers(&window).await { ProbeTick::Answered } else { ProbeTick::StillHung }
        },
    )
    .await
    // A dialog that failed or ended without a button leaves the window open.
    .unwrap_or(PromptAnswer::Wait);
    act_on_answer(app, label, generation, answer).await;
}

/// Waits for the user's answer to the confirmation while probing the page again. A page that
/// answers, or a window that is gone, dismisses the prompt through `dismiss` (the dialog clicks
/// Wait on its timer) and returns the dialog's answer, or None when the dialog ended without one.
async fn wait_for_prompt<T>(
    mut answer: tokio::sync::oneshot::Receiver<PromptAnswer>,
    interval: Duration,
    dismiss: impl FnOnce(),
    mut probe: impl FnMut() -> T,
) -> Option<PromptAnswer>
where
    T: std::future::Future<Output = ProbeTick>,
{
    let mut dismiss = Some(dismiss);
    loop {
        tokio::select! {
            biased;
            answer = &mut answer => return answer.ok(),
            _ = tokio::time::sleep(interval) => {}
        }
        // Probe while still listening for the user's answer: Force Close must not wait for a
        // probe that is bound to time out.
        let step = {
            let probing = probe();
            tokio::pin!(probing);
            tokio::select! {
                biased;
                answer = &mut answer => return answer.ok(),
                step = &mut probing => step,
            }
        };
        match step {
            ProbeTick::StillHung => {}
            ProbeTick::Answered | ProbeTick::Gone => {
                if let Some(dismiss) = dismiss.take() {
                    dismiss();
                }
                // Wait for the dialog to end so the prompt is gone before another close request
                // can start one. Its timer clicks Wait, which ends it with that answer.
                return answer.await.ok();
            }
        }
    }
}

/// Acts on the confirmation's answer. Force Close probes the window and its page again before
/// destroying anything: a prompt answered after the window was destroyed or replaced closes
/// nothing, and a page that answers again finishes its own close.
async fn act_on_answer(app: &AppHandle, label: &str, generation: u64, answer: PromptAnswer) {
    let window = same_window(app, label, generation);
    let responsiveness = match (&window, answer) {
        (Some(window), PromptAnswer::ForceClose) => page_answers(window).await,
        _ => false,
    };
    match close_action(answer, window.is_some(), responsiveness) {
        CloseAction::Destroy => {
            if let Some(window) = window {
                tracing::error!(
                    window = %label,
                    recent_ipc = %crate::ipc_trace::recent(),
                    "window page stopped answering; closing the window without it after Force Close"
                );
                let _ = window.destroy();
            }
        }
        CloseAction::Stale => {
            tracing::info!(
                window = %label,
                "close confirmation answered for a window that was destroyed or replaced"
            );
        }
        CloseAction::PageAnswers => {
            tracing::info!(window = %label, "window page answered again; its close handling resumes");
        }
        CloseAction::Wait => {}
    }
}

/// The native close confirmation, independent of the WebView: shown on its own thread, topmost
/// and with no owner window, so it never waits on the hung window's thread. Wait is the default
/// button and the only one Enter selects; only the explicit Force Close button forces the close.
/// Its timer checks `dismissed`: when the page answers again the dialog clicks Wait itself, so
/// normal close handling resumes.
fn ask_force_close(title: &str, dismissed: &AtomicBool) -> PromptAnswer {
    use windows_sys::Win32::Foundation::{HWND, LPARAM, S_OK, WPARAM};
    use windows_sys::Win32::UI::Controls::{
        TASKDIALOG_BUTTON, TASKDIALOGCONFIG, TASKDIALOGCONFIG_0, TASKDIALOGCONFIG_1, TD_WARNING_ICON,
        TDF_ALLOW_DIALOG_CANCELLATION, TDF_CALLBACK_TIMER, TDM_CLICK_BUTTON, TDN_DIALOG_CONSTRUCTED, TDN_TIMER,
        TaskDialogIndirect,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        HWND_TOPMOST, PostMessageW, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SetWindowPos,
    };
    use windows_sys::core::HRESULT;

    /// Puts the dialog on top of the hung window and lets its timer end the prompt as Wait when
    /// `dismissed` is set.
    unsafe extern "system" fn callback(hwnd: HWND, msg: u32, _wparam: WPARAM, _lparam: LPARAM, data: isize) -> HRESULT {
        if msg == TDN_DIALOG_CONSTRUCTED as u32 {
            // SAFETY: hwnd is the dialog's own window on this thread; the flags keep its position,
            // size and activation as the dialog set them.
            let _ = unsafe { SetWindowPos(hwnd, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE) };
        }
        if msg == TDN_TIMER as u32 {
            // SAFETY: `data` points to the `AtomicBool` passed as `lpCallbackData`, which outlives
            // the modal TaskDialogIndirect call on this thread.
            let dismissed = unsafe { &*(data as *const AtomicBool) };
            if dismissed.load(Ordering::SeqCst) {
                // The same message the Wait button sends: the dialog returns BUTTON_WAIT.
                let _ = unsafe { PostMessageW(hwnd, TDM_CLICK_BUTTON as u32, BUTTON_WAIT as WPARAM, 0) };
            }
        }
        S_OK
    }

    let wide = |s: &str| s.encode_utf16().chain(Some(0)).collect::<Vec<u16>>();
    let title = wide(title);
    let instruction = wide(PROMPT_INSTRUCTION);
    let content = wide(PROMPT_CONTENT);
    let wait = wide(WAIT_LABEL);
    let force_close = wide(FORCE_CLOSE_LABEL);
    let buttons = [
        TASKDIALOG_BUTTON { nButtonID: BUTTON_WAIT, pszButtonText: wait.as_ptr() },
        TASKDIALOG_BUTTON { nButtonID: BUTTON_FORCE_CLOSE, pszButtonText: force_close.as_ptr() },
    ];
    let config = TASKDIALOGCONFIG {
        cbSize: std::mem::size_of::<TASKDIALOGCONFIG>() as u32,
        // No owner window: owning it to the hung window would make the dialog wait on that thread,
        // and being owned is not what keeps it on top (the callback sets topmost).
        hwndParent: std::ptr::null_mut(),
        hInstance: std::ptr::null_mut(),
        dwFlags: TDF_ALLOW_DIALOG_CANCELLATION | TDF_CALLBACK_TIMER,
        dwCommonButtons: 0,
        pszWindowTitle: title.as_ptr(),
        Anonymous1: TASKDIALOGCONFIG_0 { pszMainIcon: TD_WARNING_ICON },
        pszMainInstruction: instruction.as_ptr(),
        pszContent: content.as_ptr(),
        cButtons: buttons.len() as u32,
        pButtons: buttons.as_ptr(),
        nDefaultButton: DEFAULT_PROMPT_BUTTON,
        cRadioButtons: 0,
        pRadioButtons: std::ptr::null(),
        nDefaultRadioButton: 0,
        pszVerificationText: std::ptr::null(),
        pszExpandedInformation: std::ptr::null(),
        pszExpandedControlText: std::ptr::null(),
        pszCollapsedControlText: std::ptr::null(),
        Anonymous2: TASKDIALOGCONFIG_1 { hFooterIcon: std::ptr::null_mut() },
        pszFooter: std::ptr::null(),
        pfCallback: Some(callback),
        lpCallbackData: dismissed as *const AtomicBool as isize,
        cxWidth: 0,
    };
    let mut button = 0;
    // SAFETY: every pointer in `config` points to a live NUL-terminated string or array that
    // outlives this modal call, and `dismissed` outlives it on the caller's thread.
    let result = unsafe { TaskDialogIndirect(&config, &mut button, std::ptr::null_mut(), std::ptr::null_mut()) };
    if result < 0 {
        tracing::error!(%result, "cannot show the close confirmation");
        return PromptAnswer::Wait;
    }
    prompt_answer(button)
}

/// The window with `label`, unless it was destroyed and another window took the label since.
fn same_window(app: &AppHandle, label: &str, generation: u64) -> Option<WebviewWindow> {
    let recovery = app.try_state::<Recovery>()?;
    if recovery.generation(label) != generation {
        return None;
    }
    let window = app.get_webview_window(label)?;
    (recovery.generation(label) == generation).then_some(window)
}

/// Whether the page ran a trivial script before `PROBE_TIMEOUT` elapsed.
async fn page_answers(window: &WebviewWindow) -> bool {
    let (tx, rx) = tokio::sync::mpsc::channel(1);
    let window = window.clone();
    // Off this worker: a Tauri build with its `tracing` feature waits inside eval_with_callback
    // for the event loop to run the script, and the timeout must bound that wait too.
    tauri::async_runtime::spawn_blocking(move || {
        if let Err(error) = window.eval_with_callback(probe_script(), move |result| {
            let _ = tx.try_send(result);
        }) {
            tracing::warn!(window = window.label(), %error, "cannot ask the closing window's page whether it runs");
        }
    });
    answer_within(rx, PROBE_TIMEOUT).await
}

/// Whether a probe's result arrived in time and came from the page rather than from a failed script.
async fn answer_within(mut rx: tokio::sync::mpsc::Receiver<String>, timeout: Duration) -> bool {
    match tokio::time::timeout(timeout, rx.recv()).await {
        Ok(Some(result)) => result.contains(PROBE_MARKER),
        // Timed out, or the webview went away without running the script.
        _ => false,
    }
}

pub fn init() -> plugin::TauriPlugin<Wry> {
    plugin::Builder::new("webview-recovery")
        .setup(|app, _| {
            app.manage(Recovery::default());
            Ok(())
        })
        .on_webview_ready(install)
        .build()
}

fn install(webview: Webview) {
    let app = webview.app_handle().clone();
    let label = webview.label().to_owned();
    if let Err(error) = webview.with_webview(move |platform| {
        // SAFETY: with_webview runs on the controller's owning STA thread.
        let result = unsafe { platform.controller().CoreWebView2() }.and_then(|core| listen(&core, app, label.clone()));
        if let Err(error) = result {
            tracing::warn!(window = %label, %error, "cannot monitor WebView2 browser failures");
        }
    }) {
        tracing::warn!(window = webview.label(), %error, "cannot access WebView2 controller");
    }
}

fn listen(core: &ICoreWebView2, app: AppHandle, label: String) -> windows::core::Result<()> {
    let mut browser_pid = 0;
    // SAFETY: the controller is live and this runs on its owning thread.
    unsafe { core.BrowserProcessId(&mut browser_pid)? };
    let handler = ProcessFailedEventHandler::create(Box::new(move |_, args| {
        let Some(args) = args else { return Ok(()) };
        let mut kind = COREWEBVIEW2_PROCESS_FAILED_KIND::default();
        // SAFETY: callback arguments are live and used on the controller's thread.
        unsafe { args.ProcessFailedKind(&mut kind)? };
        let details = args.cast::<ICoreWebView2ProcessFailedEventArgs2>().ok();
        // SAFETY (all four): queried from the live callback arguments on this thread.
        let exit_code = details.as_ref().and_then(|args| {
            let mut code = 0;
            unsafe { args.ExitCode(&mut code) }.ok().map(|()| code)
        });
        let reason = details.as_ref().and_then(|args| {
            let mut reason = COREWEBVIEW2_PROCESS_FAILED_REASON::default();
            unsafe { args.Reason(&mut reason) }.ok().map(|()| reason)
        });
        let reason_text = reason.map(reason_name).unwrap_or("unknown");
        let description = details.as_ref().and_then(|args| {
            let mut description = Default::default();
            unsafe { args.ProcessDescription(&mut description) }.ok().map(|()| webview2_com::take_pwstr(description))
        });
        // The failing module (for crashes, the DLL the fault was in) needs the newer interface.
        let module = details
            .as_ref()
            .and_then(|args| args.cast::<ICoreWebView2ProcessFailedEventArgs3>().ok())
            .and_then(|args| {
                let mut module = Default::default();
                unsafe { args.FailureSourceModulePath(&mut module) }.ok().map(|()| webview2_com::take_pwstr(module))
            });
        if kind != COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED {
            // WebView2 reports every failed helper process here, not only the browser: a renderer
            // that hangs or exits leaves the window blank without any other trace.
            tracing::warn!(
                window = %label,
                browser_pid,
                process = kind_name(kind),
                kind = kind.0,
                ?exit_code,
                reason = reason_text,
                reason_code = ?reason.map(|reason| reason.0),
                ?description,
                ?module,
                recent_ipc = %crate::ipc_trace::recent(),
                "WebView2 process failed"
            );
            return Ok(());
        }
        if !app.state::<Recovery>().announce(browser_pid) {
            return Ok(());
        }
        tracing::error!(
            window = %label,
            browser_pid,
            ?exit_code,
            reason = reason_text,
            reason_code = ?reason.map(|reason| reason.0),
            ?description,
            ?module,
            recent_ipc = %crate::ipc_trace::recent(),
            "WebView2 browser process exited unexpectedly"
        );
        // Not through the main thread: it may be stuck in a call to the dead browser, and the
        // prompt must not run inline inside WebView2's STA callback either.
        let app = app.clone();
        if let Err(error) = std::thread::Builder::new().name("webview-recovery".into()).spawn(move || {
            if ask_restart() {
                restart(&app);
            }
        }) {
            tracing::error!(%error, "cannot show WebView2 recovery prompt");
        }
        Ok(())
    }));
    let mut token = 0;
    // SAFETY: the controller is live on this thread. WebView2 owns the handler until it closes.
    unsafe { core.add_ProcessFailed(&handler, &mut token) }
}

/// The failed process kind, for logs.
fn kind_name(kind: COREWEBVIEW2_PROCESS_FAILED_KIND) -> &'static str {
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        COREWEBVIEW2_PROCESS_FAILED_KIND_PPAPI_BROKER_PROCESS_EXITED,
        COREWEBVIEW2_PROCESS_FAILED_KIND_PPAPI_PLUGIN_PROCESS_EXITED,
        COREWEBVIEW2_PROCESS_FAILED_KIND_SANDBOX_HELPER_PROCESS_EXITED,
        COREWEBVIEW2_PROCESS_FAILED_KIND_UNKNOWN_PROCESS_EXITED,
        COREWEBVIEW2_PROCESS_FAILED_KIND_UTILITY_PROCESS_EXITED,
    };
    match kind {
        COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED => "browser-exited",
        COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED => "renderer-exited",
        COREWEBVIEW2_PROCESS_FAILED_KIND_FRAME_RENDER_PROCESS_EXITED => "frame-renderer-exited",
        COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_UNRESPONSIVE => "renderer-unresponsive",
        COREWEBVIEW2_PROCESS_FAILED_KIND_GPU_PROCESS_EXITED => "gpu-exited",
        COREWEBVIEW2_PROCESS_FAILED_KIND_UTILITY_PROCESS_EXITED => "utility-exited",
        COREWEBVIEW2_PROCESS_FAILED_KIND_SANDBOX_HELPER_PROCESS_EXITED => "sandbox-helper-exited",
        COREWEBVIEW2_PROCESS_FAILED_KIND_PPAPI_BROKER_PROCESS_EXITED => "ppapi-broker-exited",
        COREWEBVIEW2_PROCESS_FAILED_KIND_PPAPI_PLUGIN_PROCESS_EXITED => "ppapi-plugin-exited",
        COREWEBVIEW2_PROCESS_FAILED_KIND_UNKNOWN_PROCESS_EXITED => "unknown-exited",
        _ => "other",
    }
}

/// Why the process failed, for logs.
fn reason_name(reason: COREWEBVIEW2_PROCESS_FAILED_REASON) -> &'static str {
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        COREWEBVIEW2_PROCESS_FAILED_REASON_CRASHED, COREWEBVIEW2_PROCESS_FAILED_REASON_LAUNCH_FAILED,
        COREWEBVIEW2_PROCESS_FAILED_REASON_OUT_OF_MEMORY, COREWEBVIEW2_PROCESS_FAILED_REASON_PROFILE_DELETED,
        COREWEBVIEW2_PROCESS_FAILED_REASON_TERMINATED, COREWEBVIEW2_PROCESS_FAILED_REASON_UNEXPECTED,
        COREWEBVIEW2_PROCESS_FAILED_REASON_UNRESPONSIVE,
    };
    match reason {
        COREWEBVIEW2_PROCESS_FAILED_REASON_CRASHED => "crashed",
        COREWEBVIEW2_PROCESS_FAILED_REASON_LAUNCH_FAILED => "launch-failed",
        COREWEBVIEW2_PROCESS_FAILED_REASON_OUT_OF_MEMORY => "out-of-memory",
        COREWEBVIEW2_PROCESS_FAILED_REASON_PROFILE_DELETED => "profile-deleted",
        COREWEBVIEW2_PROCESS_FAILED_REASON_TERMINATED => "terminated",
        COREWEBVIEW2_PROCESS_FAILED_REASON_UNEXPECTED => "unexpected",
        COREWEBVIEW2_PROCESS_FAILED_REASON_UNRESPONSIVE => "unresponsive",
        _ => "other",
    }
}

/// A native message box, on top of every window: true for Restart (OK).
fn ask_restart() -> bool {
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        IDOK, MB_ICONERROR, MB_OKCANCEL, MB_SETFOREGROUND, MB_TOPMOST, MessageBoxW,
    };
    let wide = |s: &str| s.encode_utf16().chain(Some(0)).collect::<Vec<u16>>();
    let text = wide(
        "The Windows web engine stopped unexpectedly, so OpenIDEA's windows can no longer respond.\n\n\
         Choose OK to restart OpenIDEA and recover the interface. This restarts all OpenIDEA windows; \
         unsaved edits may be lost.",
    );
    let title = wide("OpenIDEA");
    // SAFETY: both strings are NUL-terminated and outlive the call; no owner window.
    let answer = unsafe {
        MessageBoxW(
            std::ptr::null_mut(),
            text.as_ptr(),
            title.as_ptr(),
            MB_OKCANCEL | MB_ICONERROR | MB_TOPMOST | MB_SETFOREGROUND,
        )
    };
    answer == IDOK
}

fn restart(app: &AppHandle) {
    // The normal quit waits for a response from each webview. The failed browser cannot
    // answer, so restart through Tauri's native exit path.
    app.request_restart();
    std::thread::sleep(RESTART_GRACE);
    tracing::error!("the event loop did not restart OpenIDEA; restarting the process");
    tauri::process::restart(&app.env());
}

#[cfg(test)]
mod tests {
    use super::{
        BUTTON_FORCE_CLOSE, BUTTON_WAIT, CloseAction, DEFAULT_PROMPT_BUTTON, FORCE_CLOSE_LABEL, PROBE_MARKER,
        PROMPT_CONTENT, ProbeTick, PromptAnswer, Recovery, WAIT_LABEL, answer_within, close_action, kind_name,
        probe_script, prompt_answer, reason_name, wait_for_prompt,
    };
    use std::sync::Arc;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::time::Duration;
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        COREWEBVIEW2_PROCESS_FAILED_KIND, COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED,
        COREWEBVIEW2_PROCESS_FAILED_KIND_FRAME_RENDER_PROCESS_EXITED,
        COREWEBVIEW2_PROCESS_FAILED_KIND_GPU_PROCESS_EXITED,
        COREWEBVIEW2_PROCESS_FAILED_KIND_PPAPI_BROKER_PROCESS_EXITED,
        COREWEBVIEW2_PROCESS_FAILED_KIND_PPAPI_PLUGIN_PROCESS_EXITED,
        COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED,
        COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_UNRESPONSIVE,
        COREWEBVIEW2_PROCESS_FAILED_KIND_SANDBOX_HELPER_PROCESS_EXITED,
        COREWEBVIEW2_PROCESS_FAILED_KIND_UNKNOWN_PROCESS_EXITED,
        COREWEBVIEW2_PROCESS_FAILED_KIND_UTILITY_PROCESS_EXITED, COREWEBVIEW2_PROCESS_FAILED_REASON,
        COREWEBVIEW2_PROCESS_FAILED_REASON_CRASHED, COREWEBVIEW2_PROCESS_FAILED_REASON_LAUNCH_FAILED,
        COREWEBVIEW2_PROCESS_FAILED_REASON_OUT_OF_MEMORY, COREWEBVIEW2_PROCESS_FAILED_REASON_PROFILE_DELETED,
        COREWEBVIEW2_PROCESS_FAILED_REASON_TERMINATED, COREWEBVIEW2_PROCESS_FAILED_REASON_UNEXPECTED,
        COREWEBVIEW2_PROCESS_FAILED_REASON_UNRESPONSIVE,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::IDCANCEL;

    #[test]
    fn only_one_prompt_for_windows_sharing_a_failed_browser() {
        let recovery = Recovery::default();
        assert!(recovery.announce(100));
        assert!(!recovery.announce(100));
        assert!(recovery.announce(200));
        assert!(!recovery.announce(100));
        assert!(!recovery.announce(200));
    }

    #[test]
    fn only_the_destroyed_window_gets_a_new_generation() {
        let recovery = Recovery::default();
        let watched = recovery.generation("project-3");
        assert_eq!(recovery.generation("project-3"), watched);
        recovery.forget("project-3");
        assert_ne!(recovery.generation("project-3"), watched);
        assert_eq!(recovery.generation("project-1"), 0);
    }

    #[tokio::test]
    async fn a_page_answers_only_when_its_probe_result_arrives_in_time() {
        let (tx, rx) = tokio::sync::mpsc::channel(1);
        tx.try_send(format!("\"{PROBE_MARKER}\"")).unwrap();
        assert!(answer_within(rx, Duration::from_millis(100)).await);

        // The script failed, so the page returned no result.
        let (tx, rx) = tokio::sync::mpsc::channel(1);
        tx.try_send(String::new()).unwrap();
        assert!(!answer_within(rx, Duration::from_millis(100)).await);

        // The webview went away before running the probe.
        let (tx, rx) = tokio::sync::mpsc::channel::<String>(1);
        drop(tx);
        assert!(!answer_within(rx, Duration::from_millis(100)).await);

        // A hung main thread never runs the probe.
        let (_tx, rx) = tokio::sync::mpsc::channel::<String>(1);
        assert!(!answer_within(rx, Duration::from_millis(20)).await);
    }

    #[test]
    fn failed_process_kinds_and_reasons_have_names_for_logs() {
        assert_eq!(kind_name(COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED), "browser-exited");
        assert_eq!(kind_name(COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED), "renderer-exited");
        assert_eq!(kind_name(COREWEBVIEW2_PROCESS_FAILED_KIND_FRAME_RENDER_PROCESS_EXITED), "frame-renderer-exited");
        assert_eq!(kind_name(COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_UNRESPONSIVE), "renderer-unresponsive");
        assert_eq!(kind_name(COREWEBVIEW2_PROCESS_FAILED_KIND_GPU_PROCESS_EXITED), "gpu-exited");
        assert_eq!(kind_name(COREWEBVIEW2_PROCESS_FAILED_KIND_UTILITY_PROCESS_EXITED), "utility-exited");
        assert_eq!(kind_name(COREWEBVIEW2_PROCESS_FAILED_KIND_SANDBOX_HELPER_PROCESS_EXITED), "sandbox-helper-exited");
        assert_eq!(kind_name(COREWEBVIEW2_PROCESS_FAILED_KIND_PPAPI_BROKER_PROCESS_EXITED), "ppapi-broker-exited");
        assert_eq!(kind_name(COREWEBVIEW2_PROCESS_FAILED_KIND_PPAPI_PLUGIN_PROCESS_EXITED), "ppapi-plugin-exited");
        assert_eq!(kind_name(COREWEBVIEW2_PROCESS_FAILED_KIND_UNKNOWN_PROCESS_EXITED), "unknown-exited");
        assert_eq!(kind_name(COREWEBVIEW2_PROCESS_FAILED_KIND(99)), "other");

        assert_eq!(reason_name(COREWEBVIEW2_PROCESS_FAILED_REASON_UNEXPECTED), "unexpected");
        assert_eq!(reason_name(COREWEBVIEW2_PROCESS_FAILED_REASON_UNRESPONSIVE), "unresponsive");
        assert_eq!(reason_name(COREWEBVIEW2_PROCESS_FAILED_REASON_TERMINATED), "terminated");
        assert_eq!(reason_name(COREWEBVIEW2_PROCESS_FAILED_REASON_CRASHED), "crashed");
        assert_eq!(reason_name(COREWEBVIEW2_PROCESS_FAILED_REASON_LAUNCH_FAILED), "launch-failed");
        assert_eq!(reason_name(COREWEBVIEW2_PROCESS_FAILED_REASON_OUT_OF_MEMORY), "out-of-memory");
        assert_eq!(reason_name(COREWEBVIEW2_PROCESS_FAILED_REASON_PROFILE_DELETED), "profile-deleted");
        assert_eq!(reason_name(COREWEBVIEW2_PROCESS_FAILED_REASON(99)), "other");
    }

    #[test]
    fn the_probe_script_carries_the_marker() {
        assert!(probe_script().contains(PROBE_MARKER));
    }

    #[test]
    fn only_an_explicit_force_close_closes_the_window_without_its_page() {
        // Enter selects Wait; Esc, the title bar's close button (IDCANCEL), a failed dialog (0) and
        // any other answer wait. Only the Force Close button forces the window closed.
        assert_eq!(DEFAULT_PROMPT_BUTTON, BUTTON_WAIT);
        assert_eq!(prompt_answer(DEFAULT_PROMPT_BUTTON), PromptAnswer::Wait);
        assert_eq!(prompt_answer(BUTTON_WAIT), PromptAnswer::Wait);
        assert_eq!(prompt_answer(IDCANCEL), PromptAnswer::Wait);
        assert_eq!(prompt_answer(0), PromptAnswer::Wait);
        assert_eq!(prompt_answer(BUTTON_FORCE_CLOSE), PromptAnswer::ForceClose);
    }

    #[test]
    fn the_confirmation_warns_that_unsaved_changes_may_be_lost() {
        assert!(PROMPT_CONTENT.contains("may lose unsaved changes"));
        assert!(PROMPT_CONTENT.contains("Wait"));
        assert_eq!(WAIT_LABEL, "Wait");
        assert_eq!(FORCE_CLOSE_LABEL, "Force Close");
    }

    #[test]
    fn force_close_destroys_only_the_same_window_whose_page_still_does_not_answer() {
        // Clicking Wait leaves the window open, whatever the page did.
        assert_eq!(close_action(PromptAnswer::Wait, true, false), CloseAction::Wait);
        assert_eq!(close_action(PromptAnswer::Wait, false, true), CloseAction::Wait);
        // Force Close after the window was destroyed or replaced acts on nothing.
        assert_eq!(close_action(PromptAnswer::ForceClose, false, false), CloseAction::Stale);
        assert_eq!(close_action(PromptAnswer::ForceClose, false, true), CloseAction::Stale);
        // A page that recovers (or answers again before Force Close acts) finishes its own close.
        assert_eq!(close_action(PromptAnswer::ForceClose, true, true), CloseAction::PageAnswers);
        // Only a still-hung page of the same window is destroyed.
        assert_eq!(close_action(PromptAnswer::ForceClose, true, false), CloseAction::Destroy);
    }

    #[test]
    fn repeated_close_requests_share_one_confirmation() {
        let recovery = Recovery::default();
        let generation = recovery.generation("project-1");
        assert!(recovery.begin_prompt("project-1", generation));
        assert!(!recovery.begin_prompt("project-1", generation), "a repeated close request shares the prompt");
        assert!(recovery.prompting("project-1", generation));
        assert!(!recovery.prompting("project-2", generation));
        // Another window asks with its own prompt.
        assert!(recovery.begin_prompt("project-2", generation));
        // Ending the prompt lets a later close request ask again.
        recovery.end_prompt("project-1", generation);
        assert!(!recovery.prompting("project-1", generation));
        assert!(recovery.prompting("project-2", generation));
        assert!(recovery.begin_prompt("project-1", generation));
    }

    #[test]
    fn a_recreated_window_asks_for_its_own_confirmation() {
        let recovery = Recovery::default();
        let old = recovery.generation("project-3");
        assert!(recovery.begin_prompt("project-3", old));
        // Destroyed and replaced: the new window's close request does not share the stale prompt.
        recovery.forget("project-3");
        let new = recovery.generation("project-3");
        assert_ne!(old, new);
        assert!(!recovery.prompting("project-3", new));
        assert!(recovery.begin_prompt("project-3", new));
        // The stale prompt ending must not drop the new window's prompt.
        recovery.end_prompt("project-3", old);
        assert!(recovery.prompting("project-3", new));
        recovery.end_prompt("project-3", new);
        assert!(!recovery.prompting("project-3", new));
    }

    #[tokio::test]
    async fn a_page_that_answers_again_dismisses_the_prompt_and_resumes_its_close() {
        let (tx, rx) = tokio::sync::oneshot::channel();
        let dismissed = Arc::new(AtomicBool::new(false));
        let flag = dismissed.clone();
        let answer = wait_for_prompt(
            rx,
            Duration::from_millis(1),
            move || {
                flag.store(true, Ordering::SeqCst);
                // What the dialog does after its timer clicks Wait.
                let _ = tx.send(PromptAnswer::Wait);
            },
            || std::future::ready(ProbeTick::Answered),
        )
        .await;
        assert!(dismissed.load(Ordering::SeqCst), "the prompt is dismissed when the page answers");
        assert_eq!(answer, Some(PromptAnswer::Wait));
    }

    #[tokio::test]
    async fn a_gone_window_dismisses_the_prompt() {
        let (tx, rx) = tokio::sync::oneshot::channel();
        let answer = wait_for_prompt(
            rx,
            Duration::from_millis(1),
            move || {
                let _ = tx.send(PromptAnswer::Wait);
            },
            || std::future::ready(ProbeTick::Gone),
        )
        .await;
        assert_eq!(answer, Some(PromptAnswer::Wait));
    }

    #[tokio::test]
    async fn the_prompt_keeps_asking_while_the_page_stays_hung() {
        let (tx, rx) = tokio::sync::oneshot::channel();
        let mut tx = Some(tx);
        let mut probes = 0;
        let answer = wait_for_prompt(
            rx,
            Duration::from_millis(1),
            || panic!("a hung page does not dismiss the prompt"),
            || {
                probes += 1;
                if probes == 2 {
                    // The user clicks Force Close while the page is still hung.
                    let _ = tx.take().unwrap().send(PromptAnswer::ForceClose);
                }
                std::future::ready(ProbeTick::StillHung)
            },
        )
        .await;
        assert!(probes >= 2, "the watchdog kept probing while the prompt showed");
        assert_eq!(answer, Some(PromptAnswer::ForceClose));
    }

    #[tokio::test]
    async fn a_dialog_that_ends_without_an_answer_leaves_the_window_open() {
        let (tx, rx) = tokio::sync::oneshot::channel::<PromptAnswer>();
        drop(tx);
        let answer = wait_for_prompt(
            rx,
            Duration::from_millis(1),
            || panic!("no dismissal needed"),
            || std::future::ready(ProbeTick::StillHung),
        )
        .await;
        assert_eq!(answer, None, "a failed or vanished dialog counts as Wait");
        assert_eq!(answer.unwrap_or(PromptAnswer::Wait), PromptAnswer::Wait);
    }
}
