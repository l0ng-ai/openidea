//! Host-owned Agent Automation scheduler (`AutomationService`).
//!
//! Runs identically inside the desktop `Host` (`src-tauri`), `openidea-server --daemon` (remote
//! development over SSH / WSL / Dev Containers), and headless `openidea-server --scheduler`.

pub mod boot;
pub mod peer;

use crate::Host;
use boot::BootServiceManager;
use ide_agent::{
    AgentAutomation, AgentBackgroundOutput, AgentEntry, AgentEvent, AgentManager, AgentPrompt, AgentSink, AgentStatus,
    AgentTask, AgentTaskAutomation, AutomationContinuity, AutomationPermissionMode, AutomationRun, AutomationRunOrigin,
    AutomationRunStatus, AutomationRunsPage, AutomationSnapshot, AutomationTrigger, AutomationWorkspace,
    CreateSessionScheduleInput, Isolation, NewAgentTask, SaveAutomationInput, ScheduledTurnMeta, SchedulerHostStatus,
    SessionSchedule, SessionScheduleKind, canonical_repo_root, export_markdown, parse_markdown, preview_trigger_runs,
};
use ide_core::error::ErrorKind;
use ide_core::event::NotifyLevel;
use ide_core::settings::AutomationMisfirePolicy;
use ide_core::{CancellationToken, IdeError, IdeEvent, IdeResult, IpcPath};
use parking_lot::Mutex;
use peer::{OwnerEndpoint, OwnerNode, RoutedAgentEvent};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Weak};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::sync::Notify;

const STATE_FILE: &str = "state.json";
const STATE_LOCK_FILE: &str = "state.lock";
const LEASE_LOCK_FILE: &str = "scheduler.lock";
const CHAT_WORKSPACE_DIR: &str = "chat-workspace";
const CURRENT_STATE_VERSION: u32 = 1;
const MAX_RUN_HISTORY: usize = 500;
const DEFAULT_RUNS_PAGE: u32 = 50;
const DEFAULT_WAKE_SETTLE_MS: u64 = 10_000;
const MISFIRE_THRESHOLD_MS: f64 = 60_000.0;
const DEFAULT_LEASE_POLL_MS: u64 = 30_000;
const MAX_TIMER_SLEEP: Duration = Duration::from_secs(30);

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct StoredState {
    version: u32,
    automations: Vec<AgentAutomation>,
    runs: Vec<AutomationRun>,
    session_schedules: Vec<SessionSchedule>,
}

struct ClaimedRunWork {
    auto: AgentAutomation,
    run: AutomationRun,
    evicted_worktree_tasks: Vec<(Option<PathBuf>, String)>,
}

enum ManualClaimOutcome {
    ExistingActive(Box<AutomationRun>),
    Claimed(Box<ClaimedRunWork>),
}

#[derive(Clone, Debug, Default)]
struct InFlightClaims {
    runs: HashSet<String>,
    sessions: HashSet<String>,
}

#[derive(Default)]
struct PendingClaimDelta {
    add_runs: Vec<String>,
    remove_runs: Vec<String>,
    add_sessions: Vec<String>,
    remove_sessions: Vec<String>,
}

impl PendingClaimDelta {
    fn apply(self, target: &mut InFlightClaims) {
        for r in self.remove_runs {
            target.runs.remove(&r);
        }
        for r in self.add_runs {
            target.runs.insert(r);
        }
        for s in self.remove_sessions {
            target.sessions.remove(&s);
        }
        for s in self.add_sessions {
            target.sessions.insert(s);
        }
    }
}

#[derive(Clone, Debug)]
pub struct AutomationTaskScope {
    pub allowed_roots: Vec<PathBuf>,
    pub include_chat_only: bool,
}

/// One window's cross-project agent event subscription (`agent_subscribe_all`): the sink its
/// events stream to, the key its sinks are registered under on each manager, and the distinct
/// managers it hears (a shared one appears once).
struct AllSubscription {
    sub_key: String,
    sink: ide_agent::AgentSink,
    managers: Vec<Arc<AgentManager>>,
}

fn all_sub_key(subscriber: &str) -> String {
    format!("__all_win_{subscriber}")
}

impl AutomationTaskScope {
    pub fn for_window(host: &Host, window: &str) -> Self {
        if let Some(p) = host.project(window).ok().filter(|p| !p.light) {
            let _ = host.trust.reload();
            let trusted = host.trust.window_trusted(&p.root).unwrap_or(false);
            let mut roots = vec![canonical(&p.root)];
            if let Ok(Some(ws)) = ide_workspace::workspace::Workspace::load(&p.root) {
                for member in ws.projects {
                    let c = canonical(&member);
                    if !roots.contains(&c) {
                        roots.push(c);
                    }
                }
            }
            Self { allowed_roots: roots, include_chat_only: trusted }
        } else {
            Self { allowed_roots: Vec::new(), include_chat_only: true }
        }
    }
}

pub struct AutomationService {
    dir: PathBuf,
    /// Lock hierarchy: `state.lock` (file) -> `state` -> `in_flight` (never reversed).
    state: Mutex<StoredState>,
    in_flight: Mutex<InFlightClaims>,
    lease_file: Mutex<Option<std::fs::File>>,
    headless_agents: Mutex<HashMap<PathBuf, Arc<AgentManager>>>,
    /// Agent managers shared across windows on agent-owned worktrees, keyed by the canonical owner
    /// root. Never removed on window close: the manager outlives windows until the host exits, so a
    /// second worktree window never races a shutdown another window started.
    shared_owner_agents: Mutex<HashMap<PathBuf, Arc<AgentManager>>>,
    chat_agents: Mutex<Option<Arc<AgentManager>>>,
    /// Cross-project agent event subscriptions (`agent_subscribe_all`): one per window, keyed
    /// by the `subscriber` string its view chose.
    all_subscriptions: Mutex<HashMap<String, AllSubscription>>,
    owner: Arc<OwnerNode>,
    pub boot: BootServiceManager,
    notify: Notify,
    shutdown: CancellationToken,
    started: AtomicBool,
    headless_worker_mode: AtomicBool,
    sleeping: AtomicBool,
    wake_ready_at_ms: AtomicU64,
    wake_settle_ms: AtomicU64,
    misfire_threshold_ms: AtomicU64,
    lease_poll_ms: AtomicU64,
    clock_override_ms: AtomicU64,
}

impl AutomationService {
    pub fn new(data_dir: &Path, boot_override_dir: Option<PathBuf>) -> Arc<Self> {
        let dir = data_dir.join("automations");
        let loaded = match read_state_file(&dir.join(STATE_FILE)) {
            Ok(Some(s)) => s,
            Ok(None) => StoredState { version: CURRENT_STATE_VERSION, ..Default::default() },
            Err(err) => {
                tracing::warn!("failed to load automations state on startup: {err}");
                StoredState { version: CURRENT_STATE_VERSION, ..Default::default() }
            }
        };
        let instance_id = format!("inst_{}", &uuid::Uuid::new_v4().simple().to_string()[..16]);
        Arc::new(Self {
            dir,
            state: Mutex::new(loaded),
            in_flight: Mutex::new(InFlightClaims::default()),
            lease_file: Mutex::new(None),
            headless_agents: Mutex::new(HashMap::new()),
            shared_owner_agents: Mutex::new(HashMap::new()),
            chat_agents: Mutex::new(None),
            all_subscriptions: Mutex::new(HashMap::new()),
            owner: Arc::new(OwnerNode::new(instance_id)),
            boot: BootServiceManager::with_override_dir(boot_override_dir),
            notify: Notify::new(),
            shutdown: CancellationToken::new(),
            started: AtomicBool::new(false),
            headless_worker_mode: AtomicBool::new(false),
            sleeping: AtomicBool::new(false),
            wake_ready_at_ms: AtomicU64::new(0),
            wake_settle_ms: AtomicU64::new(DEFAULT_WAKE_SETTLE_MS),
            misfire_threshold_ms: AtomicU64::new(MISFIRE_THRESHOLD_MS as u64),
            lease_poll_ms: AtomicU64::new(DEFAULT_LEASE_POLL_MS),
            clock_override_ms: AtomicU64::new(0),
        })
    }

    pub fn instance_id(&self) -> &str {
        &self.owner.instance_id
    }

    pub fn set_headless_worker_mode(&self, enabled: bool) {
        self.headless_worker_mode.store(enabled, Ordering::Release);
    }

    pub fn in_flight_claim_counts(&self) -> (usize, usize) {
        let inf = self.in_flight.lock();
        (inf.runs.len(), inf.sessions.len())
    }

    pub fn worker_stop_requested(&self) -> bool {
        self.owner.worker_stop_requested()
    }

    pub(crate) fn ensure_owner_active(self: &Arc<Self>, host: &Arc<Host>) {
        let svc_for_mgr = self.clone();
        let weak_host_mgr = Arc::downgrade(host);
        let resolve_mgr: peer::ResolveManagerFn = Arc::new(move |task_id| {
            let h = weak_host_mgr.upgrade()?;
            svc_for_mgr.any_local_manager_for_owned_task(&h, task_id)
        });

        let svc_for_list = self.clone();
        let weak_host_list = Arc::downgrade(host);
        let list_live: peer::ListLiveTasksFn = Arc::new(move |allowed_roots, include_chat_only| {
            let Some(h) = weak_host_list.upgrade() else {
                return Vec::new();
            };
            svc_for_list.collect_local_live_tasks(&h, allowed_roots, include_chat_only)
        });

        self.owner.start_server(
            &self.dir,
            &host.runtime,
            self.shutdown.clone(),
            resolve_mgr,
            list_live,
            self.owner.clone(),
        );
    }

    pub fn now_ms(&self) -> f64 {
        let ov = self.clock_override_ms.load(Ordering::Acquire);
        if ov > 0 {
            return ov as f64;
        }
        SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as f64).unwrap_or(0.0)
    }

    /// Test hook: overrides the scheduler wall clock (`0` restores system clock) and wakes the loop.
    pub fn set_clock_override_ms(&self, ms: u64) {
        self.clock_override_ms.store(ms, Ordering::Release);
        self.notify.notify_waiters();
    }

    /// Test hook: configures wake settle delay and misfire threshold in milliseconds.
    pub fn set_timing_for_test(&self, wake_settle_ms: u64, misfire_threshold_ms: u64) {
        self.wake_settle_ms.store(wake_settle_ms, Ordering::Release);
        self.misfire_threshold_ms.store(misfire_threshold_ms, Ordering::Release);
    }

    /// Test hook: configures standby lease-retry interval in milliseconds.
    pub fn set_lease_poll_ms_for_test(&self, lease_poll_ms: u64) {
        self.lease_poll_ms.store(lease_poll_ms.max(20), Ordering::Release);
        self.notify.notify_waiters();
    }

    /// Starts the background scheduler loop on `host.runtime` (idempotent).
    pub fn start(self: &Arc<Self>, host: &Arc<Host>) {
        if self.started.swap(true, Ordering::AcqRel) {
            return;
        }
        self.ensure_owner_active(host);
        self.reconcile_abandoned_claims(Some(host));
        self.sync_boot_service(host);
        let svc = self.clone();
        let weak_host = Arc::downgrade(host);
        host.runtime.spawn(async move {
            svc.scheduler_loop(weak_host).await;
        });
    }

    pub fn stop(&self, reason: ide_agent::AgentShutdownReason) {
        self.shutdown.cancel();
        self.notify.notify_waiters();
        self.owner.stop(&self.dir);
        let headless: Vec<Arc<AgentManager>> = self.headless_agents.lock().drain().map(|(_, m)| m).collect();
        let shared: Vec<Arc<AgentManager>> = self.shared_owner_agents.lock().drain().map(|(_, m)| m).collect();
        let chat = self.chat_agents.lock().take();
        // Deduplicate: a manager can sit in more than one registry (a shared owner manager
        // adopted from headless, say) and must receive `shutdown_with` only once.
        let mut seen: Vec<*const AgentManager> = Vec::new();
        for mgr in headless.into_iter().chain(shared).chain(chat) {
            if seen.contains(&Arc::as_ptr(&mgr)) {
                continue;
            }
            seen.push(Arc::as_ptr(&mgr));
            mgr.shutdown_with(reason);
        }
        if let Some(file) = self.lease_file.lock().take() {
            let _ = file.unlock();
        }
    }

    /// Stops live automation agents for the project at `root` when its `.noai` marker disables
    /// AI features. Schedules and run history stay as they are for re-enabling.
    pub fn stop_project(&self, root: &Path) {
        let canon = canonical(root);
        let managers: Vec<Arc<AgentManager>> = self.headless_agents.lock().get(&canon).cloned().into_iter().collect();
        for mgr in managers {
            mgr.shutdown_with(ide_agent::AgentShutdownReason::Quit);
        }
    }

    /// Whether this `AutomationService` currently holds the cross-process scheduler lease.
    pub fn holds_lease(&self) -> bool {
        self.lease_file.lock().is_some()
    }

    /// Reports system suspend/sleep so due ticks wait until wake + network readiness.
    pub fn notify_system_sleep(&self) {
        self.sleeping.store(true, Ordering::Release);
    }

    /// Reports system resume/wake; holds scheduled claims for `wake_settle_ms`.
    pub fn notify_system_wake(&self) {
        let settle = self.wake_settle_ms.load(Ordering::Acquire);
        let ready_at = (self.now_ms() as u64).saturating_add(settle);
        self.wake_ready_at_ms.store(ready_at, Ordering::Release);
        self.sleeping.store(false, Ordering::Release);
        self.notify.notify_waiters();
    }

    fn is_ready_for_scheduled_work(&self) -> bool {
        if self.sleeping.load(Ordering::Acquire) {
            return false;
        }
        let ready_at = self.wake_ready_at_ms.load(Ordering::Acquire);
        (self.now_ms() as u64) >= ready_at
    }

    /// Whether any scheduled automation (including a `Manual` automation with a pending agent
    /// override) or unpaused session schedule is enabled.
    pub fn has_enabled_schedules(&self) -> bool {
        self.reload_from_disk();
        let state = self.state.lock();
        let has_auto = state.automations.iter().any(is_actively_scheduled);
        let has_sess = state.session_schedules.iter().any(|s| !s.paused);
        has_auto || has_sess
    }

    /// Whether `openidea-server --daemon` should stay alive while disconnected.
    pub fn keeps_remote_daemon_alive(&self, host: &Host) -> bool {
        if !host.global_settings.effective().agents.automations.keep_remote_daemon_alive {
            return false;
        }
        self.has_enabled_schedules() || self.has_running_runs()
    }

    /// Whether the local desktop host should stay alive in the background when editor windows close.
    ///
    /// Independent of `auto_start_service` (the opt-in OS login service that runs `--scheduler`
    /// after the desktop app quits). Covers both active schedules and in-flight runs (such as a
    /// manual run or an already-fired one-shot run) so closing the last window does not abort them.
    pub fn keeps_local_host_alive(&self, host: &Host) -> bool {
        if !host.global_settings.effective().agents.automations.keep_alive_in_background {
            return false;
        }
        self.has_enabled_schedules() || self.has_running_runs()
    }

    pub fn has_running_runs(&self) -> bool {
        self.reconcile_abandoned_claims(None);
        self.reload_from_disk();
        let state = self.state.lock();
        state.runs.iter().any(|r| matches!(r.status, AutomationRunStatus::Running | AutomationRunStatus::NeedsInput))
            || state.session_schedules.iter().any(|s| s.claimed_occurrence_id.is_some())
    }

    /// Whether `root` currently has an active automation run or unpaused session schedule.
    pub fn has_active_work_for(&self, root: &Path) -> bool {
        self.reconcile_abandoned_claims(None);
        self.reload_from_disk();
        let canon = canonical(root);
        let state = self.state.lock();
        let active_run = state.runs.iter().any(|r| {
            matches!(r.status, AutomationRunStatus::Running | AutomationRunStatus::NeedsInput)
                && r.project_root.as_ref().is_some_and(|p| canonical(&p.0) == canon)
        });
        let active_sess = state.session_schedules.iter().any(|s| !s.paused && canonical(&s.project_root.0) == canon);
        active_run || active_sess
    }

    /// Reconciles any `Running` / `NeedsInput` `AutomationRun`s or in-flight `SessionSchedule`
    /// claims whose owning host process has exited or crashed without settling them.
    pub fn reconcile_abandoned_claims(&self, host: Option<&Host>) {
        self.reload_from_disk();
        let needs_reconcile = {
            // Strict lock order: `self.state` -> `self.in_flight`.
            let state = self.state.lock();
            let in_flight = self.in_flight.lock();
            let dead_run = state.runs.iter().any(|r| {
                matches!(r.status, AutomationRunStatus::Running | AutomationRunStatus::NeedsInput)
                    && !self.is_claim_owner_live(r.owner_instance_id.as_deref(), &r.id, &in_flight.runs)
            });
            let dead_sess = state.session_schedules.iter().any(|s| {
                s.claimed_occurrence_id.is_some()
                    && !self.is_claim_owner_live(s.claimed_by_instance.as_deref(), &s.id, &in_flight.sessions)
            });
            dead_run || dead_sess
        };
        if !needs_reconcile {
            return;
        }
        let now = self.now_ms();
        let changed = self
            .with_mutated_state_and_claims(|state, in_flight, _| {
                let mutated = self.reconcile_abandoned_locked(state, &in_flight.runs, &in_flight.sessions, now);
                Ok((mutated, mutated))
            })
            .unwrap_or(false);
        if changed && let Some(h) = host {
            self.broadcast_changed(h);
        }
    }

    fn is_claim_owner_live(&self, owner_id: Option<&str>, item_id: &str, local_in_flight: &HashSet<String>) -> bool {
        let Some(owner) = owner_id else {
            return false;
        };
        if owner == self.owner.instance_id {
            local_in_flight.contains(item_id)
        } else {
            peer::is_owner_alive(&self.dir, &self.owner.instance_id, owner)
        }
    }

    fn reconcile_abandoned_locked(
        &self,
        state: &mut StoredState,
        in_flight_runs: &HashSet<String>,
        in_flight_sess: &HashSet<String>,
        now: f64,
    ) -> bool {
        let mut mutated = false;
        let mut abandoned_auto_ids: Vec<String> = Vec::new();
        for run in &mut state.runs {
            if matches!(run.status, AutomationRunStatus::Running | AutomationRunStatus::NeedsInput)
                && !self.is_claim_owner_live(run.owner_instance_id.as_deref(), &run.id, in_flight_runs)
            {
                run.status = AutomationRunStatus::Failed;
                run.finished_ms = Some(now);
                run.error = Some("Interrupted: host exited before run finished".into());
                run.unread = true;
                abandoned_auto_ids.push(run.automation_id.clone());
                mutated = true;
            }
        }
        for auto_id in abandoned_auto_ids {
            if finalize_exhausted_oneshot_locked(state, &auto_id, now) {
                mutated = true;
            }
        }
        for sess in &mut state.session_schedules {
            if sess.claimed_occurrence_id.is_some()
                && !self.is_claim_owner_live(sess.claimed_by_instance.as_deref(), &sess.id, in_flight_sess)
            {
                sess.claimed_occurrence_id = None;
                sess.claimed_by_instance = None;
                sess.claimed_by_pid = None;
                if matches!(sess.kind, SessionScheduleKind::SendLater { .. }) {
                    sess.paused = true;
                    sess.paused_reason =
                        Some("Paused: host exited while delivering scheduled message; resume or send manually.".into());
                }
                mutated = true;
            }
        }
        mutated
    }

    /// Adopts an existing headless [`AgentManager`] when opening a project window, or constructs a new one.
    ///
    /// An agent-owned worktree window shares its creating project's manager: tasks persist
    /// under the creating project's `project_key`, so both windows converge on the same task
    /// files. Lookup order: an open project on the creating root, then `shared_owner_agents`
    /// (the creating project may never be open; its manager is built eagerly and cached), then
    /// `headless_agents`. When the creating project itself opens later, the same manager is
    /// adopted from the registry, mirroring the `headless_agents` removal below.
    pub(crate) fn take_or_build_project_agents(
        &self,
        host: &Host,
        root: &Path,
        project_key: &str,
        settings: &Arc<ide_workspace::SettingsStore>,
        sink: &ide_core::SharedSink,
    ) -> Arc<AgentManager> {
        let canon = canonical(root);
        if let Some(existing) = self.headless_agents.lock().remove(&canon) {
            return existing;
        }
        // The owner root itself: adopt the manager a worktree window built earlier. Kept in
        // the registry (never removed): a closing window must not tear down a manager another
        // window still uses, so the manager dies with the host process.
        if let Some(existing) = self.shared_owner_agents.lock().get(&canon) {
            return existing.clone();
        }
        if let Some(owner) = self.shared_owner_agents(host, root, sink) {
            return owner;
        }
        host.create_agent_manager(root, project_key, settings, sink, None)
    }

    /// The shared manager for the owner of an agent-owned worktree at `root`, if any. Keyed by
    /// the creating project (which owns the task store): a project that is a subfolder of the
    /// repository keeps its own store, while every worktree of the same creating project shares
    /// one manager. Lookup, construction and publication happen under one lock so concurrent
    /// opens of different worktrees cannot build two managers for the same task store.
    fn shared_owner_agents(&self, host: &Host, root: &Path, sink: &ide_core::SharedSink) -> Option<Arc<AgentManager>> {
        let owned = ide_agent::ownership_of(root).ok()??;
        let project_key_root = owned.project_root;
        // An open project on the creating root already holds the manager; register it so later
        // windows (and the owner project itself reopening) find the same instance.
        for project in host.projects() {
            if !project.light && canonical(&project.root) == project_key_root {
                self.shared_owner_agents.lock().insert(project_key_root.clone(), project.agents.clone());
                return Some(project.agents.clone());
            }
        }
        // One critical section covers lookup, construction and publication: a concurrent open
        // of another worktree of the same project waits here instead of building a second manager.
        let mut shared = self.shared_owner_agents.lock();
        if let Some(existing) = shared.get(&project_key_root) {
            return Some(existing.clone());
        }
        let headless = self.headless_agents.lock().remove(&project_key_root);
        let manager = headless.clone().unwrap_or_else(|| {
            // The worktree project's settings/sink are the worktree's own; the owner manager gets
            // the creating root's settings. `sink` only carries transient boot events here: each
            // window registers its own sink via `agent_subscribe`.
            let owner_settings =
                Arc::new(ide_workspace::SettingsStore::load(&host.config_dir, Some(&project_key_root)));
            host.create_agent_manager(
                &project_key_root,
                &crate::project::project_key(&project_key_root),
                &owner_settings,
                sink,
                None,
            )
        });
        shared.insert(project_key_root, manager.clone());
        Some(manager)
    }

    /// Whether `agents` is a shared owner-root manager (a project on the owner root or one of its
    /// agent-owned worktrees): window close must not shut it down while another window uses it.
    pub(crate) fn is_shared_owner_manager(&self, root: &Path, agents: &Arc<AgentManager>) -> bool {
        let canon = canonical(root);
        let shared = self.shared_owner_agents.lock();
        if shared.get(&canon).is_some_and(|m| Arc::ptr_eq(m, agents)) {
            return true;
        }
        shared.values().any(|m| Arc::ptr_eq(m, agents))
    }

    /// Retains a closing window's [`AgentManager`] headlessly when an automation run or session loop is active.
    pub(crate) fn retain_on_window_close(
        &self,
        host: &Host,
        root: &Path,
        agents: &Arc<AgentManager>,
        reason: ide_agent::AgentShutdownReason,
    ) -> bool {
        if reason != ide_agent::AgentShutdownReason::WindowClose {
            return false;
        }
        if !host.global_settings.effective().agents.automations.keep_alive_in_background {
            return false;
        }
        if !self.has_active_work_for(root) {
            return false;
        }
        let cfg_dir = host.config_dir.clone();
        agents.set_idle_release_hook(Arc::new(move || {
            let minutes = ide_workspace::SettingsStore::load(&cfg_dir, None).effective().agents.idle_release_minutes;
            ide_core::settings::agent_idle_release_delay(minutes)
        }));
        self.headless_agents.lock().insert(canonical(root), agents.clone());
        true
    }

    pub fn notify_idle_release_changed(&self) {
        let headless: Vec<_> = self.headless_agents.lock().values().cloned().collect();
        for mgr in headless {
            mgr.notify_idle_release_changed();
        }
        let chat = self.chat_agents.lock().clone();
        if let Some(chat) = chat {
            chat.notify_idle_release_changed();
        }
    }

    /// Live local agent processes owned by headless retained project managers or the chat-only manager.
    pub fn running_agent_processes(&self) -> Vec<(Option<PathBuf>, ide_agent::AgentProcess)> {
        let headless: Vec<(PathBuf, Arc<AgentManager>)> =
            self.headless_agents.lock().iter().map(|(root, mgr)| (root.clone(), mgr.clone())).collect();
        let mut out = Vec::new();
        for (root, mgr) in headless {
            for proc in mgr.running_processes() {
                out.push((Some(root.clone()), proc));
            }
        }
        if let Some(chat) = self.chat_agents.lock().clone() {
            for proc in chat.running_processes() {
                out.push((None, proc));
            }
        }
        out
    }

    #[cfg(test)]
    pub(crate) fn test_headless_agents(&self, host: &Host, root: &Path) -> IdeResult<Arc<AgentManager>> {
        self.resolve_project_agents(host, root)
    }

    #[cfg(test)]
    pub(crate) fn test_chat_agents(&self, host: &Host) -> IdeResult<Arc<AgentManager>> {
        self.resolve_chat_agents(host)
    }

    pub fn sync_boot_service(&self, host: &Host) {
        self.reconcile_abandoned_claims(None);
        self.reload_from_disk();
        let settings = host.global_settings.reload().agents.automations;
        let (has_enabled, has_live_claims) = {
            // Strict lock order: `self.state` -> `self.in_flight`.
            let state = self.state.lock();
            let in_flight = self.in_flight.lock();
            let has_enabled = state.automations.iter().any(is_actively_scheduled);
            let live_runs = state
                .runs
                .iter()
                .any(|r| matches!(r.status, AutomationRunStatus::Running | AutomationRunStatus::NeedsInput));
            let live_sess = state.session_schedules.iter().any(|s| s.claimed_occurrence_id.is_some());
            let local_claims = !in_flight.runs.is_empty() || !in_flight.sessions.is_empty();
            (has_enabled, live_runs || live_sess || local_claims)
        };

        // When `autoStartService` is enabled and the last active schedule just transitioned to
        // disabled (e.g. a due OneShot or final `max_runs` claim), defer unregistering (`launchctl
        // bootout` / `systemctl disable --now`) until the claimed run finishes so the OS does not
        // kill the worker currently executing that final run.
        if settings.auto_start_service && !has_enabled && has_live_claims {
            return;
        }

        let should_register = settings.auto_start_service && has_enabled;
        let base_dir = host.data_dir.parent().unwrap_or(&host.data_dir);
        if let Err(e) = self.boot.sync(host.home_dir().as_deref(), base_dir, should_register) {
            tracing::warn!("failed to synchronize scheduler login service: {e}");
        }
        if !settings.auto_start_service {
            let peers = peer::list_live_peer_endpoints(&self.dir, &self.owner.instance_id);
            if !peers.is_empty() {
                peer::notify_peers_stop_if_headless(&host.runtime, peers);
            }
        }
    }

    pub fn host_status(&self, host: &Host, remote: bool, host_label: String) -> SchedulerHostStatus {
        self.reconcile_abandoned_claims(None);
        self.reload_from_disk();
        let boot_state = self.boot.status(host.home_dir().as_deref(), remote);
        let state = self.state.lock();
        let active_schedules = state.automations.iter().filter(|a| is_actively_scheduled(a)).count() as u32;
        let running_runs = state.runs.iter().filter(|r| r.status == AutomationRunStatus::Running).count() as u32;
        let needs_input_runs = state.runs.iter().filter(|r| r.status == AutomationRunStatus::NeedsInput).count() as u32;
        let unread_runs = state.runs.iter().filter(|r| r.unread).count() as u32;
        let next_run_ms = state
            .automations
            .iter()
            .filter(|a| a.enabled)
            .filter_map(|a| a.next_run_ms)
            .chain(state.session_schedules.iter().filter(|s| !s.paused).map(|s| s.next_run_ms))
            .reduce(f64::min);

        SchedulerHostStatus {
            remote,
            host_label,
            active_schedules,
            running_runs,
            needs_input_runs,
            unread_runs,
            next_run_ms,
            boot_service_kind: boot_state.kind,
            boot_service_registered: boot_state.registered,
            boot_service_path: boot_state.path,
            boot_service_error: boot_state.error,
            linux_linger_enabled: boot_state.linux_linger_enabled,
        }
    }

    pub fn snapshot(
        &self,
        host: &Host,
        project_root: Option<&Path>,
        remote: bool,
        host_label: String,
    ) -> AutomationSnapshot {
        let roots = project_root.map(|p| vec![canonical(p)]);
        self.snapshot_scoped(host, roots.as_deref(), true, remote, host_label)
    }

    pub fn snapshot_scoped(
        &self,
        host: &Host,
        allowed_roots: Option<&[PathBuf]>,
        include_chat_only: bool,
        remote: bool,
        host_label: String,
    ) -> AutomationSnapshot {
        self.reload_from_disk();
        let automations = self.list_scoped(allowed_roots, include_chat_only);
        let page = self.runs_scoped(allowed_roots, include_chat_only, None, None, Some(DEFAULT_RUNS_PAGE));
        let session_schedules = self.list_session_schedules_scoped(allowed_roots, None);
        let host_status = self.host_status(host, remote, host_label);
        AutomationSnapshot {
            automations,
            runs: page.runs,
            runs_next_cursor: page.next_cursor,
            session_schedules,
            host: host_status,
        }
    }

    pub fn get(&self, id: &str) -> Option<AgentAutomation> {
        self.reload_from_disk();
        self.state.lock().automations.iter().find(|a| a.id == id).cloned()
    }

    pub fn get_run(&self, run_id: &str) -> Option<AutomationRun> {
        self.reload_from_disk();
        self.state.lock().runs.iter().find(|r| r.id == run_id).cloned()
    }

    pub fn list(&self, project_root: Option<&Path>) -> Vec<AgentAutomation> {
        let roots = project_root.map(|p| vec![canonical(p)]);
        self.list_scoped(roots.as_deref(), true)
    }

    pub fn list_scoped(&self, allowed_roots: Option<&[PathBuf]>, include_chat_only: bool) -> Vec<AgentAutomation> {
        self.reload_from_disk();
        let wanted: Option<Vec<PathBuf>> = allowed_roots.map(|rs| rs.iter().map(|p| canonical(p)).collect());
        let state = self.state.lock();
        let mut out: Vec<AgentAutomation> = state
            .automations
            .iter()
            .filter(|a| match (&wanted, &a.workspace) {
                (None, _) => true,
                (Some(_), AutomationWorkspace::ChatOnly) => include_chat_only,
                (Some(roots), AutomationWorkspace::Project { root, .. }) => {
                    let candidate = canonical(&root.0);
                    roots.iter().any(|r| r == &candidate)
                }
            })
            .cloned()
            .collect();
        out.sort_by(compare_automations_by_schedule);
        out
    }

    pub fn list_session_schedules(&self, project_root: Option<&Path>, task_id: Option<&str>) -> Vec<SessionSchedule> {
        let roots = project_root.map(|p| vec![canonical(p)]);
        self.list_session_schedules_scoped(roots.as_deref(), task_id)
    }

    pub fn list_session_schedules_scoped(
        &self,
        allowed_roots: Option<&[PathBuf]>,
        task_id: Option<&str>,
    ) -> Vec<SessionSchedule> {
        self.reload_from_disk();
        let wanted: Option<Vec<PathBuf>> = allowed_roots.map(|rs| rs.iter().map(|p| canonical(p)).collect());
        let state = self.state.lock();
        state
            .session_schedules
            .iter()
            .filter(|s| {
                task_id.is_none_or(|t| s.task_id == t)
                    && wanted.as_ref().is_none_or(|roots| {
                        let cand = canonical(&s.project_root.0);
                        roots.iter().any(|r| r == &cand)
                    })
            })
            .cloned()
            .collect()
    }

    pub fn save(&self, host: &Arc<Host>, input: SaveAutomationInput) -> IdeResult<AgentAutomation> {
        let name = input.name.trim().to_owned();
        if name.is_empty() {
            return Err(IdeError::invalid("automation name cannot be empty"));
        }
        if input.prompt.text.trim().is_empty() && input.prompt.images.is_empty() {
            return Err(IdeError::invalid("automation prompt cannot be empty"));
        }
        if input.provider.trim().is_empty() {
            return Err(IdeError::invalid("select an agent provider"));
        }
        let workspace = match input.workspace {
            AutomationWorkspace::Project { root, isolation, base, auto_clean_worktree } => {
                let canon = ide_core::canonicalize(&root.0).unwrap_or(root.0);
                AutomationWorkspace::Project {
                    root: IpcPath(canon),
                    isolation,
                    base: base.map(|b| b.trim().to_owned()).filter(|b| !b.is_empty()),
                    auto_clean_worktree: input.continuity == AutomationContinuity::NewTask
                        && isolation == Isolation::Worktree
                        && auto_clean_worktree,
                }
            }
            AutomationWorkspace::ChatOnly => AutomationWorkspace::ChatOnly,
        };

        if input.enabled {
            check_workspace_trust(host, &workspace).map_err(IdeError::invalid)?;
        }

        let now = self.now_ms();
        // Always validate trigger syntax even when disabled or when an agent override is preserved.
        let regular_next = input.trigger.next_run_after(now)?;

        let saved = self.with_mutated_state(|state| {
            if let Some(existing_id) = input.id.as_deref() {
                let has_active_run = state.runs.iter().any(|r| {
                    r.automation_id == existing_id
                        && matches!(r.status, AutomationRunStatus::Running | AutomationRunStatus::NeedsInput)
                });
                let Some(existing) = state.automations.iter_mut().find(|a| a.id == existing_id) else {
                    return Err(IdeError::not_found(format!("unknown automation '{existing_id}'")));
                };
                let trigger_unchanged = existing.trigger == input.trigger;
                let max_runs_reached = input.max_runs.is_some_and(|max| existing.run_count >= max);
                let preserved_override = if input.enabled
                    && input.allow_agent_schedule
                    && !input.clear_override
                    && trigger_unchanged
                    && !max_runs_reached
                {
                    existing
                        .next_run_override_ms
                        .filter(|&ms| ms > now && input.disable_after_ms.is_none_or(|exp| ms < exp))
                } else {
                    None
                };

                let effective_next = if !input.enabled {
                    None
                } else if let Some(ov) = preserved_override {
                    Some(ov)
                } else {
                    if matches!(input.trigger, AutomationTrigger::OneShot { .. })
                        && regular_next.is_none()
                        && !(trigger_unchanged && input.allow_agent_schedule && has_active_run)
                    {
                        return Err(IdeError::invalid("one-shot timestamp must be in the future when enabled"));
                    }
                    regular_next
                };

                existing.name = name;
                existing.enabled = input.enabled;
                existing.paused_reason = None;
                existing.prompt = input.prompt;
                existing.workspace = workspace;
                existing.continuity = input.continuity;
                existing.provider = input.provider;
                existing.config = input.config;
                existing.permissions = input.permissions;
                existing.mcp_overrides = input.mcp_overrides;
                existing.skill_overrides = input.skill_overrides;
                existing.memory_overrides = input.memory_overrides;
                existing.trigger = input.trigger;
                existing.allow_agent_schedule = input.allow_agent_schedule;
                existing.misfire_policy = input.misfire_policy;
                existing.disable_after_ms = input.disable_after_ms;
                existing.max_runs = input.max_runs;
                if let Some(ov) = preserved_override {
                    existing.next_run_override_ms = Some(ov);
                } else {
                    existing.next_run_override_ms = None;
                    existing.next_prompt_override = None;
                }
                existing.next_run_ms = effective_next;
                existing.updated_ms = now;
                Ok((existing.clone(), true))
            } else {
                if input.enabled && matches!(input.trigger, AutomationTrigger::OneShot { .. }) && regular_next.is_none()
                {
                    return Err(IdeError::invalid("one-shot timestamp must be in the future when enabled"));
                }
                let computed_next = if input.enabled { regular_next } else { None };
                let id = format!("auto_{}", &uuid::Uuid::new_v4().simple().to_string()[..12]);
                let out = AgentAutomation {
                    id,
                    name,
                    enabled: input.enabled,
                    prompt: input.prompt,
                    workspace,
                    continuity: input.continuity,
                    last_task_id: None,
                    provider: input.provider,
                    config: input.config,
                    permissions: input.permissions,
                    mcp_overrides: input.mcp_overrides,
                    skill_overrides: input.skill_overrides,
                    memory_overrides: input.memory_overrides,
                    trigger: input.trigger,
                    allow_agent_schedule: input.allow_agent_schedule,
                    misfire_policy: input.misfire_policy,
                    disable_after_ms: input.disable_after_ms,
                    max_runs: input.max_runs,
                    next_run_ms: computed_next,
                    next_run_override_ms: None,
                    next_prompt_override: None,
                    paused_reason: None,
                    run_count: 0,
                    unread_runs: 0,
                    created_ms: now,
                    updated_ms: now,
                };
                state.automations.push(out.clone());
                Ok((out, true))
            }
        })?;

        self.sync_boot_service(host);
        self.notify.notify_waiters();
        self.broadcast_changed(host);
        Ok(saved)
    }

    pub fn set_enabled(&self, host: &Arc<Host>, id: &str, enabled: bool) -> IdeResult<AgentAutomation> {
        let now = self.now_ms();
        let updated = self.with_mutated_state(|state| {
            let Some(auto) = state.automations.iter_mut().find(|a| a.id == id) else {
                return Err(IdeError::not_found(format!("unknown automation '{id}'")));
            };
            if enabled {
                check_workspace_trust(host, &auto.workspace).map_err(IdeError::invalid)?;
            }
            let next = if enabled {
                let valid_override = auto.next_run_override_ms.filter(|&ms| ms > now);
                if let Some(ov) = valid_override {
                    Some(ov)
                } else {
                    auto.next_run_override_ms = None;
                    auto.next_prompt_override = None;
                    let computed = auto.trigger.next_run_after(now)?;
                    if matches!(auto.trigger, AutomationTrigger::OneShot { .. }) && computed.is_none() {
                        return Err(IdeError::invalid(
                            "one-shot timestamp is in the past; update its schedule before enabling",
                        ));
                    }
                    computed
                }
            } else {
                auto.next_run_override_ms = None;
                auto.next_prompt_override = None;
                None
            };
            auto.enabled = enabled;
            auto.paused_reason = None;
            auto.next_run_ms = next;
            auto.updated_ms = now;
            Ok((auto.clone(), true))
        })?;
        self.sync_boot_service(host);
        self.notify.notify_waiters();
        self.broadcast_changed(host);
        Ok(updated)
    }

    pub fn pause_all(&self, host: &Arc<Host>, project_root: Option<&Path>) -> IdeResult<u32> {
        let roots = project_root.map(|p| vec![canonical(p)]);
        self.pause_all_scoped(host, roots.as_deref(), true)
    }

    pub fn pause_all_scoped(
        &self,
        host: &Arc<Host>,
        allowed_roots: Option<&[PathBuf]>,
        include_chat_only: bool,
    ) -> IdeResult<u32> {
        let now = self.now_ms();
        let wanted: Option<Vec<PathBuf>> = allowed_roots.map(|rs| rs.iter().map(|p| canonical(p)).collect());
        let count = self.with_mutated_state(|state| {
            let mut n = 0u32;
            for auto in &mut state.automations {
                let matches = match (&wanted, &auto.workspace) {
                    (None, _) => true,
                    (Some(_), AutomationWorkspace::ChatOnly) => include_chat_only,
                    (Some(roots), AutomationWorkspace::Project { root, .. }) => {
                        let cand = canonical(&root.0);
                        roots.iter().any(|r| r == &cand)
                    }
                };
                if matches && auto.enabled {
                    auto.enabled = false;
                    auto.paused_reason = None;
                    auto.next_run_ms = None;
                    auto.next_run_override_ms = None;
                    auto.next_prompt_override = None;
                    auto.updated_ms = now;
                    n += 1;
                }
            }
            for sess in &mut state.session_schedules {
                let matches = wanted.as_ref().is_none_or(|roots| {
                    let cand = canonical(&sess.project_root.0);
                    roots.iter().any(|r| r == &cand)
                });
                if matches && !sess.paused {
                    sess.paused = true;
                    sess.paused_reason = None;
                    n += 1;
                }
            }
            Ok((n, n > 0))
        })?;
        if count > 0 {
            self.sync_boot_service(host);
            self.notify.notify_waiters();
            self.broadcast_changed(host);
        }
        Ok(count)
    }

    pub fn delete(&self, host: &Arc<Host>, id: &str) -> IdeResult<()> {
        self.with_mutated_state(|state| {
            if state.runs.iter().any(|r| {
                r.automation_id == id
                    && matches!(r.status, AutomationRunStatus::Running | AutomationRunStatus::NeedsInput)
            }) {
                return Err(IdeError::invalid("stop the active run of this automation before deleting it"));
            }
            let before = state.automations.len();
            state.automations.retain(|a| a.id != id);
            if state.automations.len() == before {
                return Err(IdeError::not_found(format!("unknown automation '{id}'")));
            }
            state.runs.retain(|r| r.automation_id != id);
            Ok(((), true))
        })?;
        self.sync_boot_service(host);
        self.notify.notify_waiters();
        self.broadcast_changed(host);
        Ok(())
    }

    pub fn runs(
        &self,
        project_root: Option<&Path>,
        automation_id: Option<&str>,
        cursor: Option<u32>,
        limit: Option<u32>,
    ) -> AutomationRunsPage {
        let roots = project_root.map(|p| vec![canonical(p)]);
        self.runs_scoped(roots.as_deref(), true, automation_id, cursor, limit)
    }

    pub fn runs_scoped(
        &self,
        allowed_roots: Option<&[PathBuf]>,
        include_chat_only: bool,
        automation_id: Option<&str>,
        cursor: Option<u32>,
        limit: Option<u32>,
    ) -> AutomationRunsPage {
        self.reload_from_disk();
        let wanted: Option<Vec<PathBuf>> = allowed_roots.map(|rs| rs.iter().map(|p| canonical(p)).collect());
        let state = self.state.lock();
        let filtered: Vec<&AutomationRun> = state
            .runs
            .iter()
            .filter(|r| {
                automation_id.is_none_or(|id| r.automation_id == id)
                    && match (&wanted, &r.project_root) {
                        (None, _) => true,
                        (Some(_), None) => include_chat_only,
                        (Some(roots), Some(root)) => {
                            let candidate = canonical(&root.0);
                            roots.iter().any(|w| w == &candidate)
                        }
                    }
            })
            .collect();
        let start = cursor.unwrap_or(0) as usize;
        let page_size = limit.unwrap_or(DEFAULT_RUNS_PAGE).clamp(1, 200) as usize;
        if start >= filtered.len() {
            return AutomationRunsPage { runs: Vec::new(), next_cursor: None };
        }
        let end = (start + page_size).min(filtered.len());
        let runs = filtered[start..end].iter().map(|&r| r.clone()).collect();
        let next_cursor = (end < filtered.len()).then_some(end as u32);
        AutomationRunsPage { runs, next_cursor }
    }

    pub fn mark_read(&self, host: &Host, run_id: Option<&str>, automation_id: Option<&str>) -> IdeResult<()> {
        self.mark_read_scoped(host, None, true, run_id, automation_id)
    }

    pub fn mark_read_scoped(
        &self,
        host: &Host,
        allowed_roots: Option<&[PathBuf]>,
        include_chat_only: bool,
        run_id: Option<&str>,
        automation_id: Option<&str>,
    ) -> IdeResult<()> {
        let wanted: Option<Vec<PathBuf>> = allowed_roots.map(|rs| rs.iter().map(|p| canonical(p)).collect());
        let changed = self.with_mutated_state(|state| {
            let mut any = false;
            for run in &mut state.runs {
                let in_scope = match (&wanted, &run.project_root) {
                    (None, _) => true,
                    (Some(_), None) => include_chat_only,
                    (Some(roots), Some(root)) => {
                        let cand = canonical(&root.0);
                        roots.iter().any(|w| w == &cand)
                    }
                };
                if !in_scope {
                    continue;
                }
                let target = match (run_id, automation_id) {
                    (Some(rid), _) => run.id == rid,
                    (None, Some(aid)) => run.automation_id == aid,
                    (None, None) => true,
                };
                if target && run.unread {
                    run.unread = false;
                    any = true;
                }
            }
            Ok((any, any))
        })?;
        if changed {
            self.broadcast_changed(host);
        }
        Ok(())
    }

    pub fn export_markdown(&self, id: &str) -> IdeResult<String> {
        self.reload_from_disk();
        let state = self.state.lock();
        let auto = state
            .automations
            .iter()
            .find(|a| a.id == id)
            .ok_or_else(|| IdeError::not_found(format!("unknown automation '{id}'")))?;
        export_markdown(auto)
    }

    pub fn import_markdown(
        &self,
        host: &Arc<Host>,
        markdown: &str,
        workspace: AutomationWorkspace,
        provider: String,
    ) -> IdeResult<AgentAutomation> {
        let parsed = parse_markdown(markdown)?;
        self.save(
            host,
            SaveAutomationInput {
                id: None,
                name: parsed.name,
                // Imported templates are always disabled by default for safety.
                enabled: false,
                prompt: AgentPrompt { text: parsed.prompt, ..Default::default() },
                workspace,
                continuity: AutomationContinuity::NewTask,
                provider,
                config: Vec::new(),
                permissions: AutomationPermissionMode::Assisted,
                mcp_overrides: Default::default(),
                skill_overrides: Default::default(),
                memory_overrides: None,
                trigger: parsed.trigger,
                allow_agent_schedule: parsed.allow_agent_schedule,
                clear_override: false,
                misfire_policy: None,
                disable_after_ms: parsed.disable_after_ms,
                max_runs: parsed.max_runs,
            },
        )
    }

    pub fn preview_schedule(&self, trigger: &AutomationTrigger, count: Option<u32>) -> IdeResult<Vec<f64>> {
        let n = count.unwrap_or(3).clamp(1, 10) as usize;
        preview_trigger_runs(trigger, self.now_ms(), n)
    }

    /// Previews up to `max_count` upcoming firing timestamps for MCP callers without altering the
    /// IPC command's `1..=10` clamp.
    pub fn preview_schedule_capped(
        &self,
        trigger: &AutomationTrigger,
        count: u32,
        max_count: u32,
    ) -> IdeResult<Vec<f64>> {
        let n = count.clamp(1, max_count) as usize;
        preview_trigger_runs(trigger, self.now_ms(), n)
    }

    /// Resolves a live per-session MCP capability nonce across all in-memory [`AgentManager`]s of
    /// `host` without touching disk or running claim reconciliation.
    pub fn resolve_mcp_caller(&self, host: &Host, session_nonce: &str) -> Option<ide_agent::McpCallerSession> {
        for p in host.projects() {
            if let Some(caller) = p.agents.resolve_mcp_session_nonce(session_nonce) {
                return Some(caller);
            }
        }
        if let Some(caller) =
            self.headless_agents.lock().values().find_map(|mgr| mgr.resolve_mcp_session_nonce(session_nonce))
        {
            return Some(caller);
        }
        if let Some(caller) =
            self.chat_agents.lock().as_ref().and_then(|mgr| mgr.resolve_mcp_session_nonce(session_nonce))
        {
            return Some(caller);
        }
        None
    }

    /// Routes a server-verified built-in `ide-mcp` invocation record back to the owning task's
    /// `AgentManager` (project window, headless scheduler, or ChatOnly manager).
    pub fn record_ide_mcp_invocation(&self, host: &Host, task_id: &str, record: ide_agent::McpInvocationRecord) {
        for p in host.projects() {
            if p.agents.record_ide_mcp_invocation(task_id, record.clone()) {
                return;
            }
        }
        let headless: Vec<Arc<ide_agent::AgentManager>> = self.headless_agents.lock().values().cloned().collect();
        for mgr in headless {
            if mgr.record_ide_mcp_invocation(task_id, record.clone()) {
                return;
            }
        }
        let chat = self.chat_agents.lock().clone();
        if let Some(mgr) = chat {
            let _ = mgr.record_ide_mcp_invocation(task_id, record);
        }
    }

    /// Unattended self-rescheduling invoked by `schedule_next_run` ONLY while `caller` is actively
    /// executing a scheduled turn of an [`AgentAutomation`] whose `allow_agent_schedule` is `true`.
    ///
    /// Keeps the user's `trigger` and `prompt` untouched, storing a one-time override
    /// (`next_run_override_ms` + `next_prompt_override`) consumed on the next firing. `done: true`
    /// clears any pending override and lets the regular `trigger` continue, leaving `Manual`
    /// automations idle.
    pub(crate) fn schedule_next_run_from_agent(
        &self,
        host: &Arc<Host>,
        caller: &ide_agent::McpCallerSession,
        schedule: Option<SelfScheduleTime>,
        next_prompt: Option<String>,
    ) -> IdeResult<AgentAutomation> {
        const MIN_SELF_SCHEDULE_DELAY_MS: f64 = 60_000.0;

        let Some(auto_id) = caller.active_automation_id.as_deref() else {
            return Err(IdeError::invalid(
                "schedule_next_run can only be called while an Agent Automation's scheduled run is actively executing; interactive turns cannot self-schedule",
            ));
        };

        let cleaned_prompt = next_prompt.map(|p| p.trim().to_owned()).filter(|p| !p.is_empty());

        let updated = self.with_mutated_state(|state| {
            let now = self.now_ms();
            let Some(auto) = state.automations.iter_mut().find(|a| a.id == auto_id) else {
                return Err(IdeError::not_found(format!("unknown automation '{auto_id}'")));
            };
            if !auto.allow_agent_schedule {
                return Err(IdeError::invalid(format!(
                    "Automation '{}' does not allow unattended self-scheduling; enable 'Allow agent to schedule its next run' in the automation settings",
                    auto.name
                )));
            }
            if !auto.enabled {
                return Err(IdeError::invalid("The automation is disabled; enable it before scheduling another run"));
            }

            let Some(schedule) = schedule else {
                auto.next_run_override_ms = None;
                auto.next_prompt_override = None;
                auto.next_run_ms = auto.trigger.next_run_after(now)?;
                if matches!(auto.trigger, AutomationTrigger::OneShot { .. }) && auto.next_run_ms.is_none() {
                    auto.enabled = false;
                }
                auto.updated_ms = now;
                return Ok((auto.clone(), true));
            };

            let target_ms = match schedule {
                SelfScheduleTime::After(delay_ms) => now + delay_ms,
                SelfScheduleTime::At(run_at_ms) => run_at_ms,
            };
            if !target_ms.is_finite() || target_ms < now + MIN_SELF_SCHEDULE_DELAY_MS {
                return Err(IdeError::invalid("next run must be at least 60 seconds in the future"));
            }

            check_workspace_trust(host, &auto.workspace).map_err(IdeError::invalid)?;

            if let Some(max) = auto.max_runs
                && auto.run_count >= max
            {
                return Err(IdeError::invalid(format!(
                    "Automation '{}' reached its maxRuns limit ({max}); further runs cannot be scheduled",
                    auto.name
                )));
            }
            if let Some(exp) = auto.disable_after_ms
                && target_ms >= exp
            {
                return Err(IdeError::invalid(format!(
                    "Requested next run exceeds the disableAfter date of automation '{}'",
                    auto.name
                )));
            }

            auto.next_run_override_ms = Some(target_ms);
            auto.next_prompt_override = cleaned_prompt;
            auto.next_run_ms = Some(target_ms);
            auto.updated_ms = now;
            Ok((auto.clone(), true))
        })?;

        self.sync_boot_service(host);
        self.notify.notify_waiters();
        self.broadcast_changed(host);
        Ok(updated)
    }

    // -----------------------------------------------------------------------
    // In-Session Schedules (`Send Later` and `/loop`)
    // -----------------------------------------------------------------------

    pub fn create_session_schedule(
        &self,
        host: &Arc<Host>,
        project_root: PathBuf,
        input: CreateSessionScheduleInput,
    ) -> IdeResult<SessionSchedule> {
        if input.task_id.trim().is_empty() {
            return Err(IdeError::invalid("task id is required"));
        }
        if input.prompt.text.trim().is_empty() && input.prompt.images.is_empty() {
            return Err(IdeError::invalid("scheduled prompt cannot be empty"));
        }
        let now = self.now_ms();
        let (kind, next_run_ms) = match input.kind {
            SessionScheduleKind::SendLater { run_at_ms } => {
                if !run_at_ms.is_finite() || run_at_ms <= 0.0 {
                    return Err(IdeError::invalid("invalid Send Later timestamp"));
                }
                (SessionScheduleKind::SendLater { run_at_ms }, run_at_ms.max(now + 100.0))
            }
            SessionScheduleKind::Loop { interval_secs } => {
                if interval_secs == 0 || interval_secs > 7 * 86_400 {
                    return Err(IdeError::invalid("loop interval must be between 1s and 7d"));
                }
                let next = now + (interval_secs as f64) * 1000.0;
                (SessionScheduleKind::Loop { interval_secs }, next)
            }
        };
        let canon_root = ide_core::canonicalize(&project_root).unwrap_or(project_root);
        let _ = host.trust.reload();
        if !host.trust.window_trusted(&canon_root).unwrap_or(false) {
            return Err(IdeError::invalid("Trust the project before scheduling turns in it"));
        }
        let schedule = SessionSchedule {
            id: format!("ssched_{}", &uuid::Uuid::new_v4().simple().to_string()[..12]),
            task_id: input.task_id,
            project_root: IpcPath(canon_root),
            prompt: input.prompt,
            kind,
            paused: false,
            paused_reason: None,
            claimed_occurrence_id: None,
            claimed_by_instance: None,
            claimed_by_pid: None,
            next_run_ms,
            runs: 0,
            created_ms: now,
        };
        self.with_mutated_state(|state| {
            state.session_schedules.push(schedule.clone());
            Ok(((), true))
        })?;
        self.notify.notify_waiters();
        self.broadcast_changed(host);
        Ok(schedule)
    }

    pub fn set_session_schedule_paused(&self, host: &Arc<Host>, id: &str, paused: bool) -> IdeResult<SessionSchedule> {
        let now = self.now_ms();
        let updated = self.with_mutated_state(|state| {
            let Some(item) = state.session_schedules.iter_mut().find(|s| s.id == id) else {
                return Err(IdeError::not_found(format!("unknown session schedule '{id}'")));
            };
            if !paused {
                let _ = host.trust.reload();
                if !host.trust.window_trusted(&item.project_root.0).unwrap_or(false) {
                    return Err(IdeError::invalid("Trust the project before resuming a scheduled message"));
                }
            }
            item.paused = paused;
            item.paused_reason = None;
            if !paused
                && let SessionScheduleKind::Loop { interval_secs } = item.kind
                && item.next_run_ms <= now
            {
                item.next_run_ms = now + (interval_secs as f64) * 1000.0;
            }
            Ok((item.clone(), true))
        })?;
        self.notify.notify_waiters();
        self.broadcast_changed(host);
        Ok(updated)
    }

    pub fn delete_session_schedule(&self, host: &Arc<Host>, id: &str) -> IdeResult<()> {
        self.with_mutated_state(|state| {
            let before = state.session_schedules.len();
            state.session_schedules.retain(|s| s.id != id);
            if state.session_schedules.len() == before {
                return Err(IdeError::not_found(format!("unknown session schedule '{id}'")));
            }
            Ok(((), true))
        })?;
        self.notify.notify_waiters();
        self.broadcast_changed(host);
        Ok(())
    }

    pub async fn run_session_schedule_now(self: &Arc<Self>, host: &Arc<Host>, id: &str) -> IdeResult<()> {
        {
            self.reload_from_disk();
            let state = self.state.lock();
            if let Some(sess) = state.session_schedules.iter().find(|s| s.id == id) {
                crate::ai_policy::require(&sess.project_root.0)?;
            }
        }
        self.ensure_owner_active(host);
        let now = self.now_ms();
        let claimed = self.with_mutated_state_and_claims(|state, in_flight, delta| {
            let _ = self.reconcile_abandoned_locked(state, &in_flight.runs, &in_flight.sessions, now);
            let Some(sess) = state.session_schedules.iter_mut().find(|s| s.id == id) else {
                return Err(IdeError::not_found(format!("unknown session schedule '{id}'")));
            };
            if sess.claimed_occurrence_id.is_some() {
                return Err(IdeError::new(ErrorKind::AlreadyExists, "scheduled message is already being delivered"));
            }
            let occ_id = match sess.kind {
                SessionScheduleKind::SendLater { .. } => format!("ssched:{}:{:.0}", sess.id, sess.next_run_ms),
                SessionScheduleKind::Loop { interval_secs } => {
                    sess.next_run_ms = now + (interval_secs as f64) * 1000.0;
                    format!("ssched-manual:{}:{}", sess.id, uuid::Uuid::new_v4().simple())
                }
            };
            sess.claimed_occurrence_id = Some(occ_id);
            sess.claimed_by_instance = Some(self.owner.instance_id.clone());
            sess.claimed_by_pid = Some(std::process::id());
            delta.add_sessions.push(sess.id.clone());
            Ok((sess.clone(), true))
        })?;
        self.deliver_claimed_session_schedule(host, claimed, true).await
    }

    // -----------------------------------------------------------------------
    // Execution Engine (Manual + Scheduled + Watcher + Worktree Auto-GC)
    // -----------------------------------------------------------------------

    /// Manually runs automation `id` immediately. If a non-parallelizable run of `id` is
    /// already active (`Local` checkout or `SameTask`), returns that active run idempotently.
    pub async fn run_now(self: &Arc<Self>, host: &Arc<Host>, id: &str) -> IdeResult<AutomationRun> {
        if let Some(auto) = self.get(id) {
            crate::ai_policy::require_workspace(&auto.workspace)?;
        }
        self.ensure_owner_active(host);
        match self.claim_manual_run(id)? {
            ManualClaimOutcome::ExistingActive(active) => Ok(*active),
            ManualClaimOutcome::Claimed(work) => self.execute_claimed_run(host, *work).await,
        }
    }

    /// Evaluates one scheduler tick immediately, claiming due runs and advancing schedules
    /// atomically inside a single `state.lock` transaction keyed by occurrence ID.
    pub async fn tick_once(self: &Arc<Self>, host: &Arc<Host>) {
        if self.headless_worker_mode.load(Ordering::Acquire)
            && (self.worker_stop_requested() || !host.global_settings.reload().agents.automations.auto_start_service)
        {
            self.release_lease();
            return;
        }
        if !self.try_acquire_lease() {
            return;
        }
        if !self.is_ready_for_scheduled_work() {
            return;
        }
        self.ensure_owner_active(host);

        let now = self.now_ms();
        let default_misfire = host.global_settings.effective().agents.automations.misfire_policy;
        let misfire_threshold = self.misfire_threshold_ms.load(Ordering::Acquire) as f64;

        let tick_claim = self.with_mutated_state_and_claims(|state, in_flight, delta| {
            let mut mutated = self.reconcile_abandoned_locked(state, &in_flight.runs, &in_flight.sessions, now);
            let mut disabled_any = false;
            let mut claimed_runs: Vec<ClaimedRunWork> = Vec::new();
            let mut claimed_sessions: Vec<SessionSchedule> = Vec::new();

            let auto_len = state.automations.len();
            for idx in 0..auto_len {
                if !state.automations[idx].enabled {
                    continue;
                }
                if crate::ai_policy::workspace_disabled_reason(&state.automations[idx].workspace).is_some() {
                    continue;
                }
                let expired_date = state.automations[idx].disable_after_ms.is_some_and(|exp| now >= exp);
                let expired_runs =
                    state.automations[idx].max_runs.is_some_and(|max| state.automations[idx].run_count >= max);
                if expired_date || expired_runs {
                    state.automations[idx].enabled = false;
                    state.automations[idx].next_run_ms = None;
                    state.automations[idx].next_run_override_ms = None;
                    state.automations[idx].next_prompt_override = None;
                    state.automations[idx].updated_ms = now;
                    mutated = true;
                    disabled_any = true;
                    continue;
                }
                let Some(scheduled_for) = state.automations[idx].next_run_ms else { continue };
                if scheduled_for > now {
                    continue;
                }

                let auto_id = state.automations[idx].id.clone();
                let occurrence_id = format!("auto:{auto_id}:{scheduled_for:.0}");
                let late_ms = now - scheduled_for;
                let is_misfire = late_ms >= misfire_threshold;
                let policy = state.automations[idx].misfire_policy.unwrap_or(default_misfire);
                let skip_misfire = is_misfire && policy == AutomationMisfirePolicy::Skip;
                // Idempotency by stable occurrence_id + single active scheduled slot per automation.
                let duplicate_occ =
                    state.runs.iter().any(|r| r.occurrence_id.as_deref() == Some(occurrence_id.as_str()));
                let already_active = state.runs.iter().any(|r| {
                    r.automation_id == auto_id
                        && matches!(r.status, AutomationRunStatus::Running | AutomationRunStatus::NeedsInput)
                });
                let will_launch = !skip_misfire && !duplicate_occ && !already_active;

                // Consume any one-time agent override and advance the underlying regular schedule
                // past `now` inside the same `state.lock` transaction as the claim.
                let had_override = state.automations[idx].next_run_override_ms.take().is_some();
                let override_prompt = state.automations[idx].next_prompt_override.take();
                let allow_self_sched = state.automations[idx].allow_agent_schedule;
                match &state.automations[idx].trigger {
                    AutomationTrigger::OneShot { run_at_ms } if *run_at_ms > now => {
                        state.automations[idx].next_run_ms = Some(*run_at_ms);
                    }
                    AutomationTrigger::OneShot { .. } if allow_self_sched && (will_launch || already_active) => {
                        // Keep self-scheduling OneShot enabled while its run executes so the agent
                        // can call `schedule_next_run`; `finish_run` disables it if no follow-up
                        // override is scheduled.
                        state.automations[idx].next_run_ms = None;
                    }
                    AutomationTrigger::OneShot { .. } => {
                        state.automations[idx].enabled = false;
                        state.automations[idx].next_run_ms = None;
                        disabled_any = true;
                    }
                    AutomationTrigger::Manual => {
                        state.automations[idx].next_run_ms = None;
                        if had_override {
                            disabled_any = true;
                        }
                    }
                    trigger => {
                        state.automations[idx].next_run_ms = trigger.next_run_after(now).ok().flatten();
                    }
                }
                state.automations[idx].updated_ms = now;
                mutated = true;

                if !will_launch {
                    continue;
                }

                let work = allocate_claimed_run_locked(
                    state,
                    idx,
                    AutomationRunOrigin::Scheduled { scheduled_for_ms: scheduled_for, catch_up: is_misfire },
                    occurrence_id,
                    override_prompt,
                    &self.owner.instance_id,
                    now,
                    &mut disabled_any,
                );
                delta.add_runs.push(work.run.id.clone());
                claimed_runs.push(work);
            }

            for sess in state.session_schedules.iter_mut() {
                if sess.paused || sess.claimed_occurrence_id.is_some() || sess.next_run_ms > now {
                    continue;
                }
                if !crate::ai_policy::enabled_for_root(&sess.project_root.0) {
                    continue;
                }
                let occ_id = format!("ssched:{}:{:.0}", sess.id, sess.next_run_ms);
                sess.claimed_occurrence_id = Some(occ_id);
                sess.claimed_by_instance = Some(self.owner.instance_id.clone());
                sess.claimed_by_pid = Some(std::process::id());
                if let SessionScheduleKind::Loop { interval_secs } = sess.kind {
                    sess.next_run_ms = now + (interval_secs as f64) * 1000.0;
                }
                delta.add_sessions.push(sess.id.clone());
                mutated = true;
                claimed_sessions.push(sess.clone());
            }

            Ok(((claimed_runs, claimed_sessions, mutated, disabled_any), mutated))
        });

        let Ok((claimed_runs, claimed_sessions, mutated, disabled_any)) = tick_claim else {
            return;
        };

        if disabled_any && claimed_runs.is_empty() && claimed_sessions.is_empty() {
            self.sync_boot_service(host);
        }
        if mutated {
            self.broadcast_changed(host);
        }

        for work in claimed_runs {
            if let Err(e) = self.execute_claimed_run(host, work).await {
                tracing::warn!("scheduled automation run failed to execute: {e}");
            }
        }

        for sess in claimed_sessions {
            let _ = self.deliver_claimed_session_schedule(host, sess, false).await;
        }

        self.sweep_idle_headless_agents(host);
    }

    async fn deliver_claimed_session_schedule(
        &self,
        host: &Arc<Host>,
        sess: SessionSchedule,
        is_manual: bool,
    ) -> IdeResult<()> {
        let sess_id = sess.id.clone();
        if let Some(reason) = crate::ai_policy::disabled_reason(&sess.project_root.0) {
            self.release_session_claim_on_error(host, &sess, &reason, false);
            return Err(IdeError::invalid(reason));
        }
        // Re-read persisted trust right before dispatching Send Later or /loop.
        let _ = host.trust.reload();
        if !host.trust.window_trusted(&sess.project_root.0).unwrap_or(false) {
            let reason = format!("Paused: project {} is not trusted (Restricted Mode).", sess.project_root.0.display());
            let _ = self.with_mutated_state_and_claims(|state, _, delta| {
                delta.remove_sessions.push(sess_id.clone());
                if let Some(found) = state.session_schedules.iter_mut().find(|s| s.id == sess_id) {
                    found.claimed_occurrence_id = None;
                    found.claimed_by_instance = None;
                    found.claimed_by_pid = None;
                    found.paused = true;
                    found.paused_reason = Some(reason.clone());
                    return Ok(((), true));
                }
                Ok(((), false))
            });
            self.sync_boot_service(host);
            self.broadcast_changed(host);
            self.emit_root_notify(
                host,
                Some(&sess.project_root.0),
                NotifyLevel::Warning,
                "Scheduled session turn paused".into(),
                Some(reason.clone()),
            );
            return Err(IdeError::invalid(reason));
        }

        let agents = match self.resolve_project_agents(host, &sess.project_root.0) {
            Ok(a) => a,
            Err(err) => {
                self.release_session_claim_on_error(host, &sess, &err.to_string(), false);
                return Err(err);
            }
        };

        let Some(snap) = agents.task_snapshot(&sess.task_id) else {
            // Task was deleted; clean up its orphaned session schedule.
            let _ = self.with_mutated_state_and_claims(|state, _, delta| {
                delta.remove_sessions.push(sess_id.clone());
                let before = state.session_schedules.len();
                state.session_schedules.retain(|s| s.id != sess_id);
                Ok(((), state.session_schedules.len() != before))
            });
            self.sync_boot_service(host);
            self.broadcast_changed(host);
            return Ok(());
        };
        if snap.status == AgentStatus::Archived {
            let reason = "Paused: conversation is archived.".to_owned();
            let _ = self.with_mutated_state_and_claims(|state, _, delta| {
                delta.remove_sessions.push(sess_id.clone());
                if let Some(found) = state.session_schedules.iter_mut().find(|s| s.id == sess_id) {
                    found.claimed_occurrence_id = None;
                    found.claimed_by_instance = None;
                    found.claimed_by_pid = None;
                    found.paused = true;
                    found.paused_reason = Some(reason.clone());
                    return Ok(((), true));
                }
                Ok(((), false))
            });
            self.sync_boot_service(host);
            self.broadcast_changed(host);
            return Ok(());
        }
        if !is_manual
            && matches!(sess.kind, SessionScheduleKind::Loop { .. })
            && matches!(snap.status, AgentStatus::Starting | AgentStatus::Running | AgentStatus::NeedsInput)
        {
            let _ = self.with_mutated_state_and_claims(|state, _, delta| {
                delta.remove_sessions.push(sess_id.clone());
                if let Some(found) = state.session_schedules.iter_mut().find(|s| s.id == sess_id) {
                    found.claimed_occurrence_id = None;
                    found.claimed_by_instance = None;
                    found.claimed_by_pid = None;
                    return Ok(((), true));
                }
                Ok(((), false))
            });
            self.sync_boot_service(host);
            return Ok(());
        }

        let sched_meta = ScheduledTurnMeta {
            permissions: None,
            extra_choices: Vec::new(),
            automation_id: None,
            session_schedule_id: Some(sess_id.clone()),
        };

        // `prompt_scheduled` enforces the interactive approval ceiling immediately when idle AND
        // carries `ScheduledTurnMeta` through `AgentTask::queue` when busy so trust + ceiling are
        // re-checked right before dispatch!
        match agents.prompt_scheduled(&sess.task_id, sess.prompt.clone(), sched_meta).await {
            Ok(()) => {
                let changed = self
                    .with_mutated_state_and_claims(|state, _, delta| {
                        delta.remove_sessions.push(sess_id.clone());
                        let Some(idx) = state.session_schedules.iter().position(|s| s.id == sess_id) else {
                            return Ok((false, false));
                        };
                        match state.session_schedules[idx].kind {
                            SessionScheduleKind::SendLater { .. } => {
                                state.session_schedules.remove(idx);
                            }
                            SessionScheduleKind::Loop { .. } => {
                                state.session_schedules[idx].claimed_occurrence_id = None;
                                state.session_schedules[idx].claimed_by_instance = None;
                                state.session_schedules[idx].claimed_by_pid = None;
                                state.session_schedules[idx].paused_reason = None;
                                state.session_schedules[idx].runs += 1;
                            }
                        }
                        Ok((true, true))
                    })
                    .unwrap_or(false);
                self.sync_boot_service(host);
                if changed {
                    self.broadcast_changed(host);
                }
                Ok(())
            }
            Err(err) => {
                // Pause BOTH SendLater and Loop when permission ceiling or dispatch guard fails!
                self.release_session_claim_on_error(host, &sess, &err.to_string(), true);
                Err(err)
            }
        }
    }

    fn release_session_claim_on_error(
        &self,
        host: &Arc<Host>,
        sess: &SessionSchedule,
        err_msg: &str,
        pause_loop_too: bool,
    ) {
        let paused_sched = self
            .with_mutated_state_and_claims(|state, _, delta| {
                delta.remove_sessions.push(sess.id.clone());
                if let Some(found) = state.session_schedules.iter_mut().find(|s| s.id == sess.id) {
                    found.claimed_occurrence_id = None;
                    found.claimed_by_instance = None;
                    found.claimed_by_pid = None;
                    if pause_loop_too || matches!(found.kind, SessionScheduleKind::SendLater { .. }) {
                        found.paused = true;
                        found.paused_reason = Some(err_msg.to_owned());
                        return Ok((true, true));
                    }
                    return Ok((false, true));
                }
                Ok((false, false))
            })
            .unwrap_or(false);
        self.sync_boot_service(host);
        self.broadcast_changed(host);
        let title = if paused_sched { "Scheduled session turn paused" } else { "Session loop delivery failed" };
        self.emit_root_notify(
            host,
            Some(&sess.project_root.0),
            NotifyLevel::Warning,
            title.into(),
            Some(err_msg.to_owned()),
        );
    }

    /// Pauses the owning automation or session schedule when a queued scheduled turn is blocked at
    /// dispatch time (e.g. project entered Restricted Mode while the previous turn was still running,
    /// or the provider rejected the required approval ceiling).
    pub fn pause_blocked_scheduled_turn(&self, host: &Host, meta: &ScheduledTurnMeta, reason: &str) {
        self.pause_blocked_scheduled_turn_raw(
            &host.config_dir,
            &host.data_dir,
            host.home_dir().as_deref(),
            None,
            meta,
            reason,
        );
        self.broadcast_changed(host);
        self.emit_root_notify(
            host,
            None,
            NotifyLevel::Warning,
            "Scheduled turn paused".into(),
            Some(reason.to_owned()),
        );
    }

    pub fn pause_blocked_scheduled_turn_raw(
        &self,
        config_dir: &Path,
        data_dir: &Path,
        home_dir: Option<&Path>,
        sink: Option<&ide_core::SharedSink>,
        meta: &ScheduledTurnMeta,
        reason: &str,
    ) {
        let now = self.now_ms();
        let changed = self
            .with_mutated_state(|state| {
                let mut mutated = false;
                if let Some(auto_id) = meta.automation_id.as_deref()
                    && let Some(auto) = state.automations.iter_mut().find(|a| a.id == auto_id)
                    && (auto.enabled || auto.paused_reason.as_deref() != Some(reason))
                {
                    auto.enabled = false;
                    auto.next_run_ms = None;
                    auto.next_run_override_ms = None;
                    auto.next_prompt_override = None;
                    auto.paused_reason = Some(reason.to_owned());
                    auto.updated_ms = now;
                    mutated = true;
                }
                if let Some(sess_id) = meta.session_schedule_id.as_deref()
                    && let Some(sess) = state.session_schedules.iter_mut().find(|s| s.id == sess_id)
                    && (!sess.paused || sess.paused_reason.as_deref() != Some(reason))
                {
                    sess.paused = true;
                    sess.paused_reason = Some(reason.to_owned());
                    mutated = true;
                }
                Ok((mutated, mutated))
            })
            .unwrap_or(false);
        if changed {
            let settings = ide_workspace::SettingsStore::load(config_dir, None).effective().agents.automations;
            let (has_enabled, has_live_claims) = {
                let state = self.state.lock();
                let in_flight = self.in_flight.lock();
                let has_enabled = state.automations.iter().any(is_actively_scheduled);
                let live_runs = state
                    .runs
                    .iter()
                    .any(|r| matches!(r.status, AutomationRunStatus::Running | AutomationRunStatus::NeedsInput));
                let live_sess = state.session_schedules.iter().any(|s| s.claimed_occurrence_id.is_some());
                let local_claims = !in_flight.runs.is_empty() || !in_flight.sessions.is_empty();
                (has_enabled, live_runs || live_sess || local_claims)
            };
            if !(settings.auto_start_service && !has_enabled && has_live_claims) {
                let should_register = settings.auto_start_service && has_enabled;
                let base_dir = data_dir.parent().unwrap_or(data_dir);
                let _ = self.boot.sync(home_dir, base_dir, should_register);
            }
            if let Some(sink) = sink {
                sink.emit(IdeEvent::AutomationsChanged);
            }
        }
        if let Some(sink) = sink {
            sink.emit(IdeEvent::Notify {
                level: NotifyLevel::Warning,
                title: "Scheduled turn paused".into(),
                body: Some(reason.to_owned()),
            });
        }
    }

    fn claim_manual_run(&self, automation_id: &str) -> IdeResult<ManualClaimOutcome> {
        let now = self.now_ms();
        self.with_mutated_state_and_claims(|state, in_flight, delta| {
            let reconciled = self.reconcile_abandoned_locked(state, &in_flight.runs, &in_flight.sessions, now);
            let Some(auto_idx) = state.automations.iter().position(|a| a.id == automation_id) else {
                return Err(IdeError::not_found(format!("unknown automation '{automation_id}'")));
            };
            let single_slot = state.automations[auto_idx].continuity == AutomationContinuity::SameTask
                || matches!(
                    state.automations[auto_idx].workspace,
                    AutomationWorkspace::Project { isolation: Isolation::Local, .. } | AutomationWorkspace::ChatOnly
                );
            if single_slot
                && let Some(existing) = state
                    .runs
                    .iter()
                    .find(|r| {
                        r.automation_id == automation_id
                            && matches!(r.status, AutomationRunStatus::Running | AutomationRunStatus::NeedsInput)
                    })
                    .cloned()
            {
                return Ok((ManualClaimOutcome::ExistingActive(Box::new(existing)), reconciled));
            }

            let occ_id = format!("manual:{automation_id}:{}", uuid::Uuid::new_v4().simple());
            let had_override = state.automations[auto_idx].next_run_override_ms.take().is_some();
            let override_prompt = state.automations[auto_idx].next_prompt_override.take();
            if had_override && state.automations[auto_idx].enabled {
                let regular_next = state.automations[auto_idx].trigger.next_run_after(now).ok().flatten();
                match &state.automations[auto_idx].trigger {
                    AutomationTrigger::OneShot { .. } if regular_next.is_none() => {
                        if !state.automations[auto_idx].allow_agent_schedule {
                            state.automations[auto_idx].enabled = false;
                        }
                        state.automations[auto_idx].next_run_ms = None;
                    }
                    _ => {
                        state.automations[auto_idx].next_run_ms = regular_next;
                    }
                }
            }
            let mut disabled_max = false;
            let work = allocate_claimed_run_locked(
                state,
                auto_idx,
                AutomationRunOrigin::Manual,
                occ_id,
                override_prompt,
                &self.owner.instance_id,
                now,
                &mut disabled_max,
            );
            delta.add_runs.push(work.run.id.clone());
            Ok((ManualClaimOutcome::Claimed(Box::new(work)), true))
        })
    }

    async fn execute_claimed_run(self: &Arc<Self>, host: &Arc<Host>, work: ClaimedRunWork) -> IdeResult<AutomationRun> {
        let ClaimedRunWork { auto, run, evicted_worktree_tasks } = work;
        if let Some(reason) = crate::ai_policy::workspace_disabled_reason(&auto.workspace) {
            return self.finish_run_host(
                host,
                &run.id,
                AutomationRunStatus::Failed,
                Some(reason),
                true,
                0,
                0,
                None,
                None,
                false,
            );
        }
        self.broadcast_changed(host);

        if !evicted_worktree_tasks.is_empty() {
            let svc = self.clone();
            let weak_host = Arc::downgrade(host);
            host.runtime.spawn(async move {
                if let Some(h) = weak_host.upgrade() {
                    for (proj_root, tid) in evicted_worktree_tasks {
                        if let Some(root) = proj_root
                            && let Ok(mgr) = svc.resolve_project_agents(&h, &root)
                        {
                            let _ = mgr.clean_task_worktree(&tid, false).await;
                        }
                    }
                }
            });
        }

        let run_id = run.id.clone();
        let run_number = run.run_number;

        // Re-read persisted trust and verify both project trust AND canonical Git repository root
        // trust right before launching any project-scoped run.
        if let Err(reason) = check_workspace_trust(host, &auto.workspace) {
            let now = self.now_ms();
            let _ = self.with_mutated_state(|state| {
                if let Some(stored) = state.automations.iter_mut().find(|a| a.id == auto.id)
                    && stored.enabled
                {
                    stored.enabled = false;
                    stored.next_run_ms = None;
                    stored.next_run_override_ms = None;
                    stored.next_prompt_override = None;
                    stored.paused_reason = Some(reason.clone());
                    stored.updated_ms = now;
                    return Ok(((), true));
                }
                Ok(((), false))
            });
            let failed = self.finish_run_host(
                host,
                &run_id,
                AutomationRunStatus::Failed,
                Some(reason.clone()),
                true,
                0,
                0,
                None,
                None,
                false,
            )?;
            self.emit_project_notify(
                host,
                &auto,
                NotifyLevel::Warning,
                format!("Automation paused: {}", auto.name),
                Some(reason),
            );
            return Ok(failed);
        }

        let agents = match &auto.workspace {
            AutomationWorkspace::Project { root, .. } => match self.resolve_project_agents(host, &root.0) {
                Ok(m) => m,
                Err(err) => {
                    return self.finish_run_host(
                        host,
                        &run_id,
                        AutomationRunStatus::Failed,
                        Some(err.to_string()),
                        true,
                        0,
                        0,
                        None,
                        None,
                        false,
                    );
                }
            },
            AutomationWorkspace::ChatOnly => match self.resolve_chat_agents(host) {
                Ok(m) => m,
                Err(err) => {
                    return self.finish_run_host(
                        host,
                        &run_id,
                        AutomationRunStatus::Failed,
                        Some(err.to_string()),
                        true,
                        0,
                        0,
                        None,
                        None,
                        false,
                    );
                }
            },
        };

        let (scheduled_for_ms, catch_up) = match &run.origin {
            AutomationRunOrigin::Manual => (None, false),
            AutomationRunOrigin::Scheduled { scheduled_for_ms, catch_up } => (Some(*scheduled_for_ms), *catch_up),
        };
        let task_meta = AgentTaskAutomation {
            automation_id: auto.id.clone(),
            automation_name: auto.name.clone(),
            run_id: run_id.clone(),
            run_number,
            trigger_summary: auto.trigger.summary(),
            permissions: Some(auto.permissions),
            scheduled_for_ms,
            catch_up,
        };

        // Reuse existing SameTask conversation if still valid, re-applying current permission ceiling!
        let reused_task = if auto.continuity == AutomationContinuity::SameTask {
            auto.last_task_id
                .as_deref()
                .and_then(|tid| agents.task_snapshot(tid))
                .filter(|t| t.status != AgentStatus::Archived)
        } else {
            None
        };

        if let Some(existing_task) = reused_task {
            if matches!(run.origin, AutomationRunOrigin::Scheduled { .. }) && !existing_task.queue.is_empty() {
                return self.finish_run_host(
                    host,
                    &run_id,
                    AutomationRunStatus::Completed,
                    None,
                    false,
                    0,
                    0,
                    Some(existing_task.id),
                    existing_task.branch,
                    false,
                );
            }

            let attached =
                self.attach_run_task(host, &auto.id, &run_id, &existing_task.id, existing_task.branch.clone())?;
            let _ = agents.set_task_automation(&existing_task.id, Some(task_meta));
            let sched_meta = ScheduledTurnMeta {
                permissions: Some(auto.permissions),
                extra_choices: auto.config.clone(),
                automation_id: Some(auto.id.clone()),
                session_schedule_id: None,
            };
            if let Err(err) = agents.prompt_scheduled(&existing_task.id, auto.prompt.clone(), sched_meta).await {
                let err_msg = err.to_string();
                self.pause_blocked_scheduled_turn(
                    host,
                    &ScheduledTurnMeta {
                        permissions: Some(auto.permissions),
                        extra_choices: Vec::new(),
                        automation_id: Some(auto.id.clone()),
                        session_schedule_id: None,
                    },
                    &err_msg,
                );
                return self.finish_run_host(
                    host,
                    &run_id,
                    AutomationRunStatus::Failed,
                    Some(err_msg),
                    true,
                    0,
                    0,
                    Some(existing_task.id),
                    None,
                    false,
                );
            }

            self.spawn_run_watcher(host, agents, auto, run_id, existing_task.id);
            return Ok(attached);
        }

        let (isolation, base, target_root) = match &auto.workspace {
            AutomationWorkspace::Project { root, isolation, base, .. } => {
                (*isolation, base.clone(), Some(root.clone()))
            }
            AutomationWorkspace::ChatOnly => (Isolation::Local, None, None),
        };

        let title = if auto.continuity == AutomationContinuity::SameTask {
            auto.name.clone()
        } else {
            format!("{} (#{run_number})", auto.name)
        };
        let created = agents
            .create_automated(
                NewAgentTask {
                    project_root: target_root,
                    prompt: auto.prompt.clone(),
                    provider: auto.provider.clone(),
                    config: auto.config.clone(),
                    isolation,
                    base,
                    worktree_path: None,
                    mcp_overrides: auto.mcp_overrides.clone(),
                    skill_overrides: auto.skill_overrides.clone(),
                    memory_overrides: auto.memory_overrides.clone(),
                    idle: false,
                    ephemeral: false,
                    prompt_optimization: false,
                    swarm: false,
                },
                title,
                task_meta,
            )
            .await;

        match created {
            Ok(task) => {
                let attached = self.attach_run_task(host, &auto.id, &run_id, &task.id, task.branch.clone())?;
                self.spawn_run_watcher(host, agents, auto, run_id, task.id);
                Ok(attached)
            }
            Err(err) => self.finish_run_host(
                host,
                &run_id,
                AutomationRunStatus::Failed,
                Some(err.to_string()),
                true,
                0,
                0,
                None,
                None,
                false,
            ),
        }
    }

    fn attach_run_task(
        &self,
        host: &Host,
        automation_id: &str,
        run_id: &str,
        task_id: &str,
        branch: Option<String>,
    ) -> IdeResult<AutomationRun> {
        let updated = self.with_mutated_state(|state| {
            if let Some(stored) = state.automations.iter_mut().find(|a| a.id == automation_id) {
                stored.last_task_id = Some(task_id.to_owned());
            }
            let run = state
                .runs
                .iter_mut()
                .find(|r| r.id == run_id)
                .ok_or_else(|| IdeError::not_found(format!("unknown automation run '{run_id}'")))?;
            run.task_id = Some(task_id.to_owned());
            if branch.is_some() {
                run.branch = branch;
            }
            Ok((run.clone(), true))
        })?;
        self.broadcast_changed(host);
        Ok(updated)
    }

    fn spawn_run_watcher(
        self: &Arc<Self>,
        host: &Arc<Host>,
        agents: Arc<AgentManager>,
        auto: AgentAutomation,
        run_id: String,
        task_id: String,
    ) {
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<AgentEvent>();
        let sub_key = format!("__automation_watch_{run_id}");
        let initial_tasks = agents.subscribe_as(
            &sub_key,
            Arc::new(move |ev| {
                let _ = tx.send(ev);
            }),
        );
        let svc = self.clone();
        let weak_host = Arc::downgrade(host);
        host.runtime.spawn(async move {
            // Check initial snapshot first in case a fast mock/local agent finished before subscribe.
            if let Some(initial) = initial_tasks.into_iter().find(|t| t.id == task_id)
                && svc.handle_watched_task(&weak_host, &agents, &auto, &run_id, &initial).await
            {
                agents.unsubscribe(&sub_key);
                return;
            }
            while let Some(ev) = rx.recv().await {
                match ev {
                    AgentEvent::Task { task } if task.id == task_id => {
                        if svc.handle_watched_task(&weak_host, &agents, &auto, &run_id, &task).await {
                            break;
                        }
                    }
                    AgentEvent::Removed { id } if id == task_id => {
                        svc.finish_run(&weak_host, &run_id, AutomationRunStatus::Cancelled, None, 0, 0, None, false);
                        break;
                    }
                    _ => {}
                }
            }
            agents.unsubscribe(&sub_key);
        });
    }

    /// Returns `true` when the run has reached a terminal state.
    async fn handle_watched_task(
        self: &Arc<Self>,
        weak_host: &Weak<Host>,
        agents: &Arc<AgentManager>,
        auto: &AgentAutomation,
        run_id: &str,
        task: &AgentTask,
    ) -> bool {
        match task.status {
            AgentStatus::Starting | AgentStatus::Running => {
                self.update_live_run_status(weak_host, run_id, AutomationRunStatus::Running, false);
                false
            }
            AgentStatus::NeedsInput => {
                let changed_to_input =
                    self.update_live_run_status(weak_host, run_id, AutomationRunStatus::NeedsInput, true);
                if changed_to_input && let Some(host) = weak_host.upgrade() {
                    self.emit_project_notify(
                        &host,
                        auto,
                        NotifyLevel::Warning,
                        format!("Automation waiting for input: {}", auto.name),
                        Some("Open the session in Agents to review and approve the pending action.".into()),
                    );
                }
                false
            }
            AgentStatus::Ready if task.interrupted.is_some() => {
                self.finish_run(
                    weak_host,
                    run_id,
                    AutomationRunStatus::Failed,
                    Some("Run was interrupted before completing".into()),
                    0,
                    0,
                    task.branch.clone(),
                    false,
                );
                true
            }
            AgentStatus::Ready => {
                let mut added = 0u32;
                let mut removed = 0u32;
                let mut worktree_cleaned = false;
                if let Ok(grouped) = agents.grouped_changes(&task.id).await {
                    for ch in &grouped.uncommitted {
                        added = added.saturating_add(ch.added);
                        removed = removed.saturating_add(ch.removed);
                    }
                    for commit in &grouped.commits {
                        for ch in &commit.files {
                            added = added.saturating_add(ch.added);
                            removed = removed.saturating_add(ch.removed);
                        }
                    }
                    let is_clean = grouped.uncommitted.is_empty() && grouped.commits.is_empty();
                    let auto_clean_wanted = match &auto.workspace {
                        AutomationWorkspace::Project {
                            isolation: Isolation::Worktree, auto_clean_worktree, ..
                        } => {
                            *auto_clean_worktree
                                && weak_host.upgrade().is_none_or(|h| {
                                    h.global_settings.effective().agents.automations.auto_clean_worktrees
                                })
                        }
                        _ => false,
                    };
                    if is_clean && auto_clean_wanted && auto.continuity == AutomationContinuity::NewTask {
                        worktree_cleaned = agents.clean_task_worktree(&task.id, true).await.unwrap_or(false);
                    }
                }
                if !worktree_cleaned
                    && auto.continuity == AutomationContinuity::NewTask
                    && matches!(auto.workspace, AutomationWorkspace::Project { isolation: Isolation::Worktree, .. })
                    && let Some(host) = weak_host.upgrade()
                {
                    // Prune before marking the new run Completed so observers immediately see the cap invariant.
                    self.prune_excess_dirty_worktrees(&host, agents, &auto.id, 1).await;
                }
                self.finish_run(
                    weak_host,
                    run_id,
                    AutomationRunStatus::Completed,
                    None,
                    added,
                    removed,
                    task.branch.clone(),
                    worktree_cleaned,
                );
                true
            }
            AgentStatus::Failed | AgentStatus::Limited => {
                let err = task
                    .error
                    .clone()
                    .or_else(|| (task.status == AgentStatus::Limited).then(|| "Usage limit reached".into()));
                self.finish_run(
                    weak_host,
                    run_id,
                    AutomationRunStatus::Failed,
                    err.clone(),
                    0,
                    0,
                    task.branch.clone(),
                    false,
                );
                if let Some(host) = weak_host.upgrade() {
                    self.emit_project_notify(
                        &host,
                        auto,
                        NotifyLevel::Error,
                        format!("Automation failed: {}", auto.name),
                        err,
                    );
                }
                true
            }
            AgentStatus::Archived => {
                self.finish_run(
                    weak_host,
                    run_id,
                    AutomationRunStatus::Cancelled,
                    None,
                    0,
                    0,
                    task.branch.clone(),
                    false,
                );
                true
            }
        }
    }

    async fn prune_excess_dirty_worktrees(
        &self,
        host: &Host,
        agents: &Arc<AgentManager>,
        automation_id: &str,
        incoming_retained: usize,
    ) {
        self.reload_from_disk();
        let cap = host.global_settings.effective().agents.automations.max_dirty_worktrees.clamp(1, 50) as usize;
        let keep_existing = cap.saturating_sub(incoming_retained);
        let to_clean: Vec<(String, String)> = {
            let state = self.state.lock();
            if state
                .automations
                .iter()
                .find(|a| a.id == automation_id)
                .is_some_and(|a| a.continuity != AutomationContinuity::NewTask)
            {
                return;
            }
            let protected_same_tasks: HashSet<&str> = state
                .automations
                .iter()
                .filter(|a| a.continuity == AutomationContinuity::SameTask)
                .filter_map(|a| a.last_task_id.as_deref())
                .collect();
            let retained: Vec<&AutomationRun> = state
                .runs
                .iter()
                .filter(|r| {
                    r.automation_id == automation_id
                        && r.status == AutomationRunStatus::Completed
                        && !r.worktree_cleaned
                        && r.task_id.as_deref().is_some_and(|tid| !protected_same_tasks.contains(tid))
                })
                .collect();
            if retained.len() <= keep_existing {
                return;
            }
            retained[keep_existing..].iter().filter_map(|r| Some((r.id.clone(), r.task_id.clone()?))).collect()
        };
        let mut cleaned_ids = Vec::new();
        for (rid, tid) in to_clean {
            if agents.clean_task_worktree(&tid, false).await.unwrap_or(false) {
                cleaned_ids.push(rid);
            }
        }
        if !cleaned_ids.is_empty() {
            let _ = self.with_mutated_state(|state| {
                for run in &mut state.runs {
                    if cleaned_ids.contains(&run.id) {
                        run.worktree_cleaned = true;
                    }
                }
                Ok(((), true))
            });
            self.broadcast_changed(host);
        }
    }

    fn update_live_run_status(
        &self,
        weak_host: &Weak<Host>,
        run_id: &str,
        status: AutomationRunStatus,
        mark_unread: bool,
    ) -> bool {
        let changed = self
            .with_mutated_state(|state| {
                let mut any = false;
                if let Some(run) = state.runs.iter_mut().find(|r| r.id == run_id)
                    && run.status != status
                {
                    run.status = status;
                    if mark_unread {
                        run.unread = true;
                    }
                    any = true;
                }
                Ok((any, any))
            })
            .unwrap_or(false);
        if changed && let Some(host) = weak_host.upgrade() {
            self.broadcast_changed(&host);
        }
        changed
    }

    #[allow(clippy::too_many_arguments)]
    fn finish_run_host(
        &self,
        host: &Host,
        run_id: &str,
        status: AutomationRunStatus,
        error: Option<String>,
        unread: bool,
        added: u32,
        removed: u32,
        task_id: Option<String>,
        branch: Option<String>,
        worktree_cleaned: bool,
    ) -> IdeResult<AutomationRun> {
        let now = self.now_ms();
        let updated = self.with_mutated_state_and_claims(|state, _, delta| {
            delta.remove_runs.push(run_id.to_owned());
            let run = state
                .runs
                .iter_mut()
                .find(|r| r.id == run_id)
                .ok_or_else(|| IdeError::not_found(format!("unknown automation run '{run_id}'")))?;
            run.status = status;
            run.finished_ms = Some(now);
            run.error = error;
            run.unread = unread;
            run.added = added;
            run.removed = removed;
            if task_id.is_some() {
                run.task_id = task_id;
            }
            if branch.is_some() {
                run.branch = branch;
            }
            run.worktree_cleaned = worktree_cleaned;
            let finished = run.clone();
            let auto_id = finished.automation_id.clone();
            let _ = finalize_exhausted_oneshot_locked(state, &auto_id, now);
            Ok((finished, true))
        })?;
        self.sync_boot_service(host);
        self.broadcast_changed(host);
        Ok(updated)
    }

    #[allow(clippy::too_many_arguments)]
    fn finish_run(
        &self,
        weak_host: &Weak<Host>,
        run_id: &str,
        status: AutomationRunStatus,
        error: Option<String>,
        added: u32,
        removed: u32,
        branch: Option<String>,
        worktree_cleaned: bool,
    ) {
        let now = self.now_ms();
        let _ = self.with_mutated_state_and_claims(|state, _, delta| {
            delta.remove_runs.push(run_id.to_owned());
            if let Some(run) = state.runs.iter_mut().find(|r| r.id == run_id) {
                run.status = status;
                run.finished_ms = Some(now);
                run.error = error;
                run.unread = true;
                run.added = added;
                run.removed = removed;
                if branch.is_some() {
                    run.branch = branch;
                }
                run.worktree_cleaned = worktree_cleaned;
                let auto_id = run.automation_id.clone();
                let _ = finalize_exhausted_oneshot_locked(state, &auto_id, now);
                Ok(((), true))
            } else {
                Ok(((), false))
            }
        });
        if let Some(host) = weak_host.upgrade() {
            self.sync_boot_service(&host);
            self.broadcast_changed(&host);
        }
    }

    fn bridge_manager_events(&self, mgr: &Arc<AgentManager>, project_root: Option<PathBuf>) {
        let tx = self.owner.events_tx.clone();
        let _ = mgr.subscribe_as(
            "__automation_peer_bridge__",
            Arc::new(move |event| {
                let _ = tx.send(RoutedAgentEvent { project_root: project_root.clone(), event });
            }),
        );
    }

    fn resolve_project_agents(&self, host: &Host, root: &Path) -> IdeResult<Arc<AgentManager>> {
        let canon = ide_core::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
        if let Some((_, project)) = host.window_project(&canon) {
            project.settings.reload();
            self.bridge_manager_events(&project.agents, Some(canon));
            return Ok(project.agents.clone());
        }
        if let Some(existing) = self.headless_agents.lock().get(&canon).cloned() {
            self.bridge_manager_events(&existing, Some(canon));
            return Ok(existing);
        }
        let settings = Arc::new(ide_workspace::SettingsStore::load(&host.config_dir, Some(&canon)));
        let key = crate::project::project_key(&canon);
        let sink: ide_core::SharedSink = Arc::new(ide_core::NullSink);
        let mgr = host.create_agent_manager(&canon, &key, &settings, &sink, None);
        // Re-read settings from disk on headless managers so interactive policy changes in the
        // desktop app take effect immediately even without an open window file watcher.
        {
            let cfg_dir = host.config_dir.clone();
            let proj_root = canon.clone();
            mgr.set_new_task_approvals_hook(Arc::new(move || {
                ide_workspace::SettingsStore::load(&cfg_dir, Some(&proj_root)).effective().agents.new_task_approvals
            }));
        }
        {
            let cfg_dir = host.config_dir.clone();
            mgr.set_review_setting_hook(move || {
                ide_workspace::SettingsStore::load(&cfg_dir, None).effective().agents.review_edits
            });
        }
        {
            let cfg_dir = host.config_dir.clone();
            let proj_root = canon.clone();
            mgr.set_security_hook(Arc::new(move || {
                ide_workspace::SettingsStore::load(&cfg_dir, Some(&proj_root)).effective().agent_security
            }));
        }
        {
            let cfg_dir = host.config_dir.clone();
            mgr.set_idle_release_hook(Arc::new(move || {
                let minutes =
                    ide_workspace::SettingsStore::load(&cfg_dir, None).effective().agents.idle_release_minutes;
                ide_core::settings::agent_idle_release_delay(minutes)
            }));
        }
        self.bridge_manager_events(&mgr, Some(canon.clone()));
        self.headless_agents.lock().insert(canon, mgr.clone());
        Ok(mgr)
    }

    fn resolve_chat_agents(&self, host: &Host) -> IdeResult<Arc<AgentManager>> {
        if let Some(existing) = self.chat_agents.lock().clone() {
            self.bridge_manager_events(&existing, None);
            return Ok(existing);
        }
        let chat_dir = self.dir.join(CHAT_WORKSPACE_DIR);
        std::fs::create_dir_all(&chat_dir)?;
        let settings = Arc::new(ide_workspace::SettingsStore::load(&host.config_dir, None));
        let sink: ide_core::SharedSink = Arc::new(ide_core::NullSink);
        let mgr = host.create_agent_manager(&chat_dir, "__chat_automations__", &settings, &sink, Some(false));
        {
            let cfg_dir = host.config_dir.clone();
            mgr.set_new_task_approvals_hook(Arc::new(move || {
                ide_workspace::SettingsStore::load(&cfg_dir, None).effective().agents.new_task_approvals
            }));
        }
        {
            let cfg_dir = host.config_dir.clone();
            mgr.set_security_hook(Arc::new(move || {
                ide_workspace::SettingsStore::load(&cfg_dir, None).effective().agent_security
            }));
        }
        {
            let cfg_dir = host.config_dir.clone();
            mgr.set_idle_release_hook(Arc::new(move || {
                let minutes =
                    ide_workspace::SettingsStore::load(&cfg_dir, None).effective().agents.idle_release_minutes;
                ide_core::settings::agent_idle_release_delay(minutes)
            }));
        }
        self.bridge_manager_events(&mgr, None);
        *self.chat_agents.lock() = Some(mgr.clone());
        Ok(mgr)
    }

    /// Returns task IDs currently running on another live OpenIDEA worker process (`--scheduler`)
    /// for `project_root` (`None` = ChatOnly), so opening the project in Desktop keeps their live
    /// status rather than marking them as interrupted.
    pub fn live_external_task_ids_for(&self, project_root: Option<&Path>) -> HashSet<String> {
        self.reload_from_disk();
        let wanted = project_root.map(canonical);
        let state = self.state.lock();
        state
            .runs
            .iter()
            .filter(|r| {
                matches!(r.status, AutomationRunStatus::Running | AutomationRunStatus::NeedsInput)
                    && match (&wanted, &r.project_root) {
                        (None, None) => true,
                        (Some(w), Some(p)) => &canonical(&p.0) == w,
                        _ => false,
                    }
                    && r.owner_instance_id.as_deref().is_some_and(|owner| {
                        owner != self.owner.instance_id
                            && peer::is_owner_alive(&self.dir, &self.owner.instance_id, owner)
                    })
            })
            .filter_map(|r| r.task_id.clone())
            .collect()
    }

    /// Internal resolver used ONLY by this process's authenticated peer RPC server (`OwnerNode`)
    /// to service incoming verified requests for live runs owned by this process.
    fn any_local_manager_for_owned_task(&self, host: &Host, task_id: &str) -> Option<Arc<AgentManager>> {
        for proj in host.projects() {
            if proj.agents.has_task(task_id) {
                return Some(proj.agents.clone());
            }
        }
        for mgr in self.headless_agents.lock().values() {
            if mgr.has_task(task_id) {
                return Some(mgr.clone());
            }
        }
        if let Some(chat) = self.chat_agents.lock().clone()
            && chat.has_task(task_id)
        {
            return Some(chat);
        }
        None
    }

    /// Resolves an in-process [`AgentManager`] for `task_id` ONLY after verifying that `window` is
    /// authorized for the workspace owning `task_id` (and that the workspace is trusted when
    /// `require_trust` is `true`). Rejects cross-project task IDs with an error.
    pub fn authorized_local_manager(
        &self,
        host: &Host,
        window: &str,
        task_id: &str,
        require_trust: bool,
    ) -> IdeResult<Option<Arc<AgentManager>>> {
        if let Ok(proj) = host.project(window)
            && !proj.light
            && proj.agents.has_task(task_id)
        {
            if require_trust {
                proj.require_trust()?;
            }
            return Ok(Some(proj.agents.clone()));
        }

        let scope = AutomationTaskScope::for_window(host, window);

        // Check workspace-member projects open in other windows or retained headlessly.
        for proj in host.projects() {
            if !proj.light && proj.agents.has_task(task_id) {
                let c = canonical(&proj.root);
                if !scope.allowed_roots.iter().any(|w| w == &c) {
                    return Err(IdeError::invalid("task belongs to another project"));
                }
                if require_trust {
                    let _ = host.trust.reload();
                    if !host.trust.window_trusted(&c).unwrap_or(false) {
                        return Err(IdeError::invalid("project is not trusted"));
                    }
                }
                return Ok(Some(proj.agents.clone()));
            }
        }
        for (root, mgr) in self.headless_agents.lock().clone() {
            if mgr.has_task(task_id) {
                let c = canonical(&root);
                if !scope.allowed_roots.iter().any(|w| w == &c) {
                    return Err(IdeError::invalid("task belongs to another project"));
                }
                if require_trust {
                    let _ = host.trust.reload();
                    if !host.trust.window_trusted(&c).unwrap_or(false) {
                        return Err(IdeError::invalid("project is not trusted"));
                    }
                }
                return Ok(Some(mgr));
            }
        }

        // Check ChatOnly manager (only permitted when `scope.include_chat_only` is true).
        let chat_loaded = self.chat_agents.lock().clone();
        let has_in_chat = if let Some(chat) = &chat_loaded {
            chat.has_task(task_id)
        } else {
            host.data_dir.join("agents").join("__chat_automations__").join(format!("{task_id}.json")).is_file()
        };
        if has_in_chat {
            if !scope.include_chat_only {
                return Err(IdeError::invalid("ChatOnly tasks are unavailable in an untrusted project window"));
            }
            let chat = match chat_loaded {
                Some(c) => c,
                None => self.resolve_chat_agents(host)?,
            };
            if chat.has_task(task_id) {
                return Ok(Some(chat));
            }
        }

        Ok(None)
    }

    fn collect_local_live_tasks(
        &self,
        host: &Host,
        allowed_roots: &[PathBuf],
        include_chat_only: bool,
    ) -> Vec<AgentTask> {
        let wanted: Vec<PathBuf> = allowed_roots.iter().map(|p| canonical(p)).collect();
        let mut seen = HashSet::new();
        let mut out = Vec::new();
        let mut collect_from = |mgr: &Arc<AgentManager>, root: Option<PathBuf>| {
            let matches = match &root {
                None => include_chat_only,
                Some(r) => {
                    let cand = canonical(r);
                    wanted.iter().any(|w| w == &cand)
                }
            };
            if !matches {
                return;
            }
            let sub_key = format!("__peer_snap_{}", uuid::Uuid::new_v4().simple());
            let list = mgr.subscribe_as(&sub_key, Arc::new(|_| {}));
            mgr.unsubscribe(&sub_key);
            for t in list {
                if mgr.has_live_session_or_permission(&t.id) && seen.insert(t.id.clone()) {
                    out.push(t);
                }
            }
        };
        for proj in host.projects() {
            collect_from(&proj.agents, Some(proj.root.clone()));
        }
        for (root, mgr) in self.headless_agents.lock().clone() {
            collect_from(&mgr, Some(root));
        }
        if let Some(chat) = self.chat_agents.lock().clone() {
            collect_from(&chat, None);
        }
        out
    }

    fn authorized_peer_endpoint(
        &self,
        host: &Host,
        window: &str,
        task_id: &str,
        require_trust: bool,
    ) -> IdeResult<Option<OwnerEndpoint>> {
        self.reload_from_disk();
        let run_info = {
            let state = self.state.lock();
            state
                .runs
                .iter()
                .find(|r| {
                    r.task_id.as_deref() == Some(task_id)
                        && matches!(r.status, AutomationRunStatus::Running | AutomationRunStatus::NeedsInput)
                })
                .map(|r| (r.project_root.as_ref().map(|p| p.0.clone()), r.owner_instance_id.clone()))
        };
        let Some((run_root, Some(owner_id))) = run_info else {
            return Ok(None);
        };
        let scope = AutomationTaskScope::for_window(host, window);
        match &run_root {
            None => {
                if !scope.include_chat_only {
                    return Err(IdeError::invalid("ChatOnly tasks are unavailable in an untrusted project window"));
                }
            }
            Some(root) => {
                let cand = canonical(root);
                if !scope.allowed_roots.iter().any(|w| w == &cand) {
                    return Err(IdeError::invalid("task belongs to another project"));
                }
                if require_trust {
                    let _ = host.trust.reload();
                    if !host.trust.window_trusted(&cand).unwrap_or(false) {
                        return Err(IdeError::invalid("project is not trusted"));
                    }
                }
            }
        }
        if owner_id == self.owner.instance_id {
            return Ok(None);
        }
        Ok(peer::read_live_endpoint(&self.dir, &self.owner.instance_id, &owner_id))
    }

    /// Subscribes `subscriber` ONLY to permitted roots (`scope.allowed_roots`) and `ChatOnly`
    /// (when `scope.include_chat_only`), never using a wildcard filter.
    pub fn subscribe_window_extras(
        &self,
        host: &Host,
        scope: &AutomationTaskScope,
        subscriber: &str,
        sink: AgentSink,
    ) -> Vec<AgentTask> {
        let mut out = Vec::new();
        if scope.include_chat_only {
            let chat_store = host.data_dir.join("agents").join("__chat_automations__");
            let has_chat_files = self.chat_agents.lock().is_some()
                || std::fs::read_dir(&chat_store).ok().is_some_and(|mut d| {
                    d.any(|e| e.ok().is_some_and(|f| f.path().extension().is_some_and(|x| x == "json")))
                });
            if has_chat_files && let Ok(chat_mgr) = self.resolve_chat_agents(host) {
                let chat_sub = format!("__chat_win_{subscriber}");
                out.extend(chat_mgr.subscribe_as(&chat_sub, sink.clone()));
            }
        }

        let cancel = self.owner.replace_subscriber(subscriber);
        let primary_mgr =
            scope.allowed_roots.first().and_then(|r| host.window_project(r).map(|(_, p)| p.agents.clone()));
        for ep in peer::list_live_peer_endpoints(&self.dir, &self.owner.instance_id) {
            let sink_c = sink.clone();
            let proj_mgr_c = primary_mgr.clone();
            let initial = peer::attach_peer_stream(
                &host.runtime,
                ep,
                scope.allowed_roots.clone(),
                scope.include_chat_only,
                cancel.clone(),
                Arc::new(move |ev| {
                    if let Some(mgr) = &proj_mgr_c {
                        match &ev {
                            AgentEvent::Task { task } if task.project_root.is_some() => {
                                if matches!(
                                    task.status,
                                    AgentStatus::Ready
                                        | AgentStatus::Failed
                                        | AgentStatus::Limited
                                        | AgentStatus::Archived
                                ) {
                                    mgr.reload_task_from_disk(&task.id);
                                } else {
                                    mgr.sync_external_task((**task).clone());
                                }
                            }
                            _ => {}
                        }
                    }
                    sink_c(ev);
                }),
            );
            if let Some(mgr) = &primary_mgr {
                for t in &initial {
                    if t.project_root.is_some() {
                        mgr.sync_external_task(t.clone());
                    }
                }
            }
            out.extend(initial);
        }
        out
    }

    pub fn unsubscribe_window_extras(&self, subscriber: &str) {
        self.owner.unsubscribe(subscriber);
        if let Some(chat) = self.chat_agents.lock().clone() {
            chat.unsubscribe(&format!("__chat_win_{subscriber}"));
        }
    }

    /// Subscribes `subscriber` (a window's cross-project view) to the live agent events of
    /// every open project's `AgentManager`, one sink per subscription registered on each
    /// distinct manager (a shared one, the owner root of agent-owned worktrees, only once,
    /// so a task is never delivered twice) under the subscription's key. Announces each root
    /// that joined on the sink, after its sinks are registered; later joins
    /// (`project_opened_for_all`) and leaves (`project_closed_for_all`) are announced the same
    /// way. Re-subscribing replaces the previous subscription. Returns the deduped task
    /// snapshot, ordered as `agent_all_tasks`.
    pub fn subscribe_all(
        self: &Arc<Self>,
        host: &Host,
        subscriber: &str,
        sink: ide_agent::AgentSink,
    ) -> Vec<AgentTask> {
        let sub_key = all_sub_key(subscriber);
        // Held across the sweep so a project opened concurrently joins through
        // `project_opened_for_all` instead of being announced twice here.
        let mut all = self.all_subscriptions.lock();
        if let Some(existing) = all.get(subscriber) {
            for mgr in &existing.managers {
                mgr.detach_sink(&existing.sub_key);
            }
        }
        let mut managers: Vec<Arc<AgentManager>> = Vec::new();
        let mut by_id: HashMap<String, AgentTask> = HashMap::new();
        let mut joined: Vec<String> = Vec::new();
        for project in host.projects() {
            if project.light {
                continue;
            }
            let root = canonical(&project.root).to_string_lossy().into_owned();
            let mgr = project.agents.clone();
            for t in mgr.subscribe_as(&sub_key, sink.clone()) {
                by_id.entry(t.id.clone()).or_insert(t);
            }
            if !managers.iter().any(|m| Arc::ptr_eq(m, &mgr)) {
                managers.push(mgr);
            }
            if !joined.contains(&root) {
                joined.push(root);
            }
        }
        all.insert(subscriber.to_owned(), AllSubscription { sub_key, sink: sink.clone(), managers });
        drop(all);
        for root in joined {
            sink(ide_agent::AgentEvent::Subscribed { root });
        }
        let mut out: Vec<AgentTask> = by_id.into_values().collect();
        out.sort_by(|a, b| b.updated_ms.total_cmp(&a.updated_ms));
        out
    }

    /// A project opened: every cross-project subscription that does not know the manager yet
    /// gets it (a shared one, already known from another window on the same owner root, hears
    /// only the `Subscribed` announcement for this root). Announcements and task snapshots go
    /// through each subscription's own sink, so they cannot fire before it exists. A re-open
    /// of a known root is announced too, so the view can refresh. The sinks run after the lock
    /// is released: a sink that subscribes again (`subscribe_all`) must not deadlock on it.
    pub fn project_opened_for_all(&self, root: &Path, agents: &Arc<AgentManager>) {
        let root_str = canonical(root).to_string_lossy().into_owned();
        let mut deliver: Vec<ide_agent::AgentSink> = Vec::new();
        {
            let mut all = self.all_subscriptions.lock();
            for sub in all.values_mut() {
                let known = sub.managers.iter().any(|m| Arc::ptr_eq(m, agents));
                if !known {
                    sub.managers.push(agents.clone());
                    agents.subscribe_as(&sub.sub_key, sub.sink.clone());
                }
                deliver.push(sub.sink.clone());
            }
        }
        for sink in deliver {
            sink(ide_agent::AgentEvent::Subscribed { root: root_str.clone() });
            for t in agents.list_tasks() {
                sink(ide_agent::AgentEvent::Task { task: Box::new(t) });
            }
        }
    }

    /// A project closed: every cross-project subscription that knew the manager hears
    /// `Unsubscribed` for the closed root on its own sink, whether or not the manager stays
    /// attached. A shared owner-root manager keeps its live task events flowing while another
    /// open project still uses it (another window on a worktree of the same owner root), so it
    /// leaves the subscriptions' sets only when the last one closes: a view that dropped the
    /// root would otherwise stop hearing tasks that are still running. Sinks run after the
    /// lock is released.
    pub fn project_closed_for_all(&self, host: &Host, root: &Path, agents: &Arc<AgentManager>) {
        let root_str = canonical(root).to_string_lossy().into_owned();
        // The closing project is already out of `host.projects()`, so this counts only the
        // other open projects (a worktree window, say) that share this manager.
        let in_registry = self.is_shared_owner_manager(root, agents);
        let still_used = host.projects().iter().any(|p| !p.light && Arc::ptr_eq(&p.agents, agents));
        let shared = in_registry && still_used;
        let mut deliver: Vec<ide_agent::AgentSink> = Vec::new();
        // The shared manager outlives this project as long as it sits in the shared registry
        // (the shutdown path leaves registry members alive), so its registered sinks must be
        // detached here; a manager about to be shut down detaches its own sinks.
        let mut detach: Vec<String> = Vec::new();
        {
            let mut all = self.all_subscriptions.lock();
            for sub in all.values_mut() {
                if sub.managers.iter().any(|m| Arc::ptr_eq(m, agents)) {
                    // Every subscriber drops the closed root, shared manager or not: the
                    // announcement and the set update are one operation.
                    deliver.push(sub.sink.clone());
                    if !shared {
                        sub.managers.retain(|m| !Arc::ptr_eq(m, agents));
                        if in_registry {
                            detach.push(sub.sub_key.clone());
                        }
                    }
                }
            }
        }
        for sink in deliver {
            sink(ide_agent::AgentEvent::Unsubscribed { root: root_str.clone() });
        }
        for sub_key in detach {
            agents.detach_sink(&sub_key);
        }
    }

    /// Detaches `subscriber`'s cross-project subscription (its window closed or unsubscribed).
    pub fn unsubscribe_all(&self, subscriber: &str) {
        let Some(sub) = self.all_subscriptions.lock().remove(subscriber) else { return };
        for mgr in &sub.managers {
            mgr.detach_sink(&sub.sub_key);
        }
    }

    pub(crate) async fn route_entries<T: Send + 'static>(
        &self,
        host: &Host,
        window: &str,
        task: String,
        subagent: Option<String>,
        select: impl FnOnce(&[AgentEntry]) -> T + Send + 'static,
    ) -> IdeResult<T> {
        let local = self.authorized_local_manager(host, window, &task, false)?;
        if let Some(mgr) = &local
            && mgr.has_live_session_or_permission(&task)
        {
            let m = mgr.clone();
            return host.blocking(move || m.read_entries(&task, subagent, select)).await;
        }
        if let Some(ep) = self.authorized_peer_endpoint(host, window, &task, false)?
            && let Ok(entries) = peer::peer_entries(&ep, task.clone(), subagent.clone()).await
        {
            return host.blocking(move || Ok(select(&entries))).await;
        }
        let agents = match local {
            Some(mgr) => mgr,
            None => host.project(window)?.agents.clone(),
        };
        if subagent.is_none() {
            agents.load_history(&task).await?;
        }
        host.blocking(move || agents.read_entries(&task, subagent, select)).await
    }

    pub fn route_respond(
        &self,
        host: &Host,
        window: &str,
        task: String,
        permission: u32,
        option: Option<String>,
    ) -> IdeResult<()> {
        let local = self.authorized_local_manager(host, window, &task, true)?;
        if let Some(mgr) = &local
            && mgr.has_live_session_or_permission(&task)
        {
            return mgr.respond(&task, permission, option);
        }
        if let Some(ep) = self.authorized_peer_endpoint(host, window, &task, true)? {
            return peer::peer_respond(&host.runtime, ep, task, permission, option);
        }
        if let Some(mgr) = local {
            return mgr.respond(&task, permission, option);
        }
        host.require_trust(window)?;
        host.project(window)?.agents.respond(&task, permission, option)
    }

    pub async fn route_answer_question(
        &self,
        host: &Host,
        window: &str,
        task: String,
        question: String,
        answer: Option<String>,
    ) -> IdeResult<()> {
        let local = self.authorized_local_manager(host, window, &task, true)?;
        if let Some(mgr) = &local
            && mgr.has_live_session_or_permission(&task)
        {
            return mgr.answer_question(&task, &question, answer).await;
        }
        if let Some(ep) = self.authorized_peer_endpoint(host, window, &task, true)? {
            return peer::peer_answer_question(&ep, task, question, answer).await;
        }
        if let Some(mgr) = local {
            return mgr.answer_question(&task, &question, answer).await;
        }
        host.require_trust(window)?;
        host.project(window)?.agents.answer_question(&task, &question, answer).await
    }

    pub fn route_cancel(&self, host: &Host, window: &str, task: String, subagent: Option<String>) -> IdeResult<()> {
        let local = self.authorized_local_manager(host, window, &task, false)?;
        if let Some(mgr) = &local
            && mgr.has_live_session_or_permission(&task)
        {
            return mgr.cancel(&task, subagent);
        }
        if let Some(ep) = self.authorized_peer_endpoint(host, window, &task, false)? {
            return peer::peer_cancel(&host.runtime, ep, task, subagent);
        }
        if let Some(mgr) = local {
            return mgr.cancel(&task, subagent);
        }
        host.project(window)?.agents.cancel(&task, subagent)
    }

    pub async fn route_stop_background(
        &self,
        host: &Host,
        window: &str,
        task: String,
        background: String,
    ) -> IdeResult<()> {
        let local = self.authorized_local_manager(host, window, &task, false)?;
        if let Some(mgr) = &local
            && mgr.has_live_session_or_permission(&task)
        {
            return mgr.stop_background(&task, &background).await;
        }
        if let Some(ep) = self.authorized_peer_endpoint(host, window, &task, false)? {
            return peer::peer_stop_background(&ep, task, background).await;
        }
        if let Some(mgr) = local {
            return mgr.stop_background(&task, &background).await;
        }
        host.project(window)?.agents.stop_background(&task, &background).await
    }

    pub async fn route_background_output(
        &self,
        host: &Host,
        window: &str,
        task: String,
        background: String,
        from: Option<u64>,
    ) -> IdeResult<AgentBackgroundOutput> {
        let local = self.authorized_local_manager(host, window, &task, false)?;
        if let Some(mgr) = &local
            && mgr.has_live_session_or_permission(&task)
        {
            return mgr.background_output(&task, &background, from).await;
        }
        if let Some(ep) = self.authorized_peer_endpoint(host, window, &task, false)? {
            return peer::peer_background_output(&ep, task, background, from).await;
        }
        if let Some(mgr) = local {
            return mgr.background_output(&task, &background, from).await;
        }
        host.project(window)?.agents.background_output(&task, &background, from).await
    }

    pub async fn route_prompt(
        &self,
        host: &Host,
        window: &str,
        task: String,
        prompt: AgentPrompt,
        now: bool,
    ) -> IdeResult<()> {
        let local = self.authorized_local_manager(host, window, &task, true)?;
        if let Some(mgr) = &local
            && mgr.has_live_session_or_permission(&task)
        {
            return mgr.prompt(&task, prompt, now).await;
        }
        if let Some(ep) = self.authorized_peer_endpoint(host, window, &task, true)? {
            return peer::peer_prompt(&ep, task, prompt, now).await;
        }
        if let Some(mgr) = local {
            return mgr.prompt(&task, prompt, now).await;
        }
        host.require_trust(window)?;
        host.project(window)?.agents.prompt(&task, prompt, now).await
    }

    fn sweep_idle_headless_agents(&self, host: &Host) {
        let mut guard = self.headless_agents.lock();
        guard.retain(|root, mgr| {
            if host.window_project(root).is_some() {
                return false;
            }
            if mgr.has_live_work() || self.has_active_work_for(root) {
                return true;
            }
            mgr.shutdown_with(ide_agent::AgentShutdownReason::WindowClose);
            false
        });
    }

    async fn scheduler_loop(self: Arc<Self>, weak_host: Weak<Host>) {
        loop {
            if self.shutdown.is_cancelled() {
                break;
            }
            let Some(host) = weak_host.upgrade() else { break };
            self.tick_once(&host).await;
            let wait = self.next_sleep_duration();
            drop(host);
            tokio::select! {
                _ = self.shutdown.cancelled() => break,
                _ = self.notify.notified() => {}
                _ = tokio::time::sleep(wait) => {}
            }
        }
    }

    fn next_sleep_duration(&self) -> Duration {
        // Standby hosts that do not hold the cross-process lease sleep on `lease_poll_ms`
        // instead of busy-spinning on overdue timestamps owned by the active leaseholder.
        if !self.holds_lease() {
            return Duration::from_millis(self.lease_poll_ms.load(Ordering::Acquire));
        }
        if self.sleeping.load(Ordering::Acquire) {
            return MAX_TIMER_SLEEP;
        }
        let now = self.now_ms();
        let ready_at = self.wake_ready_at_ms.load(Ordering::Acquire) as f64;
        if ready_at > now {
            let settle_ms = (ready_at - now).ceil() as u64;
            return Duration::from_millis(settle_ms.max(50)).min(MAX_TIMER_SLEEP);
        }
        let state = self.state.lock();
        let earliest = state
            .automations
            .iter()
            .filter(|a| a.enabled)
            .flat_map(|a| [a.next_run_ms, a.disable_after_ms].into_iter().flatten())
            .chain(state.session_schedules.iter().filter(|s| !s.paused).map(|s| s.next_run_ms))
            .reduce(f64::min);
        match earliest {
            Some(target) if target <= now => Duration::from_millis(50),
            Some(target) => {
                let delta_ms = (target - now).ceil() as u64;
                Duration::from_millis(delta_ms.max(50)).min(MAX_TIMER_SLEEP)
            }
            None => MAX_TIMER_SLEEP,
        }
    }

    fn release_lease(&self) {
        if let Some(file) = self.lease_file.lock().take() {
            let _ = file.unlock();
        }
    }

    fn try_acquire_lease(&self) -> bool {
        let mut guard = self.lease_file.lock();
        if guard.is_some() {
            return true;
        }
        if std::fs::create_dir_all(&self.dir).is_err() {
            return false;
        }
        let Ok(file) = std::fs::OpenOptions::new()
            .create(true)
            .read(true)
            .write(true)
            .truncate(false)
            .open(self.dir.join(LEASE_LOCK_FILE))
        else {
            return false;
        };
        if file.try_lock().is_ok() {
            *guard = Some(file);
            true
        } else {
            false
        }
    }

    fn with_mutated_state<R>(&self, f: impl FnOnce(&mut StoredState) -> IdeResult<(R, bool)>) -> IdeResult<R> {
        self.with_mutated_state_and_claims(|state, _, _| f(state))
    }

    /// Acquires `state.lock`, loads the latest `state.json` into a scratch copy, runs `f` under
    /// strict lock order (`state.lock` -> `self.state` -> `self.in_flight`), and commits both
    /// `self.state` and `PendingClaimDelta` ONLY after `persist_locked` succeeds (rolling back
    /// all in-memory state and claims on any error).
    fn with_mutated_state_and_claims<R>(
        &self,
        f: impl FnOnce(&mut StoredState, &InFlightClaims, &mut PendingClaimDelta) -> IdeResult<(R, bool)>,
    ) -> IdeResult<R> {
        std::fs::create_dir_all(&self.dir)?;
        let lock_file = std::fs::OpenOptions::new()
            .create(true)
            .read(true)
            .write(true)
            .truncate(false)
            .open(self.dir.join(STATE_LOCK_FILE))?;
        lock_file.lock().map_err(|e| IdeError::internal(format!("cannot lock automations state: {e}")))?;
        let mut state = self.state.lock();
        let mut working = match read_state_file(&self.dir.join(STATE_FILE)) {
            Ok(Some(disk_state)) => disk_state,
            Ok(None) => state.clone(),
            Err(err) => {
                drop(state);
                let _ = lock_file.unlock();
                return Err(err);
            }
        };
        let in_flight_snap = self.in_flight.lock().clone();
        let mut delta = PendingClaimDelta::default();
        let result = f(&mut working, &in_flight_snap, &mut delta);
        let out = match result {
            Ok((val, true)) => {
                recompute_unread_counts(&mut working);
                match self.persist_locked(&working) {
                    Ok(()) => {
                        *state = working;
                        delta.apply(&mut self.in_flight.lock());
                        Ok(val)
                    }
                    Err(err) => Err(err),
                }
            }
            Ok((val, false)) => {
                *state = working;
                delta.apply(&mut self.in_flight.lock());
                Ok(val)
            }
            Err(err) => Err(err),
        };
        drop(state);
        let _ = lock_file.unlock();
        out
    }

    fn reload_from_disk(&self) {
        // Locked before reading, so a write finishing in between isn't undone by the older file content.
        let mut state = self.state.lock();
        match read_state_file(&self.dir.join(STATE_FILE)) {
            Ok(Some(loaded)) => *state = loaded,
            Ok(None) => {}
            Err(err) => {
                tracing::warn!("ignoring unreadable automations state.json: {err}");
            }
        }
    }

    fn persist_locked(&self, state: &StoredState) -> IdeResult<()> {
        std::fs::create_dir_all(&self.dir)?;
        let target = self.dir.join(STATE_FILE);
        let mut payload = state.clone();
        payload.version = CURRENT_STATE_VERSION;
        let json = serde_json::to_vec_pretty(&payload).map_err(|e| IdeError::internal(e.to_string()))?;
        let mut tmp = tempfile::NamedTempFile::new_in(&self.dir)?;
        std::io::Write::write_all(&mut tmp, &json)?;
        tmp.as_file().sync_all()?;
        ide_core::replace::persist(tmp, &target).map_err(|e| IdeError::internal(e.to_string()))?;
        Ok(())
    }

    pub fn broadcast_changed(&self, host: &Host) {
        for project in host.projects() {
            project.sink.emit(IdeEvent::AutomationsChanged);
        }
        (host.sink_for)("main").emit(IdeEvent::AutomationsChanged);
    }

    fn emit_root_notify(
        &self,
        host: &Host,
        root: Option<&Path>,
        level: NotifyLevel,
        title: String,
        body: Option<String>,
    ) {
        let ev = IdeEvent::Notify { level, title, body };
        if let Some(r) = root
            && let Some((_, proj)) = host.window_project(r)
        {
            proj.sink.emit(ev);
            return;
        }
        (host.sink_for)("main").emit(ev);
    }

    fn emit_project_notify(
        &self,
        host: &Host,
        auto: &AgentAutomation,
        level: NotifyLevel,
        title: String,
        body: Option<String>,
    ) {
        let root = match &auto.workspace {
            AutomationWorkspace::Project { root, .. } => Some(root.0.as_path()),
            AutomationWorkspace::ChatOnly => None,
        };
        self.emit_root_notify(host, root, level, title, body);
    }
}

pub(crate) fn check_workspace_trust(host: &Host, workspace: &AutomationWorkspace) -> Result<(), String> {
    let AutomationWorkspace::Project { root, isolation, .. } = workspace else {
        return Ok(());
    };
    let _ = host.trust.reload();
    if !host.trust.window_trusted(&root.0).unwrap_or(false) {
        return Err(format!("Paused: project {} is not trusted (Restricted Mode).", root.0.display()));
    }
    if *isolation == Isolation::Worktree
        && let Ok(Some(canon_repo)) = canonical_repo_root(&root.0)
        && !host.trust.window_trusted(&canon_repo).unwrap_or(false)
    {
        return Err(format!(
            "Paused: Git repository {} is not trusted (trust the repository root before running worktree automations).",
            canon_repo.display()
        ));
    }
    Ok(())
}

pub(crate) enum SelfScheduleTime {
    After(f64),
    At(f64),
}

fn is_actively_scheduled(a: &AgentAutomation) -> bool {
    a.enabled
        && match a.trigger {
            AutomationTrigger::Manual => a.next_run_override_ms.is_some(),
            AutomationTrigger::OneShot { .. } => a.next_run_ms.is_some() || a.next_run_override_ms.is_some(),
            _ => true,
        }
}

/// Orders automations as an upcoming schedule queue:
/// 1. Enabled schedules with a future `next_run_ms` (soonest first),
/// 2. Enabled idle/manual schedules with no upcoming firing (most recently updated first),
/// 3. Paused automations (most recently updated first).
fn compare_automations_by_schedule(a: &AgentAutomation, b: &AgentAutomation) -> std::cmp::Ordering {
    let tier = |x: &AgentAutomation| -> u8 {
        if !x.enabled {
            2
        } else if x.next_run_ms.is_some() {
            0
        } else {
            1
        }
    };
    tier(a)
        .cmp(&tier(b))
        .then_with(|| {
            match (a.enabled.then_some(a.next_run_ms).flatten(), b.enabled.then_some(b.next_run_ms).flatten()) {
                (Some(na), Some(nb)) => na.total_cmp(&nb),
                _ => std::cmp::Ordering::Equal,
            }
        })
        .then_with(|| b.updated_ms.total_cmp(&a.updated_ms))
        .then_with(|| a.name.cmp(&b.name))
}

/// Disables a `OneShot` automation whose seed timestamp has elapsed once no active run remains
/// and the agent did not schedule a future `next_run_override_ms`.
fn finalize_exhausted_oneshot_locked(state: &mut StoredState, automation_id: &str, now: f64) -> bool {
    let has_active_run = state.runs.iter().any(|r| {
        r.automation_id == automation_id
            && matches!(r.status, AutomationRunStatus::Running | AutomationRunStatus::NeedsInput)
    });
    if has_active_run {
        return false;
    }
    let Some(auto) = state.automations.iter_mut().find(|a| a.id == automation_id) else {
        return false;
    };
    if !auto.enabled || !matches!(auto.trigger, AutomationTrigger::OneShot { .. }) {
        return false;
    }
    let has_future_override = auto.next_run_override_ms.is_some_and(|ms| ms > now);
    let has_future_seed = auto.trigger.next_run_after(now).ok().flatten().is_some();
    if has_future_override || has_future_seed {
        return false;
    }
    auto.enabled = false;
    auto.next_run_ms = None;
    auto.next_run_override_ms = None;
    auto.next_prompt_override = None;
    auto.updated_ms = now;
    true
}

#[allow(clippy::too_many_arguments)]
fn allocate_claimed_run_locked(
    state: &mut StoredState,
    auto_idx: usize,
    origin: AutomationRunOrigin,
    occurrence_id: String,
    override_prompt: Option<String>,
    owner_instance_id: &str,
    now: f64,
    disabled_any: &mut bool,
) -> ClaimedRunWork {
    let auto = &mut state.automations[auto_idx];
    auto.run_count += 1;
    let run_number = auto.run_count;
    if auto.max_runs.is_some_and(|max| run_number >= max) {
        auto.enabled = false;
        auto.next_run_ms = None;
        auto.next_run_override_ms = None;
        auto.next_prompt_override = None;
        *disabled_any = true;
    }
    auto.updated_ms = now;
    let mut cloned_auto = auto.clone();
    if let Some(prompt_text) = override_prompt {
        cloned_auto.prompt.text = prompt_text;
    }

    let project_root = match &cloned_auto.workspace {
        AutomationWorkspace::Project { root, .. } => Some(root.clone()),
        AutomationWorkspace::ChatOnly => None,
    };
    let run_id = format!("arun_{}", &uuid::Uuid::new_v4().simple().to_string()[..12]);
    let run = AutomationRun {
        id: run_id,
        automation_id: cloned_auto.id.clone(),
        automation_name: cloned_auto.name.clone(),
        run_number,
        task_id: None,
        project_root,
        provider: cloned_auto.provider.clone(),
        origin,
        occurrence_id: Some(occurrence_id),
        owner_instance_id: Some(owner_instance_id.to_owned()),
        owner_pid: Some(std::process::id()),
        status: AutomationRunStatus::Running,
        started_ms: now,
        finished_ms: None,
        error: None,
        unread: false,
        added: 0,
        removed: 0,
        branch: None,
        worktree_cleaned: false,
    };

    state.runs.insert(0, run.clone());
    let mut evicted_worktree_tasks = Vec::new();
    if state.runs.len() > MAX_RUN_HISTORY {
        let protected_same_tasks: HashSet<String> = state
            .automations
            .iter()
            .filter(|a| a.continuity == AutomationContinuity::SameTask)
            .filter_map(|a| a.last_task_id.clone())
            .collect();
        for evicted in state.runs.drain(MAX_RUN_HISTORY..) {
            if !evicted.worktree_cleaned
                && let Some(tid) = evicted.task_id
                && !protected_same_tasks.contains(&tid)
            {
                evicted_worktree_tasks.push((evicted.project_root.map(|p| p.0), tid));
            }
        }
    }

    ClaimedRunWork { auto: cloned_auto, run, evicted_worktree_tasks }
}

fn canonical(path: &Path) -> PathBuf {
    ide_core::canonicalize(path).unwrap_or_else(|_| path.to_path_buf())
}

fn recompute_unread_counts(state: &mut StoredState) {
    let mut counts: HashMap<String, u32> = HashMap::new();
    for r in &state.runs {
        if r.unread {
            *counts.entry(r.automation_id.clone()).or_default() += 1;
        }
    }
    for auto in &mut state.automations {
        auto.unread_runs = counts.get(&auto.id).copied().unwrap_or(0);
    }
}

fn read_state_file(path: &Path) -> IdeResult<Option<StoredState>> {
    let bytes = match std::fs::read(path) {
        Ok(b) => b,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(IdeError::internal(format!("cannot read {}: {e}", path.display()))),
    };
    let parsed: StoredState = match serde_json::from_slice(&bytes) {
        Ok(s) => s,
        Err(e) => {
            let ts = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0);
            let backup = path.with_file_name(format!("state.corrupt-{ts}.json"));
            let _ = std::fs::copy(path, &backup);
            return Err(IdeError::internal(format!(
                "corrupt automations state {} (backed up to {}): {e}",
                path.display(),
                backup.display()
            )));
        }
    };
    if parsed.version > CURRENT_STATE_VERSION {
        return Err(IdeError::internal(format!(
            "automations state {} uses unsupported schema version {} (supported <= {CURRENT_STATE_VERSION})",
            path.display(),
            parsed.version
        )));
    }
    Ok(Some(parsed))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reload_during_a_write_keeps_the_finished_run() {
        let dir = tempfile::tempdir().unwrap();
        let service = AutomationService::new(dir.path(), None);
        let run: AutomationRun = serde_json::from_value(serde_json::json!({
            "id": "run",
            "automationId": "auto",
            "automationName": "Auto",
            "runNumber": 1,
            "provider": "mock",
            "origin": { "kind": "manual" },
            "status": "running",
            "startedMs": 1.0,
        }))
        .unwrap();
        service
            .with_mutated_state(|state| {
                state.runs.push(run);
                Ok(((), true))
            })
            .unwrap();

        let reader = service
            .with_mutated_state(|state| {
                let svc = service.clone();
                let reader = std::thread::spawn(move || svc.reload_from_disk());
                // Long enough for a reload that doesn't wait for this write to read the old file.
                std::thread::sleep(Duration::from_millis(200));
                state.runs[0].status = AutomationRunStatus::Completed;
                Ok((reader, true))
            })
            .unwrap();
        reader.join().unwrap();

        assert_eq!(service.state.lock().runs[0].status, AutomationRunStatus::Completed);
    }
}
