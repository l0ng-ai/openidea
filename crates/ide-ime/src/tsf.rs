//! In-process Windows TSF backend (spike slice; compile-checked for the Windows
//! target locally, not yet probed on a real Windows device).
//!
//! Every COM/TSF call is marshalled to the injected UI/STA thread. Compartment reads
//! and writes are queued with `ITfContext::RequestEditSession(..., TF_ES_ASYNCDONTCARE)`
//! from a short UI-thread job and run later in `ITfEditSession::DoEditSession` through
//! the existing Tauri message pump; callers wait on a channel only with a bounded
//! timeout. No UI-thread job waits on another thread, and `TF_ES_SYNC` is never used.
//! Callers must invoke this backend off the UI/STA thread; calls from that thread are
//! rejected with `CalledOnMainThread`. Once a write has been attempted, a cancel/stale/
//! timeout race or partial write is reported as `WriteOutcome::OutcomeUnknown`, never as
//! an impossible "not written" cancellation or a restore.

use super::*;
use std::cell::RefCell;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, AtomicUsize, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError, SyncSender};
use std::time::{Duration, Instant};

use windows::Win32::Foundation::{E_FAIL, HANDLE, HWND, RPC_E_CHANGED_MODE, S_FALSE, S_OK};
use windows::Win32::System::Com::{CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED, CoCreateInstance, CoInitializeEx};
use windows::Win32::System::StationsAndDesktops::{
    CloseDesktop, DESKTOP_CONTROL_FLAGS, DESKTOP_READOBJECTS, GetUserObjectInformationW, OpenInputDesktop, UOI_NAME,
};
use windows::Win32::System::Threading::{GetCurrentProcessId, GetCurrentThreadId};
use windows::Win32::System::Variant::{VARIANT, VT_BOOL, VT_EMPTY, VT_I4, VT_UI4, VariantClear};
use windows::Win32::UI::TextServices::{
    CLSID_TF_InputProcessorProfiles, CLSID_TF_ThreadMgr, GUID_COMPARTMENT_KEYBOARD_INPUTMODE_CONVERSION,
    GUID_COMPARTMENT_KEYBOARD_OPENCLOSE, GUID_PROP_COMPOSING, GUID_TFCAT_TIP_KEYBOARD, ITfCompartment,
    ITfCompartmentMgr, ITfContext, ITfDocumentMgr, ITfEditSession, ITfEditSession_Impl, ITfInputProcessorProfileMgr,
    ITfSource, ITfThreadMgr, ITfThreadMgrEventSink, ITfThreadMgrEventSink_Impl, ITfThreadMgrEx,
    TF_CONTEXT_EDIT_CONTEXT_FLAGS, TF_ES_ASYNCDONTCARE, TF_ES_READ, TF_ES_READWRITE, TF_INPUTPROCESSORPROFILE,
    TF_IPP_FLAG_ACTIVE, TF_IPP_FLAG_ENABLED, TF_IPP_FLAG_SUBSTITUTEDBYINPUTPROCESSOR,
};
use windows::Win32::UI::WindowsAndMessaging::{GetForegroundWindow, GetWindowThreadProcessId, IsWindow};
use windows::core::{Interface, Ref, implement};

struct FocusState {
    generation: AtomicU64,
    doc_mgr: AtomicUsize,
    context: AtomicUsize,
}

impl Default for FocusState {
    fn default() -> Self {
        Self { generation: AtomicU64::new(0), doc_mgr: AtomicUsize::new(0), context: AtomicUsize::new(0) }
    }
}

impl FocusState {
    /// Returns a stable token for the same focus context and a new sequence when the
    /// document manager or focused TSF context changed, even if the event sink missed it.
    fn token_for(&self, doc_mgr: usize, context: usize) -> FocusToken {
        let previous_doc = self.doc_mgr.load(Ordering::SeqCst);
        let previous_context = self.context.load(Ordering::SeqCst);
        if previous_doc != doc_mgr || previous_context != context {
            self.doc_mgr.store(doc_mgr, Ordering::SeqCst);
            self.context.store(context, Ordering::SeqCst);
            let seq = self.generation.fetch_add(1, Ordering::SeqCst) + 1;
            FocusToken { doc_mgr, context, focus_seq: seq }
        } else {
            FocusToken { doc_mgr, context, focus_seq: self.generation.load(Ordering::SeqCst) }
        }
    }

    fn on_set_focus(&self, doc_mgr: usize) {
        if self.doc_mgr.swap(doc_mgr, Ordering::SeqCst) != doc_mgr {
            self.generation.fetch_add(1, Ordering::SeqCst);
        }
        // The new document manager's top context is read from GetFocus on next use.
        self.context.store(0, Ordering::SeqCst);
    }

    fn on_push_context(&self, context: usize) {
        if self.context.swap(context, Ordering::SeqCst) != context {
            self.generation.fetch_add(1, Ordering::SeqCst);
        }
    }

    fn on_pop_context(&self, context: usize) {
        if context != 0 && self.context.swap(0, Ordering::SeqCst) == context {
            self.generation.fetch_add(1, Ordering::SeqCst);
        }
    }
}

#[implement(ITfThreadMgrEventSink, Agile = false)]
struct FocusSink {
    focus: Arc<FocusState>,
}

impl ITfThreadMgrEventSink_Impl for FocusSink_Impl {
    fn OnInitDocumentMgr(&self, _pdim: Ref<ITfDocumentMgr>) -> windows::core::Result<()> {
        Ok(())
    }

    fn OnUninitDocumentMgr(&self, _pdim: Ref<ITfDocumentMgr>) -> windows::core::Result<()> {
        Ok(())
    }

    fn OnSetFocus(
        &self,
        pdimfocus: Ref<ITfDocumentMgr>,
        _pdimprevfocus: Ref<ITfDocumentMgr>,
    ) -> windows::core::Result<()> {
        catch_unwind(AssertUnwindSafe(|| {
            let pointer = pdimfocus.as_ref().map_or(0, |document| document.as_raw() as usize);
            self.focus.on_set_focus(pointer);
        }))
        .map_err(|_| windows::core::Error::from_hresult(E_FAIL))
    }

    fn OnPushContext(&self, pic: Ref<ITfContext>) -> windows::core::Result<()> {
        catch_unwind(AssertUnwindSafe(|| {
            let pointer = pic.as_ref().map_or(0, |context| context.as_raw() as usize);
            self.focus.on_push_context(pointer);
        }))
        .map_err(|_| windows::core::Error::from_hresult(E_FAIL))
    }

    fn OnPopContext(&self, pic: Ref<ITfContext>) -> windows::core::Result<()> {
        catch_unwind(AssertUnwindSafe(|| {
            let pointer = pic.as_ref().map_or(0, |context| context.as_raw() as usize);
            self.focus.on_pop_context(pointer);
        }))
        .map_err(|_| windows::core::Error::from_hresult(E_FAIL))
    }
}

struct TsfRuntime {
    thread_mgr: ITfThreadMgr,
    profile_mgr: ITfInputProcessorProfileMgr,
    client_id: u32,
    pid: u32,
    ui_tid: u32,
    com_initialized: bool,
    focus: Arc<FocusState>,
    #[allow(dead_code)]
    _sink: ITfThreadMgrEventSink,
    #[allow(dead_code)]
    _source: ITfSource,
    #[allow(dead_code)]
    _cookie: u32,
}

#[derive(Clone)]
struct RuntimeHandles {
    thread_mgr: ITfThreadMgr,
    profile_mgr: ITfInputProcessorProfileMgr,
    client_id: u32,
    pid: u32,
    ui_tid: u32,
    focus: Arc<FocusState>,
}

impl TsfRuntime {
    fn handles(&self) -> RuntimeHandles {
        RuntimeHandles {
            thread_mgr: self.thread_mgr.clone(),
            profile_mgr: self.profile_mgr.clone(),
            client_id: self.client_id,
            pid: self.pid,
            ui_tid: self.ui_tid,
            focus: self.focus.clone(),
        }
    }
}

thread_local! {
    static TSF_RUNTIME: RefCell<Option<TsfRuntime>> = const { RefCell::new(None) };
}

/// The Windows TSF implementation of [`HostIme`]. Construct it with a dispatcher that
/// runs jobs on the Tauri main thread that owns the WebView2 windows. Callers must be
/// off that thread; calls made on the UI/STA thread return `CalledOnMainThread`.
pub struct WindowsTsfIme {
    main: Arc<dyn MainThread>,
    ui_tid: AtomicU32,
}

impl WindowsTsfIme {
    pub fn new(main: Arc<dyn MainThread>) -> Self {
        Self { main, ui_tid: AtomicU32::new(0) }
    }

    fn reject_on_ui_thread(&self) -> Result<(), HostImeError> {
        let ui_tid = self.ui_tid.load(Ordering::SeqCst);
        if ui_tid != 0 && unsafe { GetCurrentThreadId() } == ui_tid {
            Err(HostImeError::new(HostImeErrorKind::CalledOnMainThread))
        } else {
            Ok(())
        }
    }

    fn require_off_ui_thread(&self) -> Result<(), HostImeError> {
        if self.ui_tid.load(Ordering::SeqCst) == 0 {
            return Err(HostImeError::new(HostImeErrorKind::InvalidState));
        }
        self.reject_on_ui_thread()
    }

    fn dispatch_blocking<T, F>(&self, context: &RequestContext, job: F) -> Result<T, HostImeError>
    where
        T: Send + 'static,
        F: FnOnce() -> Result<T, HostImeError> + Send + 'static,
    {
        let (sender, receiver) = mpsc::sync_channel(1);
        let context_on_ui = context.clone();
        let abandoned = Arc::new(AtomicBool::new(false));
        let abandoned_on_ui = abandoned.clone();
        let deadline =
            Instant::now().checked_add(context.timeout()).unwrap_or_else(|| Instant::now() + Duration::from_secs(5));
        self.main
            .run(Box::new(move || {
                if let Some(reason) = context_on_ui.stop_reason() {
                    let _ = sender.send(Err(HostImeError::new(stop_kind(reason))));
                    return;
                }
                if abandoned_on_ui.load(Ordering::SeqCst) || Instant::now() >= deadline {
                    let _ = sender.send(Err(HostImeError::new(HostImeErrorKind::Timeout)));
                    return;
                }
                let _ = sender.send(job());
            }))
            .map_err(|_| HostImeError::new(HostImeErrorKind::DispatchFailure))?;
        match receiver.recv_timeout(context.timeout()) {
            Ok(result) => result,
            Err(RecvTimeoutError::Timeout) => {
                // A queued blocking job sees this flag and skips its late work.
                abandoned.store(true, Ordering::SeqCst);
                Err(HostImeError::new(HostImeErrorKind::Timeout))
            }
            Err(RecvTimeoutError::Disconnected) => Err(HostImeError::new(HostImeErrorKind::DispatchFailure)),
        }
    }
}

impl HostIme for WindowsTsfIme {
    fn ensure_ready(&mut self, _target: TargetWindow, context: &RequestContext) -> Result<RuntimeInfo, HostImeError> {
        self.reject_on_ui_thread()?;
        let runtime = self.dispatch_blocking(context, ensure_ready_on_ui)?;
        if self.ui_tid.load(Ordering::SeqCst) == 0 {
            self.ui_tid.store(runtime.ui_tid, Ordering::SeqCst);
        }
        if unsafe { GetCurrentThreadId() } == runtime.ui_tid {
            return Err(HostImeError::new(HostImeErrorKind::CalledOnMainThread));
        }
        Ok(runtime)
    }

    fn discover_profiles(
        &mut self,
        _target: TargetWindow,
        context: &RequestContext,
    ) -> Result<ProfileInventory, HostImeError> {
        self.require_off_ui_thread()?;
        self.dispatch_blocking(context, discover_profiles_on_ui)
    }

    fn observe(&mut self, target: TargetWindow, context: &RequestContext) -> Result<Observation, HostImeError> {
        self.require_off_ui_thread()?;
        let (sender, receiver) = mpsc::sync_channel(1);
        let context_on_ui = context.clone();
        let abandoned = Arc::new(AtomicBool::new(false));
        let abandoned_on_ui = abandoned.clone();
        let deadline =
            Instant::now().checked_add(context.timeout()).unwrap_or_else(|| Instant::now() + Duration::from_secs(5));
        self.main
            .run(Box::new(move || {
                if let Some(reason) = context_on_ui.stop_reason() {
                    let _ = sender.send(Err(HostImeError::new(stop_kind(reason))));
                    return;
                }
                schedule_read_session(context_on_ui, target, sender, abandoned_on_ui, deadline);
            }))
            .map_err(|_| HostImeError::new(HostImeErrorKind::DispatchFailure))?;
        match receiver.recv_timeout(context.timeout()) {
            Ok(result) => result,
            Err(RecvTimeoutError::Timeout) => {
                // A late edit session sees this flag and deadline and does not read/write.
                abandoned.store(true, Ordering::SeqCst);
                Err(HostImeError::new(HostImeErrorKind::Timeout))
            }
            Err(RecvTimeoutError::Disconnected) => Err(HostImeError::new(HostImeErrorKind::DispatchFailure)),
        }
    }

    fn check_guard(&mut self, target: TargetWindow, context: &RequestContext) -> Result<GuardSnapshot, HostImeError> {
        self.require_off_ui_thread()?;
        self.dispatch_blocking(context, move || check_guard_on_ui(target))
    }

    fn write_state(
        &mut self,
        target: TargetWindow,
        context: &RequestContext,
        expected: &ContextGuard,
        write: &WriteState,
    ) -> Result<WriteReceipt, HostImeError> {
        self.require_off_ui_thread()?;
        let (sender, receiver) = mpsc::sync_channel(1);
        let context_on_ui = context.clone();
        let expected = expected.clone();
        let write = *write;
        let abandoned = Arc::new(AtomicBool::new(false));
        let abandoned_on_ui = abandoned.clone();
        let deadline =
            Instant::now().checked_add(context.timeout()).unwrap_or_else(|| Instant::now() + Duration::from_secs(5));
        self.main
            .run(Box::new(move || {
                if let Some(reason) = context_on_ui.stop_reason() {
                    let _ = sender.send(Err(HostImeError::new(stop_kind(reason))));
                    return;
                }
                schedule_write_session(context_on_ui, target, expected, write, sender, abandoned_on_ui, deadline);
            }))
            .map_err(|_| HostImeError::new(HostImeErrorKind::DispatchFailure))?;
        match receiver.recv_timeout(context.timeout()) {
            Ok(result) => result,
            Err(RecvTimeoutError::Timeout) => {
                // The session checks this flag before starting SetValue; if it already
                // passed that check the write may still happen, so report unknown.
                abandoned.store(true, Ordering::SeqCst);
                Ok(WriteReceipt::outcome_unknown(HostImeErrorKind::Timeout))
            }
            Err(RecvTimeoutError::Disconnected) => Ok(WriteReceipt::outcome_unknown(HostImeErrorKind::ComFailure)),
        }
    }
}

fn com_error() -> HostImeError {
    HostImeError::new(HostImeErrorKind::ComFailure)
}

fn guard_error(reason: GuardReject) -> HostImeError {
    HostImeError::new(HostImeErrorKind::GuardRejected(reason))
}

fn check_live(context: &RequestContext) -> Result<(), HostImeError> {
    match context.stop_reason() {
        Some(reason) => Err(HostImeError::new(stop_kind(reason))),
        None => Ok(()),
    }
}

fn check_abandoned(abandoned: &AtomicBool, deadline: Instant) -> Result<(), HostImeError> {
    if abandoned.load(Ordering::SeqCst) || Instant::now() >= deadline {
        Err(HostImeError::new(HostImeErrorKind::Timeout))
    } else {
        Ok(())
    }
}

fn runtime_handles_on_ui() -> Result<RuntimeHandles, HostImeError> {
    TSF_RUNTIME.with(|slot| match slot.borrow().as_ref() {
        Some(runtime) => Ok(runtime.handles()),
        None => Err(HostImeError::new(HostImeErrorKind::InvalidState)),
    })
}

fn ensure_ready_on_ui() -> Result<RuntimeInfo, HostImeError> {
    TSF_RUNTIME.with(|slot| {
        let mut slot = slot.borrow_mut();
        if slot.is_none() {
            // SAFETY: runs on the Tauri main/STA thread. WebView2/Tauri may already
            // have initialized STA; S_FALSE is still a successful balanced init and we
            // intentionally never call CoUninitialize for the process lifetime.
            let hr = unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED) };
            if hr == RPC_E_CHANGED_MODE {
                return Err(HostImeError::new(HostImeErrorKind::Unsupported));
            }
            if hr != S_OK && hr != S_FALSE {
                return Err(com_error());
            }
            let thread_mgr: ITfThreadMgr = unsafe {
                CoCreateInstance(&CLSID_TF_ThreadMgr, None::<&windows::core::IUnknown>, CLSCTX_INPROC_SERVER)
            }
            .map_err(|_| com_error())?;
            let profile_mgr: ITfInputProcessorProfileMgr = unsafe {
                CoCreateInstance(
                    &CLSID_TF_InputProcessorProfiles,
                    None::<&windows::core::IUnknown>,
                    CLSCTX_INPROC_SERVER,
                )
            }
            .map_err(|_| com_error())?;

            let client_id = match thread_mgr.cast::<ITfThreadMgrEx>() {
                Ok(ex) => {
                    let mut id = 0u32;
                    match unsafe { ex.ActivateEx(&mut id, 0) } {
                        Ok(()) => id,
                        Err(_) => unsafe { thread_mgr.Activate().map_err(|_| com_error())? },
                    }
                }
                Err(_) => unsafe { thread_mgr.Activate().map_err(|_| com_error())? },
            };

            let source: ITfSource = thread_mgr.cast().map_err(|_| com_error())?;
            let focus = Arc::new(FocusState::default());
            let sink: ITfThreadMgrEventSink = FocusSink { focus: focus.clone() }.into();
            let cookie = unsafe { source.AdviseSink(&<ITfThreadMgrEventSink as Interface>::IID, &sink) }
                .map_err(|_| com_error())?;

            let pid = unsafe { GetCurrentProcessId() };
            let ui_tid = unsafe { GetCurrentThreadId() };
            *slot = Some(TsfRuntime {
                thread_mgr,
                profile_mgr,
                client_id,
                pid,
                ui_tid,
                com_initialized: true,
                focus,
                _sink: sink,
                _source: source,
                _cookie: cookie,
            });
        }
        let runtime = slot.as_ref().expect("runtime initialized");
        Ok(RuntimeInfo {
            pid: runtime.pid,
            ui_tid: runtime.ui_tid,
            client_id: runtime.client_id,
            com_initialized: runtime.com_initialized,
            thread_mgr_activated: true,
        })
    })
}

fn guid_bytes(guid: windows::core::GUID) -> GuidBytes {
    GuidBytes::from_bytes(guid.to_u128().to_le_bytes())
}

fn profile_from_raw(profile: &TF_INPUTPROCESSORPROFILE) -> ProfileInfo {
    let known_flags = TF_IPP_FLAG_ACTIVE | TF_IPP_FLAG_ENABLED | TF_IPP_FLAG_SUBSTITUTEDBYINPUTPROCESSOR;
    let compatibility =
        if profile.dwFlags & TF_IPP_FLAG_SUBSTITUTEDBYINPUTPROCESSOR != 0 || profile.dwFlags & !known_flags != 0 {
            CompatibilityState::Detected
        } else {
            CompatibilityState::NotDetected
        };
    ProfileInfo {
        profile_type: profile.dwProfileType,
        lang_id: profile.langid,
        clsid: guid_bytes(profile.clsid),
        guid_profile: guid_bytes(profile.guidProfile),
        category: guid_bytes(profile.catid),
        hkl: profile.hkl.0 as usize as u64,
        hkl_substitute: profile.hklSubstitute.0 as usize as u64,
        caps: profile.dwCaps,
        flags: profile.dwFlags,
        compatibility,
    }
}

fn discover_profiles_on_ui() -> Result<ProfileInventory, HostImeError> {
    let runtime = runtime_handles_on_ui()?;
    let enumerator = unsafe { runtime.profile_mgr.EnumProfiles(0) }.map_err(|_| com_error())?;
    let mut installed = Vec::new();
    // Bound the enumeration: a broken TSF implementation must not spin forever on the UI thread.
    for _ in 0..4096 {
        let mut batch = [TF_INPUTPROCESSORPROFILE::default(); 16];
        let mut fetched = 0u32;
        unsafe { enumerator.Next(&mut batch, &mut fetched) }.map_err(|_| com_error())?;
        if fetched == 0 {
            break;
        }
        let count = (fetched as usize).min(batch.len());
        for profile in &batch[..count] {
            installed.push(profile_from_raw(profile));
        }
        if count < batch.len() {
            break;
        }
    }
    let active = active_profile_info(&runtime.profile_mgr)?;
    Ok(ProfileInventory { installed, active })
}

fn active_profile_info(profile_mgr: &ITfInputProcessorProfileMgr) -> Result<Option<ProfileInfo>, HostImeError> {
    let mut profile = TF_INPUTPROCESSORPROFILE::default();
    match unsafe { profile_mgr.GetActiveProfile(&GUID_TFCAT_TIP_KEYBOARD, &mut profile) } {
        Ok(()) => {
            // windows-rs maps S_FALSE (documented "no active profile") to Ok and leaves
            // the zeroed out profile; treat that default as absent.
            let info = profile_from_raw(&profile);
            Ok((!info.is_absent()).then_some(info))
        }
        Err(_) => Ok(None),
    }
}

fn active_profile_identity(profile_mgr: &ITfInputProcessorProfileMgr) -> Option<ProfileIdentity> {
    let mut profile = TF_INPUTPROCESSORPROFILE::default();
    match unsafe { profile_mgr.GetActiveProfile(&GUID_TFCAT_TIP_KEYBOARD, &mut profile) } {
        Ok(()) => {
            let info = profile_from_raw(&profile);
            (!info.is_absent()).then(|| info.identity())
        }
        Err(_) => None,
    }
}

fn input_desktop_secure_or_locked() -> bool {
    // SAFETY: querying the input desktop is a read-only Win32 call. Failure, a missing
    // name, an oversized name, or any desktop other than "Default" (for example
    // Winlogon's lock-screen/switcher desktop) fails closed.
    let desktop = match unsafe { OpenInputDesktop(DESKTOP_CONTROL_FLAGS(0), false, DESKTOP_READOBJECTS) } {
        Ok(desktop) => desktop,
        Err(_) => return true,
    };
    let mut needed = 0u32;
    let _ = unsafe { GetUserObjectInformationW(HANDLE(desktop.0), UOI_NAME, None, 0, Some(&mut needed)) };
    let mut secure = true;
    if needed > 0 && needed <= 512 {
        let mut buffer = vec![0u16; (needed as usize) / 2 + 1];
        let ok = unsafe {
            GetUserObjectInformationW(
                HANDLE(desktop.0),
                UOI_NAME,
                Some(buffer.as_mut_ptr().cast()),
                (buffer.len() * 2) as u32,
                Some(&mut needed),
            )
        }
        .is_ok();
        if ok {
            let length = buffer.iter().position(|&unit| unit == 0).unwrap_or(buffer.len());
            let name = String::from_utf16_lossy(&buffer[..length]);
            secure = !name.eq_ignore_ascii_case("Default");
        }
    }
    let _ = unsafe { CloseDesktop(desktop) };
    secure
}

fn probe_win32_guard(target: TargetWindow) -> LiveGuard {
    // Residual guard limits: there is no explicit GetTokenInformation integrity/
    // elevation query, and lock/secure-desktop detection relies on the input desktop
    // name (`Default`). An elevated or background foreground window fails the
    // HWND/PID/TID equality below and fails closed; all operations are in-process TSF
    // compartment calls with no input simulation, UIAccess, or cross-process window
    // writes. Lock-screen behavior remains unproven on a real device.
    // SAFETY: read-only Win32 window/desktop queries; no handle is dereferenced.
    let target_alive =
        target.hwnd != 0 && unsafe { IsWindow(Some(HWND(target.hwnd as *mut core::ffi::c_void))).as_bool() };
    let foreground = unsafe { GetForegroundWindow() };
    let foreground_hwnd = foreground.0 as usize;
    let mut foreground_pid = 0u32;
    let foreground_tid = if foreground.0.is_null() {
        0
    } else {
        unsafe { GetWindowThreadProcessId(foreground, Some(&mut foreground_pid)) }
    };
    LiveGuard {
        target_alive,
        secure_desktop_or_locked: input_desktop_secure_or_locked(),
        foreground_hwnd,
        foreground_pid,
        foreground_tid,
    }
}

struct FocusedContext {
    doc_mgr_ptr: usize,
    context: ITfContext,
    context_ptr: usize,
}

fn focused_context(thread_mgr: &ITfThreadMgr) -> Option<FocusedContext> {
    // SAFETY: COM calls run on the UI/STA thread while the thread manager is active.
    let document = unsafe { thread_mgr.GetFocus() }.ok()?;
    let doc_mgr_ptr = document.as_raw() as usize;
    let context = unsafe { document.GetTop() }.ok()?;
    let context_ptr = context.as_raw() as usize;
    Some(FocusedContext { doc_mgr_ptr, context, context_ptr })
}

fn current_focus_token(thread_mgr: &ITfThreadMgr, focus_state: &FocusState) -> Option<FocusToken> {
    focused_context(thread_mgr).map(|focus| focus_state.token_for(focus.doc_mgr_ptr, focus.context_ptr))
}

fn check_guard_on_ui(target: TargetWindow) -> Result<GuardSnapshot, HostImeError> {
    let runtime = runtime_handles_on_ui()?;
    let guard = probe_win32_guard(target);
    if validate_initial_guard(target, runtime.pid, runtime.ui_tid, &guard).is_err() {
        return Ok(GuardSnapshot { guard, focus: None, profile: None });
    }
    let focus = current_focus_token(&runtime.thread_mgr, &runtime.focus);
    let profile = active_profile_identity(&runtime.profile_mgr);
    Ok(GuardSnapshot { guard, focus, profile })
}

fn check_expected_on_ui(runtime: &RuntimeHandles, expected: &ContextGuard) -> Result<(), HostImeError> {
    let guard = probe_win32_guard(expected.target);
    let focus = current_focus_token(&runtime.thread_mgr, &runtime.focus);
    let profile = active_profile_identity(&runtime.profile_mgr);
    validate_expected_guard(expected, &guard, focus, profile).map_err(guard_error)
}

fn request_edit_session(
    context: &ITfContext,
    client_id: u32,
    edit_session: &ITfEditSession,
    flags: TF_CONTEXT_EDIT_CONTEXT_FLAGS,
) -> Result<(), HostImeError> {
    match unsafe { context.RequestEditSession(client_id, edit_session, flags) } {
        Ok(phr_session) => match classify_edit_session_request(true, phr_session.0) {
            EditSessionRequest::Accepted => Ok(()),
            EditSessionRequest::Rejected(code) => Err(HostImeError::new(HostImeErrorKind::EditSessionRejected(code))),
            EditSessionRequest::CallFailed => Err(com_error()),
        },
        Err(_) => Err(com_error()),
    }
}

fn schedule_read_session(
    context: RequestContext,
    target: TargetWindow,
    sender: SyncSender<Result<Observation, HostImeError>>,
    abandoned: Arc<AtomicBool>,
    deadline: Instant,
) {
    if let Err(error) = check_live(&context) {
        let _ = sender.send(Err(error));
        return;
    }
    if let Err(error) = check_abandoned(&abandoned, deadline) {
        let _ = sender.send(Err(error));
        return;
    }
    let runtime = match runtime_handles_on_ui() {
        Ok(runtime) => runtime,
        Err(error) => {
            let _ = sender.send(Err(error));
            return;
        }
    };
    let guard = probe_win32_guard(target);
    if validate_initial_guard(target, runtime.pid, runtime.ui_tid, &guard).is_err() {
        // Guard failed closed before any TSF focus/compartment read.
        let _ = sender.send(Ok(Observation { guard, context: None }));
        return;
    }
    let Some(focus) = focused_context(&runtime.thread_mgr) else {
        let _ = sender.send(Ok(Observation { guard, context: None }));
        return;
    };
    let focus_token = runtime.focus.token_for(focus.doc_mgr_ptr, focus.context_ptr);
    let Some(profile) = active_profile_identity(&runtime.profile_mgr) else {
        let _ = sender.send(Err(guard_error(GuardReject::ProfileChanged)));
        return;
    };
    let expected = ContextGuard {
        target,
        expected_pid: runtime.pid,
        expected_tid: runtime.ui_tid,
        guard,
        focus: focus_token,
        profile,
    };
    let session = ReadSession {
        thread_mgr: runtime.thread_mgr,
        context: focus.context,
        profile_mgr: runtime.profile_mgr,
        client_id: runtime.client_id,
        focus_state: runtime.focus,
        expected,
        sender,
        request: context,
        abandoned,
        deadline,
    };
    let fail_sender = session.sender.clone();
    let request_context = session.context.clone();
    let client_id = session.client_id;
    let edit_session: ITfEditSession = session.into();
    if let Err(error) =
        request_edit_session(&request_context, client_id, &edit_session, TF_ES_ASYNCDONTCARE | TF_ES_READ)
    {
        let _ = fail_sender.send(Err(error));
    }
}

#[implement(ITfEditSession, Agile = false)]
struct ReadSession {
    thread_mgr: ITfThreadMgr,
    context: ITfContext,
    profile_mgr: ITfInputProcessorProfileMgr,
    client_id: u32,
    focus_state: Arc<FocusState>,
    expected: ContextGuard,
    sender: SyncSender<Result<Observation, HostImeError>>,
    request: RequestContext,
    abandoned: Arc<AtomicBool>,
    deadline: Instant,
}

impl ReadSession {
    fn run(&self, ec: u32) -> Result<Observation, HostImeError> {
        check_live(&self.request)?;
        check_abandoned(&self.abandoned, self.deadline)?;
        let runtime = RuntimeHandles {
            thread_mgr: self.thread_mgr.clone(),
            profile_mgr: self.profile_mgr.clone(),
            client_id: self.client_id,
            pid: self.expected.expected_pid,
            ui_tid: self.expected.expected_tid,
            focus: self.focus_state.clone(),
        };
        check_expected_on_ui(&runtime, &self.expected)?;
        let composition_active = composition_active(&self.context, ec)?;
        let ime = read_ime_state(&self.thread_mgr)?;
        Ok(Observation {
            guard: self.expected.guard.clone(),
            context: Some(LiveContext {
                focus: self.expected.focus,
                composition_active,
                profile: self.expected.profile,
                ime,
            }),
        })
    }
}

impl ITfEditSession_Impl for ReadSession_Impl {
    fn DoEditSession(&self, ec: u32) -> windows::core::Result<()> {
        let outcome = catch_unwind(AssertUnwindSafe(|| {
            let result = self.run(ec);
            let _ = self.sender.send(result);
        }));
        if outcome.is_err() {
            let _ = self.sender.send(Err(HostImeError::new(HostImeErrorKind::ComFailure)));
            return Err(windows::core::Error::from_hresult(E_FAIL));
        }
        Ok(())
    }
}

fn schedule_write_session(
    context: RequestContext,
    _target: TargetWindow,
    expected: ContextGuard,
    write: WriteState,
    sender: SyncSender<Result<WriteReceipt, HostImeError>>,
    abandoned: Arc<AtomicBool>,
    deadline: Instant,
) {
    if let Err(error) = check_live(&context) {
        let _ = sender.send(Err(error));
        return;
    }
    if let Err(error) = check_abandoned(&abandoned, deadline) {
        let _ = sender.send(Err(error));
        return;
    }
    let runtime = match runtime_handles_on_ui() {
        Ok(runtime) => runtime,
        Err(error) => {
            let _ = sender.send(Err(error));
            return;
        }
    };
    if let Err(error) = check_expected_on_ui(&runtime, &expected) {
        let _ = sender.send(Err(error));
        return;
    }
    let Some(focus) = focused_context(&runtime.thread_mgr) else {
        let _ = sender.send(Err(guard_error(GuardReject::MissingFocus)));
        return;
    };
    if focus.context_ptr != expected.focus.context {
        let _ = sender.send(Err(guard_error(GuardReject::FocusChanged)));
        return;
    }
    let session = WriteSession {
        thread_mgr: runtime.thread_mgr,
        context: focus.context,
        profile_mgr: runtime.profile_mgr,
        client_id: runtime.client_id,
        focus_state: runtime.focus,
        expected,
        write,
        sender,
        request: context,
        abandoned,
        deadline,
    };
    let fail_sender = session.sender.clone();
    let request_context = session.context.clone();
    let client_id = session.client_id;
    let edit_session: ITfEditSession = session.into();
    if let Err(error) =
        request_edit_session(&request_context, client_id, &edit_session, TF_ES_ASYNCDONTCARE | TF_ES_READWRITE)
    {
        let _ = fail_sender.send(Err(error));
    }
}

#[implement(ITfEditSession, Agile = false)]
struct WriteSession {
    thread_mgr: ITfThreadMgr,
    context: ITfContext,
    profile_mgr: ITfInputProcessorProfileMgr,
    client_id: u32,
    focus_state: Arc<FocusState>,
    expected: ContextGuard,
    write: WriteState,
    sender: SyncSender<Result<WriteReceipt, HostImeError>>,
    request: RequestContext,
    abandoned: Arc<AtomicBool>,
    deadline: Instant,
}

impl WriteSession {
    fn run(&self, ec: u32) -> Result<WriteReceipt, HostImeError> {
        // Gate cancellation/staleness/abandonment before any compartment SetValue. Once
        // a SetValue has been attempted, outcomes are reported as WriteOutcome values.
        check_live(&self.request)?;
        check_abandoned(&self.abandoned, self.deadline)?;
        let runtime = RuntimeHandles {
            thread_mgr: self.thread_mgr.clone(),
            profile_mgr: self.profile_mgr.clone(),
            client_id: self.client_id,
            pid: self.expected.expected_pid,
            ui_tid: self.expected.expected_tid,
            focus: self.focus_state.clone(),
        };
        // Recheck the live context guard before writing.
        check_expected_on_ui(&runtime, &self.expected)?;
        if composition_active(&self.context, ec)? {
            return Err(guard_error(GuardReject::CompositionActive));
        }
        check_live(&self.request)?;
        check_abandoned(&self.abandoned, self.deadline)?;
        // Final guard check immediately before the two compartment writes.
        check_expected_on_ui(&runtime, &self.expected)?;
        // Acquire both compartments before the first SetValue so a missing second
        // compartment fails before any mutation.
        let prepared = prepare_ime_state_write(&self.thread_mgr, &self.write)?;
        let receipt = apply_ime_state_write(&prepared, self.client_id);
        if receipt.outcome != WriteOutcome::Applied {
            return Ok(receipt);
        }
        // Recheck after the write. No previous value is ever restored on a mismatch,
        // and post-write cancel/stale/timeout races are left for the adapter to report
        // as WriteOutcomeUnknown rather than turning this success into an error here.
        if let Err(error) = check_expected_on_ui(&runtime, &self.expected) {
            return Ok(WriteReceipt::outcome_unknown(error.kind));
        }
        Ok(receipt)
    }
}

impl ITfEditSession_Impl for WriteSession_Impl {
    fn DoEditSession(&self, ec: u32) -> windows::core::Result<()> {
        let outcome = catch_unwind(AssertUnwindSafe(|| {
            let result = self.run(ec);
            let _ = self.sender.send(result);
        }));
        if outcome.is_err() {
            let _ = self.sender.send(Ok(WriteReceipt::outcome_unknown(HostImeErrorKind::ComFailure)));
            return Err(windows::core::Error::from_hresult(E_FAIL));
        }
        Ok(())
    }
}

fn read_compartment_variant(thread_mgr: &ITfThreadMgr, guid: &windows::core::GUID) -> Result<VARIANT, HostImeError> {
    let manager: ITfCompartmentMgr = thread_mgr.cast().map_err(|_| com_error())?;
    let compartment: ITfCompartment = unsafe { manager.GetCompartment(guid) }.map_err(|_| com_error())?;
    unsafe { compartment.GetValue() }.map_err(|_| com_error())
}

fn parse_openclose(variant: &VARIANT) -> Result<bool, HostImeError> {
    unsafe {
        let inner = &*variant.Anonymous.Anonymous;
        if inner.vt == VT_I4 {
            Ok(inner.Anonymous.lVal != 0)
        } else if inner.vt == VT_BOOL {
            Ok(inner.Anonymous.boolVal.0 != 0)
        } else {
            Err(HostImeError::new(HostImeErrorKind::UnexpectedVariant))
        }
    }
}

fn parse_conversion(variant: &VARIANT) -> Result<u32, HostImeError> {
    unsafe {
        let inner = &*variant.Anonymous.Anonymous;
        if inner.vt == VT_I4 {
            u32::try_from(inner.Anonymous.lVal).map_err(|_| HostImeError::new(HostImeErrorKind::UnexpectedVariant))
        } else if inner.vt == VT_UI4 {
            Ok(inner.Anonymous.ulVal)
        } else {
            Err(HostImeError::new(HostImeErrorKind::UnexpectedVariant))
        }
    }
}

fn parse_composition(variant: &VARIANT) -> Result<bool, HostImeError> {
    unsafe {
        let inner = &*variant.Anonymous.Anonymous;
        if inner.vt == VT_EMPTY {
            Ok(false)
        } else if inner.vt == VT_BOOL {
            Ok(inner.Anonymous.boolVal.0 != 0)
        } else if inner.vt == VT_I4 {
            Ok(inner.Anonymous.lVal != 0)
        } else if inner.vt == VT_UI4 {
            Ok(inner.Anonymous.ulVal != 0)
        } else {
            Err(HostImeError::new(HostImeErrorKind::UnexpectedVariant))
        }
    }
}

fn read_ime_state(thread_mgr: &ITfThreadMgr) -> Result<ImeState, HostImeError> {
    let mut open_variant = read_compartment_variant(thread_mgr, &GUID_COMPARTMENT_KEYBOARD_OPENCLOSE)?;
    let open = parse_openclose(&open_variant);
    let _ = unsafe { VariantClear(&mut open_variant) };
    let open = open?;

    let mut conversion_variant = read_compartment_variant(thread_mgr, &GUID_COMPARTMENT_KEYBOARD_INPUTMODE_CONVERSION)?;
    let conversion = parse_conversion(&conversion_variant);
    let _ = unsafe { VariantClear(&mut conversion_variant) };
    let conversion_mode = conversion?;
    Ok(ImeState { open, conversion_mode })
}

fn composition_active(context: &ITfContext, ec: u32) -> Result<bool, HostImeError> {
    let property = unsafe { context.GetProperty(&GUID_PROP_COMPOSING) }.map_err(|_| com_error())?;
    let range = unsafe { context.GetStart(ec) }.map_err(|_| com_error())?;
    let mut value = unsafe { property.GetValue(ec, &range) }.map_err(|_| com_error())?;
    let result = parse_composition(&value);
    let _ = unsafe { VariantClear(&mut value) };
    result
}

fn make_variant_i4(value: i32) -> VARIANT {
    let mut variant = VARIANT::default();
    unsafe {
        let inner = &mut *variant.Anonymous.Anonymous;
        inner.vt = VT_I4;
        inner.Anonymous.lVal = value;
    }
    variant
}

struct PreparedImeWrite {
    conversion: ITfCompartment,
    openclose: ITfCompartment,
    conversion_variant: VARIANT,
    open_variant: VARIANT,
}

fn prepare_ime_state_write(thread_mgr: &ITfThreadMgr, write: &WriteState) -> Result<PreparedImeWrite, HostImeError> {
    let manager: ITfCompartmentMgr = thread_mgr.cast().map_err(|_| com_error())?;
    let conversion_mode =
        i32::try_from(write.conversion_mode).map_err(|_| HostImeError::new(HostImeErrorKind::UnexpectedVariant))?;
    // Acquire both compartments before the first SetValue so a missing second
    // compartment fails before any mutation.
    let conversion: ITfCompartment =
        unsafe { manager.GetCompartment(&GUID_COMPARTMENT_KEYBOARD_INPUTMODE_CONVERSION) }.map_err(|_| com_error())?;
    let openclose: ITfCompartment =
        unsafe { manager.GetCompartment(&GUID_COMPARTMENT_KEYBOARD_OPENCLOSE) }.map_err(|_| com_error())?;
    Ok(PreparedImeWrite {
        conversion,
        openclose,
        conversion_variant: make_variant_i4(conversion_mode),
        open_variant: make_variant_i4(i32::from(write.open)),
    })
}

fn apply_ime_state_write(prepared: &PreparedImeWrite, client_id: u32) -> WriteReceipt {
    if unsafe { prepared.conversion.SetValue(client_id, &prepared.conversion_variant) }.is_err() {
        return WriteReceipt::outcome_unknown(HostImeErrorKind::ComFailure);
    }
    if unsafe { prepared.openclose.SetValue(client_id, &prepared.open_variant) }.is_err() {
        // Conversion was already written; report the partial write explicitly.
        return WriteReceipt::outcome_unknown(HostImeErrorKind::PartialWrite);
    }
    WriteReceipt::applied()
}
