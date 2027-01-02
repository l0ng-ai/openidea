//! Built-in MCP tools for inspecting, previewing, configuring, and controlling
//! Agent Automations (`list_automations`, `preview_automation_schedule`,
//! `save_automation`, `control_automation`, and `schedule_next_run`).
//!
//! Safety invariants:
//! - Read-only tools (`list_automations`, `preview_automation_schedule`) are strictly scoped
//!   to the target project (`call.root()`), never exposing `ChatOnly` or other projects' data.
//! - Project mutating tools (`save_automation`, `control_automation`) refuse recursive invocations
//!   from unattended scheduled agent turns, never modify host-level login-service or
//!   approval-ceiling settings, and always ask for interactive confirmation in an open trusted
//!   project window (even when MCP brave mode is enabled).
//! - Self-chaining (`schedule_next_run`) requires zero human confirmation ONLY when the calling
//!   session belongs to an automation whose user-configured `allowAgentSchedule` flag is `true`,
//!   updates ONLY that single automation's next firing time and prompt (never creating additional
//!   automations or widening workspace/permission boundaries), enforces a 60s minimum delay, and
//!   respects `maxRuns` and `disableAfterMs` stop limits.

use crate::Host;
use crate::automations::SelfScheduleTime;
use crate::mcp::page::{OFFSET, Page};
use crate::mcp::tool::{Call, Output, Param, ParamType, Tool};
use ide_agent::{
    AgentAutomation, AgentConfigChoice, AgentPrompt, AutomationContinuity, AutomationPermissionMode, AutomationTrigger,
    AutomationWorkspace, Isolation, SaveAutomationInput, export_markdown, format_trigger_timestamp,
    parse_iso_timestamp_ms, parse_markdown,
};
use ide_core::settings::{AutomationMisfirePolicy, NewTaskApprovals};
use ide_core::{IdeError, IdeResult, IpcPath};
use serde_json::{Map, Value, json};
use std::path::Path;
use std::sync::Arc;

const DEFAULT_AUTOMATIONS_LIMIT: usize = 100;
const DEFAULT_RUNS_LIMIT: u32 = 20;
const MAX_RUNS_LIMIT: u32 = 200;
const PROMPT_PREVIEW_CHARS: usize = 400;

pub fn tools() -> Vec<Tool> {
    vec![
        list_automations(),
        preview_automation_schedule(),
        save_automation(),
        control_automation(),
        schedule_next_run(),
    ]
}

/// Standalone tools exposed to an internal automation `caller_task` even when its working folder
/// is not an open project window (e.g. `ChatOnly` or headless `--scheduler` runs).
pub(super) fn standalone_task_tools(allow_self_schedule: bool) -> Vec<ide_mcp::Tool> {
    let mut tools = Vec::new();
    if allow_self_schedule {
        tools.push(schedule_next_run().metadata);
    }
    tools.push(preview_automation_schedule().metadata);
    tools
}

fn trigger_schema(description: &'static str) -> Value {
    json!({
        "type": "object",
        "description": description,
        "properties": {
            "kind": {
                "type": "string",
                "enum": ["manual", "hourly", "daily", "weekdays", "weekly", "cron", "oneShot"],
                "description": "Schedule kind"
            },
            "minute": {
                "type": "integer",
                "description": "Minute of the hour (0..=59) for `hourly`, `daily`, `weekdays`, and `weekly`"
            },
            "hour": {
                "type": "integer",
                "description": "Hour of the day in 24-hour time (0..=23) for `daily`, `weekdays`, and `weekly`"
            },
            "days": {
                "type": "array",
                "items": { "type": "integer" },
                "description": "Weekdays (0 = Sunday .. 6 = Saturday) for `weekly`"
            },
            "expression": {
                "type": "string",
                "description": "5-field cron expression (`minute hour day-of-month month day-of-week`) for `cron`"
            },
            "timeZone": {
                "type": "string",
                "description": "IANA timezone name (for example `America/Los_Angeles` or `UTC`), or `local` (default)"
            },
            "runAtMs": {
                "type": "number",
                "description": "Epoch timestamp in milliseconds for `oneShot`"
            }
        },
        "required": ["kind"]
    })
}

fn parse_trigger_value(raw: &Value) -> IdeResult<AutomationTrigger> {
    let mut normalized = raw.clone();
    if let Some(obj) = normalized.as_object_mut() {
        let needs_tz = matches!(
            obj.get("kind").and_then(Value::as_str),
            Some("hourly" | "daily" | "weekdays" | "weekly" | "cron")
        );
        if needs_tz && !obj.contains_key("timeZone") {
            obj.insert("timeZone".into(), Value::String("local".into()));
        }
    }
    serde_json::from_value::<AutomationTrigger>(normalized)
        .map_err(|e| IdeError::invalid(format!("invalid `trigger`: {e}")))
}

fn ensure_not_scheduled_caller(call: &Call) -> IdeResult<()> {
    if call.caller_session.as_ref().is_some_and(|c| c.in_scheduled_turn) {
        return Err(IdeError::invalid(
            "Unattended scheduled runs cannot create, modify, enable, delete, or trigger automations; use schedule_next_run if self-scheduling is enabled on this automation",
        ));
    }
    Ok(())
}

fn ensure_project_owns_automation(host: &Host, project_root: &Path, id: &str) -> IdeResult<AgentAutomation> {
    let canon_project = ide_core::canonicalize(project_root).unwrap_or_else(|_| project_root.to_path_buf());
    let Some(auto) = host.automations.get(id) else {
        return Err(IdeError::not_found(format!("unknown automation '{id}'")));
    };
    match &auto.workspace {
        AutomationWorkspace::Project { root, .. } => {
            let canon_auto = ide_core::canonicalize(&root.0).unwrap_or_else(|_| root.0.clone());
            if canon_auto != canon_project {
                return Err(IdeError::not_found(format!("unknown automation '{id}'")));
            }
        }
        AutomationWorkspace::ChatOnly => {
            return Err(IdeError::not_found(format!("unknown automation '{id}'")));
        }
    }
    Ok(auto)
}

fn format_automation_json(auto: &AgentAutomation, include_markdown: bool) -> IdeResult<Value> {
    let mut val = serde_json::to_value(auto).map_err(|e| IdeError::internal(e.to_string()))?;
    if let Some(obj) = val.as_object_mut() {
        obj.insert("triggerSummary".into(), Value::String(auto.trigger.summary()));
        if let Some(next_ms) = auto.next_run_ms
            && let Some(iso) = format_trigger_timestamp(&auto.trigger, next_ms)
        {
            obj.insert("nextRunIso".into(), Value::String(iso));
        }
        if let Some(ov_ms) = auto.next_run_override_ms
            && let Some(iso) = format_trigger_timestamp(&auto.trigger, ov_ms)
        {
            obj.insert("nextRunOverrideIso".into(), Value::String(iso));
        }
        if include_markdown {
            obj.insert("markdown".into(), Value::String(export_markdown(auto)?));
        }
    }
    Ok(val)
}

fn truncate_preview(text: &str, max_chars: usize) -> String {
    let trimmed = text.trim();
    let count = trimmed.chars().count();
    if count <= max_chars {
        trimmed.to_owned()
    } else {
        let mut head: String = trimmed.chars().take(max_chars).collect();
        head.push('…');
        head
    }
}

fn describe_effective_permissions(host: &Host, requested: AutomationPermissionMode) -> String {
    let ceiling = host.global_settings.effective().agents.new_task_approvals;
    let req_label = match requested {
        AutomationPermissionMode::Default => "default (ask before edits and commands)",
        AutomationPermissionMode::Assisted => "assisted (auto-accept workspace edits, ask before commands)",
        AutomationPermissionMode::AllowAll => "allowAll (auto-approve within command policy)",
    };
    match (requested, ceiling) {
        (AutomationPermissionMode::AllowAll, NewTaskApprovals::Ask)
        | (AutomationPermissionMode::Assisted, NewTaskApprovals::Ask) => {
            format!("{req_label} — capped at runtime to `ask` by Settings › Agents › New task approvals")
        }
        (AutomationPermissionMode::AllowAll, NewTaskApprovals::Auto) => format!(
            "{req_label} — capped at runtime to the agent's auto mode, or to `ask` if it has none, by Settings › Agents › New task approvals"
        ),
        _ => req_label.to_owned(),
    }
}

fn prepend_brave_mode_note(host: &Host, detail: String) -> String {
    if host.global_settings.effective().mcp_server.run_without_confirmation {
        format!(
            "Note: automation schedules always ask first, even with \"Run tools without confirmation\" (brave mode) on.\n\n{detail}"
        )
    } else {
        detail
    }
}

fn list_automations() -> Tool {
    Tool::new(
        "list_automations",
        "Lists the project's Agent Automations, recent run history, active in-session schedules (`Send Later` / `/loop`), and scheduler status.
Scoped strictly to the target project. Pass `automationId` to inspect one automation (and its runs), or `includeMarkdown=true` to include portable `.automation.md` definitions.",
        |call| async move {
            let page = Page::of(&call, DEFAULT_AUTOMATIONS_LIMIT)?;
            let filter_id = call.opt_str("automationId")?;
            let include_runs = call.flag("includeRuns", true)?;
            let include_markdown = call.flag("includeMarkdown", false)?;
            let runs_limit = match call.opt_i64("runsLimit")? {
                None => DEFAULT_RUNS_LIMIT,
                Some(n) if n <= 0 => return Err(IdeError::invalid("runsLimit must be > 0")),
                Some(n) => (n as u32).min(MAX_RUNS_LIMIT),
            };
            let host = call.host();
            let h = host.clone();
            let project_agents = call.project.agents.clone();
            let root = ide_core::canonicalize(call.root()).unwrap_or_else(|_| call.root().to_path_buf());
            host.blocking(move || {
                let roots = [root];
                let automations = if let Some(ref id) = filter_id {
                    vec![ensure_project_owns_automation(&h, &roots[0], id)?]
                } else {
                    h.automations.list_scoped(Some(&roots), false)
                };
                let mut out = Map::new();
                let paged = page.take(automations, &mut out);
                let items: Vec<Value> = paged
                    .iter()
                    .map(|a| format_automation_json(a, include_markdown))
                    .collect::<IdeResult<_>>()?;
                out.insert("automations".into(), Value::Array(items));
                out.insert("availableProviders".into(), json!(project_agents.known_provider_ids()));

                if include_runs {
                    let runs_page = h.automations.runs_scoped(
                        Some(&roots),
                        false,
                        filter_id.as_deref(),
                        None,
                        Some(runs_limit),
                    );
                    out.insert(
                        "runs".into(),
                        serde_json::to_value(runs_page.runs).map_err(|e| IdeError::internal(e.to_string()))?,
                    );
                }

                let session_schedules = h.automations.list_session_schedules_scoped(Some(&roots), None);
                out.insert(
                    "sessionSchedules".into(),
                    serde_json::to_value(session_schedules).map_err(|e| IdeError::internal(e.to_string()))?,
                );

                let status = h.automations.host_status(&h, false, String::new());
                let auto_start_enabled = h.global_settings.effective().agents.automations.auto_start_service;
                out.insert(
                    "scheduler".into(),
                    json!({
                        "activeSchedules": status.active_schedules,
                        "runningRuns": status.running_runs,
                        "needsInputRuns": status.needs_input_runs,
                        "unreadRuns": status.unread_runs,
                        "nextRunMs": status.next_run_ms,
                        "autoStartServiceEnabled": auto_start_enabled,
                        "bootServiceKind": status.boot_service_kind,
                        "bootServiceRegistered": status.boot_service_registered,
                    }),
                );
                Output::json(Value::Object(out))
            })
            .await
        },
    )
    .param(Param::optional("automationId", ParamType::String, "Optional automation ID in this project to inspect"))
    .param(Param::optional("includeRuns", ParamType::Boolean, "Include recent run history (default true)"))
    .param(Param::optional(
        "runsLimit",
        ParamType::Integer,
        "Recent runs to return at most when `includeRuns` is true (default 20, max 200)",
    ))
    .param(Param::optional(
        "includeMarkdown",
        ParamType::Boolean,
        "Include portable `.automation.md` text on each automation (default false)",
    ))
    .param(Param::optional("limit", ParamType::Integer, "Automations to return at most (default 100)"))
    .param(Param::optional("offset", ParamType::Integer, OFFSET))
}

pub(super) fn run_preview_schedule_sync(host: &Host, args: &Value) -> IdeResult<Output> {
    let raw_trigger =
        args.get("trigger").ok_or_else(|| IdeError::invalid("missing or invalid argument `trigger`"))?.clone();
    let trigger = parse_trigger_value(&raw_trigger)?;
    let count = match args.get("count").filter(|v| !v.is_null()) {
        None => 5u32,
        Some(v) => {
            let n = v.as_i64().ok_or_else(|| IdeError::invalid("count must be an integer"))?;
            if !(1..=20).contains(&n) {
                return Err(IdeError::invalid("count must be between 1 and 20"));
            }
            n as u32
        }
    };
    let next_runs_ms = host.automations.preview_schedule_capped(&trigger, count, 20)?;
    let next_runs_iso: Vec<String> =
        next_runs_ms.iter().filter_map(|&ms| format_trigger_timestamp(&trigger, ms)).collect();
    let mut out = json!({
        "summary": trigger.summary(),
        "nextRunsMs": next_runs_ms,
        "nextRunsIso": next_runs_iso,
    });
    if let Some((expr, tz)) = trigger.to_cron()?
        && let Some(obj) = out.as_object_mut()
    {
        obj.insert("cronExpression".into(), Value::String(expr));
        obj.insert("timeZone".into(), Value::String(tz));
    }
    Output::json(out)
}

fn preview_automation_schedule() -> Tool {
    Tool::new(
        "preview_automation_schedule",
        "Validates an automation schedule `trigger` (5-field cron, preset schedule, or one-shot timestamp) and previews the next `count` firing times in both epoch milliseconds and zoned ISO-8601 timestamps.
Call this before `save_automation` to verify cron syntax and timezone behavior.",
        |call| async move {
            let host = call.host();
            let h = host.clone();
            let args = call.args.clone();
            host.blocking(move || run_preview_schedule_sync(&h, &args)).await
        },
    )
    .schema_param(
        "trigger",
        true,
        trigger_schema("Schedule trigger to validate and preview (`manual`, `hourly`, `daily`, `weekdays`, `weekly`, `cron`, or `oneShot`)."),
    )
    .param(Param::optional("count", ParamType::Integer, "Upcoming firing times to preview (1..=20, default 5)"))
}

fn parse_isolation(raw: Option<&str>, fallback: Isolation) -> IdeResult<Isolation> {
    match raw {
        None => Ok(fallback),
        Some("local") => Ok(Isolation::Local),
        Some("worktree") => Ok(Isolation::Worktree),
        Some(other) => Err(IdeError::invalid(format!("invalid `isolation` '{other}'; expected `local` or `worktree`"))),
    }
}

fn parse_continuity(raw: Option<&str>, fallback: AutomationContinuity) -> IdeResult<AutomationContinuity> {
    match raw {
        None => Ok(fallback),
        Some("newTask") => Ok(AutomationContinuity::NewTask),
        Some("sameTask") => Ok(AutomationContinuity::SameTask),
        Some(other) => {
            Err(IdeError::invalid(format!("invalid `continuity` '{other}'; expected `newTask` or `sameTask`")))
        }
    }
}

fn parse_permissions(raw: Option<&str>, fallback: AutomationPermissionMode) -> IdeResult<AutomationPermissionMode> {
    match raw {
        None => Ok(fallback),
        Some("default") => Ok(AutomationPermissionMode::Default),
        Some("assisted") => Ok(AutomationPermissionMode::Assisted),
        Some("allowAll") => Ok(AutomationPermissionMode::AllowAll),
        Some(other) => Err(IdeError::invalid(format!(
            "invalid `permissions` '{other}'; expected `default`, `assisted`, or `allowAll`"
        ))),
    }
}

fn parse_misfire_policy(
    raw: Option<&str>,
    present: bool,
    fallback: Option<AutomationMisfirePolicy>,
) -> IdeResult<Option<AutomationMisfirePolicy>> {
    if !present {
        return Ok(fallback);
    }
    match raw {
        None | Some("inherit") => Ok(None),
        Some("runOnce") => Ok(Some(AutomationMisfirePolicy::RunOnce)),
        Some("skip") => Ok(Some(AutomationMisfirePolicy::Skip)),
        Some(other) => Err(IdeError::invalid(format!(
            "invalid `misfirePolicy` '{other}'; expected `runOnce`, `skip`, or `inherit`"
        ))),
    }
}

fn parse_config_choices(raw: Option<&Value>, fallback: Vec<AgentConfigChoice>) -> IdeResult<Vec<AgentConfigChoice>> {
    let Some(val) = raw.filter(|v| !v.is_null()) else {
        return Ok(fallback);
    };
    serde_json::from_value::<Vec<AgentConfigChoice>>(val.clone())
        .map_err(|e| IdeError::invalid(format!("invalid `config`: {e}")))
}

fn save_automation() -> Tool {
    Tool::new(
        "save_automation",
        "Creates or updates a project-scoped Agent Automation in the target project (or imports a portable `.automation.md` template via `markdown`).
Validates the trigger, workspace trust, and provider first, then always asks the user for confirmation in an open project window (even in MCP brave mode).
Never modifies OS login-service settings (`autoStartService`) or global approval ceilings, and refuses calls from unattended scheduled runs.",
        |call| async move {
            ensure_not_scheduled_caller(&call)?;
            call.require_trust()?;

            let host = call.host();
            let root = ide_core::canonicalize(call.root()).unwrap_or_else(|_| call.root().to_path_buf());
            let id = call.opt_str("id")?;
            let existing = match id.as_deref() {
                Some(existing_id) => Some(ensure_project_owns_automation(&host, &root, existing_id)?),
                None => None,
            };

            let parsed_md = match call.opt_str("markdown")? {
                Some(md) => Some(parse_markdown(&md)?),
                None => None,
            };

            let name = call
                .opt_str("name")?
                .or_else(|| parsed_md.as_ref().map(|p| p.name.clone()))
                .or_else(|| existing.as_ref().map(|e| e.name.clone()))
                .map(|s| s.trim().to_owned())
                .filter(|s| !s.is_empty())
                .ok_or_else(|| IdeError::invalid("missing or empty `name`"))?;

            let prompt_text = call
                .opt_str("prompt")?
                .or_else(|| parsed_md.as_ref().map(|p| p.prompt.clone()))
                .or_else(|| existing.as_ref().map(|e| e.prompt.text.clone()))
                .map(|s| s.trim().to_owned())
                .filter(|s| !s.is_empty())
                .ok_or_else(|| IdeError::invalid("missing or empty `prompt`"))?;

            let provider = call
                .opt_str("provider")?
                .or_else(|| existing.as_ref().map(|e| e.provider.clone()))
                .map(|s| s.trim().to_owned())
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    IdeError::invalid("missing or empty `provider` (for example `claude`, `codex`, or `copilot`)")
                })?;
            {
                let agents = call.project.agents.clone();
                let candidate = provider.clone();
                let ok = host.blocking(move || Ok(agents.has_provider(&candidate))).await?;
                if !ok {
                    let known = call.project.agents.known_provider_ids().join(", ");
                    return Err(IdeError::invalid(format!(
                        "unknown `provider` '{provider}'; available providers: {known}"
                    )));
                }
            }

            let trigger = match call.args.get("trigger").filter(|v| !v.is_null()) {
                Some(raw) => parse_trigger_value(raw)?,
                None => parsed_md
                    .as_ref()
                    .map(|p| p.trigger.clone())
                    .or_else(|| existing.as_ref().map(|e| e.trigger.clone()))
                    .unwrap_or(AutomationTrigger::Manual),
            };

            let default_enabled = if parsed_md.is_some() || matches!(trigger, AutomationTrigger::Manual) {
                false
            } else {
                existing.as_ref().is_none_or(|e| e.enabled)
            };
            let enabled = call.flag("enabled", default_enabled)?;

            let (existing_isolation, existing_base, existing_auto_clean) = match existing.as_ref().map(|e| &e.workspace)
            {
                Some(AutomationWorkspace::Project { isolation, base, auto_clean_worktree, .. }) => {
                    (*isolation, base.clone(), *auto_clean_worktree)
                }
                _ => (Isolation::Local, None, true),
            };
            let isolation = parse_isolation(call.opt_str("isolation")?.as_deref(), existing_isolation)?;
            let base = if call.args.get("base").is_some() {
                call.opt_str("base")?.map(|b| b.trim().to_owned()).filter(|b| !b.is_empty())
            } else {
                existing_base
            };
            let auto_clean_worktree = call.flag("autoCleanWorktree", existing_auto_clean)?;
            let continuity = parse_continuity(
                call.opt_str("continuity")?.as_deref(),
                existing.as_ref().map_or(AutomationContinuity::NewTask, |e| e.continuity),
            )?;
            let permissions = parse_permissions(
                call.opt_str("permissions")?.as_deref(),
                existing.as_ref().map_or(AutomationPermissionMode::Assisted, |e| e.permissions),
            )?;
            let config = parse_config_choices(
                call.args.get("config"),
                existing.as_ref().map(|e| e.config.clone()).unwrap_or_default(),
            )?;
            let misfire_policy = parse_misfire_policy(
                call.opt_str("misfirePolicy")?.as_deref(),
                call.args.get("misfirePolicy").is_some(),
                existing.as_ref().and_then(|e| e.misfire_policy),
            )?;

            let disable_after_ms = match call.args.get("disableAfterMs") {
                Some(Value::Null) => None,
                Some(v) => {
                    let n = v.as_f64().ok_or_else(|| IdeError::invalid("disableAfterMs must be a number"))?;
                    if !n.is_finite() || n < 0.0 {
                        return Err(IdeError::invalid("disableAfterMs must be >= 0"));
                    }
                    (n > 0.0).then_some(n)
                }
                None => {
                    parsed_md.as_ref().and_then(|p| p.disable_after_ms).or(existing.as_ref().and_then(|e| e.disable_after_ms))
                }
            };

            let max_runs = match call.opt_i64("maxRuns")? {
                Some(n) if n < 0 => return Err(IdeError::invalid("maxRuns must be >= 0")),
                Some(0) => None,
                Some(n) => Some(n as u32),
                None if call.args.get("maxRuns").is_some_and(Value::is_null) => None,
                None => parsed_md.as_ref().and_then(|p| p.max_runs).or(existing.as_ref().and_then(|e| e.max_runs)),
            };

            let default_allow_self_schedule = parsed_md
                .as_ref()
                .map(|p| p.allow_agent_schedule)
                .or_else(|| existing.as_ref().map(|e| e.allow_agent_schedule))
                .unwrap_or(false);
            let allow_agent_schedule = call.flag("allowAgentSchedule", default_allow_self_schedule)?;
            let clear_override = call.flag("clearOverride", false)?;

            let workspace = AutomationWorkspace::Project {
                root: IpcPath(root),
                isolation,
                base: base.clone(),
                auto_clean_worktree,
            };

            // Pre-validate workspace trust (including parent Git repository trust for worktrees)
            // and trigger syntax BEFORE showing the UI confirmation dialog.
            crate::automations::check_workspace_trust(&host, &workspace).map_err(IdeError::invalid)?;
            let now = host.automations.now_ms();
            let next_ms = trigger.next_run_after(now)?;
            let preserves_future_override = existing.as_ref().is_some_and(|e| {
                enabled
                    && allow_agent_schedule
                    && !clear_override
                    && e.trigger == trigger
                    && max_runs.is_none_or(|max| e.run_count < max)
                    && e.next_run_override_ms.is_some_and(|ms| ms > now && disable_after_ms.is_none_or(|exp| ms < exp))
            });
            if enabled && matches!(trigger, AutomationTrigger::OneShot { .. }) && next_ms.is_none() && !preserves_future_override {
                return Err(IdeError::invalid("one-shot timestamp must be in the future when enabled"));
            }

            let subject = match &existing {
                Some(_) => format!("update automation `{name}`"),
                None => format!("create automation `{name}`"),
            };
            let isolation_desc = match (&isolation, &base) {
                (Isolation::Worktree, Some(b)) => format!("worktree (base: {b})"),
                (Isolation::Worktree, None) => "worktree".to_owned(),
                (Isolation::Local, _) => "local checkout".to_owned(),
            };
            let continuity_desc = match continuity {
                AutomationContinuity::NewTask => "newTask",
                AutomationContinuity::SameTask => "sameTask",
            };
            let self_sched_line = if allow_agent_schedule {
                "\nSelf-scheduling: ALLOWED (runs can call schedule_next_run without confirmation)"
            } else {
                ""
            };
            let mut detail = format!(
                "Name: {name}\nSchedule: {} (enabled: {enabled}){self_sched_line}\nProvider: {provider}\nIsolation: {isolation_desc}\nContinuity: {continuity_desc}\nPermissions: {}\nPrompt:\n{}",
                trigger.summary(),
                describe_effective_permissions(&host, permissions),
                truncate_preview(&prompt_text, PROMPT_PREVIEW_CHARS),
            );
            if let Some(existing) = &existing {
                detail = format!("ID: {}\n{detail}", existing.id);
            }
            let detail = prepend_brave_mode_note(&host, detail);
            call.confirm_always(&subject, Some(detail)).await?;

            let prompt = AgentPrompt {
                text: prompt_text,
                target_provider: None,
                target_config: Vec::new(),
                swarm: false,
                files: existing.as_ref().map(|e| e.prompt.files.clone()).unwrap_or_default(),
                images: existing.as_ref().map(|e| e.prompt.images.clone()).unwrap_or_default(),
                editor: None,
            };
            let input = SaveAutomationInput {
                id,
                name,
                enabled,
                prompt,
                workspace,
                continuity,
                provider,
                config,
                permissions,
                mcp_overrides: existing.as_ref().map(|e| e.mcp_overrides.clone()).unwrap_or_default(),
                skill_overrides: existing.as_ref().map(|e| e.skill_overrides.clone()).unwrap_or_default(),
                memory_overrides: existing.as_ref().and_then(|e| e.memory_overrides.clone()),
                trigger,
                allow_agent_schedule,
                clear_override,
                misfire_policy,
                disable_after_ms,
                max_runs,
            };

            let h = host.clone();
            let saved = host.blocking(move || h.automations.save(&h, input)).await?;
            Output::json(json!({ "automation": format_automation_json(&saved, false)? }))
        },
    )
    .write()
    .param(Param::optional("id", ParamType::String, "Existing automation ID in this project to update; omit to create"))
    .param(Param::optional(
        "markdown",
        ParamType::String,
        "Optional `.automation.md` template (YAML frontmatter + prompt body); explicit fields override parsed values",
    ))
    .param(Param::optional("name", ParamType::String, "Automation name (required when creating without `markdown`)"))
    .param(Param::optional("prompt", ParamType::String, "Prompt sent to the agent on each run"))
    .param(Param::optional(
        "provider",
        ParamType::String,
        "Agent provider ID (for example `claude`, `codex`, `copilot`, `cursor`, or a custom ACP agent ID)",
    ))
    .schema_param(
        "trigger",
        false,
        trigger_schema("Schedule trigger (`manual`, `hourly`, `daily`, `weekdays`, `weekly`, `cron`, or `oneShot`). Defaults to `manual` on create."),
    )
    .param(Param::optional(
        "enabled",
        ParamType::Boolean,
        "Whether the schedule is active (defaults to false for `manual` and `markdown` imports, true for new schedules)",
    ))
    .param(Param::optional(
        "allowAgentSchedule",
        ParamType::Boolean,
        "Allow runs of this automation to call `schedule_next_run` to set their own next firing time and prompt without interactive confirmation (default false)",
    ))
    .param(Param::optional(
        "clearOverride",
        ParamType::Boolean,
        "On updates, explicitly clear any pending agent-scheduled `nextRunOverrideMs` and `nextPromptOverride` (default false; non-schedule edits otherwise preserve a valid future override)",
    ))
    .schema_param(
        "isolation",
        false,
        json!({
            "type": "string",
            "enum": ["local", "worktree"],
            "description": "Where runs execute: `local` (project checkout, default) or `worktree` (fresh Git worktree; recommended for unattended code edits)"
        }),
    )
    .param(Param::optional("base", ParamType::String, "Optional base Git branch/ref when `isolation` is `worktree`"))
    .param(Param::optional(
        "autoCleanWorktree",
        ParamType::Boolean,
        "Automatically remove zero-diff worktrees after `newTask` worktree runs (default true)",
    ))
    .schema_param(
        "continuity",
        false,
        json!({
            "type": "string",
            "enum": ["newTask", "sameTask"],
            "description": "`newTask` starts a fresh session each run (default); `sameTask` continues the previous session"
        }),
    )
    .schema_param(
        "permissions",
        false,
        json!({
            "type": "string",
            "enum": ["default", "assisted", "allowAll"],
            "description": "Unattended approval level (`assisted` default); capped at runtime by Settings › Agents › New task approvals"
        }),
    )
    .schema_param(
        "config",
        false,
        json!({
            "type": "array",
            "description": "Optional session configuration choices (for example model, reasoning effort, or context window)",
            "items": {
                "type": "object",
                "properties": {
                    "id": { "type": "string" },
                    "value": { "type": "string" }
                },
                "required": ["id", "value"]
            }
        }),
    )
    .schema_param(
        "misfirePolicy",
        false,
        json!({
            "type": "string",
            "enum": ["runOnce", "skip", "inherit"],
            "description": "Behavior after missed scheduled windows while asleep (`runOnce`, `skip`, or `inherit` host default)"
        }),
    )
    .schema_param(
        "disableAfterMs",
        false,
        json!({
            "type": ["number", "null"],
            "description": "Optional epoch timestamp (ms) after which the schedule disables automatically (`0` or `null` clears)"
        }),
    )
    .param(Param::optional(
        "maxRuns",
        ParamType::Integer,
        "Optional maximum run count before the schedule disables automatically (`0` clears)",
    ))
}

fn control_automation() -> Tool {
    Tool::new(
        "control_automation",
        "Enables, pauses, runs immediately, or deletes an Agent Automation of the target project, or pauses all active schedules of the target project (`pause_all`).
Always asks for confirmation in an open project window first (even in MCP brave mode), and refuses calls from unattended scheduled runs.",
        |call| async move {
            ensure_not_scheduled_caller(&call)?;
            call.require_trust()?;

            let action = call.str("action")?;
            let host = call.host();
            let root = ide_core::canonicalize(call.root()).unwrap_or_else(|_| call.root().to_path_buf());

            match action.as_str() {
                "pause_all" => {
                    let detail = prepend_brave_mode_note(
                        &host,
                        format!("Pause all enabled automations and session schedules in {}", root.display()),
                    );
                    call.confirm_always("pause all project automations", Some(detail)).await?;
                    let h = host.clone();
                    let roots = vec![root];
                    let paused_count =
                        host.blocking(move || h.automations.pause_all_scoped(&h, Some(&roots), false)).await?;
                    Output::json(json!({
                        "action": "pause_all",
                        "pausedCount": paused_count,
                    }))
                }
                "enable" | "pause" | "run_now" | "delete" => {
                    let id = call.str("id")?;
                    let auto = ensure_project_owns_automation(&host, &root, &id)?;
                    if matches!(action.as_str(), "enable" | "run_now") {
                        crate::automations::check_workspace_trust(&host, &auto.workspace)
                            .map_err(IdeError::invalid)?;
                    }
                    if action == "enable" {
                        let now = host.automations.now_ms();
                        let next = auto.trigger.next_run_after(now)?;
                        let has_future_override = auto.next_run_override_ms.is_some_and(|ms| ms > now);
                        if matches!(auto.trigger, AutomationTrigger::OneShot { .. })
                            && next.is_none()
                            && !has_future_override
                        {
                            return Err(IdeError::invalid(
                                "one-shot timestamp is in the past; update its schedule before enabling",
                            ));
                        }
                    }

                    let verb = match action.as_str() {
                        "enable" => "enable",
                        "pause" => "pause",
                        "run_now" => "run now",
                        "delete" => "delete",
                        _ => unreachable!(),
                    };
                    let subject = format!("{verb} automation `{}`", auto.name);
                    let detail = prepend_brave_mode_note(
                        &host,
                        format!(
                            "Action: {action}\nID: {}\nName: {}\nSchedule: {}\nProvider: {}\nPrompt:\n{}",
                            auto.id,
                            auto.name,
                            auto.trigger.summary(),
                            auto.provider,
                            truncate_preview(&auto.prompt.text, PROMPT_PREVIEW_CHARS),
                        ),
                    );
                    call.confirm_always(&subject, Some(detail)).await?;

                    match action.as_str() {
                        "enable" | "pause" => {
                            let enabled = action == "enable";
                            let h = host.clone();
                            let updated = host.blocking(move || h.automations.set_enabled(&h, &id, enabled)).await?;
                            Output::json(json!({
                                "action": action,
                                "automation": format_automation_json(&updated, false)?,
                            }))
                        }
                        "run_now" => {
                            let run = host.automations.clone().run_now(&host, &id).await?;
                            Output::json(json!({
                                "action": "run_now",
                                "run": run,
                            }))
                        }
                        "delete" => {
                            let h = host.clone();
                            let target_id = id.clone();
                            host.blocking(move || h.automations.delete(&h, &target_id)).await?;
                            Output::json(json!({
                                "action": "delete",
                                "deletedId": id,
                            }))
                        }
                        _ => unreachable!(),
                    }
                }
                other => Err(IdeError::invalid(format!(
                    "invalid `action` '{other}'; expected `enable`, `pause`, `pause_all`, `run_now`, or `delete`"
                ))),
            }
        },
    )
    .write()
    .schema_param(
        "action",
        true,
        json!({
            "type": "string",
            "enum": ["enable", "pause", "pause_all", "run_now", "delete"],
            "description": "Action to perform on this project's automations"
        }),
    )
    .param(Param::optional(
        "id",
        ParamType::String,
        "Automation ID in this project (required for `enable`, `pause`, `run_now`, and `delete`)",
    ))
}

pub(super) fn run_schedule_next_run_sync(
    host: &Arc<Host>,
    caller_session: Option<&ide_agent::McpCallerSession>,
    args: &Value,
) -> IdeResult<Output> {
    let Some(caller) = caller_session else {
        return Err(IdeError::invalid(
            "schedule_next_run can only be called from an active Agent Automation run inside OpenIDEA; use save_automation to create a new automation",
        ));
    };

    let done = match args.get("done").filter(|v| !v.is_null()) {
        Some(v) => v.as_bool().ok_or_else(|| IdeError::invalid("done must be a boolean"))?,
        None => false,
    };

    let prompt = match args.get("prompt").filter(|v| !v.is_null()) {
        Some(v) => Some(v.as_str().map(str::to_owned).ok_or_else(|| IdeError::invalid("prompt must be a string"))?),
        None => None,
    };

    let opt_f64 = |key: &str| -> IdeResult<Option<f64>> {
        match args.get(key).filter(|v| !v.is_null()) {
            None => Ok(None),
            Some(v) => {
                let n = v.as_f64().ok_or_else(|| IdeError::invalid(format!("{key} must be a number")))?;
                if !n.is_finite() || n <= 0.0 {
                    return Err(IdeError::invalid(format!("{key} must be > 0")));
                }
                Ok(Some(n))
            }
        }
    };

    let delay_minutes = opt_f64("delayMinutes")?;
    let delay_seconds = opt_f64("delaySeconds")?;
    let run_at_ms = opt_f64("runAtMs")?;
    let run_at_iso = match args.get("runAtIso").filter(|v| !v.is_null()) {
        None => None,
        Some(v) => {
            let s = v.as_str().ok_or_else(|| IdeError::invalid("runAtIso must be a string"))?;
            Some(parse_iso_timestamp_ms(s)?)
        }
    };

    let provided_timing = [delay_minutes.is_some(), delay_seconds.is_some(), run_at_ms.is_some(), run_at_iso.is_some()]
        .into_iter()
        .filter(|&b| b)
        .count();

    if done && (provided_timing > 0 || prompt.is_some()) {
        return Err(IdeError::invalid(
            "cannot combine `done: true` with `prompt`, `delayMinutes`, `delaySeconds`, `runAtIso`, or `runAtMs`",
        ));
    }
    if !done && provided_timing != 1 {
        return Err(IdeError::invalid(
            "specify exactly one of `delayMinutes`, `delaySeconds`, `runAtIso`, or `runAtMs` (or `done: true` to clear override)",
        ));
    }

    let schedule = delay_minutes
        .map(|mins| SelfScheduleTime::After(mins * 60_000.0))
        .or_else(|| delay_seconds.map(|secs| SelfScheduleTime::After(secs * 1_000.0)))
        .or_else(|| run_at_ms.or(run_at_iso).map(SelfScheduleTime::At));

    let updated = host.automations.schedule_next_run_from_agent(host, caller, schedule, prompt)?;
    let next_iso = updated.next_run_ms.and_then(|ms| format_trigger_timestamp(&updated.trigger, ms));
    Output::json(json!({
        "scheduled": !done,
        "nextRunMs": updated.next_run_ms,
        "nextRunIso": next_iso,
        "nextRunOverrideMs": updated.next_run_override_ms,
        "nextPromptOverride": updated.next_prompt_override,
        "automation": format_automation_json(&updated, false)?,
    }))
}

fn schedule_next_run() -> Tool {
    Tool::new(
        "schedule_next_run",
        "Schedules a one-time next-run override (`nextRunOverrideMs` and optional `nextPromptOverride`) for the currently executing Agent Automation without human confirmation, or clears any pending override (`done: true`) so the regular schedule continues (leaving `manual` automations idle and disabling elapsed `oneShot` automations).
Keeps the automation's configured `trigger` and base `prompt` intact, works only during an active scheduled run of an automation with `allowAgentSchedule` enabled (including `oneShot` seed runs, which auto-disable once a run completes without scheduling a follow-up), enforces a 60-second minimum delay, and respects `maxRuns` and `disableAfterMs` limits.",
        |call| async move {
            let host = call.host();
            let h = host.clone();
            let caller_session = call.caller_session.clone();
            let args = call.args.clone();
            host.blocking(move || run_schedule_next_run_sync(&h, caller_session.as_ref(), &args)).await
        },
    )
    .write()
    .schema_param(
        "delayMinutes",
        false,
        json!({
            "type": "number",
            "description": "Minutes from now until the next run (>= 1; supports fractional minutes)"
        }),
    )
    .schema_param(
        "delaySeconds",
        false,
        json!({
            "type": "number",
            "description": "Seconds from now until the next run (>= 60)"
        }),
    )
    .param(Param::optional(
        "runAtIso",
        ParamType::String,
        "ISO-8601 / RFC-3339 timestamp with timezone offset for the next run (for example `2026-12-01T23:30:00-08:00`)",
    ))
    .schema_param(
        "runAtMs",
        false,
        json!({
            "type": "number",
            "description": "Epoch timestamp in milliseconds for the next run"
        }),
    )
    .param(Param::optional(
        "prompt",
        ParamType::String,
        "Optional updated prompt instructions for the next run; omit to keep the automation's current prompt",
    ))
    .param(Param::optional(
        "done",
        ParamType::Boolean,
        "Set `true` to clear the pending override and resume the configured schedule",
    ))
}
