//! Agent Automations: 5-field cron + IANA timezone evaluation, interval parsing,
//! portable `.automation.md` import/export, and shared automation IPC types.

use crate::{AgentConfigChoice, AgentMemoryOverrides, AgentPrompt, AgentSkillMode, Isolation};
use ide_core::settings::AutomationMisfirePolicy;
use ide_core::{IdeError, IdeResult, IpcPath};
use jiff::civil;
use jiff::tz::TimeZone;
use serde::{Deserialize, Serialize};
use specta::Type;
use std::collections::{BTreeMap, BTreeSet};

/// Metadata linking an [`crate::AgentTask`] to the scheduled or manual automation run that started it.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentTaskAutomation {
    pub automation_id: String,
    pub automation_name: String,
    pub run_id: String,
    pub run_number: u32,
    pub trigger_summary: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub permissions: Option<AutomationPermissionMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub scheduled_for_ms: Option<f64>,
    #[serde(default)]
    pub catch_up: bool,
}

/// Where an automation runs: in a project folder (checkout or fresh worktree) or as a standalone chat.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum AutomationWorkspace {
    Project {
        root: IpcPath,
        #[serde(default)]
        isolation: Isolation,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[specta(optional)]
        base: Option<String>,
        #[serde(default = "default_true")]
        auto_clean_worktree: bool,
    },
    ChatOnly,
}

fn default_true() -> bool {
    true
}

fn is_false(b: &bool) -> bool {
    !*b
}

/// Whether each scheduled firing starts a fresh task or continues the previous task's conversation.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum AutomationContinuity {
    #[default]
    NewTask,
    SameTask,
}

/// Unattended approval level applied to sessions started by an automation.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum AutomationPermissionMode {
    /// Ask before file edits and commands (pauses the task in `NeedsInput` and notifies the user).
    Default,
    /// Accept workspace file edits automatically while asking before commands (capped by the
    /// user's interactive approval setting).
    #[default]
    Assisted,
    /// Auto-approve tool and command requests when allowed by the user's interactive approval
    /// setting and `Settings › Agents › Command Rules`.
    AllowAll,
}

/// Schedule or manual trigger of an [`AgentAutomation`].
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum AutomationTrigger {
    Manual,
    Hourly {
        minute: u8,
        time_zone: String,
    },
    Daily {
        hour: u8,
        minute: u8,
        time_zone: String,
    },
    Weekdays {
        hour: u8,
        minute: u8,
        time_zone: String,
    },
    Weekly {
        /// Days of week (`0` = Sunday .. `6` = Saturday).
        days: Vec<u8>,
        hour: u8,
        minute: u8,
        time_zone: String,
    },
    Cron {
        expression: String,
        time_zone: String,
    },
    OneShot {
        run_at_ms: f64,
    },
}

impl AutomationTrigger {
    /// Compiles preset or cron triggers into `(5-field cron, time_zone)`, or `None` for Manual / OneShot.
    pub fn to_cron(&self) -> IdeResult<Option<(String, String)>> {
        match self {
            Self::Manual | Self::OneShot { .. } => Ok(None),
            Self::Hourly { minute, time_zone } => {
                if *minute > 59 {
                    return Err(IdeError::invalid("minute must be between 0 and 59"));
                }
                Ok(Some((format!("{minute} * * * *"), normalize_tz_name(time_zone))))
            }
            Self::Daily { hour, minute, time_zone } => {
                validate_hm(*hour, *minute)?;
                Ok(Some((format!("{minute} {hour} * * *"), normalize_tz_name(time_zone))))
            }
            Self::Weekdays { hour, minute, time_zone } => {
                validate_hm(*hour, *minute)?;
                Ok(Some((format!("{minute} {hour} * * MON-FRI"), normalize_tz_name(time_zone))))
            }
            Self::Weekly { days, hour, minute, time_zone } => {
                validate_hm(*hour, *minute)?;
                if days.is_empty() {
                    return Err(IdeError::invalid("select at least one weekday"));
                }
                let mut set = BTreeSet::new();
                for &d in days {
                    let norm = if d == 7 { 0 } else { d };
                    if norm > 6 {
                        return Err(IdeError::invalid("weekday must be between 0 (Sun) and 6 (Sat)"));
                    }
                    set.insert(norm);
                }
                let joined = set.into_iter().map(|d| d.to_string()).collect::<Vec<_>>().join(",");
                Ok(Some((format!("{minute} {hour} * * {joined}"), normalize_tz_name(time_zone))))
            }
            Self::Cron { expression, time_zone } => {
                Ok(Some((expression.trim().to_owned(), normalize_tz_name(time_zone))))
            }
        }
    }

    /// Validates the trigger syntax and timezone, returning the next fire timestamp after `now_ms`.
    pub fn next_run_after(&self, now_ms: f64) -> IdeResult<Option<f64>> {
        match self {
            Self::Manual => Ok(None),
            Self::OneShot { run_at_ms } => {
                if !run_at_ms.is_finite() || *run_at_ms <= 0.0 {
                    return Err(IdeError::invalid("invalid one-shot timestamp"));
                }
                Ok((*run_at_ms > now_ms).then_some(*run_at_ms))
            }
            _ => {
                let Some((expr, tz)) = self.to_cron()? else { return Ok(None) };
                let parsed = CronSchedule::parse(&expr, &tz)?;
                Ok(parsed.next_after_ms(now_ms))
            }
        }
    }

    /// Concise human-readable summary of the trigger for badges and provenance banners.
    pub fn summary(&self) -> String {
        match self {
            Self::Manual => "Manual".to_owned(),
            Self::Hourly { minute, .. } => format!("Hourly at :{minute:02}"),
            Self::Daily { hour, minute, time_zone } => {
                format!("Daily {:02}:{:02} ({})", hour, minute, short_tz(time_zone))
            }
            Self::Weekdays { hour, minute, time_zone } => {
                format!("Weekdays {:02}:{:02} ({})", hour, minute, short_tz(time_zone))
            }
            Self::Weekly { days, hour, minute, time_zone } => {
                let names = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
                let list = days
                    .iter()
                    .map(|&d| names.get((d % 7) as usize).copied().unwrap_or("Day"))
                    .collect::<Vec<_>>()
                    .join(",");
                format!("{list} {:02}:{:02} ({})", hour, minute, short_tz(time_zone))
            }
            Self::Cron { expression, time_zone } => {
                format!("{} ({})", expression.trim(), short_tz(time_zone))
            }
            Self::OneShot { .. } => "One-shot".to_owned(),
        }
    }
}

fn validate_hm(hour: u8, minute: u8) -> IdeResult<()> {
    if hour > 23 {
        return Err(IdeError::invalid("hour must be between 0 and 23"));
    }
    if minute > 59 {
        return Err(IdeError::invalid("minute must be between 0 and 59"));
    }
    Ok(())
}

fn normalize_tz_name(tz: &str) -> String {
    let trimmed = tz.trim();
    if trimmed.is_empty() { "local".to_owned() } else { trimmed.to_owned() }
}

fn short_tz(tz: &str) -> &str {
    let trimmed = tz.trim();
    if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("local") { "local" } else { trimmed }
}

/// Persistent automation definition owned by `ide-host`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentAutomation {
    pub id: String,
    pub name: String,
    pub enabled: bool,
    pub prompt: AgentPrompt,
    pub workspace: AutomationWorkspace,
    pub continuity: AutomationContinuity,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub last_task_id: Option<String>,
    pub provider: String,
    #[serde(default)]
    pub config: Vec<AgentConfigChoice>,
    #[serde(default)]
    pub permissions: AutomationPermissionMode,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub mcp_overrides: BTreeMap<String, bool>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub skill_overrides: BTreeMap<String, AgentSkillMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub memory_overrides: Option<AgentMemoryOverrides>,
    pub trigger: AutomationTrigger,
    /// When `true`, runs of this automation may call the `schedule_next_run` MCP tool to set
    /// their own next firing time and prompt without interactive human confirmation.
    #[serde(default, skip_serializing_if = "is_false")]
    pub allow_agent_schedule: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub misfire_policy: Option<AutomationMisfirePolicy>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub disable_after_ms: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub max_runs: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub next_run_ms: Option<f64>,
    /// Pending one-time firing timestamp scheduled by the agent via `schedule_next_run`.
    /// Consumed on the next firing without altering [`Self::trigger`].
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub next_run_override_ms: Option<f64>,
    /// Pending one-time prompt instructions scheduled by the agent via `schedule_next_run`.
    /// Consumed on the next firing without altering [`Self::prompt`].
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub next_prompt_override: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub paused_reason: Option<String>,
    #[serde(default)]
    pub run_count: u32,
    #[serde(default)]
    pub unread_runs: u32,
    pub created_ms: f64,
    pub updated_ms: f64,
}

/// Input payload for creating or updating an [`AgentAutomation`].
#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SaveAutomationInput {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub id: Option<String>,
    pub name: String,
    pub enabled: bool,
    pub prompt: AgentPrompt,
    pub workspace: AutomationWorkspace,
    #[serde(default)]
    pub continuity: AutomationContinuity,
    pub provider: String,
    #[serde(default)]
    pub config: Vec<AgentConfigChoice>,
    #[serde(default)]
    pub permissions: AutomationPermissionMode,
    #[serde(default)]
    pub mcp_overrides: BTreeMap<String, bool>,
    #[serde(default)]
    pub skill_overrides: BTreeMap<String, AgentSkillMode>,
    #[serde(default)]
    #[specta(optional)]
    pub memory_overrides: Option<AgentMemoryOverrides>,
    pub trigger: AutomationTrigger,
    #[serde(default)]
    pub allow_agent_schedule: bool,
    /// When `true` on an update, explicitly discards any pending agent-scheduled
    /// `next_run_override_ms` / `next_prompt_override` and reverts to the regular `trigger`.
    #[serde(default)]
    #[specta(optional)]
    pub clear_override: bool,
    #[serde(default)]
    #[specta(optional)]
    pub misfire_policy: Option<AutomationMisfirePolicy>,
    #[serde(default)]
    #[specta(optional)]
    pub disable_after_ms: Option<f64>,
    #[serde(default)]
    #[specta(optional)]
    pub max_runs: Option<u32>,
}

/// How an [`AutomationRun`] was initiated.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum AutomationRunOrigin {
    Manual,
    Scheduled {
        scheduled_for_ms: f64,
        #[serde(default)]
        catch_up: bool,
    },
}

/// Lifecycle state of an [`AutomationRun`].
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum AutomationRunStatus {
    Running,
    NeedsInput,
    Completed,
    Failed,
    Cancelled,
}

/// Historical record of a single automation firing.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AutomationRun {
    pub id: String,
    pub automation_id: String,
    pub automation_name: String,
    pub run_number: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub task_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub project_root: Option<IpcPath>,
    pub provider: String,
    pub origin: AutomationRunOrigin,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub occurrence_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(skip)]
    pub owner_instance_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(skip)]
    pub owner_pid: Option<u32>,
    pub status: AutomationRunStatus,
    pub started_ms: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub finished_ms: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub error: Option<String>,
    #[serde(default)]
    pub unread: bool,
    #[serde(default)]
    pub added: u32,
    #[serde(default)]
    pub removed: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub branch: Option<String>,
    #[serde(default)]
    pub worktree_cleaned: bool,
}

/// Paginated run history result.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AutomationRunsPage {
    pub runs: Vec<AutomationRun>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub next_cursor: Option<u32>,
}

/// In-session lightweight schedule (`Send Later` one-shot or `/loop` recurring prompt).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum SessionScheduleKind {
    SendLater { run_at_ms: f64 },
    Loop { interval_secs: u64 },
}

/// Active schedule attached to a specific [`crate::AgentTask`] session.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SessionSchedule {
    pub id: String,
    pub task_id: String,
    pub project_root: IpcPath,
    pub prompt: AgentPrompt,
    pub kind: SessionScheduleKind,
    #[serde(default)]
    pub paused: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub paused_reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(skip)]
    pub claimed_occurrence_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(skip)]
    pub claimed_by_instance: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(skip)]
    pub claimed_by_pid: Option<u32>,
    pub next_run_ms: f64,
    #[serde(default)]
    pub runs: u32,
    pub created_ms: f64,
}

/// Request to attach a `Send Later` or `/loop` schedule to an existing session.
#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct CreateSessionScheduleInput {
    pub task_id: String,
    pub prompt: AgentPrompt,
    pub kind: SessionScheduleKind,
}

/// Live status of the host's automation scheduler and OS boot/login service.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SchedulerHostStatus {
    pub remote: bool,
    pub host_label: String,
    pub active_schedules: u32,
    pub running_runs: u32,
    pub needs_input_runs: u32,
    pub unread_runs: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub next_run_ms: Option<f64>,
    pub boot_service_kind: String,
    pub boot_service_registered: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub boot_service_path: Option<IpcPath>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub boot_service_error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub linux_linger_enabled: Option<bool>,
}

/// Full automation state snapshot returned to the UI.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AutomationSnapshot {
    pub automations: Vec<AgentAutomation>,
    pub runs: Vec<AutomationRun>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub runs_next_cursor: Option<u32>,
    pub session_schedules: Vec<SessionSchedule>,
    pub host: SchedulerHostStatus,
}

// ---------------------------------------------------------------------------
// 5-Field Cron + IANA Timezone Parser & Evaluator
// ---------------------------------------------------------------------------

#[derive(Clone, Debug)]
pub struct CronSchedule {
    minutes: u64,
    hours: u32,
    days_of_month: u32,
    months: u16,
    days_of_week: u8,
    dom_wildcard: bool,
    dow_wildcard: bool,
    tz: TimeZone,
}

impl CronSchedule {
    /// Parses a 5-field cron expression (`min hour dom month dow`) and an IANA timezone
    /// (or `"local"` / `"UTC"`).
    pub fn parse(expression: &str, time_zone: &str) -> IdeResult<Self> {
        let trimmed = expression.trim();
        if trimmed.starts_with('@') {
            return Err(IdeError::invalid("cron @aliases are not supported; use a 5-field expression"));
        }
        let fields: Vec<&str> = trimmed.split_whitespace().collect();
        if fields.len() != 5 {
            return Err(IdeError::invalid(format!(
                "cron expression must have exactly 5 fields (minute hour day-of-month month day-of-week), got {}",
                fields.len()
            )));
        }
        let (minutes, _) = parse_field(fields[0], 0, 59, &[], false, "minute")?;
        let (hours, _) = parse_field(fields[1], 0, 23, &[], false, "hour")?;
        let (days_of_month, dom_wildcard) = parse_field(fields[2], 1, 31, &[], false, "day-of-month")?;
        let (months, _) = parse_field(
            fields[3],
            1,
            12,
            &[
                ("JAN", 1),
                ("FEB", 2),
                ("MAR", 3),
                ("APR", 4),
                ("MAY", 5),
                ("JUN", 6),
                ("JUL", 7),
                ("AUG", 8),
                ("SEP", 9),
                ("OCT", 10),
                ("NOV", 11),
                ("DEC", 12),
            ],
            false,
            "month",
        )?;
        let (days_of_week, dow_wildcard) = parse_field(
            fields[4],
            0,
            7,
            &[("SUN", 0), ("MON", 1), ("TUE", 2), ("WED", 3), ("THU", 4), ("FRI", 5), ("SAT", 6)],
            true,
            "day-of-week",
        )?;

        let tz = resolve_time_zone(time_zone)?;
        Ok(Self {
            minutes,
            hours: hours as u32,
            days_of_month: days_of_month as u32,
            months: months as u16,
            days_of_week: days_of_week as u8,
            dom_wildcard,
            dow_wildcard,
            tz,
        })
    }

    /// Computes the next occurrence strictly after `after_ms` (epoch milliseconds), searching up
    /// to 5 years ahead (covering Feb 29 leap-year schedules).
    ///
    /// DST rules (via `to_ambiguous_zoned(dt).compatible()`):
    /// - Fall-back folds fire only on the first wall-clock pass (earlier offset), never twice.
    /// - Spring-forward gaps advance across the gap once if still in the future, matching Vixie
    ///   cron / GitHub Actions semantics.
    pub fn next_after_ms(&self, after_ms: f64) -> Option<f64> {
        let after_i64 = after_ms.floor() as i64;
        let next_min_sec = after_i64.div_euclid(60_000).saturating_add(1).saturating_mul(60);
        let start_ts = jiff::Timestamp::from_second(next_min_sec).ok()?;
        let start_zdt = start_ts.to_zoned(self.tz.clone());
        let initial_date = start_zdt.date();
        let initial_hour = start_zdt.hour() as u8;
        let initial_min = start_zdt.minute() as u8;

        let mut date = initial_date;
        let max_year = initial_date.year().saturating_add(5);

        while date.year() <= max_year {
            let month = date.month() as u8;
            if (self.months & (1u16 << month)) == 0 {
                date = next_month_start(date)?;
                continue;
            }
            if !self.matches_day(date) {
                date = date.tomorrow().ok()?;
                continue;
            }

            let min_hour = if date == initial_date { initial_hour } else { 0 };
            for hour in min_hour..=23 {
                if (self.hours & (1u32 << hour)) == 0 {
                    continue;
                }
                let min_minute = if date == initial_date && hour == initial_hour { initial_min } else { 0 };
                for minute in min_minute..=59 {
                    if (self.minutes & (1u64 << minute)) == 0 {
                        continue;
                    }
                    let dt = date.at(hour as i8, minute as i8, 0, 0);
                    if let Ok(z) = self.tz.to_ambiguous_zoned(dt).compatible() {
                        let ms = z.timestamp().as_millisecond();
                        if ms > after_i64 {
                            return Some(ms as f64);
                        }
                    }
                }
            }
            date = date.tomorrow().ok()?;
        }
        None
    }

    /// Computes up to `count` upcoming occurrences starting strictly after `from_ms`.
    pub fn preview(&self, from_ms: f64, count: usize) -> Vec<f64> {
        let mut out = Vec::with_capacity(count.min(20));
        let mut cursor = from_ms;
        for _ in 0..count.min(20) {
            let Some(next) = self.next_after_ms(cursor) else { break };
            if out.last().copied() != Some(next) {
                out.push(next);
            }
            cursor = next;
        }
        out
    }

    fn matches_day(&self, date: civil::Date) -> bool {
        let dom_match = (self.days_of_month & (1u32 << (date.day() as u8))) != 0;
        let dow_num = date.weekday().to_sunday_zero_offset() as u8;
        let dow_match = (self.days_of_week & (1u8 << dow_num)) != 0;
        match (!self.dom_wildcard, !self.dow_wildcard) {
            (false, false) => true,
            (true, false) => dom_match,
            (false, true) => dow_match,
            // Standard Unix / Vixie cron OR semantics when both DOM and DOW are restricted.
            (true, true) => dom_match || dow_match,
        }
    }
}

fn next_month_start(date: civil::Date) -> Option<civil::Date> {
    if date.month() == 12 {
        Some(civil::date(date.year().checked_add(1)?, 1, 1))
    } else {
        Some(civil::date(date.year(), date.month() + 1, 1))
    }
}

pub fn resolve_time_zone(name: &str) -> IdeResult<TimeZone> {
    let trimmed = name.trim();
    if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("local") {
        return Ok(TimeZone::system());
    }
    if trimmed.eq_ignore_ascii_case("utc") || trimmed.eq_ignore_ascii_case("etc/utc") {
        return Ok(TimeZone::UTC);
    }
    TimeZone::get(trimmed).map_err(|e| IdeError::invalid(format!("unknown IANA timezone '{trimmed}': {e}")))
}

fn parse_field(
    raw: &str,
    min: u8,
    max: u8,
    names: &[(&str, u8)],
    sunday_seven: bool,
    label: &str,
) -> IdeResult<(u64, bool)> {
    if raw.is_empty() || raw.contains(['?', 'L', 'W', '#']) {
        return Err(IdeError::invalid(format!("unsupported syntax in {label} field '{raw}'")));
    }
    let is_wildcard = raw == "*";
    let mut mask = 0u64;
    for part in raw.split(',') {
        if part.is_empty() {
            return Err(IdeError::invalid(format!("empty list item in {label} field '{raw}'")));
        }
        let (base, step) = match part.split_once('/') {
            Some((b, s)) => {
                if !b.eq("*") && !b.contains('-') {
                    return Err(IdeError::invalid(format!(
                        "step '/{s}' in {label} requires '*' or a range ('a-b/{s}'), not a single value"
                    )));
                }
                let step = s
                    .parse::<u8>()
                    .ok()
                    .filter(|&n| n > 0)
                    .ok_or_else(|| IdeError::invalid(format!("invalid step '/{s}' in {label}")))?;
                (b, step)
            }
            None => (part, 1),
        };
        let (start, end) = if base == "*" {
            (min, if sunday_seven { 6 } else { max })
        } else if let Some((a, b)) = base.split_once('-') {
            let mut s = parse_atom(a, min, max, names, label)?;
            let mut e = parse_atom(b, min, max, names, label)?;
            if sunday_seven && s == 7 && e == 7 {
                s = 0;
                e = 0;
            } else if sunday_seven && s > 0 && e == 0 {
                // Sunday also ends the week, so `FRI-SUN` runs up to 7, not down to 0.
                e = 7;
            }
            if s > e {
                return Err(IdeError::invalid(format!("descending range '{base}' is not allowed in {label}")));
            }
            (s, e)
        } else {
            let v = parse_atom(base, min, max, names, label)?;
            (v, v)
        };
        let mut cur = start;
        while cur <= end {
            let bit = if sunday_seven && cur == 7 { 0 } else { cur };
            mask |= 1u64 << bit;
            match cur.checked_add(step) {
                Some(next) => cur = next,
                None => break,
            }
        }
    }
    if mask == 0 {
        return Err(IdeError::invalid(format!("{label} field '{raw}' matched no values")));
    }
    Ok((mask, is_wildcard))
}

fn parse_atom(raw: &str, min: u8, max: u8, names: &[(&str, u8)], label: &str) -> IdeResult<u8> {
    if let Some(&(_, val)) = names.iter().find(|&&(n, _)| raw.eq_ignore_ascii_case(n)) {
        return Ok(val);
    }
    let val = raw.parse::<u8>().map_err(|_| IdeError::invalid(format!("invalid value '{raw}' in {label}")))?;
    if val < min || val > max {
        return Err(IdeError::invalid(format!("{label} value {val} out of range ({min}..={max})")));
    }
    Ok(val)
}

/// Previews the next `count` firing timestamps (epoch ms) of `trigger` starting after `from_ms`.
pub fn preview_trigger_runs(trigger: &AutomationTrigger, from_ms: f64, count: usize) -> IdeResult<Vec<f64>> {
    match trigger {
        AutomationTrigger::Manual => Ok(Vec::new()),
        AutomationTrigger::OneShot { run_at_ms } => {
            if !run_at_ms.is_finite() || *run_at_ms <= 0.0 {
                return Err(IdeError::invalid("invalid one-shot timestamp"));
            }
            Ok(if *run_at_ms > from_ms { vec![*run_at_ms] } else { Vec::new() })
        }
        _ => {
            let Some((expr, tz)) = trigger.to_cron()? else { return Ok(Vec::new()) };
            let parsed = CronSchedule::parse(&expr, &tz)?;
            Ok(parsed.preview(from_ms, count))
        }
    }
}

/// Formats an epoch-millisecond timestamp in `trigger`'s timezone (or system local timezone for
/// `OneShot` / `Manual`) as an ISO-8601 zoned string.
pub fn format_trigger_timestamp(trigger: &AutomationTrigger, ms: f64) -> Option<String> {
    if !ms.is_finite() {
        return None;
    }
    let ts = jiff::Timestamp::from_millisecond(ms.round() as i64).ok()?;
    let tz_name = match trigger {
        AutomationTrigger::Hourly { time_zone, .. }
        | AutomationTrigger::Daily { time_zone, .. }
        | AutomationTrigger::Weekdays { time_zone, .. }
        | AutomationTrigger::Weekly { time_zone, .. }
        | AutomationTrigger::Cron { time_zone, .. } => time_zone.as_str(),
        AutomationTrigger::Manual | AutomationTrigger::OneShot { .. } => "local",
    };
    let tz = resolve_time_zone(tz_name).ok()?;
    Some(ts.to_zoned(tz).to_string())
}

/// Parses an ISO-8601 / RFC-3339 timestamp string into epoch milliseconds.
pub fn parse_iso_timestamp_ms(raw: &str) -> IdeResult<f64> {
    let ts = raw
        .trim()
        .parse::<jiff::Timestamp>()
        .map_err(|e| IdeError::invalid(format!("invalid ISO-8601 timestamp '{}': {e}", raw.trim())))?;
    Ok(ts.as_millisecond() as f64)
}

/// Parses an interval string such as `"10m"`, `"90s"`, `"2h"`, `"1d"`, `"15 minutes"` into seconds.
pub fn parse_interval_secs(raw: &str, min_secs: u64, max_secs: u64) -> IdeResult<u64> {
    let trimmed = raw.trim().to_ascii_lowercase();
    if trimmed.is_empty() {
        return Err(IdeError::invalid("interval is empty"));
    }
    let split_idx = trimmed.find(|c: char| !c.is_ascii_digit()).unwrap_or(trimmed.len());
    let num_part = trimmed[..split_idx].trim();
    let unit_part = trimmed[split_idx..].trim();
    let value = num_part
        .parse::<u64>()
        .ok()
        .filter(|&n| n > 0)
        .ok_or_else(|| IdeError::invalid(format!("invalid interval '{raw}'")))?;
    let mult = match unit_part {
        "s" | "sec" | "secs" | "second" | "seconds" => 1u64,
        "m" | "min" | "mins" | "minute" | "minutes" => 60u64,
        "h" | "hr" | "hrs" | "hour" | "hours" => 3600u64,
        "d" | "day" | "days" => 86_400u64,
        _ => {
            return Err(IdeError::invalid(format!("interval '{raw}' must end with a unit (s, m, h, or d)")));
        }
    };
    let secs = value.checked_mul(mult).ok_or_else(|| IdeError::invalid("interval is too large"))?;
    if secs > max_secs {
        return Err(IdeError::invalid(format!("interval exceeds maximum of {}s", max_secs)));
    }
    Ok(secs.max(min_secs))
}

// ---------------------------------------------------------------------------
// Portable `.automation.md` Import & Export
// ---------------------------------------------------------------------------

/// Portable fields parsed from or serialized to a `.automation.md` file.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct PortableAutomation {
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub description: Option<String>,
    pub trigger: AutomationTrigger,
    #[serde(default, skip_serializing_if = "is_false")]
    pub allow_agent_schedule: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub disable_after_ms: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub max_runs: Option<u32>,
    pub prompt: String,
}

pub fn slugify_id(name: &str) -> String {
    let mut out = String::with_capacity(name.len());
    let mut prev_dash = false;
    for ch in name.chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_lowercase());
            prev_dash = false;
        } else if !prev_dash && !out.is_empty() {
            out.push('-');
            prev_dash = true;
        }
    }
    while out.ends_with('-') {
        out.pop();
    }
    out.chars().take(64).collect()
}

/// Exports an [`AgentAutomation`] into the portable `.automation.md` format (YAML frontmatter + prompt body).
pub fn export_markdown(automation: &AgentAutomation) -> IdeResult<String> {
    let has_disable = automation.disable_after_ms.is_some() || automation.max_runs.is_some();
    let version = if has_disable || automation.allow_agent_schedule { 2 } else { 1 };
    let slug = slugify_id(&automation.name);
    let id = if slug.is_empty() { automation.id.clone() } else { slug };
    let mut out = String::new();
    out.push_str("---\n");
    out.push_str(&format!("version: {version}\n"));
    out.push_str(&format!("id: {}\n", yaml_scalar(&id)));
    out.push_str(&format!("name: {}\n", yaml_scalar(&automation.name)));
    if automation.allow_agent_schedule {
        out.push_str("allowAgentSchedule: true\n");
    }
    out.push_str("schedule:\n");
    match &automation.trigger {
        AutomationTrigger::Manual => {
            out.push_str("  kind: manual\n");
        }
        AutomationTrigger::OneShot { run_at_ms } => {
            if !run_at_ms.is_finite() || *run_at_ms <= 0.0 {
                return Err(IdeError::invalid("invalid one-shot timestamp"));
            }
            let ts = jiff::Timestamp::from_millisecond(*run_at_ms as i64)
                .map_err(|e| IdeError::invalid(format!("invalid one-shot timestamp: {e}")))?;
            out.push_str("  kind: oneShot\n");
            out.push_str(&format!("  runAt: \"{}\"\n", ts));
        }
        AutomationTrigger::Hourly { minute: 0, .. } => {
            out.push_str("  kind: hourly\n");
        }
        trigger => {
            let (expr, tz) = trigger.to_cron()?.unwrap_or_else(|| ("0 9 * * *".to_owned(), "local".to_owned()));
            out.push_str("  kind: cron\n");
            out.push_str(&format!("  expression: {}\n", yaml_scalar(&expr)));
            out.push_str(&format!("  timeZone: {}\n", yaml_scalar(&tz)));
        }
    }
    if has_disable {
        out.push_str("disableConditions:\n");
        if let Some(ms) = automation.disable_after_ms {
            if !ms.is_finite() || ms <= 0.0 {
                return Err(IdeError::invalid("invalid disableAfter timestamp"));
            }
            let ts = jiff::Timestamp::from_millisecond(ms as i64)
                .map_err(|e| IdeError::invalid(format!("invalid disableAfter timestamp: {e}")))?;
            out.push_str("  - kind: afterDate\n");
            out.push_str(&format!("    date: \"{}\"\n", ts));
        }
        if let Some(runs) = automation.max_runs {
            out.push_str("  - kind: afterRuns\n");
            out.push_str(&format!("    count: {runs}\n"));
        }
    }
    out.push_str("---\n\n");
    out.push_str(automation.prompt.text.trim());
    out.push('\n');
    Ok(out)
}

/// Parses a `.automation.md` template into a [`PortableAutomation`].
pub fn parse_markdown(markdown: &str) -> IdeResult<PortableAutomation> {
    let text = markdown.trim_start_matches('\u{feff}');
    let rest = text
        .strip_prefix("---\n")
        .or_else(|| text.strip_prefix("---\r\n"))
        .ok_or_else(|| IdeError::invalid(".automation.md must start with YAML frontmatter (---)"))?;
    let (frontmatter, body) = rest
        .split_once("\n---\n")
        .or_else(|| rest.split_once("\r\n---\r\n"))
        .or_else(|| rest.split_once("\n---\r\n"))
        .ok_or_else(|| IdeError::invalid("unterminated YAML frontmatter in .automation.md"))?;

    let mut id: Option<String> = None;
    let mut name: Option<String> = None;
    let mut description: Option<String> = None;
    let mut allow_agent_schedule = false;
    let mut sched_kind = String::from("manual");
    let mut sched_expr: Option<String> = None;
    let mut sched_run_at: Option<String> = None;
    let mut sched_tz = String::from("local");
    let mut disable_after_ms: Option<f64> = None;
    let mut max_runs: Option<u32> = None;

    enum Section {
        Top,
        Schedule,
        Disable,
    }
    let mut section = Section::Top;
    let mut current_disable_kind = String::new();

    for raw_line in frontmatter.lines() {
        let trimmed_end = raw_line.trim_end();
        if trimmed_end.trim().is_empty() || trimmed_end.trim_start().starts_with('#') {
            continue;
        }
        let indent = trimmed_end.len() - trimmed_end.trim_start().len();
        let line = trimmed_end.trim();
        if indent == 0 {
            if line == "schedule:" {
                section = Section::Schedule;
                continue;
            }
            if line == "disableConditions:" {
                section = Section::Disable;
                continue;
            }
            section = Section::Top;
            if let Some((k, v)) = line.split_once(':') {
                let val = unquote_yaml(v.trim());
                match k.trim() {
                    "id" => id = Some(val),
                    "name" => name = Some(val),
                    "description" => description = Some(val),
                    "allowAgentSchedule" => allow_agent_schedule = val.eq_ignore_ascii_case("true"),
                    _ => {}
                }
            }
        } else {
            match section {
                Section::Schedule => {
                    if let Some((k, v)) = line.split_once(':') {
                        let val = unquote_yaml(v.trim());
                        match k.trim() {
                            "kind" => sched_kind = val,
                            "expression" => sched_expr = Some(val),
                            "runAt" => sched_run_at = Some(val),
                            "timeZone" => sched_tz = val,
                            _ => {}
                        }
                    }
                }
                Section::Disable => {
                    let clean = line.strip_prefix("- ").unwrap_or(line);
                    if let Some((k, v)) = clean.split_once(':') {
                        let val = unquote_yaml(v.trim());
                        match k.trim() {
                            "kind" => current_disable_kind = val,
                            "date" if current_disable_kind == "afterDate" => {
                                let ts = val
                                    .parse::<jiff::Timestamp>()
                                    .map_err(|e| IdeError::invalid(format!("invalid afterDate '{val}': {e}")))?;
                                disable_after_ms = Some(ts.as_millisecond() as f64);
                            }
                            "count" if current_disable_kind == "afterRuns" => {
                                max_runs = val.parse::<u32>().ok().filter(|&n| n > 0);
                            }
                            _ => {}
                        }
                    }
                }
                Section::Top => {}
            }
        }
    }

    let name = name
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| IdeError::invalid(".automation.md frontmatter is missing required 'name'"))?;
    let id = id.filter(|s| !s.trim().is_empty()).unwrap_or_else(|| slugify_id(&name));
    let prompt = body.trim().to_owned();
    if prompt.is_empty() {
        return Err(IdeError::invalid(".automation.md prompt body is empty"));
    }

    let trigger = match sched_kind.as_str() {
        "manual" => AutomationTrigger::Manual,
        "hourly" => AutomationTrigger::Hourly { minute: 0, time_zone: sched_tz },
        "oneShot" | "once" => {
            let raw_at = sched_run_at.ok_or_else(|| IdeError::invalid("oneShot schedule requires 'runAt'"))?;
            let ts = raw_at
                .parse::<jiff::Timestamp>()
                .map_err(|e| IdeError::invalid(format!("invalid runAt '{raw_at}': {e}")))?;
            AutomationTrigger::OneShot { run_at_ms: ts.as_millisecond() as f64 }
        }
        "cron" => {
            let expr = sched_expr.ok_or_else(|| IdeError::invalid("cron schedule requires 'expression'"))?;
            CronSchedule::parse(&expr, &sched_tz)?;
            AutomationTrigger::Cron { expression: expr, time_zone: sched_tz }
        }
        other => return Err(IdeError::invalid(format!("unsupported schedule kind '{other}'"))),
    };

    Ok(PortableAutomation { id, name, description, trigger, allow_agent_schedule, disable_after_ms, max_runs, prompt })
}

fn yaml_scalar(s: &str) -> String {
    if !s.is_empty()
        && !s.contains([':', '#', '"', '\'', '\n', '\r', '\t', '*'])
        && !s.starts_with([' ', '-', '[', '{'])
        && !s.ends_with(' ')
    {
        s.to_owned()
    } else {
        let mut out = String::with_capacity(s.len() + 2);
        out.push('"');
        for ch in s.chars() {
            match ch {
                '\\' => out.push_str("\\\\"),
                '"' => out.push_str("\\\""),
                '\n' => out.push_str("\\n"),
                '\r' => out.push_str("\\r"),
                '\t' => out.push_str("\\t"),
                other => out.push(other),
            }
        }
        out.push('"');
        out
    }
}

fn unquote_yaml(s: &str) -> String {
    if s.len() >= 2 && s.starts_with('\'') && s.ends_with('\'') {
        return s[1..s.len() - 1].replace("''", "'");
    }
    if s.len() >= 2 && s.starts_with('"') && s.ends_with('"') {
        let inner = &s[1..s.len() - 1];
        let mut out = String::with_capacity(inner.len());
        let mut chars = inner.chars();
        while let Some(ch) = chars.next() {
            if ch == '\\' {
                match chars.next() {
                    Some('\\') => out.push('\\'),
                    Some('"') => out.push('"'),
                    Some('n') => out.push('\n'),
                    Some('r') => out.push('\r'),
                    Some('t') => out.push('\t'),
                    Some(other) => {
                        out.push('\\');
                        out.push(other);
                    }
                    None => out.push('\\'),
                }
            } else {
                out.push(ch);
            }
        }
        return out;
    }
    s.to_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ts_ms(iso: &str) -> f64 {
        iso.parse::<jiff::Timestamp>().unwrap().as_millisecond() as f64
    }

    fn fmt_in_tz(ms: f64, tz_name: &str) -> String {
        let tz = resolve_time_zone(tz_name).unwrap();
        let zdt = jiff::Timestamp::from_millisecond(ms as i64).unwrap().to_zoned(tz);
        zdt.strftime("%Y-%m-%d %H:%M %z").to_string()
    }

    #[test]
    fn cron_presets_names_lists_and_steps_evaluate_accurately() {
        // Mon Nov 30, 2026 08:30 PST (-08:00) => 16:30 UTC
        let start = ts_ms("2026-11-30T16:30:00Z");
        let sched = CronSchedule::parse("0 9,15 * * MON-FRI", "America/Los_Angeles").unwrap();
        let next3 = sched.preview(start, 3);
        assert_eq!(next3.len(), 3);
        assert_eq!(fmt_in_tz(next3[0], "America/Los_Angeles"), "2026-11-30 09:00 -0800");
        assert_eq!(fmt_in_tz(next3[1], "America/Los_Angeles"), "2026-11-30 15:00 -0800");
        assert_eq!(fmt_in_tz(next3[2], "America/Los_Angeles"), "2026-12-01 09:00 -0800");

        // Sunday as both 0 and 7, and month names JAN-DEC
        let dec_sun = CronSchedule::parse("15 10 * DEC 7", "UTC").unwrap();
        let next_sun = dec_sun.next_after_ms(start).unwrap();
        assert_eq!(fmt_in_tz(next_sun, "UTC"), "2026-12-06 10:15 +0000");

        // Sunday closes a range by name as it does as 7
        for weekend in ["FRI-SUN", "5-7"] {
            let sched = CronSchedule::parse(&format!("0 9 * * {weekend}"), "UTC").unwrap();
            let days: Vec<_> = sched.preview(start, 4).iter().map(|&ms| fmt_in_tz(ms, "UTC")).collect();
            assert_eq!(
                days,
                [
                    "2026-12-04 09:00 +0000",
                    "2026-12-05 09:00 +0000",
                    "2026-12-06 09:00 +0000",
                    "2026-12-11 09:00 +0000"
                ],
                "{weekend}"
            );
        }
        assert!(CronSchedule::parse("0 9 * * FRI-MON", "UTC").is_err());

        // Range with step
        let stepped = CronSchedule::parse("0-30/15 9 * * *", "UTC").unwrap();
        let hits = stepped.preview(ts_ms("2026-11-30T08:59:00Z"), 4);
        assert_eq!(fmt_in_tz(hits[0], "UTC"), "2026-11-30 09:00 +0000");
        assert_eq!(fmt_in_tz(hits[1], "UTC"), "2026-11-30 09:15 +0000");
        assert_eq!(fmt_in_tz(hits[2], "UTC"), "2026-11-30 09:30 +0000");
        assert_eq!(fmt_in_tz(hits[3], "UTC"), "2026-12-01 09:00 +0000");
    }

    #[test]
    fn cron_dom_and_dow_follow_unix_or_semantics() {
        // Both DOM=15 and DOW=MON restricted -> matches Dec 7 (Mon) AND Dec 15 (Tue)
        let sched = CronSchedule::parse("0 12 15 * MON", "UTC").unwrap();
        let hits = sched.preview(ts_ms("2026-12-05T00:00:00Z"), 3);
        assert_eq!(fmt_in_tz(hits[0], "UTC"), "2026-12-07 12:00 +0000"); // Monday
        assert_eq!(fmt_in_tz(hits[1], "UTC"), "2026-12-14 12:00 +0000"); // Monday
        assert_eq!(fmt_in_tz(hits[2], "UTC"), "2026-12-15 12:00 +0000"); // 15th (Tuesday)
    }

    #[test]
    fn cron_dst_fall_back_never_double_fires_and_spring_forward_advances() {
        // US Fall-back 2026: Sun Nov 1, 2026 in America/Los_Angeles (01:30 occurs at -0700 then -0800)
        let fall_sched = CronSchedule::parse("30 1 * * *", "America/Los_Angeles").unwrap();
        let before_fold = ts_ms("2026-11-01T08:00:00Z"); // 01:00 PDT (-07:00)
        let first = fall_sched.next_after_ms(before_fold).unwrap();
        assert_eq!(fmt_in_tz(first, "America/Los_Angeles"), "2026-11-01 01:30 -0700");

        // Next occurrence after the first 01:30 MUST be Nov 2, NOT the repeated 01:30 PST (-08:00)!
        let second = fall_sched.next_after_ms(first).unwrap();
        assert_eq!(fmt_in_tz(second, "America/Los_Angeles"), "2026-11-02 01:30 -0800");

        // Even if queried at 01:05 PST (-08:00, i.e. 09:05Z), it must NOT re-fire 01:30 on Nov 1!
        let during_second_pass = ts_ms("2026-11-01T09:05:00Z");
        let from_second_pass = fall_sched.next_after_ms(during_second_pass).unwrap();
        assert_eq!(fmt_in_tz(from_second_pass, "America/Los_Angeles"), "2026-11-02 01:30 -0800");

        // US Spring-forward 2026: Sun Mar 8, 2026 in America/Los_Angeles (02:00 -> 03:00 gap)
        let spring_sched = CronSchedule::parse("30 2 * * *", "America/Los_Angeles").unwrap();
        let before_gap = ts_ms("2026-03-08T09:00:00Z"); // 01:00 PST (-08:00)
        let spring_hit = spring_sched.next_after_ms(before_gap).unwrap();
        // Compatible disambiguation shifts 02:30 across the 1h gap to 03:30 PDT (-07:00)
        assert_eq!(fmt_in_tz(spring_hit, "America/Los_Angeles"), "2026-03-08 03:30 -0700");
    }

    #[test]
    fn cron_leap_year_feb_29_jumps_across_non_leap_years() {
        let leap = CronSchedule::parse("0 8 29 2 *", "UTC").unwrap();
        let next = leap.next_after_ms(ts_ms("2026-03-01T00:00:00Z")).unwrap();
        assert_eq!(fmt_in_tz(next, "UTC"), "2028-02-29 08:00 +0000");
    }

    #[test]
    fn cron_rejects_invalid_expressions_and_timezones() {
        for bad in [
            "@daily",
            "0 0 9 * * *",
            "0 9 * *",
            "5/15 * * * *",
            "0 17-9 * * *",
            "60 9 * * *",
            "0 24 * * *",
            "0 9 ? * MON",
            "0 9 L * *",
            "*/0 * * * *",
        ] {
            assert!(CronSchedule::parse(bad, "UTC").is_err(), "expected error for '{bad}'");
        }
        assert!(CronSchedule::parse("0 9 * * *", "Invalid/Zone_Name").is_err());
    }

    #[test]
    fn interval_parser_validates_units_and_clamps_minimum() {
        assert_eq!(parse_interval_secs("10m", 60, 86_400).unwrap(), 600);
        assert_eq!(parse_interval_secs("15s", 60, 86_400).unwrap(), 60);
        assert_eq!(parse_interval_secs("2 hours", 60, 86_400).unwrap(), 7200);
        assert_eq!(parse_interval_secs("1d", 60, 86_400).unwrap(), 86_400);
        assert!(parse_interval_secs("42", 60, 86_400).is_err());
        assert!(parse_interval_secs("2d", 60, 86_400).is_err());
    }

    #[test]
    fn portable_automation_markdown_roundtrips_v1_and_v2() {
        let auto = AgentAutomation {
            id: "auto_123".into(),
            name: "Weekly Review: Core & RPC".into(),
            enabled: true,
            prompt: AgentPrompt { text: "Inspect open PRs and run /code-review.".into(), ..Default::default() },
            workspace: AutomationWorkspace::ChatOnly,
            continuity: AutomationContinuity::NewTask,
            last_task_id: None,
            provider: "codex".into(),
            config: Vec::new(),
            permissions: AutomationPermissionMode::Assisted,
            mcp_overrides: Default::default(),
            skill_overrides: Default::default(),
            memory_overrides: None,
            trigger: AutomationTrigger::Cron {
                expression: "30 10 * * FRI".into(),
                time_zone: "America/Los_Angeles".into(),
            },
            allow_agent_schedule: true,
            misfire_policy: None,
            disable_after_ms: Some(ts_ms("2027-03-01T00:00:00Z")),
            max_runs: Some(25),
            next_run_ms: None,
            next_run_override_ms: None,
            next_prompt_override: None,
            paused_reason: None,
            run_count: 0,
            unread_runs: 0,
            created_ms: 0.0,
            updated_ms: 0.0,
        };
        let md = export_markdown(&auto).unwrap();
        assert!(md.contains("version: 2\n"));
        assert!(md.contains("allowAgentSchedule: true\n"));
        let parsed = parse_markdown(&md).unwrap();
        assert_eq!(parsed.id, "weekly-review-core-rpc");
        assert_eq!(parsed.name, "Weekly Review: Core & RPC");
        assert!(parsed.allow_agent_schedule);
        assert_eq!(parsed.disable_after_ms, Some(ts_ms("2027-03-01T00:00:00Z")));
        assert_eq!(parsed.max_runs, Some(25));
        assert_eq!(parsed.prompt, "Inspect open PRs and run /code-review.");
        assert_eq!(
            parsed.trigger,
            AutomationTrigger::Cron { expression: "30 10 * * FRI".into(), time_zone: "America/Los_Angeles".into() }
        );

        // OneShot lossless round-trip + escaped backslash-quote and single-quoted YAML scalars
        let mut oneshot = auto.clone();
        oneshot.name = r#"One-Shot: a\"b"#.into();
        oneshot.trigger = AutomationTrigger::OneShot { run_at_ms: ts_ms("2027-01-15T17:00:00Z") };
        let oneshot_md = export_markdown(&oneshot).unwrap();
        let parsed_oneshot = parse_markdown(&oneshot_md).unwrap();
        assert_eq!(parsed_oneshot.name, r#"One-Shot: a\"b"#);
        assert_eq!(parsed_oneshot.trigger, AutomationTrigger::OneShot { run_at_ms: ts_ms("2027-01-15T17:00:00Z") });
        assert_eq!(unquote_yaml("'it''s a literal \\\\ string'"), "it's a literal \\\\ string");

        assert!(parse_markdown("no frontmatter").is_err());
        assert!(parse_markdown("---\nname: Empty\n---\n   \n").is_err());
    }
}
