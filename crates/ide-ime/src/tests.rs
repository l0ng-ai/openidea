use super::*;
use std::collections::VecDeque;
use std::sync::{Arc, Mutex};
use std::time::Duration;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Call {
    EnsureReady,
    DiscoverProfiles,
    Observe,
    CheckGuard,
    Write(WriteState),
}

#[derive(Clone, Copy, Debug)]
enum ObserveAction {
    StaleEpoch,
    StaleToken,
    Cancel,
    ChangeProfile,
}

#[derive(Clone, Copy, Debug)]
enum GuardAction {
    Normal,
    StaleEpoch,
    StaleToken,
    Cancel,
    Background,
    Secure,
    MissingWindow,
    FocusChanged,
    ProfileChanged,
}

#[derive(Clone, Copy, Debug)]
enum WriteEffect {
    Apply,
    NoEffect,
}

#[derive(Clone, Copy, Debug)]
enum WritePostAction {
    Cancel,
    StaleEpoch,
    StaleToken,
    Timeout,
}

fn guid(byte: u8) -> GuidBytes {
    GuidBytes::from_bytes([byte; 16])
}

fn valid_profile() -> ProfileInfo {
    ProfileInfo {
        profile_type: PROFILE_TYPE_INPUT_PROCESSOR,
        lang_id: LANG_ZH_CN,
        clsid: guid(0x11),
        guid_profile: guid(0x22),
        category: TIP_KEYBOARD_CATEGORY,
        hkl: 0x0804_0804,
        hkl_substitute: 0,
        caps: 0,
        flags: PROFILE_FLAG_ACTIVE | PROFILE_FLAG_ENABLED,
        compatibility: CompatibilityState::NotDetected,
    }
}

fn valid_inventory() -> ProfileInventory {
    let active = valid_profile();
    ProfileInventory { installed: vec![active.clone()], active: Some(active) }
}

fn valid_runtime() -> RuntimeInfo {
    RuntimeInfo { pid: 1000, ui_tid: 42, client_id: 7, com_initialized: true, thread_mgr_activated: true }
}

fn valid_guard() -> LiveGuard {
    LiveGuard {
        target_alive: true,
        secure_desktop_or_locked: false,
        foreground_hwnd: 0x100,
        foreground_pid: 1000,
        foreground_tid: 42,
    }
}

fn valid_focus() -> FocusToken {
    FocusToken { doc_mgr: 0x200, context: 0x300, focus_seq: 1 }
}

fn valid_target() -> TargetWindow {
    TargetWindow { hwnd: 0x100 }
}

struct FakeHostIme {
    runtime: RuntimeInfo,
    guard: LiveGuard,
    focus: FocusToken,
    profile: Option<ProfileIdentity>,
    composition_active: bool,
    ime: ImeState,
    inventory: ProfileInventory,
    write_effect: WriteEffect,
    write_post_action: Option<WritePostAction>,
    write_unknown_reason: Option<HostImeErrorKind>,
    observe_action: Option<ObserveAction>,
    guard_actions: VecDeque<GuardAction>,
    ensure_ready_errors: VecDeque<HostImeErrorKind>,
    discover_errors: VecDeque<HostImeErrorKind>,
    observe_errors: VecDeque<HostImeErrorKind>,
    guard_errors: VecDeque<HostImeErrorKind>,
    write_errors: VecDeque<HostImeErrorKind>,
    log: Vec<Call>,
}

impl FakeHostIme {
    fn new() -> Self {
        let active = valid_profile();
        Self {
            runtime: valid_runtime(),
            guard: valid_guard(),
            focus: valid_focus(),
            profile: Some(active.identity()),
            composition_active: false,
            ime: ImeState { open: true, conversion_mode: CONVERSION_MODE_NATIVE },
            inventory: valid_inventory(),
            write_effect: WriteEffect::Apply,
            write_post_action: None,
            write_unknown_reason: None,
            observe_action: None,
            guard_actions: VecDeque::new(),
            ensure_ready_errors: VecDeque::new(),
            discover_errors: VecDeque::new(),
            observe_errors: VecDeque::new(),
            guard_errors: VecDeque::new(),
            write_errors: VecDeque::new(),
            log: Vec::new(),
        }
    }

    fn pop_error(queue: &mut VecDeque<HostImeErrorKind>) -> Result<(), HostImeError> {
        match queue.pop_front() {
            Some(kind) => Err(HostImeError::new(kind)),
            None => Ok(()),
        }
    }

    fn apply_guard_action(&mut self, action: GuardAction, context: &RequestContext) {
        match action {
            GuardAction::Normal => {}
            GuardAction::StaleEpoch => context.force_stale_epoch(),
            GuardAction::StaleToken => context.force_stale_token(),
            GuardAction::Cancel => context.force_cancel(),
            GuardAction::Background => self.guard.foreground_hwnd ^= 0x1,
            GuardAction::Secure => self.guard.secure_desktop_or_locked = true,
            GuardAction::MissingWindow => self.guard.target_alive = false,
            GuardAction::FocusChanged => self.focus.focus_seq += 1,
            GuardAction::ProfileChanged => {
                self.profile =
                    Some(ProfileIdentity { lang_id: LANG_ZH_CN, clsid: guid(0x44), guid_profile: guid(0x55) });
            }
        }
    }
}

impl HostIme for FakeHostIme {
    fn ensure_ready(&mut self, _target: TargetWindow, _context: &RequestContext) -> Result<RuntimeInfo, HostImeError> {
        self.log.push(Call::EnsureReady);
        Self::pop_error(&mut self.ensure_ready_errors)?;
        Ok(self.runtime)
    }

    fn discover_profiles(
        &mut self,
        _target: TargetWindow,
        _context: &RequestContext,
    ) -> Result<ProfileInventory, HostImeError> {
        self.log.push(Call::DiscoverProfiles);
        Self::pop_error(&mut self.discover_errors)?;
        Ok(self.inventory.clone())
    }

    fn observe(&mut self, target: TargetWindow, context: &RequestContext) -> Result<Observation, HostImeError> {
        self.log.push(Call::Observe);
        Self::pop_error(&mut self.observe_errors)?;
        match self.observe_action.take() {
            Some(ObserveAction::StaleEpoch) => context.force_stale_epoch(),
            Some(ObserveAction::StaleToken) => context.force_stale_token(),
            Some(ObserveAction::Cancel) => context.force_cancel(),
            Some(ObserveAction::ChangeProfile) => {
                self.profile =
                    Some(ProfileIdentity { lang_id: LANG_ZH_CN, clsid: guid(0x44), guid_profile: guid(0x55) });
            }
            None => {}
        }
        if validate_initial_guard(target, self.runtime.pid, self.runtime.ui_tid, &self.guard).is_err() {
            return Ok(Observation { guard: self.guard.clone(), context: None });
        }
        let focus = (self.focus.doc_mgr != 0 && self.focus.context != 0).then_some(self.focus);
        let context = match (focus, self.profile) {
            (Some(focus), Some(profile)) => {
                Some(LiveContext { focus, composition_active: self.composition_active, profile, ime: self.ime })
            }
            _ => None,
        };
        Ok(Observation { guard: self.guard.clone(), context })
    }

    fn check_guard(&mut self, _target: TargetWindow, context: &RequestContext) -> Result<GuardSnapshot, HostImeError> {
        self.log.push(Call::CheckGuard);
        Self::pop_error(&mut self.guard_errors)?;
        if let Some(action) = self.guard_actions.pop_front() {
            self.apply_guard_action(action, context);
        }
        Ok(GuardSnapshot { guard: self.guard.clone(), focus: Some(self.focus), profile: self.profile })
    }

    fn write_state(
        &mut self,
        _target: TargetWindow,
        context: &RequestContext,
        _expected: &ContextGuard,
        write: &WriteState,
    ) -> Result<WriteReceipt, HostImeError> {
        self.log.push(Call::Write(*write));
        Self::pop_error(&mut self.write_errors)?;
        match self.write_effect {
            WriteEffect::Apply => self.ime = self.ime.after(*write),
            WriteEffect::NoEffect => {}
        }
        if let Some(action) = self.write_post_action.take() {
            match action {
                WritePostAction::Cancel => context.force_cancel(),
                WritePostAction::StaleEpoch => context.force_stale_epoch(),
                WritePostAction::StaleToken => context.force_stale_token(),
                WritePostAction::Timeout => {
                    return Ok(WriteReceipt::outcome_unknown(HostImeErrorKind::Timeout));
                }
            }
        }
        if let Some(reason) = self.write_unknown_reason.take() {
            return Ok(WriteReceipt::outcome_unknown(reason));
        }
        // Real edit sessions can observe a late cancel/stale race after the write;
        // that must be reported as an unknown outcome, not a "not written" error.
        if !context.is_live() {
            let reason = match context.stop_reason() {
                Some(StopReason::Cancelled) => HostImeErrorKind::Cancelled,
                Some(StopReason::StaleEpoch) => HostImeErrorKind::StaleEpoch,
                Some(StopReason::StaleToken) => HostImeErrorKind::StaleToken,
                None => HostImeErrorKind::ComFailure,
            };
            return Ok(WriteReceipt::outcome_unknown(reason));
        }
        Ok(WriteReceipt::applied())
    }
}

type SleepAction = Box<dyn FnMut(&RequestContext) + Send>;

struct RecordingSleeper {
    delays: Arc<Mutex<Vec<Duration>>>,
    on_sleep: Option<SleepAction>,
}

impl RecordingSleeper {
    fn new(delays: Arc<Mutex<Vec<Duration>>>) -> Self {
        Self { delays, on_sleep: None }
    }

    fn with_action(delays: Arc<Mutex<Vec<Duration>>>, action: impl FnMut(&RequestContext) + Send + 'static) -> Self {
        Self { delays, on_sleep: Some(Box::new(action)) }
    }
}

impl Sleeper for RecordingSleeper {
    fn sleep(&mut self, duration: Duration, context: &RequestContext) -> bool {
        self.delays.lock().unwrap().push(duration);
        if let Some(action) = self.on_sleep.as_mut() {
            action(context);
        }
        context.is_live()
    }
}

fn adapter_with(fake: FakeHostIme) -> HostImeAdapter<FakeHostIme> {
    HostImeAdapter::with_parts(
        fake,
        AdapterPolicy {
            job_timeout: Duration::from_millis(20),
            read_backoff: vec![Duration::from_millis(10), Duration::from_millis(30)],
        },
        Box::new(RecordingSleeper::new(Arc::new(Mutex::new(Vec::new())))),
    )
}

#[test]
fn descriptor_is_truthful_about_capabilities_and_limits() {
    let adapter = adapter_with(FakeHostIme::new());
    let descriptor = adapter.descriptor();
    assert_eq!(descriptor, HOST_IME_DESCRIPTOR);
    assert_eq!(descriptor.transport, HostImeTransport::InProcessComSta);
    assert_eq!(descriptor.plugin_api, PluginApiExposure::NotExposedInThisSlice);
    assert_eq!(
        descriptor.capabilities,
        HostImeCapabilities {
            observe_state: true,
            set_open_and_conversion: true,
            runtime_profile_discovery: true,
            profile_switching: false,
            restore_on_exit_idle_disable: false,
            composition_guard: true,
            live_context_guard: true,
        }
    );
    assert_eq!(descriptor.verification, VerificationLevel::CodeAndCiOnlyNoWindowsDeviceProbe);
    assert_eq!(descriptor.context_ownership, ContextOwnershipEvidence::UnprovenWebView2TsfContextOwnership);
    assert_eq!(descriptor.compatibility_mode, CompatibilityModePolicy::FailClosed);
    assert!(!descriptor.windows_device_validated);
}

#[test]
fn observation_reads_state_and_apply_reads_back_after_write() {
    let mut adapter = adapter_with(FakeHostIme::new());
    let observation = adapter.observe(valid_target()).unwrap();
    assert_eq!(observation.guard, valid_guard());
    let context = observation.context.unwrap();
    assert_eq!(context.ime, ImeState { open: true, conversion_mode: CONVERSION_MODE_NATIVE });
    assert_eq!(context.profile, valid_profile().identity());

    adapter.backend_mut().log.clear();
    let outcome = adapter.apply(valid_target(), ImeTarget::English);
    assert_eq!(
        outcome,
        ApplyOutcome::Applied {
            before: ImeState { open: true, conversion_mode: CONVERSION_MODE_NATIVE },
            after: ImeState { open: false, conversion_mode: 0 },
        }
    );
    let log = &adapter.backend().log;
    // Read-before-write, guard on both sides of the single write, then readback.
    assert_eq!(
        log,
        &vec![
            Call::EnsureReady,
            Call::DiscoverProfiles,
            Call::Observe,
            Call::CheckGuard,
            Call::Write(WriteState { open: false, conversion_mode: 0 }),
            Call::CheckGuard,
            Call::Observe,
        ]
    );
    assert_eq!(log.iter().filter(|call| matches!(call, Call::Write(_))).count(), 1);
}

#[test]
fn already_at_target_is_a_no_op_without_any_write() {
    let mut fake = FakeHostIme::new();
    fake.ime = ImeState { open: false, conversion_mode: 0 };
    let mut adapter = adapter_with(fake);
    let outcome = adapter.apply(valid_target(), ImeTarget::English);
    assert_eq!(outcome, ApplyOutcome::AlreadyAtTarget { state: ImeState { open: false, conversion_mode: 0 } });
    assert!(adapter.backend().log.iter().all(|call| !matches!(call, Call::Write(_))));

    let mut fake = FakeHostIme::new();
    fake.ime = ImeState { open: true, conversion_mode: CONVERSION_MODE_NATIVE };
    let mut adapter = adapter_with(fake);
    let outcome = adapter.apply(valid_target(), ImeTarget::Chinese);
    assert_eq!(
        outcome,
        ApplyOutcome::AlreadyAtTarget { state: ImeState { open: true, conversion_mode: CONVERSION_MODE_NATIVE } }
    );
    assert!(adapter.backend().log.iter().all(|call| !matches!(call, Call::Write(_))));
}

#[test]
fn foreign_profile_skips_without_reading_or_writing() {
    let mut fake = FakeHostIme::new();
    let mut foreign = valid_profile();
    foreign.lang_id = 0x0409;
    fake.inventory = ProfileInventory { installed: vec![foreign.clone()], active: Some(foreign.clone()) };
    fake.profile = Some(foreign.identity());
    let mut adapter = adapter_with(fake);
    let outcome = adapter.apply(valid_target(), ImeTarget::English);
    assert_eq!(outcome, ApplyOutcome::Skipped(SkipReason::ForeignProfile));
    assert_eq!(adapter.backend().log, vec![Call::EnsureReady, Call::DiscoverProfiles]);
}

#[test]
fn ambiguous_profiles_skip_without_reading_or_writing() {
    let mut fake = FakeHostIme::new();
    let active = valid_profile();
    let mut other = valid_profile();
    other.clsid = guid(0x66);
    other.guid_profile = guid(0x77);
    other.flags = PROFILE_FLAG_ENABLED; // enabled but not active; still a candidate
    fake.inventory = ProfileInventory { installed: vec![active.clone(), other], active: Some(active.clone()) };
    fake.profile = Some(active.identity());
    let mut adapter = adapter_with(fake);
    let outcome = adapter.apply(valid_target(), ImeTarget::English);
    assert_eq!(outcome, ApplyOutcome::Skipped(SkipReason::AmbiguousProfile));
    assert_eq!(adapter.backend().log, vec![Call::EnsureReady, Call::DiscoverProfiles]);
}

#[test]
fn compatibility_flagged_profile_fails_closed() {
    let mut fake = FakeHostIme::new();
    let mut active = valid_profile();
    active.compatibility = CompatibilityState::Detected;
    fake.inventory = ProfileInventory { installed: vec![active.clone()], active: Some(active.clone()) };
    fake.profile = Some(active.identity());
    let mut adapter = adapter_with(fake);
    let outcome = adapter.apply(valid_target(), ImeTarget::English);
    assert_eq!(outcome, ApplyOutcome::Skipped(SkipReason::CompatibilityMode));
    assert_eq!(adapter.backend().log, vec![Call::EnsureReady, Call::DiscoverProfiles]);

    // The substitution flag is also a compatibility difference, never driven.
    let mut fake = FakeHostIme::new();
    let mut active = valid_profile();
    active.flags |= PROFILE_FLAG_SUBSTITUTED;
    fake.inventory = ProfileInventory { installed: vec![active.clone()], active: Some(active.clone()) };
    fake.profile = Some(active.identity());
    let mut adapter = adapter_with(fake);
    assert_eq!(adapter.apply(valid_target(), ImeTarget::English), ApplyOutcome::Skipped(SkipReason::CompatibilityMode));
}

#[test]
fn background_secure_lock_and_missing_window_guards_fail_closed() {
    let cases = [
        (LiveGuard { foreground_hwnd: 0x999, ..valid_guard() }, GuardReject::Background),
        (LiveGuard { secure_desktop_or_locked: true, ..valid_guard() }, GuardReject::SecureDesktopOrLocked),
        (LiveGuard { foreground_pid: 5555, ..valid_guard() }, GuardReject::DifferentProcess),
        (LiveGuard { foreground_tid: 77, ..valid_guard() }, GuardReject::DifferentThread),
        (LiveGuard { target_alive: false, ..valid_guard() }, GuardReject::MissingWindow),
    ];
    for (guard, expected) in cases {
        let mut fake = FakeHostIme::new();
        fake.guard = guard;
        let mut adapter = adapter_with(fake);
        let outcome = adapter.apply(valid_target(), ImeTarget::English);
        assert_eq!(outcome, ApplyOutcome::Refused(RefusalReason::Guard(expected)), "{expected:?}");
        assert!(adapter.backend().log.iter().all(|call| !matches!(call, Call::Write(_))));
    }
    // A missing target window handle is rejected without any Write; earlier read-only
    // ensure_ready/discover_profiles/observe calls remain in the log.
    let mut adapter = adapter_with(FakeHostIme::new());
    assert_eq!(
        adapter.apply(TargetWindow { hwnd: 0 }, ImeTarget::English),
        ApplyOutcome::Refused(RefusalReason::Guard(GuardReject::MissingWindow))
    );
    assert!(adapter.backend().log.iter().all(|call| !matches!(call, Call::Write(_))));
}

#[test]
fn composition_active_skips_without_any_write() {
    let mut fake = FakeHostIme::new();
    fake.composition_active = true;
    let mut adapter = adapter_with(fake);
    let outcome = adapter.apply(valid_target(), ImeTarget::English);
    assert_eq!(outcome, ApplyOutcome::Skipped(SkipReason::CompositionActive));
    assert_eq!(adapter.backend().log, vec![Call::EnsureReady, Call::DiscoverProfiles, Call::Observe]);
}

#[test]
fn stale_epoch_and_stale_token_stop_before_write() {
    for (action, outcome) in [
        (ObserveAction::StaleEpoch, ApplyOutcome::StaleEpoch),
        (ObserveAction::StaleToken, ApplyOutcome::StaleToken),
        (ObserveAction::Cancel, ApplyOutcome::Cancelled),
    ] {
        let mut fake = FakeHostIme::new();
        fake.observe_action = Some(action);
        let mut adapter = adapter_with(fake);
        assert_eq!(adapter.apply(valid_target(), ImeTarget::English), outcome);
        assert!(adapter.backend().log.iter().all(|call| !matches!(call, Call::Write(_))));
    }

    // Epoch invalidation through the cloneable handle while a request is queued.
    for (action, outcome) in [
        (GuardAction::StaleEpoch, ApplyOutcome::StaleEpoch),
        (GuardAction::StaleToken, ApplyOutcome::StaleToken),
        (GuardAction::Cancel, ApplyOutcome::Cancelled),
    ] {
        let mut fake = FakeHostIme::new();
        fake.guard_actions.push_back(action);
        let mut adapter = adapter_with(fake);
        assert_eq!(adapter.apply(valid_target(), ImeTarget::English), outcome);
        assert!(adapter.backend().log.iter().all(|call| !matches!(call, Call::Write(_))));
    }

    let adapter = adapter_with(FakeHostIme::new());
    let epoch = adapter.epoch_handle();
    let before = adapter.epoch();
    assert_eq!(epoch.invalidate(), before + 1);
    assert_eq!(epoch.current(), before + 1);
}

#[test]
fn guard_change_before_or_after_write_refuses_without_restore() {
    // Context/focus/profile change before the write: no write is attempted.
    for (action, expected) in [
        (GuardAction::Background, RefusalReason::Guard(GuardReject::Background)),
        (GuardAction::Secure, RefusalReason::Guard(GuardReject::SecureDesktopOrLocked)),
        (GuardAction::MissingWindow, RefusalReason::Guard(GuardReject::MissingWindow)),
        (GuardAction::FocusChanged, RefusalReason::Guard(GuardReject::FocusChanged)),
        (GuardAction::ProfileChanged, RefusalReason::Guard(GuardReject::ProfileChanged)),
    ] {
        let mut fake = FakeHostIme::new();
        fake.guard_actions.push_back(action);
        let mut adapter = adapter_with(fake);
        assert_eq!(adapter.apply(valid_target(), ImeTarget::English), ApplyOutcome::Refused(expected));
        assert!(adapter.backend().log.iter().all(|call| !matches!(call, Call::Write(_))));
    }

    // Context change after the write: report refusal, never restore the old state.
    let mut fake = FakeHostIme::new();
    fake.guard_actions.push_back(GuardAction::Normal);
    fake.guard_actions.push_back(GuardAction::FocusChanged);
    let mut adapter = adapter_with(fake);
    let outcome = adapter.apply(valid_target(), ImeTarget::English);
    assert_eq!(outcome, ApplyOutcome::Refused(RefusalReason::Guard(GuardReject::FocusChanged)));
    let writes: Vec<_> = adapter.backend().log.iter().filter(|call| matches!(call, Call::Write(_))).collect();
    assert_eq!(writes.len(), 1);
}

#[test]
fn timeout_retries_read_with_bounded_backoff_and_then_cancels_before_retry() {
    // Timeout on the first observation, then a clean retry: one bounded backoff, one write.
    let mut fake = FakeHostIme::new();
    fake.observe_errors.push_back(HostImeErrorKind::Timeout);
    let delays = Arc::new(Mutex::new(Vec::new()));
    let mut adapter = HostImeAdapter::with_parts(
        fake,
        AdapterPolicy {
            job_timeout: Duration::from_millis(20),
            read_backoff: vec![Duration::from_millis(10), Duration::from_millis(30)],
        },
        Box::new(RecordingSleeper::new(delays.clone())),
    );
    assert!(matches!(adapter.apply(valid_target(), ImeTarget::English), ApplyOutcome::Applied { .. }));
    assert_eq!(delays.lock().unwrap().as_slice(), &[Duration::from_millis(10)]);
    let observe_calls = adapter.backend().log.iter().filter(|call| matches!(call, Call::Observe)).count();
    assert_eq!(observe_calls, 3); // first observe timeout, retry, readback

    // Timeout, then cancellation during the backoff sleep: no retry and no write.
    let mut fake = FakeHostIme::new();
    fake.observe_errors.push_back(HostImeErrorKind::Timeout);
    let delays = Arc::new(Mutex::new(Vec::new()));
    let sleeper = RecordingSleeper::with_action(delays.clone(), |context| context.force_cancel());
    let mut adapter = HostImeAdapter::with_parts(
        fake,
        AdapterPolicy {
            job_timeout: Duration::from_millis(20),
            read_backoff: vec![Duration::from_millis(10), Duration::from_millis(30)],
        },
        Box::new(sleeper),
    );
    assert_eq!(adapter.apply(valid_target(), ImeTarget::English), ApplyOutcome::Cancelled);
    assert_eq!(delays.lock().unwrap().as_slice(), &[Duration::from_millis(10)]);
    assert_eq!(adapter.backend().log, vec![Call::EnsureReady, Call::DiscoverProfiles, Call::Observe]);
}

#[test]
fn write_failure_or_timeout_is_not_retried_and_never_restores() {
    for kind in [HostImeErrorKind::Timeout, HostImeErrorKind::ComFailure] {
        let mut fake = FakeHostIme::new();
        fake.write_errors.push_back(kind.clone());
        let mut adapter = adapter_with(fake);
        let outcome = adapter.apply(valid_target(), ImeTarget::English);
        match kind {
            HostImeErrorKind::Timeout => assert_eq!(outcome, ApplyOutcome::TimedOut { stage: Operation::Write }),
            other => assert_eq!(outcome, ApplyOutcome::Failed { stage: Operation::Write, kind: other }),
        }
        let writes: Vec<_> = adapter.backend().log.iter().filter(|call| matches!(call, Call::Write(_))).collect();
        assert_eq!(writes.len(), 1, "writes are never retried or restored");
    }
}

#[test]
fn readback_mismatch_is_reported_and_never_repaired_with_a_second_write() {
    let mut fake = FakeHostIme::new();
    fake.write_effect = WriteEffect::NoEffect;
    let mut adapter = adapter_with(fake);
    let outcome = adapter.apply(valid_target(), ImeTarget::English);
    assert_eq!(
        outcome,
        ApplyOutcome::Refused(RefusalReason::ReadbackMismatch {
            expected: ImeState { open: false, conversion_mode: 0 },
            actual: ImeState { open: true, conversion_mode: CONVERSION_MODE_NATIVE },
        })
    );
    let writes: Vec<_> = adapter.backend().log.iter().filter(|call| matches!(call, Call::Write(_))).collect();
    assert_eq!(writes.len(), 1, "no blind restore write after a failed readback");
}

#[test]
fn profile_changed_between_discovery_and_observation_fails_closed() {
    let mut fake = FakeHostIme::new();
    fake.observe_action = Some(ObserveAction::ChangeProfile);
    let mut adapter = adapter_with(fake);
    let outcome = adapter.apply(valid_target(), ImeTarget::English);
    assert_eq!(outcome, ApplyOutcome::Refused(RefusalReason::ProfileChanged));
    assert!(adapter.backend().log.iter().all(|call| !matches!(call, Call::Write(_))));
}

#[test]
fn select_profile_rejects_missing_disabled_and_uninstalled_profiles() {
    assert_eq!(select_profile(&ProfileInventory::default()), Err(SkipReason::NoActiveProfile));

    let mut active = valid_profile();
    active.profile_type = 2;
    assert_eq!(
        select_profile(&ProfileInventory { installed: vec![active.clone()], active: Some(active) }),
        Err(SkipReason::UnsupportedProfileType)
    );

    let mut active = valid_profile();
    active.flags = PROFILE_FLAG_ACTIVE;
    assert_eq!(
        select_profile(&ProfileInventory { installed: vec![active.clone()], active: Some(active) }),
        Err(SkipReason::ProfileNotEnabled)
    );

    let active = valid_profile();
    assert_eq!(
        select_profile(&ProfileInventory { installed: Vec::new(), active: Some(active.clone()) }),
        Err(SkipReason::ProfileNotInstalled)
    );
    let mut installed = valid_profile();
    installed.clsid = guid(0x99);
    assert_eq!(
        select_profile(&ProfileInventory { installed: vec![installed], active: Some(active) }),
        Err(SkipReason::ForeignProfile)
    );
}

#[test]
fn conversion_bits_outside_the_language_mask_are_preserved() {
    let current = ImeState { open: true, conversion_mode: CONVERSION_MODE_NATIVE | 0x0010 | 0x0040 };
    let write = ImeTarget::English.write_state(current);
    assert_eq!(write, WriteState { open: false, conversion_mode: 0x0010 | 0x0040 });
    let after = current.after(write);
    assert_eq!(after, ImeState { open: false, conversion_mode: 0x0010 | 0x0040 });

    let write = ImeTarget::Chinese.write_state(after);
    assert_eq!(write, WriteState { open: true, conversion_mode: 0x0010 | 0x0040 | CONVERSION_MODE_NATIVE });
    assert!(after.after(write).is_native());
}

#[test]
fn edit_session_request_classification_rejects_phr_session_failure() {
    assert_eq!(classify_edit_session_request(true, 0), EditSessionRequest::Accepted);
    assert_eq!(classify_edit_session_request(true, TF_S_ASYNC_HRESULT), EditSessionRequest::Accepted);
    let rejected = 0x8004_0208u32 as i32; // TF_E_SYNCHRONOUS
    assert_eq!(classify_edit_session_request(true, rejected), EditSessionRequest::Rejected(rejected));
    assert_eq!(classify_edit_session_request(false, 0), EditSessionRequest::CallFailed);

    // A pre-write backend rejection surfaces immediately as a Failed Write result,
    // with one attempt and no retry/restore.
    let mut fake = FakeHostIme::new();
    fake.write_errors.push_back(HostImeErrorKind::EditSessionRejected(rejected));
    let mut adapter = adapter_with(fake);
    assert_eq!(
        adapter.apply(valid_target(), ImeTarget::English),
        ApplyOutcome::Failed { stage: Operation::Write, kind: HostImeErrorKind::EditSessionRejected(rejected) }
    );
    let writes: Vec<_> = adapter.backend().log.iter().filter(|call| matches!(call, Call::Write(_))).collect();
    assert_eq!(writes.len(), 1);
}

#[test]
fn zero_default_active_profile_is_no_active_profile() {
    let zero = ProfileInfo {
        profile_type: 0,
        lang_id: 0,
        clsid: GuidBytes::default(),
        guid_profile: GuidBytes::default(),
        category: GuidBytes::default(),
        hkl: 0,
        hkl_substitute: 0,
        caps: 0,
        flags: 0,
        compatibility: CompatibilityState::NotDetected,
    };
    assert!(zero.is_absent());
    let inventory = ProfileInventory { installed: vec![valid_profile()], active: Some(zero) };
    assert_eq!(select_profile(&inventory), Err(SkipReason::NoActiveProfile));
}

#[test]
fn keyboard_category_filter_ignores_non_keyboard_profiles() {
    // A non-keyboard zh-CN TIP is not counted as a competing candidate.
    let active = valid_profile();
    let mut other = valid_profile();
    other.clsid = guid(0x66);
    other.guid_profile = guid(0x77);
    other.category = guid(0x77);
    other.flags = PROFILE_FLAG_ENABLED;
    let inventory = ProfileInventory { installed: vec![active.clone(), other], active: Some(active.clone()) };
    assert_eq!(select_profile(&inventory), Ok(active.identity()));

    // An active profile outside the keyboard TIP category fails closed as foreign.
    let mut non_keyboard_active = active.clone();
    non_keyboard_active.category = guid(0x77);
    let inventory =
        ProfileInventory { installed: vec![non_keyboard_active.clone()], active: Some(non_keyboard_active) };
    assert_eq!(select_profile(&inventory), Err(SkipReason::ForeignProfile));
}

#[test]
fn post_write_cancel_stale_and_timeout_report_write_outcome_unknown() {
    let cases = [
        (WritePostAction::Cancel, HostImeErrorKind::Cancelled),
        (WritePostAction::StaleEpoch, HostImeErrorKind::StaleEpoch),
        (WritePostAction::StaleToken, HostImeErrorKind::StaleToken),
        (WritePostAction::Timeout, HostImeErrorKind::Timeout),
    ];
    for (action, expected_reason) in cases {
        let mut fake = FakeHostIme::new();
        fake.write_post_action = Some(action);
        let mut adapter = adapter_with(fake);
        let outcome = adapter.apply(valid_target(), ImeTarget::English);
        assert_eq!(
            outcome,
            ApplyOutcome::WriteOutcomeUnknown {
                before: ImeState { open: true, conversion_mode: CONVERSION_MODE_NATIVE },
                attempted: WriteState { open: false, conversion_mode: 0 },
                reason: expected_reason,
            }
        );
        let writes: Vec<_> = adapter.backend().log.iter().filter(|call| matches!(call, Call::Write(_))).collect();
        assert_eq!(writes.len(), 1, "a write race is reported unknown, never retried/restored");
        assert_eq!(
            adapter.backend().ime,
            ImeState { open: false, conversion_mode: 0 },
            "the write happened and is not blindly restored"
        );
    }
}

#[test]
fn post_write_cancel_during_guard_recheck_reports_write_outcome_unknown() {
    let mut fake = FakeHostIme::new();
    fake.guard_actions.push_back(GuardAction::Normal);
    fake.guard_actions.push_back(GuardAction::Cancel);
    let mut adapter = adapter_with(fake);
    let outcome = adapter.apply(valid_target(), ImeTarget::English);
    assert_eq!(
        outcome,
        ApplyOutcome::WriteOutcomeUnknown {
            before: ImeState { open: true, conversion_mode: CONVERSION_MODE_NATIVE },
            attempted: WriteState { open: false, conversion_mode: 0 },
            reason: HostImeErrorKind::Cancelled,
        }
    );
    let writes: Vec<_> = adapter.backend().log.iter().filter(|call| matches!(call, Call::Write(_))).collect();
    assert_eq!(writes.len(), 1);
}

#[test]
fn partial_write_is_reported_as_outcome_unknown_without_restore() {
    let mut fake = FakeHostIme::new();
    fake.write_unknown_reason = Some(HostImeErrorKind::PartialWrite);
    let mut adapter = adapter_with(fake);
    let outcome = adapter.apply(valid_target(), ImeTarget::English);
    assert_eq!(
        outcome,
        ApplyOutcome::WriteOutcomeUnknown {
            before: ImeState { open: true, conversion_mode: CONVERSION_MODE_NATIVE },
            attempted: WriteState { open: false, conversion_mode: 0 },
            reason: HostImeErrorKind::PartialWrite,
        }
    );
    let writes: Vec<_> = adapter.backend().log.iter().filter(|call| matches!(call, Call::Write(_))).collect();
    assert_eq!(writes.len(), 1, "partial write is never blind-restored");
}

#[test]
fn called_on_main_thread_error_is_reported_as_failed() {
    let mut fake = FakeHostIme::new();
    fake.ensure_ready_errors.push_back(HostImeErrorKind::CalledOnMainThread);
    let mut adapter = adapter_with(fake);
    assert_eq!(
        adapter.apply(valid_target(), ImeTarget::English),
        ApplyOutcome::Failed { stage: Operation::EnsureReady, kind: HostImeErrorKind::CalledOnMainThread }
    );
    assert!(adapter.backend().log.iter().all(|call| !matches!(call, Call::Write(_))));
}
