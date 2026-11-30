//! Host-owned Agent Automation scheduler (`AutomationService`).
//!
//! Runs identically inside the desktop `Host` (`src-tauri`), `openidea-server --daemon` (remote
//! development over SSH / WSL / Dev Containers), and headless `openidea-server --scheduler`.

pub mod boot;

use crate::Host;
use boot::BootServiceManager;
use ide_agent::{
    AgentAutomation, AgentConfigChoice, AgentEvent, AgentManager, AgentPrompt, AgentStatus, AgentTask,
    AgentTaskAutomation, AutomationContinuity, AutomationPermissionMode, AutomationRun, AutomationRunOrigin,
    AutomationRunStatus, AutomationRunsPage, AutomationSnapshot, AutomationTrigger, AutomationWorkspace,
    CreateSessionScheduleInput, Isolation, NewAgentTask, SaveAutomationInput, SchedulerHostStatus, SessionSchedule,
    SessionScheduleKind, export_markdown, parse_markdown, preview_trigger_runs,
};
use ide_core::event::NotifyLevel;
use ide_core::settings::AutomationMisfirePolicy;
use ide_core::{CancellationToken, IdeError, IdeEvent, IdeResult, IpcPath};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Weak};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::sync::Notify;

const STATE_FILE: &str = "state.json";
#[cfg(unix)]
const LOCK_FILE: &str = "scheduler.lock";
const CHAT_WORKSPACE_DIR: &str = "chat-workspace";
const MAX_RUN_HISTORY: usize = 500;
const DEFAULT_RUNS_PAGE: u32 = 50;
const DEFAULT_WAKE_SETTLE_MS: u64 = 10_000;
const MISFIRE_THRESHOLD_MS: f64 = 60_000.0;
const MAX_TIMER_SLEEP: Duration = Duration::from_secs(30);

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct StoredState {
    version: u32,
    automations: Vec<AgentAutomation>,
    runs: Vec<AutomationRun>,
    session_schedules: Vec<SessionSchedule>,
}

pub struct AutomationService {
    dir: PathBuf,
    state: Mutex<StoredState>,
    state_mtime: Mutex<Option<SystemTime>>,
    #[cfg(unix)]
    lease_file: Mutex<Option<std::fs::File>>,
    headless_agents: Mutex<HashMap<PathBuf, Arc<AgentManager>>>,
    chat_agents: Mutex<Option<Arc<AgentManager>>>,
    pub boot: BootServiceManager,
    notify: Notify,
    shutdown: CancellationToken,
    started: AtomicBool,
    sleeping: AtomicBool,
    wake_ready_at_ms: AtomicU64,
    wake_settle_ms: AtomicU64,
    misfire_threshold_ms: AtomicU64,
    clock_override_ms: AtomicU64,
}

impl AutomationService {
    pub fn new(data_dir: &Path, boot_override_dir: Option<PathBuf>) -> Arc<Self> {
        let dir = data_dir.join("automations");
        let (loaded, mtime) = load_state_from_disk(&dir.join(STATE_FILE));
        Arc::new(Self {
            dir,
            state: Mutex::new(loaded),
            state_mtime: Mutex::new(mtime),
            #[cfg(unix)]
            lease_file: Mutex::new(None),
            headless_agents: Mutex::new(HashMap::new()),
            chat_agents: Mutex::new(None),
            boot: BootServiceManager::with_override_dir(boot_override_dir),
            notify: Notify::new(),
            shutdown: CancellationToken::new(),
            started: AtomicBool::new(false),
            sleeping: AtomicBool::new(false),
            wake_ready_at_ms: AtomicU64::new(0),
            wake_settle_ms: AtomicU64::new(DEFAULT_WAKE_SETTLE_MS),
            misfire_threshold_ms: AtomicU64::new(MISFIRE_THRESHOLD_MS as u64),
            clock_override_ms: AtomicU64::new(0),
        })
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

    /// Starts the background scheduler loop on `host.runtime` (idempotent).
    pub fn start(self: &Arc<Self>, host: &Arc<Host>) {
        if self.started.swap(true, Ordering::AcqRel) {
            return;
        }
        self.sync_boot_service(host);
        let svc = self.clone();
        let weak_host = Arc::downgrade(host);
        host.runtime.spawn(async move {
            svc.scheduler_loop(weak_host).await;
        });
    }

    pub fn stop(&self) {
        self.shutdown.cancel();
        self.notify.notify_waiters();
        let headless: Vec<Arc<AgentManager>> = self.headless_agents.lock().drain().map(|(_, m)| m).collect();
        let chat = self.chat_agents.lock().take();
        for mgr in headless.into_iter().chain(chat) {
            mgr.shutdown_with(ide_agent::AgentShutdownReason::Quit);
        }
        #[cfg(unix)]
        {
            *self.lease_file.lock() = None;
        }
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

    /// Whether any scheduled (non-manual) automation or unpaused session schedule is enabled.
    pub fn has_enabled_schedules(&self) -> bool {
        self.reload_if_changed_on_disk();
        let state = self.state.lock();
        let has_auto = state.automations.iter().any(|a| a.enabled && !matches!(a.trigger, AutomationTrigger::Manual));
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

    pub fn has_running_runs(&self) -> bool {
        let state = self.state.lock();
        state.runs.iter().any(|r| matches!(r.status, AutomationRunStatus::Running | AutomationRunStatus::NeedsInput))
    }

    /// Whether `root` currently has an active automation run or unpaused session schedule.
    pub fn has_active_work_for(&self, root: &Path) -> bool {
        let canon = canonical(root);
        let state = self.state.lock();
        let active_run = state.runs.iter().any(|r| {
            matches!(r.status, AutomationRunStatus::Running | AutomationRunStatus::NeedsInput)
                && r.project_root.as_ref().is_some_and(|p| canonical(&p.0) == canon)
        });
        let active_sess = state.session_schedules.iter().any(|s| !s.paused && canonical(&s.project_root.0) == canon);
        active_run || active_sess
    }

    /// Adopts an existing headless [`AgentManager`] when opening a project window, or constructs a new one.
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
        host.create_agent_manager(root, project_key, settings, sink, None)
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
        self.headless_agents.lock().insert(canonical(root), agents.clone());
        true
    }

    pub fn sync_boot_service(&self, host: &Host) {
        let settings = host.global_settings.effective().agents.automations;
        let has_enabled = {
            let state = self.state.lock();
            state.automations.iter().any(|a| a.enabled && !matches!(a.trigger, AutomationTrigger::Manual))
        };
        let should_register = settings.auto_start_service && has_enabled;
        let base_dir = host.data_dir.parent().unwrap_or(&host.data_dir);
        if let Err(e) = self.boot.sync(host.home_dir().as_deref(), base_dir, should_register) {
            tracing::warn!("failed to synchronize scheduler login service: {e}");
        }
    }

    pub fn host_status(&self, host: &Host, remote: bool, host_label: String) -> SchedulerHostStatus {
        self.reload_if_changed_on_disk();
        let boot_state = self.boot.status(host.home_dir().as_deref(), remote);
        let state = self.state.lock();
        let active_schedules =
            state.automations.iter().filter(|a| a.enabled && !matches!(a.trigger, AutomationTrigger::Manual)).count()
                as u32;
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
        self.reload_if_changed_on_disk();
        let automations = self.list(project_root);
        let page = self.runs(project_root, None, None, Some(DEFAULT_RUNS_PAGE));
        let session_schedules = self.list_session_schedules(project_root, None);
        let host_status = self.host_status(host, remote, host_label);
        AutomationSnapshot {
            automations,
            runs: page.runs,
            runs_next_cursor: page.next_cursor,
            session_schedules,
            host: host_status,
        }
    }

    pub fn list(&self, project_root: Option<&Path>) -> Vec<AgentAutomation> {
        self.reload_if_changed_on_disk();
        let filter_root = project_root.map(canonical);
        let state = self.state.lock();
        let mut out: Vec<AgentAutomation> = state
            .automations
            .iter()
            .filter(|a| match (&filter_root, &a.workspace) {
                (None, _) => true,
                (Some(_), AutomationWorkspace::ChatOnly) => true,
                (Some(wanted), AutomationWorkspace::Project { root, .. }) => {
                    let candidate = canonical(&root.0);
                    candidate == *wanted || candidate.starts_with(wanted) || wanted.starts_with(&candidate)
                }
            })
            .cloned()
            .collect();
        out.sort_by(|a, b| b.updated_ms.total_cmp(&a.updated_ms));
        out
    }

    pub fn list_session_schedules(&self, project_root: Option<&Path>, task_id: Option<&str>) -> Vec<SessionSchedule> {
        self.reload_if_changed_on_disk();
        let filter_root = project_root.map(canonical);
        let state = self.state.lock();
        state
            .session_schedules
            .iter()
            .filter(|s| {
                task_id.is_none_or(|t| s.task_id == t)
                    && filter_root.as_ref().is_none_or(|r| canonical(&s.project_root.0) == *r)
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
                let canon = dunce::canonicalize(&root.0).unwrap_or(root.0);
                AutomationWorkspace::Project {
                    root: IpcPath(canon),
                    isolation,
                    base: base.map(|b| b.trim().to_owned()).filter(|b| !b.is_empty()),
                    auto_clean_worktree,
                }
            }
            AutomationWorkspace::ChatOnly => AutomationWorkspace::ChatOnly,
        };

        let now = self.now_ms();
        let computed_next = if input.enabled {
            input.trigger.next_run_after(now)?
        } else {
            // Still validate syntax even when saved disabled.
            let _ = input.trigger.next_run_after(now)?;
            None
        };

        let saved = {
            let mut state = self.state.lock();
            if let Some(existing_id) = input.id.as_deref() {
                let Some(existing) = state.automations.iter_mut().find(|a| a.id == existing_id) else {
                    return Err(IdeError::not_found(format!("unknown automation '{existing_id}'")));
                };
                existing.name = name;
                existing.enabled = input.enabled;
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
                existing.misfire_policy = input.misfire_policy;
                existing.disable_after_ms = input.disable_after_ms;
                existing.max_runs = input.max_runs;
                existing.next_run_ms = computed_next;
                existing.updated_ms = now;
                let out = existing.clone();
                self.persist_locked(&state)?;
                out
            } else {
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
                    misfire_policy: input.misfire_policy,
                    disable_after_ms: input.disable_after_ms,
                    max_runs: input.max_runs,
                    next_run_ms: computed_next,
                    run_count: 0,
                    unread_runs: 0,
                    created_ms: now,
                    updated_ms: now,
                };
                state.automations.push(out.clone());
                self.persist_locked(&state)?;
                out
            }
        };

        self.sync_boot_service(host);
        self.notify.notify_waiters();
        self.broadcast_changed(host);
        Ok(saved)
    }

    pub fn set_enabled(&self, host: &Arc<Host>, id: &str, enabled: bool) -> IdeResult<AgentAutomation> {
        let now = self.now_ms();
        let updated = {
            let mut state = self.state.lock();
            let Some(auto) = state.automations.iter_mut().find(|a| a.id == id) else {
                return Err(IdeError::not_found(format!("unknown automation '{id}'")));
            };
            auto.enabled = enabled;
            auto.next_run_ms = if enabled { auto.trigger.next_run_after(now)? } else { None };
            auto.updated_ms = now;
            let out = auto.clone();
            self.persist_locked(&state)?;
            out
        };
        self.sync_boot_service(host);
        self.notify.notify_waiters();
        self.broadcast_changed(host);
        Ok(updated)
    }

    pub fn pause_all(&self, host: &Arc<Host>, project_root: Option<&Path>) -> IdeResult<u32> {
        let now = self.now_ms();
        let filter_root = project_root.map(canonical);
        let mut count = 0u32;
        {
            let mut state = self.state.lock();
            for auto in &mut state.automations {
                let matches = match (&filter_root, &auto.workspace) {
                    (None, _) => true,
                    (Some(_), AutomationWorkspace::ChatOnly) => true,
                    (Some(wanted), AutomationWorkspace::Project { root, .. }) => canonical(&root.0) == *wanted,
                };
                if matches && auto.enabled {
                    auto.enabled = false;
                    auto.next_run_ms = None;
                    auto.updated_ms = now;
                    count += 1;
                }
            }
            for sess in &mut state.session_schedules {
                if filter_root.as_ref().is_none_or(|r| canonical(&sess.project_root.0) == *r) && !sess.paused {
                    sess.paused = true;
                    count += 1;
                }
            }
            if count > 0 {
                self.persist_locked(&state)?;
            }
        }
        self.sync_boot_service(host);
        self.notify.notify_waiters();
        self.broadcast_changed(host);
        Ok(count)
    }

    pub fn delete(&self, host: &Arc<Host>, id: &str) -> IdeResult<()> {
        {
            let mut state = self.state.lock();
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
            self.persist_locked(&state)?;
        }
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
        self.reload_if_changed_on_disk();
        let filter_root = project_root.map(canonical);
        let state = self.state.lock();
        let filtered: Vec<&AutomationRun> = state
            .runs
            .iter()
            .filter(|r| {
                automation_id.is_none_or(|id| r.automation_id == id)
                    && match (&filter_root, &r.project_root) {
                        (None, _) => true,
                        (Some(_), None) => true,
                        (Some(wanted), Some(root)) => {
                            let candidate = canonical(&root.0);
                            candidate == *wanted || candidate.starts_with(wanted) || wanted.starts_with(&candidate)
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
        let mut changed = false;
        {
            let mut state = self.state.lock();
            for run in &mut state.runs {
                let target = match (run_id, automation_id) {
                    (Some(rid), _) => run.id == rid,
                    (None, Some(aid)) => run.automation_id == aid,
                    (None, None) => true,
                };
                if target && run.unread {
                    run.unread = false;
                    changed = true;
                }
            }
            if changed {
                recompute_unread_counts(&mut state);
                self.persist_locked(&state)?;
            }
        }
        if changed {
            self.broadcast_changed(host);
        }
        Ok(())
    }

    pub fn export_markdown(&self, id: &str) -> IdeResult<String> {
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
                prompt: AgentPrompt { text: parsed.prompt, files: Vec::new(), images: Vec::new() },
                workspace,
                continuity: AutomationContinuity::NewTask,
                provider,
                config: Vec::new(),
                permissions: AutomationPermissionMode::Assisted,
                mcp_overrides: Default::default(),
                skill_overrides: Default::default(),
                memory_overrides: None,
                trigger: parsed.trigger,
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
        let canon_root = dunce::canonicalize(&project_root).unwrap_or(project_root);
        let schedule = SessionSchedule {
            id: format!("ssched_{}", &uuid::Uuid::new_v4().simple().to_string()[..12]),
            task_id: input.task_id,
            project_root: IpcPath(canon_root),
            prompt: input.prompt,
            kind,
            paused: false,
            next_run_ms,
            runs: 0,
            created_ms: now,
        };
        {
            let mut state = self.state.lock();
            state.session_schedules.push(schedule.clone());
            self.persist_locked(&state)?;
        }
        self.notify.notify_waiters();
        self.broadcast_changed(host);
        Ok(schedule)
    }

    pub fn set_session_schedule_paused(&self, host: &Arc<Host>, id: &str, paused: bool) -> IdeResult<SessionSchedule> {
        let now = self.now_ms();
        let updated = {
            let mut state = self.state.lock();
            let Some(item) = state.session_schedules.iter_mut().find(|s| s.id == id) else {
                return Err(IdeError::not_found(format!("unknown session schedule '{id}'")));
            };
            item.paused = paused;
            if !paused
                && let SessionScheduleKind::Loop { interval_secs } = item.kind
                && item.next_run_ms <= now
            {
                item.next_run_ms = now + (interval_secs as f64) * 1000.0;
            }
            let out = item.clone();
            self.persist_locked(&state)?;
            out
        };
        self.notify.notify_waiters();
        self.broadcast_changed(host);
        Ok(updated)
    }

    pub fn delete_session_schedule(&self, host: &Arc<Host>, id: &str) -> IdeResult<()> {
        {
            let mut state = self.state.lock();
            let before = state.session_schedules.len();
            state.session_schedules.retain(|s| s.id != id);
            if state.session_schedules.len() == before {
                return Err(IdeError::not_found(format!("unknown session schedule '{id}'")));
            }
            self.persist_locked(&state)?;
        }
        self.notify.notify_waiters();
        self.broadcast_changed(host);
        Ok(())
    }

    pub async fn run_session_schedule_now(self: &Arc<Self>, host: &Arc<Host>, id: &str) -> IdeResult<()> {
        let item = {
            let mut state = self.state.lock();
            let idx = state
                .session_schedules
                .iter()
                .position(|s| s.id == id)
                .ok_or_else(|| IdeError::not_found(format!("unknown session schedule '{id}'")))?;
            let current = state.session_schedules[idx].clone();
            match current.kind {
                SessionScheduleKind::SendLater { .. } => {
                    state.session_schedules.remove(idx);
                }
                SessionScheduleKind::Loop { interval_secs } => {
                    state.session_schedules[idx].runs += 1;
                    state.session_schedules[idx].next_run_ms = self.now_ms() + (interval_secs as f64) * 1000.0;
                }
            }
            self.persist_locked(&state)?;
            current
        };
        self.broadcast_changed(host);
        let agents = self.resolve_project_agents(host, &item.project_root.0)?;
        agents.prompt(&item.task_id, item.prompt, false).await
    }

    // -----------------------------------------------------------------------
    // Execution Engine (Manual + Scheduled + Watcher + Worktree Auto-GC)
    // -----------------------------------------------------------------------

    /// Manually runs automation `id` immediately. If a non-parallelizable run of `id` is
    /// already active (`Local` checkout or `SameTask`), returns that active run idempotently.
    pub async fn run_now(self: &Arc<Self>, host: &Arc<Host>, id: &str) -> IdeResult<AutomationRun> {
        let existing_active = {
            let state = self.state.lock();
            let auto = state
                .automations
                .iter()
                .find(|a| a.id == id)
                .ok_or_else(|| IdeError::not_found(format!("unknown automation '{id}'")))?;
            let single_instance = auto.continuity == AutomationContinuity::SameTask
                || matches!(
                    auto.workspace,
                    AutomationWorkspace::Project { isolation: Isolation::Local, .. } | AutomationWorkspace::ChatOnly
                );
            if single_instance {
                state
                    .runs
                    .iter()
                    .find(|r| {
                        r.automation_id == id
                            && matches!(r.status, AutomationRunStatus::Running | AutomationRunStatus::NeedsInput)
                    })
                    .cloned()
            } else {
                None
            }
        };
        if let Some(active) = existing_active {
            return Ok(active);
        }
        self.launch_run(host, id, AutomationRunOrigin::Manual).await
    }

    /// Evaluates one scheduler tick immediately (used by the background timer loop and tests).
    pub async fn tick_once(self: &Arc<Self>, host: &Arc<Host>) {
        if !self.try_acquire_lease() {
            return;
        }
        self.reload_if_changed_on_disk();
        if !self.is_ready_for_scheduled_work() {
            return;
        }

        let now = self.now_ms();
        let default_misfire = host.global_settings.effective().agents.automations.misfire_policy;
        let misfire_threshold = self.misfire_threshold_ms.load(Ordering::Acquire) as f64;

        let mut due_automations: Vec<(String, AutomationRunOrigin)> = Vec::new();
        let mut due_sessions: Vec<SessionSchedule> = Vec::new();
        let mut mutated = false;
        let mut disabled_any = false;

        {
            let mut state = self.state.lock();
            let StoredState { automations, runs, session_schedules, .. } = &mut *state;
            for auto in automations.iter_mut() {
                if !auto.enabled {
                    continue;
                }
                // Check disable conditions BEFORE evaluating or catching up missed schedules.
                let expired_date = auto.disable_after_ms.is_some_and(|exp| now >= exp);
                let expired_runs = auto.max_runs.is_some_and(|max| auto.run_count >= max);
                if expired_date || expired_runs {
                    auto.enabled = false;
                    auto.next_run_ms = None;
                    auto.updated_ms = now;
                    mutated = true;
                    disabled_any = true;
                    continue;
                }
                let Some(scheduled_for) = auto.next_run_ms else { continue };
                if scheduled_for > now {
                    continue;
                }

                let late_ms = now - scheduled_for;
                let is_misfire = late_ms >= misfire_threshold;
                let policy = auto.misfire_policy.unwrap_or(default_misfire);

                // Advance cursor past `now` so N missed slots coalesce into at most 1 catch-up run.
                match &auto.trigger {
                    AutomationTrigger::OneShot { .. } => {
                        auto.enabled = false;
                        auto.next_run_ms = None;
                        disabled_any = true;
                    }
                    trigger => {
                        auto.next_run_ms = trigger.next_run_after(now).ok().flatten();
                    }
                }
                auto.updated_ms = now;
                mutated = true;

                if is_misfire && policy == AutomationMisfirePolicy::Skip {
                    continue;
                }

                // Prevent overlapping scheduled runs on Local checkouts or ChatOnly workspaces.
                let single_slot = matches!(
                    auto.workspace,
                    AutomationWorkspace::Project { isolation: Isolation::Local, .. } | AutomationWorkspace::ChatOnly
                );
                let already_active = single_slot
                    && runs.iter().any(|r| {
                        r.automation_id == auto.id
                            && matches!(r.status, AutomationRunStatus::Running | AutomationRunStatus::NeedsInput)
                    });
                if already_active {
                    continue;
                }

                due_automations.push((
                    auto.id.clone(),
                    AutomationRunOrigin::Scheduled { scheduled_for_ms: scheduled_for, catch_up: is_misfire },
                ));
            }

            let mut idx = 0;
            while idx < session_schedules.len() {
                if session_schedules[idx].paused || session_schedules[idx].next_run_ms > now {
                    idx += 1;
                    continue;
                }
                let item = session_schedules[idx].clone();
                match item.kind {
                    SessionScheduleKind::SendLater { .. } => {
                        session_schedules.remove(idx);
                        due_sessions.push(item);
                        mutated = true;
                    }
                    SessionScheduleKind::Loop { interval_secs } => {
                        session_schedules[idx].next_run_ms = now + (interval_secs as f64) * 1000.0;
                        session_schedules[idx].runs += 1;
                        due_sessions.push(item);
                        mutated = true;
                        idx += 1;
                    }
                }
            }

            if mutated {
                let _ = self.persist_locked(&state);
            }
        }

        if disabled_any {
            self.sync_boot_service(host);
        }
        if mutated {
            self.broadcast_changed(host);
        }

        for (auto_id, origin) in due_automations {
            if let Err(e) = self.launch_run(host, &auto_id, origin).await {
                tracing::warn!("scheduled automation {auto_id} failed to launch: {e}");
            }
        }

        for sess in due_sessions {
            if let Ok(agents) = self.resolve_project_agents(host, &sess.project_root.0) {
                // For recurring /loop, skip firing if the session is currently mid-turn or waiting on approval.
                if matches!(sess.kind, SessionScheduleKind::Loop { .. })
                    && let Some(snap) = agents.task_snapshot(&sess.task_id)
                    && matches!(snap.status, AgentStatus::Starting | AgentStatus::Running | AgentStatus::NeedsInput)
                {
                    continue;
                }
                let _ = agents.prompt(&sess.task_id, sess.prompt, false).await;
            }
        }

        self.sweep_idle_headless_agents(host);
    }

    async fn launch_run(
        self: &Arc<Self>,
        host: &Arc<Host>,
        automation_id: &str,
        origin: AutomationRunOrigin,
    ) -> IdeResult<AutomationRun> {
        let now = self.now_ms();
        let (auto, run_number, run_id) = {
            let mut state = self.state.lock();
            let auto = state
                .automations
                .iter_mut()
                .find(|a| a.id == automation_id)
                .ok_or_else(|| IdeError::not_found(format!("unknown automation '{automation_id}'")))?;
            auto.run_count += 1;
            let run_number = auto.run_count;
            let run_id = format!("arun_{}", &uuid::Uuid::new_v4().simple().to_string()[..12]);
            let cloned = auto.clone();
            self.persist_locked(&state)?;
            (cloned, run_number, run_id)
        };

        let project_root = match &auto.workspace {
            AutomationWorkspace::Project { root, .. } => Some(root.clone()),
            AutomationWorkspace::ChatOnly => None,
        };

        // Enforce Workspace Trust before running any project-scoped automation.
        if let AutomationWorkspace::Project { root, .. } = &auto.workspace {
            let trusted = host.trust.window_trusted(&root.0).unwrap_or(false);
            if !trusted {
                let failed = AutomationRun {
                    id: run_id,
                    automation_id: auto.id.clone(),
                    automation_name: auto.name.clone(),
                    run_number,
                    task_id: None,
                    project_root,
                    provider: auto.provider.clone(),
                    origin,
                    status: AutomationRunStatus::Failed,
                    started_ms: now,
                    finished_ms: Some(now),
                    error: Some(format!("Project {} is not trusted for unattended automation", root.0.display())),
                    unread: true,
                    added: 0,
                    removed: 0,
                    branch: None,
                    worktree_cleaned: false,
                };
                self.insert_run(host, failed.clone());
                return Ok(failed);
            }
        }

        let agents = match &auto.workspace {
            AutomationWorkspace::Project { root, .. } => self.resolve_project_agents(host, &root.0)?,
            AutomationWorkspace::ChatOnly => self.resolve_chat_agents(host)?,
        };

        let (scheduled_for_ms, catch_up) = match &origin {
            AutomationRunOrigin::Manual => (None, false),
            AutomationRunOrigin::Scheduled { scheduled_for_ms, catch_up } => (Some(*scheduled_for_ms), *catch_up),
        };
        let task_meta = AgentTaskAutomation {
            automation_id: auto.id.clone(),
            automation_name: auto.name.clone(),
            run_id: run_id.clone(),
            run_number,
            trigger_summary: auto.trigger.summary(),
            scheduled_for_ms,
            catch_up,
        };

        //Reuse existing SameTask conversation if still valid.
        let reused_task = if auto.continuity == AutomationContinuity::SameTask {
            auto.last_task_id
                .as_deref()
                .and_then(|tid| agents.task_snapshot(tid))
                .filter(|t| t.status != AgentStatus::Archived)
        } else {
            None
        };

        if let Some(existing_task) = reused_task {
            // Coalesce scheduled ticks if a scheduled follow-up is already queued on this task.
            if matches!(origin, AutomationRunOrigin::Scheduled { .. }) && !existing_task.queue.is_empty() {
                let skipped = AutomationRun {
                    id: run_id,
                    automation_id: auto.id.clone(),
                    automation_name: auto.name.clone(),
                    run_number,
                    task_id: Some(existing_task.id.clone()),
                    project_root,
                    provider: auto.provider.clone(),
                    origin,
                    status: AutomationRunStatus::Completed,
                    started_ms: now,
                    finished_ms: Some(now),
                    error: None,
                    unread: false,
                    added: 0,
                    removed: 0,
                    branch: existing_task.branch.clone(),
                    worktree_cleaned: false,
                };
                return Ok(skipped);
            }

            let _ = agents.set_task_automation(&existing_task.id, Some(task_meta));
            if let Err(err) = agents.prompt(&existing_task.id, auto.prompt.clone(), false).await {
                let failed = AutomationRun {
                    id: run_id,
                    automation_id: auto.id.clone(),
                    automation_name: auto.name.clone(),
                    run_number,
                    task_id: Some(existing_task.id),
                    project_root,
                    provider: auto.provider.clone(),
                    origin,
                    status: AutomationRunStatus::Failed,
                    started_ms: now,
                    finished_ms: Some(now),
                    error: Some(err.to_string()),
                    unread: true,
                    added: 0,
                    removed: 0,
                    branch: None,
                    worktree_cleaned: false,
                };
                self.insert_run(host, failed.clone());
                return Ok(failed);
            }

            let run = AutomationRun {
                id: run_id.clone(),
                automation_id: auto.id.clone(),
                automation_name: auto.name.clone(),
                run_number,
                task_id: Some(existing_task.id.clone()),
                project_root,
                provider: auto.provider.clone(),
                origin,
                status: AutomationRunStatus::Running,
                started_ms: now,
                finished_ms: None,
                error: None,
                unread: false,
                added: 0,
                removed: 0,
                branch: existing_task.branch,
                worktree_cleaned: false,
            };
            self.insert_run(host, run.clone());
            self.spawn_run_watcher(host, agents, auto, run_id, existing_task.id);
            return Ok(run);
        }

        let (isolation, base, target_root) = match &auto.workspace {
            AutomationWorkspace::Project { root, isolation, base, .. } => {
                (*isolation, base.clone(), Some(root.clone()))
            }
            AutomationWorkspace::ChatOnly => (Isolation::Local, None, None),
        };

        let config = apply_permission_choices(&auto.provider, auto.permissions, &auto.config);
        let title = format!("{} (#{run_number})", auto.name);
        let created = agents
            .create_automated(
                NewAgentTask {
                    project_root: target_root,
                    prompt: auto.prompt.clone(),
                    provider: auto.provider.clone(),
                    config,
                    isolation,
                    base,
                    mcp_overrides: auto.mcp_overrides.clone(),
                    skill_overrides: auto.skill_overrides.clone(),
                    memory_overrides: auto.memory_overrides.clone(),
                    idle: false,
                    ephemeral: false,
                },
                title,
                task_meta,
            )
            .await;

        match created {
            Ok(task) => {
                {
                    let mut state = self.state.lock();
                    if let Some(stored) = state.automations.iter_mut().find(|a| a.id == auto.id) {
                        stored.last_task_id = Some(task.id.clone());
                        // Disable after reaching max_runs if configured.
                        if stored.max_runs.is_some_and(|max| stored.run_count >= max) {
                            stored.enabled = false;
                            stored.next_run_ms = None;
                        }
                        let _ = self.persist_locked(&state);
                    }
                }
                self.sync_boot_service(host);
                let run = AutomationRun {
                    id: run_id.clone(),
                    automation_id: auto.id.clone(),
                    automation_name: auto.name.clone(),
                    run_number,
                    task_id: Some(task.id.clone()),
                    project_root,
                    provider: auto.provider.clone(),
                    origin,
                    status: AutomationRunStatus::Running,
                    started_ms: now,
                    finished_ms: None,
                    error: None,
                    unread: false,
                    added: 0,
                    removed: 0,
                    branch: task.branch.clone(),
                    worktree_cleaned: false,
                };
                self.insert_run(host, run.clone());
                self.spawn_run_watcher(host, agents, auto, run_id, task.id);
                Ok(run)
            }
            Err(err) => {
                let failed = AutomationRun {
                    id: run_id,
                    automation_id: auto.id.clone(),
                    automation_name: auto.name.clone(),
                    run_number,
                    task_id: None,
                    project_root,
                    provider: auto.provider.clone(),
                    origin,
                    status: AutomationRunStatus::Failed,
                    started_ms: now,
                    finished_ms: Some(now),
                    error: Some(err.to_string()),
                    unread: true,
                    added: 0,
                    removed: 0,
                    branch: None,
                    worktree_cleaned: false,
                };
                self.insert_run(host, failed.clone());
                Ok(failed)
            }
        }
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
                        worktree_cleaned = agents.clean_task_worktree(&task.id).await.unwrap_or(false);
                    }
                }
                if !worktree_cleaned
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
        let cap = host.global_settings.effective().agents.automations.max_dirty_worktrees.clamp(1, 50) as usize;
        let keep_existing = cap.saturating_sub(incoming_retained);
        let to_clean: Vec<(String, String)> = {
            let state = self.state.lock();
            let retained: Vec<&AutomationRun> = state
                .runs
                .iter()
                .filter(|r| {
                    r.automation_id == automation_id
                        && r.status == AutomationRunStatus::Completed
                        && !r.worktree_cleaned
                        && r.task_id.is_some()
                })
                .collect();
            if retained.len() <= keep_existing {
                return;
            }
            retained[keep_existing..].iter().filter_map(|r| Some((r.id.clone(), r.task_id.clone()?))).collect()
        };
        let mut cleaned_ids = Vec::new();
        for (rid, tid) in to_clean {
            if agents.clean_task_worktree(&tid).await.unwrap_or(false) {
                cleaned_ids.push(rid);
            }
        }
        if !cleaned_ids.is_empty() {
            {
                let mut state = self.state.lock();
                for run in &mut state.runs {
                    if cleaned_ids.contains(&run.id) {
                        run.worktree_cleaned = true;
                    }
                }
                let _ = self.persist_locked(&state);
            }
            self.broadcast_changed(host);
        }
    }

    fn insert_run(&self, host: &Host, run: AutomationRun) {
        {
            let mut state = self.state.lock();
            state.runs.insert(0, run);
            if state.runs.len() > MAX_RUN_HISTORY {
                state.runs.truncate(MAX_RUN_HISTORY);
            }
            recompute_unread_counts(&mut state);
            let _ = self.persist_locked(&state);
        }
        self.broadcast_changed(host);
    }

    fn update_live_run_status(
        &self,
        weak_host: &Weak<Host>,
        run_id: &str,
        status: AutomationRunStatus,
        mark_unread: bool,
    ) -> bool {
        let mut changed = false;
        {
            let mut state = self.state.lock();
            if let Some(run) = state.runs.iter_mut().find(|r| r.id == run_id)
                && run.status != status
            {
                run.status = status;
                if mark_unread {
                    run.unread = true;
                }
                changed = true;
            }
            if changed {
                recompute_unread_counts(&mut state);
                let _ = self.persist_locked(&state);
            }
        }
        if changed && let Some(host) = weak_host.upgrade() {
            self.broadcast_changed(&host);
        }
        changed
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
        {
            let mut state = self.state.lock();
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
            }
            recompute_unread_counts(&mut state);
            let _ = self.persist_locked(&state);
        }
        if let Some(host) = weak_host.upgrade() {
            self.broadcast_changed(&host);
        }
    }

    fn resolve_project_agents(&self, host: &Host, root: &Path) -> IdeResult<Arc<AgentManager>> {
        let canon = dunce::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
        if let Some((_, project)) = host.window_project(&canon) {
            return Ok(project.agents.clone());
        }
        if let Some(existing) = self.headless_agents.lock().get(&canon).cloned() {
            return Ok(existing);
        }
        let settings = Arc::new(ide_workspace::SettingsStore::load(&host.config_dir, Some(&canon)));
        let key = crate::project::project_key(&canon);
        let sink: ide_core::SharedSink = Arc::new(ide_core::NullSink);
        let mgr = host.create_agent_manager(&canon, &key, &settings, &sink, None);
        self.headless_agents.lock().insert(canon, mgr.clone());
        Ok(mgr)
    }

    fn resolve_chat_agents(&self, host: &Host) -> IdeResult<Arc<AgentManager>> {
        if let Some(existing) = self.chat_agents.lock().clone() {
            return Ok(existing);
        }
        let chat_dir = self.dir.join(CHAT_WORKSPACE_DIR);
        std::fs::create_dir_all(&chat_dir)?;
        let settings = Arc::new(ide_workspace::SettingsStore::load(&host.config_dir, None));
        let sink: ide_core::SharedSink = Arc::new(ide_core::NullSink);
        let mgr = host.create_agent_manager(&chat_dir, "__chat_automations__", &settings, &sink, Some(false));
        *self.chat_agents.lock() = Some(mgr.clone());
        Ok(mgr)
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
        let now = self.now_ms();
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

    fn try_acquire_lease(&self) -> bool {
        #[cfg(unix)]
        {
            use rustix::fs::{FlockOperation, flock};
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
                .open(self.dir.join(LOCK_FILE))
            else {
                return false;
            };
            if flock(&file, FlockOperation::NonBlockingLockExclusive).is_ok() {
                *guard = Some(file);
                true
            } else {
                false
            }
        }
        #[cfg(not(unix))]
        {
            true
        }
    }

    fn reload_if_changed_on_disk(&self) {
        let path = self.dir.join(STATE_FILE);
        let Ok(meta) = std::fs::metadata(&path) else { return };
        let Ok(mtime) = meta.modified() else { return };
        if *self.state_mtime.lock() == Some(mtime) {
            return;
        }
        let (loaded, new_mtime) = load_state_from_disk(&path);
        *self.state.lock() = loaded;
        *self.state_mtime.lock() = new_mtime;
    }

    fn persist_locked(&self, state: &StoredState) -> IdeResult<()> {
        std::fs::create_dir_all(&self.dir)?;
        let target = self.dir.join(STATE_FILE);
        let mut payload = state.clone();
        payload.version = 1;
        let json = serde_json::to_vec_pretty(&payload).map_err(|e| IdeError::internal(e.to_string()))?;
        let mut tmp = tempfile::NamedTempFile::new_in(&self.dir)?;
        std::io::Write::write_all(&mut tmp, &json)?;
        tmp.persist(&target).map_err(|e| IdeError::internal(e.error.to_string()))?;
        *self.state_mtime.lock() = std::fs::metadata(&target).ok().and_then(|m| m.modified().ok());
        Ok(())
    }

    fn broadcast_changed(&self, host: &Host) {
        for project in host.projects() {
            project.sink.emit(IdeEvent::AutomationsChanged);
        }
        (host.sink_for)("main").emit(IdeEvent::AutomationsChanged);
    }

    fn emit_project_notify(
        &self,
        host: &Host,
        auto: &AgentAutomation,
        level: NotifyLevel,
        title: String,
        body: Option<String>,
    ) {
        let ev = IdeEvent::Notify { level, title, body };
        if let AutomationWorkspace::Project { root, .. } = &auto.workspace
            && let Some((_, proj)) = host.window_project(&root.0)
        {
            proj.sink.emit(ev);
            return;
        }
        (host.sink_for)("main").emit(ev);
    }
}

fn canonical(path: &Path) -> PathBuf {
    dunce::canonicalize(path).unwrap_or_else(|_| path.to_path_buf())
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

fn load_state_from_disk(path: &Path) -> (StoredState, Option<SystemTime>) {
    let mtime = std::fs::metadata(path).ok().and_then(|m| m.modified().ok());
    let state = std::fs::read_to_string(path)
        .ok()
        .and_then(|raw| serde_json::from_str::<StoredState>(&raw).ok())
        .unwrap_or_else(|| StoredState { version: 1, ..Default::default() });
    (state, mtime)
}

fn apply_permission_choices(
    provider: &str,
    permissions: AutomationPermissionMode,
    given: &[AgentConfigChoice],
) -> Vec<AgentConfigChoice> {
    let mut out = given.to_vec();
    let has = |id: &str| out.iter().any(|c| c.id == id);
    match permissions {
        AutomationPermissionMode::Default => {}
        AutomationPermissionMode::Assisted => {
            if provider == "codex" || provider == "codex-acp" {
                if !has("sandbox") {
                    out.push(AgentConfigChoice { id: "sandbox".into(), value: "workspace-write".into() });
                }
            } else if (provider == "claude" || provider == "claude-acp") && !has("mode") {
                out.push(AgentConfigChoice { id: "mode".into(), value: "acceptEdits".into() });
            }
        }
        AutomationPermissionMode::AllowAll => {
            if provider == "codex" || provider == "codex-acp" {
                if !has("approval_policy") {
                    out.push(AgentConfigChoice { id: "approval_policy".into(), value: "never".into() });
                }
            } else if (provider == "claude" || provider == "claude-acp") && !has("mode") {
                out.push(AgentConfigChoice { id: "mode".into(), value: "bypassPermissions".into() });
            } else if provider == "copilot" && !has("permissions") {
                out.push(AgentConfigChoice { id: "permissions".into(), value: "on".into() });
            }
        }
    }
    out
}
