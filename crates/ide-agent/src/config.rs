//! Session settings (model, mode, thinking effort…), slash commands and context use, as
//! the agent reports them over ACP.

use crate::model::{
    AgentCommand, AgentCommandChoice, AgentCommandSource, AgentConfigOption, AgentConfigValue, AgentConfigVia,
    AgentCost, AgentLimit, AgentModelPricing, AgentTokens, AgentUsage,
};
use serde_json::{Value, json};

/// Client-side approvals for ACP agents without their own bypass setting.
pub(crate) const CLIENT_APPROVAL: &str = "openidea.approval";
/// Cursor keeps the original setting id and global defaults for saved tasks.
pub(crate) const CURSOR_APPROVAL: &str = "openidea.cursor.approval";

/// Whether the agent's edits are reviewed with these settings: they approve everything, or the
/// agent writes files without asking but asks before commands. Of the latter only those listed.
pub(crate) fn reviewable(agent: &str, config: &[AgentConfigOption]) -> bool {
    !config.iter().any(|o| o.id == "collaboration_mode" && o.current.as_deref() == Some("plan"))
        && (bypass_approvals(config)
            || config.iter().any(|o| {
                o.category.as_deref() == Some("mode")
                    && matches!(
                        (agent, o.current.as_deref()),
                        ("claude" | "claude-acp", Some("acceptEdits")) | ("gemini", Some("auto_edit" | "autoEdit"))
                    )
            }))
}

pub(crate) fn is_client_approval(id: &str) -> bool {
    matches!(id, CLIENT_APPROVAL | CURSOR_APPROVAL)
}

fn agent_can_bypass(config: &[AgentConfigOption]) -> bool {
    config.iter().any(|o| {
        !is_client_approval(&o.id)
            && o.category.as_deref().and_then(bypass_value).is_some_and(|b| o.values.iter().any(|v| b(&v.value)))
    })
}

pub(crate) fn add_client_options(spec: &crate::provider::ProviderSpec, config: &mut Vec<AgentConfigOption>) {
    let id = if spec.base_id() == "cursor" {
        CURSOR_APPROVAL
    } else if spec.driver == crate::provider::Driver::Acp && !agent_can_bypass(config) {
        CLIENT_APPROVAL
    } else {
        config.retain(|o| !is_client_approval(&o.id));
        return;
    };
    config.retain(|o| !is_client_approval(&o.id) || o.id == id);
    if config.iter().any(|o| o.id == id) {
        return;
    }
    config.push(AgentConfigOption {
        id: id.into(),
        name: "Approvals".into(),
        description: Some("Tool approvals for this conversation".into()),
        category: Some("approval".into()),
        current: Some("ask".into()),
        default_value: Some("ask".into()),
        via: AgentConfigVia::Option,
        boolean: None,
        values: vec![
            AgentConfigValue {
                value: "ask".into(),
                name: "Ask for approval".into(),
                description: Some("Show permission requests from the agent".into()),
                cost_category: None,
                usage_multiplier: None,
                pricing: None,
            },
            AgentConfigValue {
                value: "bypass".into(),
                name: "Bypass approvals".into(),
                description: Some("Automatically approve tool requests in this conversation".into()),
                cost_category: None,
                usage_multiplier: None,
                pricing: None,
            },
        ],
    });
}

/// Whether the current settings approve tool requests without asking: a bypass mode,
/// an allow-all permissions option, or a bypass approval policy.
pub(crate) fn bypass_approvals(config: &[AgentConfigOption]) -> bool {
    if config.iter().any(|o| is_client_approval(&o.id) && o.current.as_deref() == Some("bypass")) {
        return true;
    }
    let selected = |category: &str| {
        config.iter().find(|o| o.category.as_deref() == Some(category)).and_then(|o| o.current.as_deref())
    };
    ["mode", "permissions", "approval"]
        .into_iter()
        .any(|category| selected(category).zip(bypass_value(category)).is_some_and(|(value, bypass)| bypass(value)))
}

/// Canonical snapshot of approval-bearing config options (`mode`, `permissions`, `approval`)
/// so auto-resume can refuse to run silently if permission policy drifted while closed.
pub(crate) fn approval_fingerprint(config: &[AgentConfigOption]) -> Option<String> {
    let mut parts: Vec<String> = config
        .iter()
        .filter(|o| matches!(o.category.as_deref(), Some("mode" | "permissions" | "approval")))
        .filter_map(|o| Some(format!("{}={}", o.id, o.current.as_deref()?)))
        .collect();
    if parts.is_empty() {
        return None;
    }
    parts.sort();
    Some(parts.join(";"))
}

/// For an option of `category` that can approve everything, what tells its approving values.
fn bypass_value(category: &str) -> Option<fn(&str) -> bool> {
    match category {
        "mode" => Some(is_bypass_mode),
        "permissions" => Some(|v| matches!(v.to_ascii_lowercase().as_str(), "on" | "true")),
        "approval" => Some(|v| v.eq_ignore_ascii_case("bypass")),
        _ => None,
    }
}

/// Moves options that approve everything without asking to a value that asks: the agent's
/// own default (when it asks), else `default` or `ask`, else its first one that asks.
pub(crate) fn ask_for_approvals(config: &mut [AgentConfigOption]) {
    for option in config {
        let Some(bypass) = option.category.as_deref().and_then(bypass_value) else { continue };
        if option.current.as_deref().is_some_and(|c| !bypass(c)) {
            continue;
        }
        if let Some(value) = asking_value(option, bypass) {
            option.current = Some(value);
        }
    }
}

fn asking_value(option: &AgentConfigOption, bypass: fn(&str) -> bool) -> Option<String> {
    let asks = |v: &&AgentConfigValue| !bypass(&v.value);
    option
        .default_value
        .as_deref()
        .and_then(|def| option.values.iter().filter(asks).find(|v| v.value == def))
        .or_else(|| {
            ["default", "ask"]
                .iter()
                .find_map(|preferred| option.values.iter().filter(asks).find(|v| v.value == *preferred))
        })
        .or_else(|| option.values.iter().find(asks))
        .map(|v| v.value.clone())
}

/// The mode in which something other than the user decides what needs asking. By agent, since the
/// ids don't tell: Codex's `auto` is Workspace access, which puts its requests to the user.
fn auto_mode(base: &str) -> Option<&'static str> {
    match base {
        "claude" | "claude-acp" => Some("auto"),
        "codex" | "codex-acp" => Some("auto-review"),
        _ => None,
    }
}

/// A provider's native auto mode delegates approval decisions and is not the Ask policy.
pub(crate) fn native_auto_approvals(base: &str, config: &[AgentConfigOption]) -> bool {
    auto_mode(base).is_some_and(|auto| {
        config.iter().any(|o| o.category.as_deref() == Some("mode") && o.current.as_deref() == Some(auto))
    })
}

/// Keep explicit Ask distinct from the provider's native Auto even when its default/current
/// option is Auto. Codex's Workspace access ("auto") still asks the user.
pub(crate) fn apply_ask_mode(base: &str, config: &mut [AgentConfigOption]) {
    ask_for_approvals(config);
    let Some(auto) = auto_mode(base) else { return };
    for option in
        config.iter_mut().filter(|o| o.category.as_deref() == Some("mode") && o.current.as_deref() == Some(auto))
    {
        let asks = |v: &&AgentConfigValue| v.value != auto && !is_bypass_mode(&v.value);
        let value = option
            .default_value
            .as_deref()
            .and_then(|def| option.values.iter().filter(asks).find(|v| v.value == def))
            .or_else(|| {
                ["default", "ask"]
                    .iter()
                    .find_map(|preferred| option.values.iter().filter(asks).find(|v| v.value == *preferred))
            })
            .or_else(|| option.values.iter().find(asks));
        if let Some(value) = value {
            option.current = Some(value.value.clone());
        }
    }
}

fn offers(option: &AgentConfigOption, value: &str) -> bool {
    option.values.iter().any(|v| v.value == value)
}

/// Moves the mode to the auto mode of agent `base`; an agent that offers none asks.
pub(crate) fn apply_auto_mode(base: &str, config: &mut [AgentConfigOption]) {
    ask_for_approvals(config);
    if let Some(auto) = auto_mode(base)
        && let Some(mode) = config.iter_mut().find(|o| o.category.as_deref() == Some("mode") && offers(o, auto))
    {
        mode.current = Some(auto.into());
    }
}

/// The value that asks, when `value` is the auto mode of agent `base` and `option` doesn't offer it.
pub(crate) fn asks_without_auto_mode(base: &str, option: &AgentConfigOption, value: &str) -> Option<String> {
    let missing = option.category.as_deref() == Some("mode")
        && auto_mode(base) == Some(value)
        && !option.values.is_empty()
        && !offers(option, value);
    missing.then(|| asking_value(option, is_bypass_mode)).flatten()
}

/// Moves approval-bearing options (`mode`, `permissions`, `approval`) to their approving value.
pub(crate) fn apply_bypass_approvals(config: &mut [AgentConfigOption]) {
    for option in config.iter_mut().filter(|o| o.id != CLIENT_APPROVAL) {
        let Some(bypass) = option.category.as_deref().and_then(bypass_value) else { continue };
        if let Some(value) = option.values.iter().find(|v| bypass(&v.value)) {
            option.current = Some(value.value.clone());
        }
    }
}

/// Applies provider-specific defaults to per-model options for new tasks without altering `default_value`.
pub(crate) fn apply_model_defaults(provider: &str, options: &mut [AgentConfigOption]) {
    if provider != "cursor" {
        return;
    }
    if let Some(fast) = options.iter_mut().find(|o| is_fast_option(&o.id))
        && fast.values.iter().any(|v| v.value == "false")
    {
        fast.current = Some("false".into());
    }
}

fn is_bypass_mode(mode: &str) -> bool {
    // Mode ids can be URL-like (`…/session-modes#yolo`), as the composer's mode icon also assumes.
    let lower = mode.to_lowercase();
    let m: String =
        lower.rsplit(['#', '/']).next().unwrap_or_default().chars().filter(char::is_ascii_lowercase).collect();
    m.contains("bypass") || m == "yolo" || m.contains("fullaccess") || m == "dangerous" || m == "autopilot"
}

fn upsert_choice(wanted: &mut Vec<crate::model::AgentConfigChoice>, id: &str, value: &str) {
    if let Some(existing) = wanted.iter_mut().find(|c| c.id == id) {
        existing.value = value.to_owned();
    } else {
        wanted.push(crate::model::AgentConfigChoice { id: id.to_owned(), value: value.to_owned() });
    }
}

pub(crate) fn is_approval_option(opt: &AgentConfigOption) -> bool {
    is_client_approval(&opt.id) || matches!(opt.category.as_deref(), Some("mode" | "permissions" | "approval"))
}

pub(crate) fn is_approval_option_id(id: &str) -> bool {
    is_client_approval(id) || matches!(id, "mode" | "allow_all" | "permissions" | "approval" | "approval_policy")
}

fn wanted_val(wanted: &[crate::model::AgentConfigChoice], id: &str) -> Option<String> {
    wanted.iter().find(|c| c.id == id).map(|c| c.value.clone())
}

/// Whether a scheduled turn with permission policy `mode` may run in the agent's auto mode at most.
fn allows_auto_mode(
    mode: Option<crate::automation::AutomationPermissionMode>,
    interactive: ide_core::settings::NewTaskApprovals,
) -> bool {
    interactive == ide_core::settings::NewTaskApprovals::Auto
        && matches!(mode, None | Some(crate::automation::AutomationPermissionMode::AllowAll))
}

/// Applies an automation's permission policy (`mode`) to `config` and `wanted`, enforcing the
/// user's interactive approval setting (`interactive`) as a strict ceiling: with
/// [`ide_core::settings::NewTaskApprovals::Auto`] the agent's auto mode, or asking when it has
/// none. When `mode` is `None` (an in-session `/loop` or `Send Later` turn), clamps any bypass
/// options down unless `interactive` is [`ide_core::settings::NewTaskApprovals::Bypass`].
pub(crate) fn clamp_automation_permissions(
    provider: &str,
    mode: Option<crate::automation::AutomationPermissionMode>,
    interactive: ide_core::settings::NewTaskApprovals,
    config: &mut [AgentConfigOption],
    wanted: &mut Vec<crate::model::AgentConfigChoice>,
) {
    use crate::automation::AutomationPermissionMode;
    use ide_core::settings::NewTaskApprovals;

    if mode.is_none() && interactive == NewTaskApprovals::Bypass {
        return;
    }

    let allow_bypass = interactive == NewTaskApprovals::Bypass && mode == Some(AutomationPermissionMode::AllowAll);

    if !allow_bypass {
        // Strip any explicit bypass choices from `wanted` first so they cannot re-elevate later.
        wanted.retain(|c| match c.id.as_str() {
            "mode" => !is_bypass_mode(&c.value),
            "allow_all" | "permissions" => !matches!(c.value.to_ascii_lowercase().as_str(), "on" | "true"),
            "approval" | CLIENT_APPROVAL | CURSOR_APPROVAL => !c.value.eq_ignore_ascii_case("bypass"),
            "approval_policy" => !c.value.eq_ignore_ascii_case("never"),
            _ => true,
        });
        ask_for_approvals(config);
    }

    // Before the agent listed its modes, its auto mode is asked for: the session falls back to
    // asking when it has none.
    let auto_or = |ask: &str, config: &[AgentConfigOption]| {
        let listed = config.iter().find(|o| o.id == "mode" || o.category.as_deref() == Some("mode"));
        auto_mode(provider).filter(|auto| listed.is_none_or(|o| offers(o, auto))).unwrap_or(ask).to_owned()
    };

    match provider {
        "claude" | "claude-acp" => {
            let cur_wanted = wanted_val(wanted, "mode");
            let target = if allow_bypass {
                match cur_wanted.as_deref() {
                    Some("default" | "plan" | "acceptEdits") => cur_wanted.as_deref().unwrap().to_owned(),
                    _ => "bypassPermissions".to_owned(),
                }
            } else if allows_auto_mode(mode, interactive) {
                match cur_wanted.as_deref() {
                    Some("default" | "plan" | "acceptEdits") => cur_wanted.as_deref().unwrap().to_owned(),
                    _ => auto_or("default", config),
                }
            } else if interactive != NewTaskApprovals::Ask && mode == Some(AutomationPermissionMode::Assisted) {
                match cur_wanted.as_deref() {
                    Some("default" | "plan") => cur_wanted.as_deref().unwrap().to_owned(),
                    _ => "acceptEdits".to_owned(),
                }
            } else {
                // Either Default mode or interactive policy is Ask (where interactive Claude starts in `default`).
                match cur_wanted.as_deref() {
                    Some("plan") => "plan".to_owned(),
                    _ => "default".to_owned(),
                }
            };
            if let Some(opt) = config.iter_mut().find(|o| o.id == "mode" || o.category.as_deref() == Some("mode"))
                && opt.values.iter().any(|v| v.value == target)
            {
                let id = opt.id.clone();
                opt.current = Some(target.clone());
                upsert_choice(wanted, &id, &target);
            } else if mode.is_some() || cur_wanted.is_some() {
                upsert_choice(wanted, "mode", &target);
            }
        }
        "codex" | "codex-acp" => {
            let cur_wanted = wanted_val(wanted, "mode");
            let target = if allow_bypass {
                match cur_wanted.as_deref() {
                    Some("read-only" | "ask" | "auto" | "auto-review") => cur_wanted.as_deref().unwrap().to_owned(),
                    _ => "full-access".to_owned(),
                }
            } else if allows_auto_mode(mode, interactive) {
                match cur_wanted.as_deref() {
                    Some("read-only" | "ask" | "auto") => cur_wanted.as_deref().unwrap().to_owned(),
                    _ => auto_or("ask", config),
                }
            } else if mode == Some(AutomationPermissionMode::Default) {
                "read-only".to_owned()
            } else if mode.is_some() {
                // Assisted, or AllowAll clamped by interactive Ask (`ask_for_approvals` maps full-access -> ask).
                match cur_wanted.as_deref() {
                    Some("read-only") => "read-only".to_owned(),
                    _ => "ask".to_owned(),
                }
            } else {
                // Scheduled /loop or Send Later under interactive Ask: never full-access, and requests
                // to leave the sandbox go to the user, so Auto review becomes Workspace access.
                match cur_wanted.as_deref() {
                    Some("read-only" | "ask" | "auto") => cur_wanted.as_deref().unwrap().to_owned(),
                    Some("auto-review") => "auto".to_owned(),
                    _ => "ask".to_owned(),
                }
            };
            if let Some(opt) = config.iter_mut().find(|o| o.id == "mode" || o.category.as_deref() == Some("mode"))
                && opt.values.iter().any(|v| v.value == target)
            {
                let id = opt.id.clone();
                opt.current = Some(target.clone());
                upsert_choice(wanted, &id, &target);
            } else if mode.is_some() || cur_wanted.is_some() {
                upsert_choice(wanted, "mode", &target);
            }
        }
        "copilot" => {
            if allow_bypass {
                if !matches!(wanted_val(wanted, "allow_all").as_deref(), Some("off" | "false")) {
                    upsert_choice(wanted, "allow_all", "on");
                    if let Some(opt) = config.iter_mut().find(|o| o.id == "allow_all") {
                        opt.current = Some("on".into());
                    }
                }
            } else {
                upsert_choice(wanted, "allow_all", "off");
                if let Some(opt) = config.iter_mut().find(|o| o.id == "allow_all") {
                    opt.current = Some("off".into());
                }
                let non_auto = match wanted_val(wanted, "mode").as_deref() {
                    Some("plan") => "plan",
                    _ => "agent",
                };
                if mode.is_some() || config.iter().any(|o| o.id == "mode" && o.current.as_deref() == Some("autopilot"))
                {
                    upsert_choice(wanted, "mode", non_auto);
                }
                if let Some(opt) = config.iter_mut().find(|o| o.id == "mode")
                    && (mode.is_some() || opt.current.as_deref() == Some("autopilot"))
                    && opt.values.iter().any(|v| v.value == non_auto)
                {
                    opt.current = Some(non_auto.into());
                }
            }
        }
        "cursor" => {
            let target = if allow_bypass && wanted_val(wanted, CURSOR_APPROVAL).as_deref() != Some("ask") {
                "bypass"
            } else {
                "ask"
            };
            upsert_choice(wanted, CURSOR_APPROVAL, target);
            if let Some(opt) = config.iter_mut().find(|o| o.id == CURSOR_APPROVAL) {
                opt.current = Some(target.into());
            }
        }
        _ => {
            if allow_bypass {
                let user_chose_non_bypass = config.iter().any(|o| {
                    is_approval_option(o)
                        && wanted.iter().any(|c| {
                            c.id == o.id && o.category.as_deref().and_then(bypass_value).is_some_and(|b| !b(&c.value))
                        })
                });
                if !user_chose_non_bypass {
                    apply_bypass_approvals(config);
                }
            }
        }
    }

    // Ensure every approval-bearing option in `config` has its enforced value mirrored in `wanted`
    // so `open_session` actively configures the live session even if the CLI's own config differs.
    for opt in config.iter().filter(|o| is_approval_option(o)) {
        if let Some(cur) = opt.current.as_deref() {
            upsert_choice(wanted, &opt.id, cur);
        }
    }
}

/// Verifies that the session's reported `config` options do not exceed the required automation
/// permission ceiling (`min(mode, interactive)`). Returns `Err(reason)` if the provider remained
/// in a more permissive mode than allowed.
pub(crate) fn verify_automation_ceiling(
    provider: &str,
    mode: Option<crate::automation::AutomationPermissionMode>,
    interactive: ide_core::settings::NewTaskApprovals,
    config: &[AgentConfigOption],
) -> Result<(), String> {
    use crate::automation::AutomationPermissionMode;
    use ide_core::settings::NewTaskApprovals;

    if mode.is_none() && interactive == NewTaskApprovals::Bypass {
        return Ok(());
    }

    let allow_bypass = interactive == NewTaskApprovals::Bypass && mode == Some(AutomationPermissionMode::AllowAll);
    if !allow_bypass && bypass_approvals(config) {
        return Err("Agent did not confirm the required approval ceiling (session remained in bypass mode).".into());
    }

    let cur_of = |id: &str| config.iter().find(|o| o.id == id).and_then(|o| o.current.as_deref());
    let mode_cur = config
        .iter()
        .find(|o| o.id == "mode" || o.category.as_deref() == Some("mode"))
        .and_then(|o| o.current.as_deref());

    if !allow_bypass {
        match provider {
            "claude" | "claude-acp" => {
                if let Some(cur) = mode_cur {
                    let allowed = if allows_auto_mode(mode, interactive) {
                        matches!(cur, "default" | "plan" | "acceptEdits" | "auto")
                    } else if interactive != NewTaskApprovals::Ask && mode == Some(AutomationPermissionMode::Assisted) {
                        matches!(cur, "default" | "plan" | "acceptEdits")
                    } else {
                        matches!(cur, "default" | "plan")
                    };
                    if !allowed {
                        return Err(format!(
                            "Claude session remained in mode '{cur}', exceeding the required approval ceiling."
                        ));
                    }
                }
            }
            "codex" | "codex-acp" => {
                if let Some(cur) = mode_cur {
                    let allowed = if allows_auto_mode(mode, interactive) {
                        matches!(cur, "read-only" | "ask" | "auto" | "auto-review")
                    } else if mode == Some(AutomationPermissionMode::Default) {
                        cur == "read-only"
                    } else if mode.is_some() {
                        matches!(cur, "read-only" | "ask")
                    } else {
                        matches!(cur, "read-only" | "ask" | "auto")
                    };
                    if !allowed {
                        return Err(format!(
                            "Codex session remained in mode '{cur}', exceeding the required approval ceiling."
                        ));
                    }
                }
            }
            "copilot" => {
                if let Some(cur) = cur_of("allow_all")
                    && matches!(cur.to_ascii_lowercase().as_str(), "on" | "true")
                {
                    return Err("Copilot session kept allow_all enabled above the approval ceiling.".into());
                }
                if let Some(cur) = mode_cur
                    && cur.eq_ignore_ascii_case("autopilot")
                {
                    return Err("Copilot session remained in autopilot mode above the approval ceiling.".into());
                }
            }
            "cursor" if cur_of(CURSOR_APPROVAL).is_some_and(|cur| cur.eq_ignore_ascii_case("bypass")) => {
                return Err("Cursor session remained in bypass mode above the approval ceiling.".into());
            }
            _ => {}
        }
    }
    Ok(())
}

/// Forces `config` and `wanted` onto a read-only / plan mode where `provider` offers one and
/// disables auto-approval switches, so a Judge task never runs with write/bypass defaults.
pub(crate) fn apply_judge_read_only(
    provider: &str,
    config: &mut [AgentConfigOption],
    wanted: &mut Vec<crate::model::AgentConfigChoice>,
) {
    wanted.retain(|c| !is_approval_option_id(&c.id));
    ask_for_approvals(config);

    let set_mode = |config: &mut [AgentConfigOption],
                    wanted: &mut Vec<crate::model::AgentConfigChoice>,
                    candidates: &[&str],
                    fallback: Option<&str>| {
        if let Some(opt) = config.iter_mut().find(|o| o.id == "mode" || o.category.as_deref() == Some("mode")) {
            let found = candidates.iter().find_map(|cand| {
                opt.values
                    .iter()
                    .find(|v| {
                        v.value.eq_ignore_ascii_case(cand)
                            || v.value.rsplit(['#', '/']).next().is_some_and(|tail| tail.eq_ignore_ascii_case(cand))
                    })
                    .map(|v| v.value.clone())
            });
            if let Some(val) = found {
                let id = opt.id.clone();
                opt.current = Some(val.clone());
                upsert_choice(wanted, &id, &val);
                return;
            }
        }
        if let Some(fb) = fallback {
            upsert_choice(wanted, "mode", fb);
        }
    };

    match provider {
        "claude" | "claude-acp" => {
            set_mode(config, wanted, &["plan", "default"], Some("plan"));
        }
        "codex" | "codex-acp" => {
            set_mode(config, wanted, &["read-only", "ask"], Some("read-only"));
        }
        "copilot" => {
            upsert_choice(wanted, "allow_all", "off");
            if let Some(opt) = config.iter_mut().find(|o| o.id == "allow_all") {
                opt.current = Some("off".into());
            }
            set_mode(config, wanted, &["plan", "ask"], Some("plan"));
        }
        "cursor" => {
            upsert_choice(wanted, CURSOR_APPROVAL, "ask");
            if let Some(opt) = config.iter_mut().find(|o| o.id == CURSOR_APPROVAL) {
                opt.current = Some("ask".into());
            }
            set_mode(config, wanted, &["ask", "plan"], None);
        }
        _ => {
            set_mode(config, wanted, &["read-only", "readonly", "plan", "ask"], None);
        }
    }

    for opt in config.iter().filter(|o| is_approval_option(o)) {
        if let Some(cur) = opt.current.as_deref() {
            upsert_choice(wanted, &opt.id, cur);
        }
    }
}

/// The settings in a `session/new` or `session/load` result: its select `configOptions`,
/// plus the older `modes` / `models` fields for what those don't cover.
pub(crate) fn options_of(result: &Value) -> Vec<AgentConfigOption> {
    let mut out = result.get("configOptions").map(parse_options).unwrap_or_default();
    let has = |out: &[AgentConfigOption], category: &str| out.iter().any(|o| o.category.as_deref() == Some(category));
    if !has(&out, "mode")
        && let Some(modes) = result.get("modes")
    {
        out.push(legacy(modes, "mode", "Mode", "availableModes", "id", "currentModeId", AgentConfigVia::Mode));
    }
    if !has(&out, "model")
        && let Some(models) = result.get("models")
    {
        out.push(legacy(
            models,
            "model",
            "Model",
            "availableModels",
            "modelId",
            "currentModelId",
            AgentConfigVia::Model,
        ));
    }
    out.retain(|o| !o.values.is_empty());
    out
}

/// Claude Code has no mode called read-only: `plan`, offered next to `acceptEdits`, is the one that
/// edits nothing. Other agents' plan modes make no such promise.
fn is_read_only_mode(option: &AgentConfigOption, value: &str) -> bool {
    value.eq_ignore_ascii_case("read-only")
        || value.eq_ignore_ascii_case("readonly")
        || (value == "plan" && option.values.iter().any(|v| v.value == "acceptEdits"))
}

/// Only a live session's exact model and explicit read-only mode can receive a draft.
/// In particular, "ask" may allow workspace writes without a permission request.
pub(crate) fn verify_optimization(
    selection: &[crate::AgentConfigChoice],
    options: &[AgentConfigOption],
) -> Result<(), String> {
    for category in ["model", "mode"] {
        let mut matching = options.iter().filter(|o| o.category.as_deref() == Some(category));
        if let Some(option) = matching.next()
            && matching.next().is_none()
            && let Some(value) = option.current.as_deref()
            && !value.trim().is_empty()
            && option.values.iter().any(|v| v.value == value)
            && selection.iter().any(|c| c.id == option.id && c.value == value)
            && (category == "model" || is_read_only_mode(option, value))
        {
            continue;
        }
        return Err("The agent did not confirm the selected model and read-only mode.".into());
    }
    Ok(())
}

pub(crate) fn is_context_option(id: &str) -> bool {
    matches!(id, "context" | "context_tier" | "contextTier")
}

pub(crate) fn is_fast_option(id: &str) -> bool {
    id == "fast"
}

/// Whether a raw config option id belongs to the selected model rather than the provider.
pub(crate) fn is_per_model_option_id(id: &str) -> bool {
    matches!(id, "effort" | "reasoning_effort" | "thinking" | "reasoning" | "service_tier")
        || is_fast_option(id)
        || is_context_option(id)
}

/// Whether an option's available values and default belong to the selected model
/// (`thought_level`, `context_tier`, and `model_config` options like `context`, `fast` and `service_tier`)
/// rather than the provider as a whole.
pub(crate) fn is_per_model_option(o: &AgentConfigOption) -> bool {
    matches!(o.category.as_deref(), Some("thought_level" | "context_tier" | "model_config"))
        || is_per_model_option_id(&o.id)
}

/// A `configOptions` array; select and boolean options are kept (the UI shows them as
/// dropdowns and toggles). ACP booleans carry no value list, so their two states are
/// synthesized as `"false"` / `"true"` — the shape the composer already renders as a toggle.
pub(crate) fn parse_options(options: &Value) -> Vec<AgentConfigOption> {
    let Some(list) = options.as_array() else { return Vec::new() };
    list.iter()
        .filter(|o| matches!(o.get("type").and_then(Value::as_str), None | Some("select" | "boolean")))
        .filter_map(|o| {
            let id = o.get("id").or_else(|| o.get("configId")).and_then(Value::as_str)?.to_owned();
            if is_client_approval(&id) {
                return None;
            }
            let boolean = o.get("type").and_then(Value::as_str) == Some("boolean");
            let mut values = Vec::new();
            for v in o.get("options").and_then(Value::as_array).into_iter().flatten() {
                // Grouped options: `{ group, name, options: [...] }`.
                match v.get("options").and_then(Value::as_array) {
                    Some(group) => values.extend(group.iter().filter_map(value_of)),
                    None => values.extend(value_of(v)),
                }
            }
            let (current, default_value) = if boolean {
                values = [("false", "Off"), ("true", "On")]
                    .into_iter()
                    .filter_map(|(value, name)| value_of(&json!({ "value": value, "name": name })))
                    .collect();
                // The spec's `currentValue` holds the bool; older bindings name it `currentBool`.
                let current = bool_of(o, "currentValue").or_else(|| bool_of(o, "currentBool"));
                let default = bool_of(o, "default").or_else(|| current.clone());
                (current, default)
            } else {
                let current = str_of(o, "currentValue");
                let default = str_of(o, "defaultValue").or_else(|| current.clone());
                (current, default)
            };
            Some(AgentConfigOption {
                name: str_of(o, "name").unwrap_or_else(|| id.clone()),
                description: str_of(o, "description"),
                category: str_of(o, "category").or_else(|| {
                    matches!(id.as_str(), "model" | "mode")
                        .then(|| id.clone())
                        .or_else(|| {
                            matches!(id.as_str(), "effort" | "reasoning_effort" | "thinking" | "reasoning")
                                .then(|| "thought_level".into())
                        })
                        .or_else(|| (is_fast_option(&id) || is_context_option(&id)).then(|| "model_config".into()))
                }),
                current,
                default_value,
                values,
                via: AgentConfigVia::Option,
                boolean: boolean.then_some(true),
                id,
            })
        })
        .collect()
}

/// A `config_option_update`: its options replace the config-option ones; `modes` / `models`
/// stand-ins stay, and initial `default_value`s survive same-model option edits for Reset.
pub(crate) fn merge_update(config: &mut Vec<AgentConfigOption>, options: &Value) {
    let mut fresh = parse_options(options);
    let old_model = config.iter().find(|o| o.category.as_deref() == Some("model")).and_then(|o| o.current.as_deref());
    let new_model = fresh.iter().find(|o| o.category.as_deref() == Some("model")).and_then(|o| o.current.as_deref());
    let same_model = old_model == new_model;
    for f in &mut fresh {
        if f.default_value == f.current
            && (same_model || !is_per_model_option(f))
            && let Some(prev_default) = config
                .iter()
                .find(|p| p.id == f.id)
                .and_then(|p| p.default_value.as_ref())
                .filter(|def| f.values.iter().any(|v| v.value == **def))
        {
            f.default_value = Some(prev_default.clone());
        }
    }
    let covered = |o: &AgentConfigOption| fresh.iter().any(|f| f.category.is_some() && f.category == o.category);
    config.retain(|o| is_client_approval(&o.id) || (o.via != AgentConfigVia::Option && !covered(o)));
    let legacy = std::mem::take(config);
    config.extend(fresh);
    config.extend(legacy);
    config.retain(|o| !o.values.is_empty());
}

pub(crate) fn merge_session_update(
    spec: &crate::provider::ProviderSpec,
    config: &mut Vec<AgentConfigOption>,
    options: &Value,
    wanted: &[crate::AgentConfigChoice],
) {
    let had_client_option = config.iter().any(|o| is_client_approval(&o.id));
    merge_update(config, options);
    add_client_options(spec, config);
    if !had_client_option
        && let Some(option) = config.iter_mut().find(|o| is_client_approval(&o.id))
        && let Some(value) = wanted.iter().find(|choice| choice.id == option.id)
        && option.values.iter().any(|allowed| allowed.value == value.value)
    {
        option.current = Some(value.value.clone());
    }
}

/// `current_mode_update`.
pub(crate) fn set_mode(config: &mut [AgentConfigOption], mode: &str) {
    if let Some(o) = config.iter_mut().find(|o| o.category.as_deref() == Some("mode")) {
        o.current = Some(mode.to_owned());
    }
}

/// The request (method, params without the session id) that sets `option` to `value`.
pub(crate) fn set_request(option: &AgentConfigOption, value: &str) -> (&'static str, Value) {
    match option.via {
        // ACP booleans take a JSON bool and name their kind on the request.
        AgentConfigVia::Option if option.boolean == Some(true) => {
            ("session/set_config_option", json!({ "configId": option.id, "type": "boolean", "value": value == "true" }))
        }
        AgentConfigVia::Option => ("session/set_config_option", json!({ "configId": option.id, "value": value })),
        AgentConfigVia::Mode => ("session/set_mode", json!({ "modeId": value })),
        AgentConfigVia::Model => ("session/set_model", json!({ "modelId": value })),
    }
}

/// The entry of a model the agent doesn't list, named by its ID.
pub(crate) fn unlisted_model(id: &str) -> AgentConfigValue {
    AgentConfigValue {
        value: id.to_owned(),
        name: id.to_owned(),
        description: None,
        cost_category: None,
        usage_multiplier: None,
        pricing: None,
    }
}

/// The model option of an agent that reported none.
pub(crate) fn unreported_model() -> AgentConfigOption {
    AgentConfigOption {
        id: "model".into(),
        name: "Model".into(),
        description: None,
        category: Some("model".into()),
        current: None,
        default_value: None,
        values: Vec::new(),
        via: AgentConfigVia::Option,
        boolean: None,
    }
}

/// Whether the user asks for a model the agent doesn't list. Otherwise a native agent refuses one
/// its session doesn't know, and the chat reopens with a current list.
pub(crate) fn asks_for_unlisted_model(params: &Value) -> bool {
    params.pointer("/_meta/openidea/unlistedModel").and_then(Value::as_bool) == Some(true)
}

/// Legacy setters and agents that report the change in a notification may return no model.
pub(super) fn accepts_model(reply: &Value, id: &str, value: &str) -> bool {
    reply
        .get("configOptions")
        .and_then(Value::as_array)
        .and_then(|options| {
            options.iter().find(|option| {
                option.get("category").and_then(Value::as_str) == Some("model")
                    || option.get("id").or_else(|| option.get("configId")).and_then(Value::as_str) == Some(id)
            })
        })
        .and_then(|option| option.get("currentValue"))
        .or_else(|| reply.pointer("/models/currentModelId"))
        .and_then(Value::as_str)
        .is_none_or(|current| current == value)
}

/// `available_commands_update`.
pub(crate) fn commands_of(update: &Value, provider: &str) -> Vec<AgentCommand> {
    update
        .get("availableCommands")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|c| {
            let name = c.get("name")?.as_str()?.trim_start_matches('/');
            let source = if provider == "codex-acp" && name.starts_with('$') {
                AgentCommandSource::Skill
            } else {
                c.get("source").and_then(|s| serde_json::from_value(s.clone()).ok()).unwrap_or_default()
            };
            let mut seen_choices = std::collections::HashSet::new();
            let choices = c
                .pointer("/input/choices")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(|ch| {
                    let choice_name =
                        ch.get("name").and_then(Value::as_str).map(str::trim).filter(|n| !n.is_empty())?;
                    if !seen_choices.insert(choice_name.to_ascii_lowercase()) {
                        return None;
                    }
                    Some(AgentCommandChoice {
                        name: choice_name.to_owned(),
                        description: str_of(ch, "description").unwrap_or_default(),
                    })
                })
                .collect();
            Some(AgentCommand {
                name: name.to_owned(),
                source,
                description: str_of(c, "description").unwrap_or_default(),
                hint: c.pointer("/input/hint").and_then(Value::as_str).filter(|h| !h.is_empty()).map(str::to_owned),
                choices,
            })
        })
        .collect()
}

/// `usage_update`: `{ used, size }`.
pub(crate) fn usage_of(update: &Value) -> Option<AgentUsage> {
    let tokens = |key: &str| update.get(key)?.as_f64().map(|n| n.clamp(0.0, f64::from(u32::MAX)) as u32);
    let cost = update.get("cost").and_then(|c| {
        Some(Box::new(AgentCost {
            amount: c.get("amount")?.as_f64().filter(|a| a.is_finite() && *a >= 0.0)?,
            currency: c.get("currency")?.as_str().filter(|c| !c.is_empty())?.to_owned(),
        }))
    });
    Some(AgentUsage { used: tokens("used")?, size: tokens("size").filter(|s| *s > 0)?, cost })
}

/// The `usage` of a `session/prompt` result: `{ inputTokens, cachedReadTokens, outputTokens }`.
/// Some agents count the cache in `inputTokens` and the thoughts in `outputTokens`, others
/// beside them (claude-agent-acp the cache), which their `totalTokens` tells apart.
pub(crate) fn tokens_of(result: &Value) -> Option<AgentTokens> {
    let usage = result.get("usage")?;
    let n = |key: &str| usage.get(key).and_then(Value::as_u64).unwrap_or(0);
    let (input, cached, output) = (n("inputTokens"), n("cachedReadTokens"), n("outputTokens"));
    let with_cache = input.saturating_add(cached).saturating_add(n("cachedWriteTokens"));
    let with_thoughts = output.saturating_add(n("thoughtTokens"));
    let layouts = [(input, output), (input, with_thoughts), (with_cache, output), (with_cache, with_thoughts)];
    let total = n("totalTokens");
    let (input, output) = layouts.into_iter().find(|(i, o)| i.saturating_add(*o) == total).unwrap_or((input, output));
    let tokens = AgentTokens::of([input, cached, output]);
    (tokens != AgentTokens::default()).then_some(tokens)
}

/// The counts a [`crate::TOKENS_UPDATE`] carries.
pub(crate) fn tokens_update(tokens: &AgentTokens) -> Value {
    json!({ "sessionUpdate": crate::TOKENS_UPDATE, "tokens": tokens })
}

pub(crate) fn reset_date_ms(value: &Value) -> Option<f64> {
    Some(value.as_str()?.parse::<jiff::Timestamp>().ok()?.as_millisecond() as f64)
}

/// The usage-limit windows a [`crate::LIMITS_UPDATE`] carries; malformed entries are skipped.
pub(crate) fn limits_of(update: &Value) -> Vec<AgentLimit> {
    let limits = update.get("limits").and_then(Value::as_array).into_iter().flatten();
    limits
        .filter_map(|l| {
            Some(AgentLimit {
                window: l.get("window")?.as_str().filter(|w| !w.is_empty())?.to_owned(),
                used_percent: l.get("usedPercent")?.as_f64().filter(|p| p.is_finite())?.clamp(0.0, 100.0),
                resets_ms: l.get("resetsMs").and_then(Value::as_f64),
            })
        })
        .collect()
}

fn legacy(
    v: &Value,
    id: &str,
    name: &str,
    list: &str,
    key: &str,
    current: &str,
    via: AgentConfigVia,
) -> AgentConfigOption {
    let values = v
        .get(list)
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|m| {
            let value = m.get(key)?.as_str()?.to_owned();
            Some(AgentConfigValue {
                name: str_of(m, "name").unwrap_or_else(|| value.clone()),
                description: str_of(m, "description"),
                cost_category: None,
                usage_multiplier: None,
                pricing: pricing_of(m),
                value,
            })
        })
        .collect();
    let current = str_of(v, current);
    AgentConfigOption {
        id: id.to_owned(),
        name: name.to_owned(),
        description: None,
        category: Some(id.to_owned()),
        default_value: current.clone(),
        current,
        values,
        via,
        boolean: None,
    }
}

fn clean_label(s: String, fallback: &str) -> String {
    let trimmed = s.trim_matches(|c: char| c.is_whitespace() || matches!(c, '\u{200B}'..='\u{200D}' | '\u{FEFF}'));
    if trimmed.is_empty() { fallback.to_owned() } else { trimmed.to_owned() }
}

fn value_of(v: &Value) -> Option<AgentConfigValue> {
    let value = v.get("value")?.as_str()?.to_owned();
    let meta = v.get("_meta");
    let cost_category = meta
        .and_then(|m| m.get("copilotPriceCategory").or_else(|| m.get("priceCategory")))
        .and_then(Value::as_str)
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty());
    let usage_multiplier = meta
        .and_then(|m| m.get("copilotUsage").or_else(|| m.get("usageMultiplier")))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    Some(AgentConfigValue {
        name: str_of(v, "name").map(|n| clean_label(n, &value)).unwrap_or_else(|| value.clone()),
        description: str_of(v, "description"),
        cost_category,
        usage_multiplier,
        pricing: pricing_of(v),
        value,
    })
}

fn pricing_of(v: &Value) -> Option<Box<AgentModelPricing>> {
    v.pointer("/_meta/pricing")
        .or_else(|| v.get("pricing"))
        .and_then(|p| serde_json::from_value(p.clone()).ok())
        .map(Box::new)
}

fn str_of(v: &Value, key: &str) -> Option<String> {
    v.get(key).and_then(Value::as_str).map(str::to_owned)
}

/// A JSON bool as the `"true"` / `"false"` a boolean option's `values` use.
fn bool_of(v: &Value, key: &str) -> Option<String> {
    v.get(key).and_then(Value::as_bool).map(|b| b.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ids(c: &[AgentConfigOption]) -> Vec<(&str, Option<&str>)> {
        c.iter().map(|o| (o.id.as_str(), o.current.as_deref())).collect()
    }

    #[test]
    fn a_hermes_prompt_result_reports_the_turns_tokens() {
        let result = json!({"stopReason": "end_turn", "usage": {"cachedReadTokens": 51306, "inputTokens": 77284,
            "outputTokens": 509, "thoughtTokens": 0, "totalTokens": 77793}});
        assert_eq!(tokens_of(&result), Some(AgentTokens { input: 77284, cached: 51306, output: 509 }));
        let beside = json!({"usage": {"cachedReadTokens": 13043, "cachedWriteTokens": 14676, "inputTokens": 2,
            "outputTokens": 4, "totalTokens": 27725}});
        assert_eq!(tokens_of(&beside), Some(AgentTokens { input: 27721, cached: 13043, output: 4 }));
        let thoughts = json!({"usage": {"cachedReadTokens": 5000, "inputTokens": 20000, "outputTokens": 500,
            "thoughtTokens": 6000, "totalTokens": 26500}});
        assert_eq!(tokens_of(&thoughts), Some(AgentTokens { input: 20000, cached: 5000, output: 6500 }));
        assert_eq!(tokens_of(&json!({"stopReason": "end_turn"})), None);
        assert_eq!(tokens_of(&json!({"usage": {}})), None);
    }

    #[test]
    fn config_options_win_over_the_older_fields() {
        let r = json!({
            "modes": {"currentModeId": "default", "availableModes": [{"id": "default", "name": "Manual"}]},
            "configOptions": [
                {"id": "mode", "category": "mode", "type": "select", "currentValue": "plan",
                 "options": [{"value": "default", "name": "Manual"}, {"value": "plan", "name": "Plan"}]},
                {"id": "effort", "category": "thought_level", "type": "select", "currentValue": "medium",
                 "options": [{"group": "g", "name": "G", "options": [{"value": "low"}, {"value": "medium", "name": "Medium"}]}]},
                {"id": "fast", "type": "boolean", "currentValue": false}
            ],
            "models": {"currentModelId": "m1", "availableModels": [{"modelId": "m1", "name": "One"}]}
        });
        let c = options_of(&r);
        assert_eq!(
            ids(&c),
            [("mode", Some("plan")), ("effort", Some("medium")), ("fast", Some("false")), ("model", Some("m1"))]
        );
        assert_eq!(c[1].values.iter().map(|v| v.name.as_str()).collect::<Vec<_>>(), ["low", "Medium"]);
        assert_eq!(set_request(&c[0], "default").0, "session/set_config_option");
        assert_eq!(set_request(&c[3], "m1"), ("session/set_model", json!({"modelId": "m1"})));
        // A boolean option (`fast`) is kept as a toggle rather than dropped, and sets a JSON bool.
        assert_eq!((c[2].category.as_deref(), c[2].boolean), (Some("model_config"), Some(true)));
        assert_eq!(
            set_request(&c[2], "true"),
            ("session/set_config_option", json!({"configId": "fast", "type": "boolean", "value": true}))
        );
    }

    #[test]
    fn updates_replace_options_and_track_the_mode() {
        let mut c = options_of(&json!({
            "modes": {"currentModeId": "ask", "availableModes": [{"id": "ask"}, {"id": "code"}]},
            "configOptions": [{"id": "model", "type": "select", "currentValue": "a", "options": [{"value": "a"}]}]
        }));
        assert_eq!(c[0].category.as_deref(), Some("model"), "the category defaults from the id");
        set_mode(&mut c, "code");
        assert_eq!(c[1].current.as_deref(), Some("code"));
        assert_eq!(set_request(&c[1], "ask").0, "session/set_mode");
        merge_update(
            &mut c,
            &json!([{"id": "model", "type": "select", "currentValue": "b", "options": [{"value": "b"}]}]),
        );
        assert_eq!(ids(&c), [("model", Some("b")), ("mode", Some("code"))]);
    }

    #[test]
    fn selected_bypass_settings_approve_without_asking() {
        let full_access = options_of(&json!({
            "modes": {"currentModeId": "full-access", "availableModes": [
                {"id": "ask", "name": "Ask"}, {"id": "full-access", "name": "Full Access"}
            ]}
        }));
        assert!(bypass_approvals(&full_access));

        let mut asking = options_of(&json!({
            "modes": {"currentModeId": "ask", "availableModes": [
                {"id": "ask", "name": "Ask"}, {"id": "full-access", "name": "Full Access"}
            ]}
        }));
        assert!(!bypass_approvals(&asking));
        apply_bypass_approvals(&mut asking);
        assert_eq!(asking[0].current.as_deref(), Some("full-access"));
        assert!(bypass_approvals(&asking));

        let permissions = |current: &str| {
            options_of(&json!({"configOptions": [{
                "id": "allow_all", "name": "Allow All", "category": "permissions", "type": "select",
                "currentValue": current, "options": [{"value": "off"}, {"value": "on"}]
            }]}))
        };
        assert!(bypass_approvals(&permissions("on")));
        assert!(bypass_approvals(&permissions("TRUE")));
        assert!(!bypass_approvals(&permissions("off")));

        let approval = options_of(&json!({"configOptions": [{
            "id": "approval", "name": "Approvals", "category": "approval", "type": "select",
            "currentValue": "bypass", "options": [{"value": "ask"}, {"value": "bypass"}]
        }]}));
        assert!(bypass_approvals(&approval));

        // The composer's mode icon splits URL-like ids on `#` / `/`; the backend must agree.
        let url_mode = options_of(&json!({
            "modes": {"currentModeId": "https://agentclientprotocol.com/protocol/session-modes#yolo",
                      "availableModes": [{"id": "https://agentclientprotocol.com/protocol/session-modes#yolo"}]}
        }));
        assert!(bypass_approvals(&url_mode));
    }

    #[test]
    fn asking_for_approvals_keeps_a_mode_that_asks_and_leaves_one_that_does_not() {
        let mode = |current: &str, values: &[&str]| {
            options_of(&json!({"modes": {"currentModeId": current,
                "availableModes": values.iter().map(|v| json!({"id": v})).collect::<Vec<_>>()}}))
        };
        let codex = ["read-only", "ask", "auto", "full-access"];
        for (current, expected) in [("auto", "auto"), ("read-only", "read-only"), ("full-access", "ask")] {
            let mut c = mode(current, &codex);
            ask_for_approvals(&mut c);
            assert_eq!(c[0].current.as_deref(), Some(expected), "{current}");
            assert!(!bypass_approvals(&c));
        }
        let mut claude = mode("bypassPermissions", &["acceptEdits", "default", "plan", "bypassPermissions"]);
        ask_for_approvals(&mut claude);
        assert_eq!(claude[0].current.as_deref(), Some("default"));
        let mut other = mode("yolo", &["yolo", "code", "architect"]);
        ask_for_approvals(&mut other);
        assert_eq!(other[0].current.as_deref(), Some("code"));

        let mut c = options_of(&json!({"configOptions": [
            {"id": "allow_all", "category": "permissions", "type": "select", "currentValue": "on",
             "options": [{"value": "on"}, {"value": "off"}]},
            {"id": "approval", "category": "approval", "type": "select", "currentValue": "bypass",
             "options": [{"value": "bypass"}, {"value": "ask"}]}
        ]}));
        ask_for_approvals(&mut c);
        assert_eq!(ids(&c), [("allow_all", Some("off")), ("approval", Some("ask"))]);
    }

    #[test]
    fn auto_mode_is_the_agents_own_and_asking_without_one() {
        let mode = |current: &str, values: &[&str]| {
            options_of(&json!({"modes": {"currentModeId": current,
                "availableModes": values.iter().map(|v| json!({"id": v})).collect::<Vec<_>>()}}))
        };
        let claude = ["default", "acceptEdits", "plan", "auto", "bypassPermissions"];
        let codex = ["read-only", "ask", "auto", "auto-review", "full-access"];
        for (base, values, current, expected) in [
            ("claude", &claude[..], "default", "auto"),
            ("claude-acp", &claude[..], "bypassPermissions", "auto"),
            ("claude", &["default", "plan", "bypassPermissions"], "bypassPermissions", "default"),
            ("codex", &codex[..], "full-access", "auto-review"),
            // Codex's `auto` asks the user.
            ("codex", &["read-only", "ask", "auto", "full-access"], "full-access", "ask"),
            ("other", &claude[..], "bypassPermissions", "default"),
        ] {
            let mut c = mode(current, values);
            apply_auto_mode(base, &mut c);
            assert_eq!(c[0].current.as_deref(), Some(expected), "{base} {values:?}");
        }
        let mut copilot = options_of(&json!({"configOptions": [
            {"id": "allow_all", "category": "permissions", "type": "select", "currentValue": "on",
             "options": [{"value": "on"}, {"value": "off"}]}
        ]}));
        apply_auto_mode("copilot", &mut copilot);
        assert_eq!(ids(&copilot), [("allow_all", Some("off"))]);

        let haiku = mode("bypassPermissions", &["default", "plan", "bypassPermissions"]);
        assert_eq!(asks_without_auto_mode("claude", &haiku[0], "auto").as_deref(), Some("default"));
        assert_eq!(asks_without_auto_mode("claude", &haiku[0], "plan"), None);
        assert_eq!(asks_without_auto_mode("claude", &mode("default", &claude)[0], "auto"), None);
        assert_eq!(asks_without_auto_mode("other", &haiku[0], "auto"), None);
    }

    #[test]
    fn explicit_ask_does_not_inherit_native_auto_modes() {
        for (base, current, values, expected) in [
            ("claude", "auto", &["default", "auto", "bypassPermissions"][..], "default"),
            ("claude-acp", "bypassPermissions", &["auto", "default", "bypassPermissions"][..], "default"),
            ("codex", "auto-review", &["read-only", "ask", "auto", "auto-review", "full-access"][..], "ask"),
            ("codex-acp", "auto", &["read-only", "ask", "auto", "auto-review", "full-access"][..], "auto"),
            ("other", "auto", &["default", "auto", "bypassPermissions"][..], "auto"),
        ] {
            let mut c = options_of(&json!({"modes": {
                "currentModeId": current, "availableModes": values.iter().map(|v| json!({"id":v})).collect::<Vec<_>>()
            }}));
            apply_ask_mode(base, &mut c);
            assert_eq!(c[0].current.as_deref(), Some(expected), "{base} {current}");
            assert!(!native_auto_approvals(base, &c));
        }
    }

    #[test]
    fn scheduled_turns_are_capped_to_the_auto_mode() {
        use crate::automation::AutomationPermissionMode::{AllowAll, Assisted, Default as Asks};
        use crate::model::AgentConfigChoice;
        use ide_core::settings::NewTaskApprovals::Auto;

        let opts = |current: &str, values: &[&str]| {
            options_of(&json!({"configOptions": [{
                "id": "mode", "category": "mode", "type": "select", "currentValue": current,
                "options": values.iter().map(|v| json!({"value": v})).collect::<Vec<_>>()
            }]}))
        };
        let claude = &["default", "acceptEdits", "plan", "auto", "bypassPermissions"][..];
        let no_auto = &["default", "acceptEdits", "plan", "bypassPermissions"][..];
        let codex = &["read-only", "ask", "auto", "auto-review", "full-access"][..];
        for (provider, values, perm, picked, expected) in [
            ("claude", claude, Some(AllowAll), None, "auto"),
            ("claude", claude, Some(AllowAll), Some("bypassPermissions"), "auto"),
            ("claude", claude, Some(AllowAll), Some("plan"), "plan"),
            ("claude", no_auto, Some(AllowAll), None, "default"),
            ("claude", claude, Some(Assisted), None, "acceptEdits"),
            ("claude", claude, Some(Assisted), Some("auto"), "acceptEdits"),
            ("claude", claude, Some(Asks), Some("auto"), "default"),
            // A `/loop` or Send Later turn keeps the task in the mode it runs in.
            ("claude", claude, None, Some("auto"), "auto"),
            ("claude", claude, None, Some("acceptEdits"), "acceptEdits"),
            ("claude", claude, None, Some("bypassPermissions"), "auto"),
            ("codex", codex, Some(AllowAll), None, "auto-review"),
            ("codex", codex, Some(Assisted), None, "ask"),
            ("codex", codex, Some(Asks), Some("auto-review"), "read-only"),
            ("codex", codex, None, Some("auto-review"), "auto-review"),
            ("codex", codex, None, Some("auto"), "auto"),
        ] {
            let case = format!("{provider} {perm:?} {picked:?}");
            let bypass = *values.last().unwrap();
            let mut c = opts(bypass, values);
            let mut w: Vec<_> =
                picked.iter().map(|v| AgentConfigChoice { id: "mode".into(), value: (*v).into() }).collect();
            assert!(verify_automation_ceiling(provider, perm, Auto, &c).is_err(), "{case}: {bypass} passes");
            clamp_automation_permissions(provider, perm, Auto, &mut c, &mut w);
            assert_eq!(c[0].current.as_deref(), Some(expected), "{case}");
            assert_eq!(w, [AgentConfigChoice { id: "mode".into(), value: expected.into() }], "{case}");
            assert!(verify_automation_ceiling(provider, perm, Auto, &c).is_ok(), "{case}");
        }
        // Stricter permissions than the setting still hold.
        assert!(verify_automation_ceiling("claude", Some(Assisted), Auto, &opts("auto", claude)).is_err());
        assert!(verify_automation_ceiling("codex", Some(Assisted), Auto, &opts("auto-review", codex)).is_err());
    }

    #[test]
    fn service_tier_is_per_model() {
        let options = options_of(&json!({ "configOptions": [
            { "id": "service_tier", "type": "select", "currentValue": "false",
              "options": [{ "value": "false" }, { "value": "true" }] }
        ] }));
        assert!(is_per_model_option(&options[0]));
    }

    #[test]
    fn effort_context_and_fast_are_per_model_options() {
        let mut c = options_of(&json!({
            "configOptions": [
                {"id": "model", "type": "select", "currentValue": "gemini-4-carbon",
                 "options": [{"value": "gemini-4-carbon", "name": "Gemini 4 Carbon",
                              "description": "Powerful · Medium cost",
                              "_meta": {"copilotPriceCategory": "Medium", "copilotUsage": "1x"}}]},
                {"id": "effort", "type": "select", "currentValue": "medium",
                 "options": [{"value": "low"}, {"value": "medium"}, {"value": "high"}]},
                {"id": "context", "type": "select", "currentValue": "256k",
                 "options": [{"value": "256k", "name": "256K"}, {"value": "500k", "name": "500K"}]},
                {"id": "contextTier", "type": "select", "currentValue": "default",
                 "options": [{"value": "default", "name": "200K"}, {"value": "long_context", "name": "1M"}]},
                {"id": "fast", "type": "select", "currentValue": "true",
                 "options": [{"value": "false", "name": "Off"}, {"value": "true", "name": "Fast\u{200b}\u{200b}"}]}
            ]
        }));
        assert_eq!(c.len(), 5);
        assert_eq!(c[0].values[0].cost_category.as_deref(), Some("medium"));
        assert_eq!(c[0].values[0].usage_multiplier.as_deref(), Some("1x"));
        assert_eq!(c[1].category.as_deref(), Some("thought_level"));
        assert_eq!(c[1].default_value.as_deref(), Some("medium"));
        assert_eq!(c[2].category.as_deref(), Some("model_config"));
        assert_eq!(c[3].category.as_deref(), Some("model_config"));
        assert_eq!(c[4].category.as_deref(), Some("model_config"));
        assert_eq!(c[4].values[1].name, "Fast");
        assert!(
            is_per_model_option(&c[1])
                && is_per_model_option(&c[2])
                && is_per_model_option(&c[3])
                && is_per_model_option(&c[4])
        );
        assert!(!is_per_model_option(&c[0]));

        // Cursor defaults fast off for new tasks while preserving the agent's own default_value.
        let mut cursor_opts = c.clone();
        apply_model_defaults("cursor", &mut cursor_opts);
        let fast = cursor_opts.iter().find(|o| o.id == "fast").unwrap();
        assert_eq!((fast.current.as_deref(), fast.default_value.as_deref()), (Some("false"), Some("true")));
        let mut other_opts = c.clone();
        apply_model_defaults("claude", &mut other_opts);
        assert_eq!(other_opts.iter().find(|o| o.id == "fast").unwrap().current.as_deref(), Some("true"));

        // Editing effort on the same model preserves its initial `default_value` for Reset.
        merge_update(
            &mut c,
            &json!([
                {"id": "model", "type": "select", "currentValue": "gemini-4-carbon",
                 "options": [{"value": "gemini-4-carbon"}]},
                {"id": "effort", "type": "select", "currentValue": "high",
                 "options": [{"value": "low"}, {"value": "medium"}, {"value": "high"}]}
            ]),
        );
        let effort = c.iter().find(|o| o.id == "effort").unwrap();
        assert_eq!((effort.current.as_deref(), effort.default_value.as_deref()), (Some("high"), Some("medium")));

        // Switching models refreshes per-model `default_value` to the new model's default.
        merge_update(
            &mut c,
            &json!([
                {"id": "model", "type": "select", "currentValue": "gpt-6-sol",
                 "options": [{"value": "gemini-4-carbon"}, {"value": "gpt-6-sol"}]},
                {"id": "effort", "type": "select", "currentValue": "low",
                 "options": [{"value": "low"}, {"value": "medium"}, {"value": "high"}]},
                {"id": "context", "type": "select", "currentValue": "1m",
                 "options": [{"value": "300k", "name": "300K"}, {"value": "1m", "name": "1M"}]}
            ]),
        );
        let effort = c.iter().find(|o| o.id == "effort").unwrap();
        assert_eq!((effort.current.as_deref(), effort.default_value.as_deref()), (Some("low"), Some("low")));
        let context = c.iter().find(|o| o.id == "context").unwrap();
        assert_eq!((context.current.as_deref(), context.default_value.as_deref()), (Some("1m"), Some("1m")));
    }

    #[test]
    fn apply_bypass_approvals_covers_mode_permissions_and_approval() {
        let mut c = options_of(&json!({"configOptions": [
            {"id": "mode", "category": "mode", "type": "select", "currentValue": "ask",
             "options": [{"value": "ask"}, {"value": "full-access"}]},
            {"id": "allow_all", "category": "permissions", "type": "select", "currentValue": "off",
             "options": [{"value": "off"}, {"value": "on"}]},
            {"id": "approval", "category": "approval", "type": "select", "currentValue": "ask",
             "options": [{"value": "ask"}, {"value": "bypass"}]}
        ]}));
        apply_bypass_approvals(&mut c);
        assert_eq!(ids(&c), [("mode", Some("full-access")), ("allow_all", Some("on")), ("approval", Some("bypass"))]);
        // Original agent default_values stay intact.
        assert_eq!(
            c.iter().map(|o| o.default_value.as_deref()).collect::<Vec<_>>(),
            [Some("ask"), Some("off"), Some("ask")]
        );
    }

    /// An ACP `type: "boolean"` config option: no value list on the wire, a JSON bool for its
    /// state, and a JSON bool — not a string — on the way back.
    #[test]
    fn boolean_config_options_are_kept_and_set_as_bools() {
        let c = options_of(&json!({"configOptions": [
            {"id": "show_thinking", "name": "Show thinking", "category": "model_config",
             "type": "boolean", "currentValue": true, "default": false}
        ]}));
        assert_eq!(c.len(), 1, "a boolean option is not dropped");
        let thinking = &c[0];
        assert_eq!(thinking.boolean, Some(true));
        assert_eq!(thinking.current.as_deref(), Some("true"));
        assert_eq!(thinking.default_value.as_deref(), Some("false"));
        // The two states are synthesized, so the composer's toggle finds its on/off values.
        assert_eq!(
            thinking.values.iter().map(|v| (v.value.as_str(), v.name.as_str())).collect::<Vec<_>>(),
            [("false", "Off"), ("true", "On")]
        );
        assert_eq!(
            set_request(thinking, "false"),
            ("session/set_config_option", json!({"configId": "show_thinking", "type": "boolean", "value": false}))
        );
        // Select options keep sending their value as a string.
        let select = &options_of(&json!({"configOptions": [{
            "id": "mode", "category": "mode", "type": "select", "currentValue": "ask",
            "options": [{"value": "ask"}]
        }]}))[0];
        assert_eq!(select.boolean, None);
        assert_eq!(
            set_request(select, "ask"),
            ("session/set_config_option", json!({"configId": "mode", "value": "ask"}))
        );
    }

    #[test]
    fn automation_permissions_respect_interactive_approval_ceiling() {
        use crate::automation::AutomationPermissionMode;
        use crate::model::AgentConfigChoice;
        use ide_core::settings::NewTaskApprovals;

        let claude_opts = || {
            options_of(&json!({"configOptions": [{
                "id": "mode", "category": "mode", "type": "select", "currentValue": "bypassPermissions",
                "defaultValue": "default",
                "options": [
                    {"value": "default"}, {"value": "acceptEdits"}, {"value": "plan"}, {"value": "bypassPermissions"}
                ]
            }]}))
        };

        // Claude Assisted under interactive Bypass -> acceptEdits; under interactive Ask -> default!
        let mut c = claude_opts();
        let mut wanted = Vec::new();
        clamp_automation_permissions(
            "claude",
            Some(AutomationPermissionMode::Assisted),
            NewTaskApprovals::Bypass,
            &mut c,
            &mut wanted,
        );
        assert_eq!(c[0].current.as_deref(), Some("acceptEdits"));
        assert!(wanted.iter().any(|w| w.id == "mode" && w.value == "acceptEdits"));

        let mut c_ask = claude_opts();
        let mut wanted_ask = vec![AgentConfigChoice { id: "mode".into(), value: "bypassPermissions".into() }];
        clamp_automation_permissions(
            "claude",
            Some(AutomationPermissionMode::AllowAll),
            NewTaskApprovals::Ask,
            &mut c_ask,
            &mut wanted_ask,
        );
        assert_eq!(c_ask[0].current.as_deref(), Some("default"));
        assert_eq!(wanted_ask, vec![AgentConfigChoice { id: "mode".into(), value: "default".into() }]);

        // Copilot AllowAll under interactive Ask clamps allow_all -> off and autopilot -> agent.
        let mut copilot = options_of(&json!({"configOptions": [
            {"id": "mode", "category": "mode", "type": "select", "currentValue": "autopilot",
             "options": [{"value": "agent"}, {"value": "plan"}, {"value": "autopilot"}]},
            {"id": "allow_all", "category": "permissions", "type": "select", "currentValue": "on",
             "options": [{"value": "off"}, {"value": "on"}]}
        ]}));
        let mut copilot_wanted = vec![AgentConfigChoice { id: "allow_all".into(), value: "on".into() }];
        clamp_automation_permissions(
            "copilot",
            Some(AutomationPermissionMode::AllowAll),
            NewTaskApprovals::Ask,
            &mut copilot,
            &mut copilot_wanted,
        );
        assert_eq!(ids(&copilot), [("mode", Some("agent")), ("allow_all", Some("off"))]);
        assert!(!bypass_approvals(&copilot));

        // Codex Default -> read-only, Assisted -> ask, AllowAll + Ask -> ask, AllowAll + Bypass -> full-access.
        let codex_opts = || {
            options_of(&json!({"configOptions": [{
                "id": "mode", "category": "mode", "type": "select", "currentValue": "full-access",
                "defaultValue": "ask",
                "options": [{"value": "read-only"}, {"value": "ask"}, {"value": "auto"}, {"value": "full-access"}]
            }]}))
        };
        for (perm, interactive, expected) in [
            (AutomationPermissionMode::Default, NewTaskApprovals::Bypass, "read-only"),
            (AutomationPermissionMode::Assisted, NewTaskApprovals::Bypass, "ask"),
            (AutomationPermissionMode::AllowAll, NewTaskApprovals::Ask, "ask"),
            (AutomationPermissionMode::AllowAll, NewTaskApprovals::Bypass, "full-access"),
        ] {
            let mut opts = codex_opts();
            let mut w = Vec::new();
            clamp_automation_permissions("codex", Some(perm), interactive, &mut opts, &mut w);
            assert_eq!(opts[0].current.as_deref(), Some(expected), "{perm:?} + {interactive:?}");
            assert!(w.iter().any(|c| c.id == "mode" && c.value == expected));
        }
    }

    /// Auto review keeps Workspace access's sandbox but lets a reviewer agent answer instead of
    /// the user, so only a ceiling that allows approving everything keeps it.
    #[test]
    fn codex_auto_review_stays_only_under_a_ceiling_that_allows_full_access() {
        use crate::automation::AutomationPermissionMode;
        use crate::model::AgentConfigChoice;
        use ide_core::settings::NewTaskApprovals;

        let opts = || {
            options_of(&json!({"configOptions": [{
                "id": "mode", "category": "mode", "type": "select", "currentValue": "auto-review",
                "defaultValue": "ask",
                "options": [{"value": "read-only"}, {"value": "ask"}, {"value": "auto"}, {"value": "auto-review"},
                    {"value": "full-access"}]
            }]}))
        };
        for (perm, interactive, expected) in [
            (None, NewTaskApprovals::Ask, "auto"),
            (Some(AutomationPermissionMode::AllowAll), NewTaskApprovals::Bypass, "auto-review"),
            (Some(AutomationPermissionMode::AllowAll), NewTaskApprovals::Ask, "ask"),
            (Some(AutomationPermissionMode::Assisted), NewTaskApprovals::Bypass, "ask"),
            (Some(AutomationPermissionMode::Default), NewTaskApprovals::Bypass, "read-only"),
        ] {
            let mut c = opts();
            let mut w = vec![AgentConfigChoice { id: "mode".into(), value: "auto-review".into() }];
            clamp_automation_permissions("codex", perm, interactive, &mut c, &mut w);
            assert_eq!(c[0].current.as_deref(), Some(expected), "{perm:?} + {interactive:?}");
            assert!(w.iter().any(|c| c.id == "mode" && c.value == expected), "{perm:?} + {interactive:?}");
            assert!(verify_automation_ceiling("codex", perm, interactive, &c).is_ok(), "{perm:?} + {interactive:?}");
            assert_eq!(
                verify_automation_ceiling("codex", perm, interactive, &opts()).is_ok(),
                expected == "auto-review",
                "an unclamped auto-review under {perm:?} + {interactive:?}"
            );
        }
        let mut c = opts();
        ask_for_approvals(&mut c);
        assert_eq!(c[0].current.as_deref(), Some("auto-review"), "auto review is a mode that asks");
    }

    #[test]
    fn command_sources_in_updates_and_stored_tasks() {
        let update = json!({"availableCommands": [
            {"name": "review", "source": "skill"},
            {"name": "$lint"},
            {"name": "compact"}
        ]});
        let sources = |provider| commands_of(&update, provider).into_iter().map(|c| c.source).collect::<Vec<_>>();
        assert_eq!(
            sources("codex-acp"),
            [AgentCommandSource::Skill, AgentCommandSource::Skill, AgentCommandSource::Command]
        );
        assert_eq!(
            sources("custom"),
            [AgentCommandSource::Skill, AgentCommandSource::Command, AgentCommandSource::Command]
        );
        let old: AgentCommand =
            serde_json::from_value(json!({"name": "review", "description": "Review", "hint": null})).unwrap();
        assert_eq!(old.source, AgentCommandSource::Command);
        assert!(old.choices.is_empty());
        let skill = AgentCommand { source: AgentCommandSource::Skill, ..old };
        assert_eq!(serde_json::from_value::<AgentCommand>(serde_json::to_value(&skill).unwrap()).unwrap(), skill);
    }

    #[test]
    fn commands_and_usage() {
        let cmds = commands_of(
            &json!({"availableCommands": [
                {"name": "review", "description": "Review changes", "input": {"hint": "what to review"}},
                {"name": "/init", "description": "Write CLAUDE.md", "input": null},
                {"name": "skills", "description": "Manage skills", "input": {
                    "hint": "[list|info]",
                    "choices": [
                        {"name": "list", "description": "List all available skills"},
                        {"name": "LIST", "description": "Duplicate ignored"},
                        {"name": " ", "description": "Blank ignored"},
                        {"name": "info", "description": "Show details for a skill"}
                    ]
                }}
            ]}),
            "claude",
        );
        assert_eq!(cmds[0].source, AgentCommandSource::Command);
        assert_eq!(cmds[0].hint.as_deref(), Some("what to review"));
        assert!(cmds[0].choices.is_empty());
        assert_eq!((cmds[1].name.as_str(), cmds[1].hint.as_ref()), ("init", None));
        assert_eq!(
            cmds[2].choices,
            vec![
                AgentCommandChoice { name: "list".into(), description: "List all available skills".into() },
                AgentCommandChoice { name: "info".into(), description: "Show details for a skill".into() },
            ]
        );
        let u = usage_of(&json!({"used": 1200, "size": 200000, "cost": {"amount": 0.42, "currency": "USD"}})).unwrap();
        assert_eq!((u.used, u.size), (1200, 200000));
        assert!(usage_of(&json!({"used": 1, "size": 0})).is_none());
    }
}
