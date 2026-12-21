//! Host-native input-method adapter behind an injected [`HostIme`] trait.
//!
//! This is the S2a internal slice for item 224 (Option D): an in-process Windows TSF
//! adapter with a pure policy state machine and mock tests that also run on Linux.
//! It deliberately does **not** add plugin-facing WIT, desktop commands, bindings, a
//! TIP DLL, COM registration, a helper process or a daemon, and it leaves the legacy
//! IMM32 commands untouched.
//!
//! # Threading model (Windows backend)
//!
//! - The Tauri main thread owns the WebView2 windows and their STA COM apartment. The
//!   backend runs every COM/TSF call through an injected [`MainThread`] dispatcher on
//!   that thread: `CoInitializeEx(COINIT_APARTMENTTHREADED)` and lazy
//!   `ITfThreadMgr`/`ITfThreadMgrEx` activation happen there on first use.
//! - Callers never block the UI thread and must invoke the Windows backend from a
//!   worker/blocking thread, not the Tauri main thread; the backend rejects calls made
//!   on its UI/STA thread with `CalledOnMainThread`. Work is posted to the UI thread;
//!   the caller waits on a bounded channel with the request timeout. Compartment reads
//!   and writes are queued with `ITfContext::RequestEditSession(...,
//!   TF_ES_ASYNCDONTCARE)` and run in `ITfEditSession::DoEditSession` when the existing
//!   Tauri message pump dispatches them. `TF_ES_SYNC` is never used. Pre-write
//!   cancellation/abandonment checks prevent the compartment writes; if cancellation,
//!   epoch/token staleness or timeout races a write that has already been attempted,
//!   the result is the explicit `ApplyOutcome::WriteOutcomeUnknown` rather than a false
//!   no-write Cancelled/Stale/TimedOut result.
//! - Before writing, the Win32 guard (foreground HWND/PID/TID, target window alive,
//!   secure/locked input desktop) and the live TSF focus context/profile are checked
//!   before the write and again right after it. The state machine also checks the
//!   guard around the write and reads the state back afterwards. The guard has no
//!   explicit token/integrity/elevation query (`GetTokenInformation`) and detects
//!   lock/secure desktop only by the input desktop name (`Default`); an elevated or
//!   background foreground window fails the HWND/PID/TID equality check and fails
//!   closed, all operations are in-process TSF compartment calls with no input
//!   simulation/UIAccess/cross-process window writes, and lock-screen behavior remains
//!   unproven on a real device.
//!
//! # Profile policy
//!
//! Profiles are discovered only at runtime through
//! `ITfInputProcessorProfileMgr::EnumProfiles` and `GetActiveProfile`. No Microsoft
//! Pinyin CLSID/profile GUID is guessed or hardcoded. The only candidate accepted is
//! the active, enabled, non-substituted, non-compatibility zh-CN keyboard TIP profile
//! when it is also the unique such installed profile; anything ambiguous, foreign,
//! substituted, disabled or compatibility-flagged is skipped/failed closed.
//! `ActivateProfile` (including `TF_IPPMF_FORSESSION`) is never called and the adapter
//! never switches profiles.
//!
//! Windows' "previous version of Microsoft Pinyin" compatibility setting is not
//! directly readable through `EnumProfiles`/`GetActiveProfile`. The backend treats
//! the legacy substitution flag (`TF_IPP_FLAG_SUBSTITUTEDBYINPUTPROCESSOR`) and any
//! unknown profile flag bits as a compatibility difference and fails closed; a
//! profile whose required compartments are missing or have an unexpected variant
//! type also fails closed. Compatibility mode is therefore unsupported, not silently
//! worked around.
//!
//! # No blind restore
//!
//! No exit/idle/disable/cancel/timeout/error path writes a previous state back. A
//! failed readback is reported as a mismatch; it is not "fixed" with a second write.
//! An unknown or partial write is reported as `WriteOutcomeUnknown` and is not
//! restored either. Composition-active skips the write entirely.
//!
//! # Verification honesty
//!
//! This slice is compiled/linted/tested locally and cross-checked for the Windows
//! target with a fake backend; Windows device behavior has **not** been validated,
//! and whether WebView2 exposes a TSF context owned by the Tauri main STA thread is
//! explicitly unproven. [`HOST_IME_DESCRIPTOR`] records that truthfully.

use std::fmt;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::{Duration, Instant};

#[cfg(windows)]
mod tsf;
#[cfg(windows)]
pub use tsf::WindowsTsfIme;

#[cfg(test)]
mod tests;

/// Simplified Chinese (zh-CN) LANGID used to filter the active Microsoft Pinyin profile.
pub const LANG_ZH_CN: u16 = 0x0804;
/// `TF_PROFILETYPE_INPUTPROCESSOR`.
pub const PROFILE_TYPE_INPUT_PROCESSOR: u32 = 1;
/// `TF_IPP_FLAG_ACTIVE`.
pub const PROFILE_FLAG_ACTIVE: u32 = 1;
/// `TF_IPP_FLAG_ENABLED`.
pub const PROFILE_FLAG_ENABLED: u32 = 2;
/// `TF_IPP_FLAG_SUBSTITUTEDBYINPUTPROCESSOR`.
pub const PROFILE_FLAG_SUBSTITUTED: u32 = 4;
/// `TF_CONVERSIONMODE_NATIVE` / `TF_CONVERSIONMODE_KATAKANA` language bits.
pub const CONVERSION_LANGUAGE_MASK: u32 = 0x0003;
pub const CONVERSION_MODE_NATIVE: u32 = 0x0001;

/// One keyboard layout/profile GUID, as raw bytes. Never compared with a guessed constant.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct GuidBytes([u8; 16]);

impl GuidBytes {
    pub const fn from_bytes(bytes: [u8; 16]) -> Self {
        Self(bytes)
    }

    /// Converts a GUID in the same wire form used by `windows::core::GUID::to_u128`.
    pub const fn from_u128_le(value: u128) -> Self {
        Self(value.to_le_bytes())
    }

    pub const fn as_bytes(&self) -> &[u8; 16] {
        &self.0
    }
}

/// SDK category GUID `GUID_TFCAT_TIP_KEYBOARD` (a category, not a profile identity).
pub const TIP_KEYBOARD_CATEGORY: GuidBytes = GuidBytes::from_u128_le(0x34745c63_b2f0_4784_8b67_5e12c8701a31);

/// Identity of a runtime-discovered TSF input-processor profile.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct ProfileIdentity {
    pub lang_id: u16,
    pub clsid: GuidBytes,
    pub guid_profile: GuidBytes,
}

/// Whether the profile shows a legacy/compatibility difference we cannot safely drive.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CompatibilityState {
    NotDetected,
    /// The profile is substituted by a legacy input processor, or carries profile flag
    /// bits this adapter does not understand. `EnumProfiles`/`GetActiveProfile` cannot
    /// read the Windows compatibility toggle directly, so these signals fail closed.
    Detected,
}

/// One profile as reported by `ITfInputProcessorProfileMgr`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ProfileInfo {
    pub profile_type: u32,
    pub lang_id: u16,
    pub clsid: GuidBytes,
    pub guid_profile: GuidBytes,
    pub category: GuidBytes,
    pub hkl: u64,
    pub hkl_substitute: u64,
    pub caps: u32,
    pub flags: u32,
    pub compatibility: CompatibilityState,
}

impl ProfileInfo {
    pub fn identity(&self) -> ProfileIdentity {
        ProfileIdentity { lang_id: self.lang_id, clsid: self.clsid, guid_profile: self.guid_profile }
    }

    /// `GetActiveProfile` returns `S_FALSE` (which windows-rs maps to `Ok`) with a
    /// zeroed profile when no active profile exists; treat that default as absent.
    pub fn is_absent(&self) -> bool {
        self.profile_type == 0
            && self.lang_id == 0
            && self.clsid == GuidBytes::default()
            && self.guid_profile == GuidBytes::default()
            && self.category == GuidBytes::default()
            && self.hkl == 0
            && self.hkl_substitute == 0
            && self.caps == 0
            && self.flags == 0
    }
}

/// Runtime profile enumeration plus the active keyboard TIP profile, if any.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ProfileInventory {
    pub installed: Vec<ProfileInfo>,
    pub active: Option<ProfileInfo>,
}

/// Input state read from the TSF compartments.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct ImeState {
    /// `GUID_COMPARTMENT_KEYBOARD_OPENCLOSE`: IME open (Chinese) or closed (alphanumeric).
    pub open: bool,
    /// `GUID_COMPARTMENT_KEYBOARD_INPUTMODE_CONVERSION`.
    pub conversion_mode: u32,
}

impl ImeState {
    pub fn is_native(&self) -> bool {
        self.open && (self.conversion_mode & CONVERSION_LANGUAGE_MASK) == CONVERSION_MODE_NATIVE
    }

    pub fn is_target(&self, target: ImeTarget) -> bool {
        match target {
            ImeTarget::Chinese => self.is_native(),
            ImeTarget::English => !self.open,
        }
    }

    pub fn after(&self, write: WriteState) -> Self {
        Self { open: write.open, conversion_mode: write.conversion_mode }
    }
}

/// The user-visible intent this adapter can apply safely through the active profile.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ImeTarget {
    Chinese,
    English,
}

impl ImeTarget {
    pub fn write_state(self, current: ImeState) -> WriteState {
        let preserved = current.conversion_mode & !CONVERSION_LANGUAGE_MASK;
        let conversion_mode = match self {
            ImeTarget::Chinese => preserved | CONVERSION_MODE_NATIVE,
            ImeTarget::English => preserved,
        };
        WriteState { open: self == ImeTarget::Chinese, conversion_mode }
    }
}

/// Exact compartment values the backend is asked to write.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct WriteState {
    pub open: bool,
    pub conversion_mode: u32,
}

/// The Tauri window that owns the WebView2 whose TSF context we guard.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct TargetWindow {
    pub hwnd: usize,
}

/// Runtime facts returned by `ensure_ready` on the UI/STA thread.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct RuntimeInfo {
    pub pid: u32,
    pub ui_tid: u32,
    pub client_id: u32,
    pub com_initialized: bool,
    pub thread_mgr_activated: bool,
}

/// Snapshot of the OS guard conditions around the target window.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LiveGuard {
    pub target_alive: bool,
    pub secure_desktop_or_locked: bool,
    pub foreground_hwnd: usize,
    pub foreground_pid: u32,
    pub foreground_tid: u32,
}

/// Identity of the focused TSF document manager/context plus the focus-sink sequence.
/// The raw pointers are only compared on the owning UI thread and are never dereferenced.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct FocusToken {
    pub doc_mgr: usize,
    pub context: usize,
    pub focus_seq: u64,
}

/// Guard captured from a validated observation and rechecked around a write.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ContextGuard {
    pub target: TargetWindow,
    pub expected_pid: u32,
    pub expected_tid: u32,
    pub guard: LiveGuard,
    pub focus: FocusToken,
    pub profile: ProfileIdentity,
}

/// Reasons to stop before/around a write.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum GuardReject {
    MissingWindow,
    Background,
    DifferentProcess,
    DifferentThread,
    SecureDesktopOrLocked,
    MissingFocus,
    FocusChanged,
    ProfileChanged,
    CompositionActive,
}

/// TSF state read inside an edit session.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LiveContext {
    pub focus: FocusToken,
    pub composition_active: bool,
    pub profile: ProfileIdentity,
    pub ime: ImeState,
}

/// One non-mutating observation. `context` is `None` when the Win32 guard failed
/// closed before any TSF focus/compartment read, or when there is no focused context.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Observation {
    pub guard: LiveGuard,
    pub context: Option<LiveContext>,
}

/// Guard-only probe returned by `HostIme::check_guard`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct GuardSnapshot {
    pub guard: LiveGuard,
    pub focus: Option<FocusToken>,
    pub profile: Option<ProfileIdentity>,
}

/// Reasons a profile candidate is skipped (never forced).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SkipReason {
    NoActiveProfile,
    ForeignProfile,
    UnsupportedProfileType,
    ProfileNotEnabled,
    ProfileNotInstalled,
    AmbiguousProfile,
    CompatibilityMode,
    CompositionActive,
}

/// Reasons an apply refuses to write or reports failure after a write attempt.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum RefusalReason {
    Guard(GuardReject),
    ProfileChanged,
    ReadbackMismatch { expected: ImeState, actual: ImeState },
}

/// Operation stage for diagnostics; no operation is ever run on the UI thread as a
/// blocking wait.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Operation {
    EnsureReady,
    DiscoverProfiles,
    ObserveBefore,
    CheckGuardBefore,
    Write,
    CheckGuardAfter,
    ObserveReadback,
}

/// `TF_S_ASYNC` status returned in `ITfContext::RequestEditSession`'s `[out]` HRESULT.
pub const TF_S_ASYNC_HRESULT: i32 = 0x0004_0300;

/// Classification of the two-level `ITfContext::RequestEditSession` result.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum EditSessionRequest {
    /// Outer COM call succeeded and `[out] phrSession` was a success status
    /// (`S_OK`, `TF_S_ASYNC`, or another non-negative status).
    Accepted,
    /// Outer COM call succeeded but `[out] phrSession` carried a failure HRESULT.
    Rejected(i32),
    /// Outer COM call itself failed.
    CallFailed,
}

/// Classifies the outer result and `[out] phrSession` of
/// `ITfContext::RequestEditSession`; `outer_ok` is whether the COM call returned
/// `S_OK`, and `phr_session` is the `[out] HRESULT` value when it did.
pub fn classify_edit_session_request(outer_ok: bool, phr_session: i32) -> EditSessionRequest {
    if !outer_ok {
        EditSessionRequest::CallFailed
    } else if phr_session >= 0 {
        EditSessionRequest::Accepted
    } else {
        EditSessionRequest::Rejected(phr_session)
    }
}

/// Backend error categories. Failures are fail-closed; only timeout/busy during a
/// read are retried (bounded backoff), never a write.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum HostImeErrorKind {
    Timeout,
    Busy,
    Cancelled,
    StaleEpoch,
    StaleToken,
    GuardRejected(GuardReject),
    ComFailure,
    DispatchFailure,
    Unsupported,
    UnexpectedVariant,
    InvalidState,
    CalledOnMainThread,
    EditSessionRejected(i32),
    PartialWrite,
}

/// Error returned by a [`HostIme`] backend. The adapter adds the stage to the outcome.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct HostImeError {
    pub kind: HostImeErrorKind,
}

impl HostImeError {
    pub fn new(kind: HostImeErrorKind) -> Self {
        Self { kind }
    }

    pub fn is_retryable(&self) -> bool {
        matches!(self.kind, HostImeErrorKind::Timeout | HostImeErrorKind::Busy)
    }
}

impl fmt::Display for HostImeError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{:?}", self.kind)
    }
}

impl std::error::Error for HostImeError {}

/// Result of a backend write attempt. `Err` from `HostIme::write_state` means no
/// compartment write was attempted/succeeded; once a write has been attempted, the
/// backend reports `OutcomeUnknown` instead of pretending nothing changed.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum WriteOutcome {
    /// Both compartment writes completed and the backend revalidated its guard.
    Applied,
    /// A write may have been partially or fully applied and cannot be confirmed.
    OutcomeUnknown { reason: HostImeErrorKind },
}

/// Receipt returned by `HostIme::write_state`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WriteReceipt {
    pub outcome: WriteOutcome,
}

impl WriteReceipt {
    pub fn applied() -> Self {
        Self { outcome: WriteOutcome::Applied }
    }

    pub fn outcome_unknown(reason: HostImeErrorKind) -> Self {
        Self { outcome: WriteOutcome::OutcomeUnknown { reason } }
    }
}

/// Why a request stopped before finishing.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum StopReason {
    Cancelled,
    StaleEpoch,
    StaleToken,
}

/// Result of one bounded apply attempt.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ApplyOutcome {
    Applied {
        before: ImeState,
        after: ImeState,
    },
    AlreadyAtTarget {
        state: ImeState,
    },
    Skipped(SkipReason),
    Refused(RefusalReason),
    Cancelled,
    StaleEpoch,
    StaleToken,
    TimedOut {
        stage: Operation,
    },
    /// A write was attempted (or queued) and may have been partially or fully
    /// applied, but the outcome could not be confirmed. Never restored automatically.
    WriteOutcomeUnknown {
        before: ImeState,
        attempted: WriteState,
        reason: HostImeErrorKind,
    },
    Failed {
        stage: Operation,
        kind: HostImeErrorKind,
    },
}

impl ApplyOutcome {
    pub fn is_success(&self) -> bool {
        matches!(self, ApplyOutcome::Applied { .. } | ApplyOutcome::AlreadyAtTarget { .. })
    }
}

/// A posted job must run on the UI/STA thread that owns the WebView2 windows.
/// Callers must invoke the backend from a worker/blocking thread, never the UI
/// thread; a dispatcher may execute `run` inline when already on the UI thread.
pub trait MainThread: Send + Sync + 'static {
    /// Runs `job` on the UI thread and returns without waiting for it from a worker
    /// thread. Implementations may execute inline when called on the UI thread.
    fn run(&self, job: Box<dyn FnOnce() + Send + 'static>) -> Result<(), DispatchError>;
}

/// Error queuing a job on the UI thread.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DispatchError(pub String);

impl fmt::Display for DispatchError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for DispatchError {}

/// Per-request cancellation/epoch token shared with backends and edit sessions.
/// All fields are cheap clones around atomics so a UI-thread edit session can
/// recheck liveness without touching the adapter.
#[derive(Clone)]
pub struct RequestContext {
    epoch: Arc<AtomicU64>,
    request: Arc<AtomicU64>,
    cancelled: Arc<AtomicBool>,
    expected_epoch: u64,
    expected_request: u64,
    timeout: Duration,
}

impl RequestContext {
    pub fn timeout(&self) -> Duration {
        self.timeout
    }

    pub fn is_live(&self) -> bool {
        self.epoch.load(Ordering::SeqCst) == self.expected_epoch
            && self.request.load(Ordering::SeqCst) == self.expected_request
            && !self.cancelled.load(Ordering::SeqCst)
    }

    pub fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::SeqCst)
    }

    pub(crate) fn stop_reason(&self) -> Option<StopReason> {
        if self.cancelled.load(Ordering::SeqCst) {
            Some(StopReason::Cancelled)
        } else if self.epoch.load(Ordering::SeqCst) != self.expected_epoch {
            Some(StopReason::StaleEpoch)
        } else if self.request.load(Ordering::SeqCst) != self.expected_request {
            Some(StopReason::StaleToken)
        } else {
            None
        }
    }

    #[cfg(test)]
    pub(crate) fn force_cancel(&self) {
        self.cancelled.store(true, Ordering::SeqCst);
    }

    #[cfg(test)]
    pub(crate) fn force_stale_epoch(&self) {
        self.epoch.fetch_add(1, Ordering::SeqCst);
    }

    #[cfg(test)]
    pub(crate) fn force_stale_token(&self) {
        self.request.fetch_add(1, Ordering::SeqCst);
    }
}

/// Cloneable handle that invalidates the current epoch (for example on window focus
/// loss or WebView navigation). An in-flight or late edit session becomes stale.
#[derive(Clone)]
pub struct EpochHandle {
    epoch: Arc<AtomicU64>,
}

impl EpochHandle {
    pub fn current(&self) -> u64 {
        self.epoch.load(Ordering::SeqCst)
    }

    pub fn invalidate(&self) -> u64 {
        self.epoch.fetch_add(1, Ordering::SeqCst) + 1
    }
}

/// Cloneable handle that cancels the adapter's current request.
#[derive(Clone)]
pub struct CancelHandle {
    cancelled: Arc<AtomicBool>,
}

impl CancelHandle {
    pub fn cancel(&self) {
        self.cancelled.store(true, Ordering::SeqCst);
    }

    pub fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::SeqCst)
    }
}

/// The injected OS backend. Every method may be called off the UI thread; the
/// Windows implementation marshals each COM/TSF interaction to the UI/STA thread via
/// [`MainThread`] and honours `context.timeout()`, cancellation, epoch and token.
pub trait HostIme {
    fn ensure_ready(&mut self, target: TargetWindow, context: &RequestContext) -> Result<RuntimeInfo, HostImeError>;
    fn discover_profiles(
        &mut self,
        target: TargetWindow,
        context: &RequestContext,
    ) -> Result<ProfileInventory, HostImeError>;
    fn observe(&mut self, target: TargetWindow, context: &RequestContext) -> Result<Observation, HostImeError>;
    fn check_guard(&mut self, target: TargetWindow, context: &RequestContext) -> Result<GuardSnapshot, HostImeError>;
    /// Writes through one async edit session. The implementation must check the
    /// request liveness and `expected` guard inside the edit session before writing,
    /// must not block the UI thread, and must never restore a previous state.
    /// `Err` means no compartment write was attempted/succeeded; once a write has been
    /// attempted, return `Ok(WriteReceipt { outcome: OutcomeUnknown { .. } })` when its
    /// outcome is not confirmed (cancel/stale/timeout race, partial write, etc.).
    fn write_state(
        &mut self,
        target: TargetWindow,
        context: &RequestContext,
        expected: &ContextGuard,
        write: &WriteState,
    ) -> Result<WriteReceipt, HostImeError>;
}

/// Bounded backoff sleeper. Returns `false` when the request stopped being live while
/// waiting, so the caller can abort before the next attempt or write.
pub trait Sleeper: Send {
    fn sleep(&mut self, duration: Duration, context: &RequestContext) -> bool;
}

/// Default sleeper: sleeps in short slices checking request liveness. It is only used
/// on the calling thread, never on the UI thread.
pub struct ThreadSleeper;

impl Sleeper for ThreadSleeper {
    fn sleep(&mut self, duration: Duration, context: &RequestContext) -> bool {
        let deadline = Instant::now() + duration;
        while Instant::now() < deadline {
            if !context.is_live() {
                return false;
            }
            let remaining = deadline.saturating_duration_since(Instant::now());
            std::thread::sleep(remaining.min(Duration::from_millis(5)));
        }
        context.is_live()
    }
}

/// Bounded read retry/backoff policy. Writes are never retried.
#[derive(Clone, Debug)]
pub struct AdapterPolicy {
    pub job_timeout: Duration,
    pub read_backoff: Vec<Duration>,
}

impl Default for AdapterPolicy {
    fn default() -> Self {
        Self {
            job_timeout: Duration::from_millis(150),
            read_backoff: vec![Duration::from_millis(10), Duration::from_millis(30)],
        }
    }
}

/// Pure policy state machine over an injected [`HostIme`] backend.
pub struct HostImeAdapter<H: HostIme> {
    backend: H,
    epoch: Arc<AtomicU64>,
    request: Arc<AtomicU64>,
    cancelled: Arc<AtomicBool>,
    sleeper: Box<dyn Sleeper>,
    policy: AdapterPolicy,
}

impl<H: HostIme> HostImeAdapter<H> {
    pub fn new(backend: H) -> Self {
        Self::with_parts(backend, AdapterPolicy::default(), Box::new(ThreadSleeper))
    }

    pub fn with_parts(backend: H, policy: AdapterPolicy, sleeper: Box<dyn Sleeper>) -> Self {
        Self {
            backend,
            epoch: Arc::new(AtomicU64::new(0)),
            request: Arc::new(AtomicU64::new(0)),
            cancelled: Arc::new(AtomicBool::new(false)),
            sleeper,
            policy,
        }
    }

    pub fn descriptor(&self) -> HostImeDescriptor {
        HOST_IME_DESCRIPTOR
    }

    pub fn epoch(&self) -> u64 {
        self.epoch.load(Ordering::SeqCst)
    }

    pub fn invalidate_epoch(&self) -> u64 {
        self.epoch.fetch_add(1, Ordering::SeqCst) + 1
    }

    pub fn cancel(&self) {
        self.cancelled.store(true, Ordering::SeqCst);
    }

    pub fn epoch_handle(&self) -> EpochHandle {
        EpochHandle { epoch: self.epoch.clone() }
    }

    pub fn cancel_handle(&self) -> CancelHandle {
        CancelHandle { cancelled: self.cancelled.clone() }
    }

    pub fn backend(&self) -> &H {
        &self.backend
    }

    pub fn backend_mut(&mut self) -> &mut H {
        &mut self.backend
    }

    fn begin_request(&mut self) -> RequestContext {
        self.cancelled.store(false, Ordering::SeqCst);
        let request_id = self.request.fetch_add(1, Ordering::SeqCst) + 1;
        RequestContext {
            epoch: self.epoch.clone(),
            request: self.request.clone(),
            cancelled: self.cancelled.clone(),
            expected_epoch: self.epoch.load(Ordering::SeqCst),
            expected_request: request_id,
            timeout: self.policy.job_timeout,
        }
    }

    /// Reads one observation without applying anything.
    pub fn observe(&mut self, target: TargetWindow) -> Result<Observation, HostImeError> {
        let context = self.begin_request();
        let _ = self.backend.ensure_ready(target, &context)?;
        match self.read_with_backoff(&context, |backend, ctx| backend.observe(target, ctx)) {
            Ok(observation) => Ok(observation),
            Err(ReadFailure::Error(error)) => Err(error),
            Err(ReadFailure::TimedOut) => Err(HostImeError::new(HostImeErrorKind::Timeout)),
            Err(ReadFailure::Stopped(reason)) => Err(HostImeError::new(stop_kind(reason))),
        }
    }

    /// Applies `target` or returns a fail-closed outcome. This is the only entry point
    /// that may write, and it never performs a restore write.
    pub fn apply(&mut self, target: TargetWindow, intent: ImeTarget) -> ApplyOutcome {
        let context = self.begin_request();
        if let Some(outcome) = stopped(&context) {
            return outcome;
        }

        // 1. Lazy COM STA + thread manager activation/event sink, on the UI thread.
        let runtime = match self.backend.ensure_ready(target, &context) {
            Ok(runtime) => runtime,
            Err(error) => return self.error_outcome(Operation::EnsureReady, error, &context),
        };
        if let Some(outcome) = stopped(&context) {
            return outcome;
        }

        // 2. Runtime profile discovery; no profile CLSID/GUID is guessed.
        let inventory = match self.read_with_backoff(&context, |backend, ctx| backend.discover_profiles(target, ctx)) {
            Ok(inventory) => inventory,
            Err(ReadFailure::Stopped(reason)) => return stop_outcome(reason),
            Err(ReadFailure::TimedOut) => return ApplyOutcome::TimedOut { stage: Operation::DiscoverProfiles },
            Err(ReadFailure::Error(error)) => {
                return self.error_outcome(Operation::DiscoverProfiles, error, &context);
            }
        };
        if let Some(outcome) = stopped(&context) {
            return outcome;
        }
        let selected = match select_profile(&inventory) {
            Ok(identity) => identity,
            Err(reason) => return ApplyOutcome::Skipped(reason),
        };

        // 3. Read-before-write: guard, composition, focus context and current IME state.
        let observation = match self.read_with_backoff(&context, |backend, ctx| backend.observe(target, ctx)) {
            Ok(observation) => observation,
            Err(ReadFailure::Stopped(reason)) => return stop_outcome(reason),
            Err(ReadFailure::TimedOut) => return ApplyOutcome::TimedOut { stage: Operation::ObserveBefore },
            Err(ReadFailure::Error(error)) => return self.error_outcome(Operation::ObserveBefore, error, &context),
        };
        let before = match validate_observation(target, runtime.pid, runtime.ui_tid, &observation, selected, true) {
            Ok(before) => before,
            Err(ObservationReject::Guard(reason)) => return ApplyOutcome::Refused(RefusalReason::Guard(reason)),
            Err(ObservationReject::ProfileChanged) => return ApplyOutcome::Refused(RefusalReason::ProfileChanged),
            Err(ObservationReject::CompositionActive) => return ApplyOutcome::Skipped(SkipReason::CompositionActive),
        };
        if before.ime.is_target(intent) {
            return ApplyOutcome::AlreadyAtTarget { state: before.ime };
        }
        if let Some(outcome) = stopped(&context) {
            return outcome;
        }

        let expected = ContextGuard {
            target,
            expected_pid: runtime.pid,
            expected_tid: runtime.ui_tid,
            guard: observation.guard.clone(),
            focus: before.focus,
            profile: selected,
        };
        let write = intent.write_state(before.ime);

        // 4. Recheck the live guard immediately before the write.
        let snapshot = match self.backend.check_guard(target, &context) {
            Ok(snapshot) => snapshot,
            Err(error) => return self.error_outcome(Operation::CheckGuardBefore, error, &context),
        };
        if let Some(outcome) = stopped(&context) {
            return outcome;
        }
        if let Err(reason) = validate_guard_snapshot(&expected, &snapshot) {
            return ApplyOutcome::Refused(RefusalReason::Guard(reason));
        }

        // 5. Single bounded asynchronous write edit session. Never retried. A pre-write
        // cancellation/staleness returns before the write; once the write is attempted,
        // a cancel/stale/timeout race is reported as an explicit unknown outcome.
        if let Some(outcome) = stopped(&context) {
            return outcome;
        }
        let receipt = match self.backend.write_state(target, &context, &expected, &write) {
            Ok(receipt) => receipt,
            Err(error) => {
                return match error.kind {
                    HostImeErrorKind::Cancelled => ApplyOutcome::Cancelled,
                    HostImeErrorKind::StaleEpoch => ApplyOutcome::StaleEpoch,
                    HostImeErrorKind::StaleToken => ApplyOutcome::StaleToken,
                    HostImeErrorKind::Timeout => ApplyOutcome::TimedOut { stage: Operation::Write },
                    HostImeErrorKind::GuardRejected(GuardReject::CompositionActive) => {
                        ApplyOutcome::Skipped(SkipReason::CompositionActive)
                    }
                    HostImeErrorKind::GuardRejected(reason) => ApplyOutcome::Refused(RefusalReason::Guard(reason)),
                    other => ApplyOutcome::Failed { stage: Operation::Write, kind: other },
                };
            }
        };
        match receipt.outcome {
            WriteOutcome::Applied => {}
            WriteOutcome::OutcomeUnknown { reason } => {
                return ApplyOutcome::WriteOutcomeUnknown { before: before.ime, attempted: write, reason };
            }
        }

        // 6. Recheck the live guard after the write; no restore on any failure. Once the
        // write succeeded, a post-write cancel/stale/timeout is unknown, not "not written".
        if let Some(reason) = context.stop_reason() {
            return ApplyOutcome::WriteOutcomeUnknown {
                before: before.ime,
                attempted: write,
                reason: stop_kind(reason),
            };
        }
        let snapshot = match self.backend.check_guard(target, &context) {
            Ok(snapshot) => snapshot,
            Err(error) => return post_write_error_outcome(error, before.ime, write, Operation::CheckGuardAfter),
        };
        if let Some(reason) = context.stop_reason() {
            return ApplyOutcome::WriteOutcomeUnknown {
                before: before.ime,
                attempted: write,
                reason: stop_kind(reason),
            };
        }
        if let Err(reason) = validate_guard_snapshot(&expected, &snapshot) {
            return ApplyOutcome::Refused(RefusalReason::Guard(reason));
        }

        // 7. Observe the state back; a mismatch is reported, never "repaired".
        let observation = match self.read_with_backoff(&context, |backend, ctx| backend.observe(target, ctx)) {
            Ok(observation) => observation,
            Err(ReadFailure::Stopped(reason)) => {
                return ApplyOutcome::WriteOutcomeUnknown {
                    before: before.ime,
                    attempted: write,
                    reason: stop_kind(reason),
                };
            }
            Err(ReadFailure::TimedOut) => {
                return ApplyOutcome::WriteOutcomeUnknown {
                    before: before.ime,
                    attempted: write,
                    reason: HostImeErrorKind::Timeout,
                };
            }
            Err(ReadFailure::Error(error)) => {
                return post_write_error_outcome(error, before.ime, write, Operation::ObserveReadback);
            }
        };
        let after = match validate_observation(target, runtime.pid, runtime.ui_tid, &observation, selected, false) {
            Ok(after) => after,
            Err(ObservationReject::Guard(reason)) => return ApplyOutcome::Refused(RefusalReason::Guard(reason)),
            Err(ObservationReject::ProfileChanged) => return ApplyOutcome::Refused(RefusalReason::ProfileChanged),
            Err(ObservationReject::CompositionActive) => {
                return ApplyOutcome::Refused(RefusalReason::Guard(GuardReject::CompositionActive));
            }
        };
        let expected_state = before.ime.after(write);
        if after.ime != expected_state {
            return ApplyOutcome::Refused(RefusalReason::ReadbackMismatch {
                expected: expected_state,
                actual: after.ime,
            });
        }
        ApplyOutcome::Applied { before: before.ime, after: after.ime }
    }

    fn error_outcome(&self, stage: Operation, error: HostImeError, context: &RequestContext) -> ApplyOutcome {
        if error.kind == HostImeErrorKind::Cancelled {
            return ApplyOutcome::Cancelled;
        }
        if error.kind == HostImeErrorKind::StaleEpoch {
            return ApplyOutcome::StaleEpoch;
        }
        if error.kind == HostImeErrorKind::StaleToken {
            return ApplyOutcome::StaleToken;
        }
        if let Some(outcome) = stopped(context) {
            return outcome;
        }
        if error.kind == HostImeErrorKind::Timeout {
            return ApplyOutcome::TimedOut { stage };
        }
        if let HostImeErrorKind::GuardRejected(GuardReject::CompositionActive) = error.kind {
            return ApplyOutcome::Skipped(SkipReason::CompositionActive);
        }
        if let HostImeErrorKind::GuardRejected(reason) = error.kind {
            return ApplyOutcome::Refused(RefusalReason::Guard(reason));
        }
        ApplyOutcome::Failed { stage, kind: error.kind }
    }

    fn read_with_backoff<T, F>(&mut self, context: &RequestContext, mut call: F) -> Result<T, ReadFailure>
    where
        F: FnMut(&mut H, &RequestContext) -> Result<T, HostImeError>,
    {
        let delays = self.policy.read_backoff.clone();
        let mut next_delay = 0usize;
        loop {
            if let Some(reason) = context.stop_reason() {
                return Err(ReadFailure::Stopped(reason));
            }
            match call(&mut self.backend, context) {
                Ok(value) => return Ok(value),
                Err(error) if error.is_retryable() && next_delay < delays.len() => {
                    let delay = delays[next_delay];
                    next_delay += 1;
                    if let Some(reason) = context.stop_reason() {
                        return Err(ReadFailure::Stopped(reason));
                    }
                    if !self.sleeper.sleep(delay, context) {
                        return match context.stop_reason() {
                            Some(reason) => Err(ReadFailure::Stopped(reason)),
                            None => Err(ReadFailure::TimedOut),
                        };
                    }
                    if let Some(reason) = context.stop_reason() {
                        return Err(ReadFailure::Stopped(reason));
                    }
                }
                Err(error) => return Err(ReadFailure::Error(error)),
            }
        }
    }
}

enum ReadFailure {
    Stopped(StopReason),
    TimedOut,
    Error(HostImeError),
}

fn stop_kind(reason: StopReason) -> HostImeErrorKind {
    match reason {
        StopReason::Cancelled => HostImeErrorKind::Cancelled,
        StopReason::StaleEpoch => HostImeErrorKind::StaleEpoch,
        StopReason::StaleToken => HostImeErrorKind::StaleToken,
    }
}

fn stop_outcome(reason: StopReason) -> ApplyOutcome {
    match reason {
        StopReason::Cancelled => ApplyOutcome::Cancelled,
        StopReason::StaleEpoch => ApplyOutcome::StaleEpoch,
        StopReason::StaleToken => ApplyOutcome::StaleToken,
    }
}

fn stopped(context: &RequestContext) -> Option<ApplyOutcome> {
    context.stop_reason().map(stop_outcome)
}

fn post_write_error_outcome(
    error: HostImeError,
    before: ImeState,
    attempted: WriteState,
    stage: Operation,
) -> ApplyOutcome {
    match error.kind {
        kind @ (HostImeErrorKind::Cancelled
        | HostImeErrorKind::StaleEpoch
        | HostImeErrorKind::StaleToken
        | HostImeErrorKind::Timeout) => ApplyOutcome::WriteOutcomeUnknown { before, attempted, reason: kind },
        HostImeErrorKind::GuardRejected(reason) => ApplyOutcome::Refused(RefusalReason::Guard(reason)),
        other => ApplyOutcome::Failed { stage, kind: other },
    }
}

/// Runtime profile selection policy. Pure and testable; never switches profiles.
pub fn select_profile(inventory: &ProfileInventory) -> Result<ProfileIdentity, SkipReason> {
    let active = inventory.active.as_ref().filter(|profile| !profile.is_absent()).ok_or(SkipReason::NoActiveProfile)?;
    if active.compatibility != CompatibilityState::NotDetected || active.flags & PROFILE_FLAG_SUBSTITUTED != 0 {
        return Err(SkipReason::CompatibilityMode);
    }
    if active.profile_type != PROFILE_TYPE_INPUT_PROCESSOR {
        return Err(SkipReason::UnsupportedProfileType);
    }
    if active.lang_id != LANG_ZH_CN || active.category != TIP_KEYBOARD_CATEGORY {
        return Err(SkipReason::ForeignProfile);
    }
    if active.flags & PROFILE_FLAG_ENABLED == 0 {
        return Err(SkipReason::ProfileNotEnabled);
    }

    let active_identity = active.identity();
    let mut candidates: Vec<ProfileIdentity> = Vec::new();
    for profile in &inventory.installed {
        if profile.profile_type != PROFILE_TYPE_INPUT_PROCESSOR
            || profile.lang_id != LANG_ZH_CN
            || profile.category != TIP_KEYBOARD_CATEGORY
        {
            continue;
        }
        if profile.compatibility != CompatibilityState::NotDetected
            || profile.flags & PROFILE_FLAG_SUBSTITUTED != 0
            || profile.flags & PROFILE_FLAG_ENABLED == 0
        {
            continue;
        }
        let identity = profile.identity();
        if !candidates.contains(&identity) {
            candidates.push(identity);
        }
    }
    match candidates.len() {
        0 => Err(SkipReason::ProfileNotInstalled),
        1 if candidates[0] == active_identity => Ok(active_identity),
        1 => Err(SkipReason::ForeignProfile),
        _ => Err(SkipReason::AmbiguousProfile),
    }
}

enum ObservationReject {
    Guard(GuardReject),
    ProfileChanged,
    CompositionActive,
}

struct ValidatedObservation {
    focus: FocusToken,
    ime: ImeState,
}

fn validate_initial_guard(
    target: TargetWindow,
    expected_pid: u32,
    expected_tid: u32,
    guard: &LiveGuard,
) -> Result<(), GuardReject> {
    if target.hwnd == 0 || !guard.target_alive {
        return Err(GuardReject::MissingWindow);
    }
    if guard.secure_desktop_or_locked {
        return Err(GuardReject::SecureDesktopOrLocked);
    }
    if guard.foreground_hwnd != target.hwnd {
        return Err(GuardReject::Background);
    }
    if guard.foreground_pid != expected_pid {
        return Err(GuardReject::DifferentProcess);
    }
    if guard.foreground_tid != expected_tid {
        return Err(GuardReject::DifferentThread);
    }
    Ok(())
}

/// Rechecks a fresh guard/focus/profile snapshot against the guard captured before a
/// write. Shared with the Windows backend so its edit session applies the same rules.
#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) fn validate_expected_guard(
    expected: &ContextGuard,
    current_guard: &LiveGuard,
    focus: Option<FocusToken>,
    profile: Option<ProfileIdentity>,
) -> Result<(), GuardReject> {
    validate_initial_guard(expected.target, expected.expected_pid, expected.expected_tid, current_guard)?;
    if current_guard != &expected.guard {
        return Err(GuardReject::Background);
    }
    let focus = focus.ok_or(GuardReject::MissingFocus)?;
    if focus != expected.focus {
        return Err(GuardReject::FocusChanged);
    }
    if profile != Some(expected.profile) {
        return Err(GuardReject::ProfileChanged);
    }
    Ok(())
}

fn validate_observation(
    target: TargetWindow,
    pid: u32,
    tid: u32,
    observation: &Observation,
    selected: ProfileIdentity,
    require_no_composition: bool,
) -> Result<ValidatedObservation, ObservationReject> {
    validate_initial_guard(target, pid, tid, &observation.guard).map_err(ObservationReject::Guard)?;
    let context = observation.context.as_ref().ok_or(ObservationReject::Guard(GuardReject::MissingFocus))?;
    if context.focus.doc_mgr == 0 || context.focus.context == 0 {
        return Err(ObservationReject::Guard(GuardReject::MissingFocus));
    }
    if context.profile != selected {
        return Err(ObservationReject::ProfileChanged);
    }
    if require_no_composition && context.composition_active {
        return Err(ObservationReject::CompositionActive);
    }
    Ok(ValidatedObservation { focus: context.focus, ime: context.ime })
}

fn validate_guard_snapshot(expected: &ContextGuard, snapshot: &GuardSnapshot) -> Result<(), GuardReject> {
    validate_initial_guard(expected.target, expected.expected_pid, expected.expected_tid, &snapshot.guard)?;
    if snapshot.guard != expected.guard {
        return Err(GuardReject::Background);
    }
    let focus = snapshot.focus.ok_or(GuardReject::MissingFocus)?;
    if focus != expected.focus {
        return Err(GuardReject::FocusChanged);
    }
    if snapshot.profile != Some(expected.profile) {
        return Err(GuardReject::ProfileChanged);
    }
    Ok(())
}

/// What this slice does and does not claim. Kept as data so tests and future callers
/// can assert the descriptor stays truthful.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum HostImeTransport {
    InProcessComSta,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PluginApiExposure {
    NotExposedInThisSlice,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum VerificationLevel {
    CodeAndCiOnlyNoWindowsDeviceProbe,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ContextOwnershipEvidence {
    UnprovenWebView2TsfContextOwnership,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CompatibilityModePolicy {
    FailClosed,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct HostImeCapabilities {
    pub observe_state: bool,
    pub set_open_and_conversion: bool,
    pub runtime_profile_discovery: bool,
    pub profile_switching: bool,
    pub restore_on_exit_idle_disable: bool,
    pub composition_guard: bool,
    pub live_context_guard: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct HostImeDescriptor {
    pub id: &'static str,
    pub platform: &'static str,
    pub transport: HostImeTransport,
    pub plugin_api: PluginApiExposure,
    pub capabilities: HostImeCapabilities,
    pub verification: VerificationLevel,
    pub context_ownership: ContextOwnershipEvidence,
    pub compatibility_mode: CompatibilityModePolicy,
    pub windows_device_validated: bool,
}

/// The truthful descriptor of this internal spike slice.
pub const HOST_IME_DESCRIPTOR: HostImeDescriptor = HostImeDescriptor {
    id: "openidea-host-ime-windows-tsf-s2a",
    platform: "windows",
    transport: HostImeTransport::InProcessComSta,
    plugin_api: PluginApiExposure::NotExposedInThisSlice,
    capabilities: HostImeCapabilities {
        observe_state: true,
        set_open_and_conversion: true,
        runtime_profile_discovery: true,
        profile_switching: false,
        restore_on_exit_idle_disable: false,
        composition_guard: true,
        live_context_guard: true,
    },
    verification: VerificationLevel::CodeAndCiOnlyNoWindowsDeviceProbe,
    context_ownership: ContextOwnershipEvidence::UnprovenWebView2TsfContextOwnership,
    compatibility_mode: CompatibilityModePolicy::FailClosed,
    windows_device_validated: false,
};
