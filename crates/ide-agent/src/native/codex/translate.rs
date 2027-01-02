//! Pure translations between `codex app-server` (v2) messages and ACP.

use super::powershell;
use serde_json::{Map, Value, json};

/// Tool output sent per update; longer output keeps its tail (the timeline keeps no more).
pub(super) const MAX_OUTPUT: usize = 64 * 1024;

/// Approval and sandbox presets, offered as the session's mode.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Mode {
    ReadOnly,
    Ask,
    /// Workspace access: the workspace sandbox, and the user answers requests to leave it.
    Auto,
    /// Workspace access whose requests to leave the sandbox Codex's reviewer agent answers.
    AutoReview,
    FullAccess,
}

impl Mode {
    pub const ALL: [Mode; 5] = [Mode::ReadOnly, Mode::Ask, Mode::Auto, Mode::AutoReview, Mode::FullAccess];

    pub fn id(self) -> &'static str {
        match self {
            Mode::ReadOnly => "read-only",
            Mode::Ask => "ask",
            Mode::Auto => "auto",
            Mode::AutoReview => "auto-review",
            Mode::FullAccess => "full-access",
        }
    }

    /// The names IntelliJ IDEA gives Codex's modes.
    pub fn name(self) -> &'static str {
        match self {
            Mode::ReadOnly => "Read-only",
            Mode::Ask => "Ask",
            Mode::Auto => "Workspace access",
            Mode::AutoReview => "Auto review",
            Mode::FullAccess => "Full access",
        }
    }

    fn description(self) -> &'static str {
        match self {
            Mode::ReadOnly => "Reads files; asks before editing or running anything that writes",
            Mode::Ask => "Asks before editing files and before running commands it doesn't trust",
            Mode::Auto => "Edits and runs commands in the workspace; asks to go beyond it",
            Mode::AutoReview => "A reviewer agent answers requests to go beyond the workspace instead of you",
            Mode::FullAccess => "Edits and runs anything, with network access, without asking",
        }
    }

    pub fn parse(id: &str) -> Option<Mode> {
        Mode::ALL.into_iter().find(|m| m.id() == id)
    }

    /// `approvalPolicy` (`AskForApproval`).
    pub fn approval_policy(self) -> &'static str {
        match self {
            Mode::ReadOnly | Mode::Auto | Mode::AutoReview => "on-request",
            Mode::Ask => "untrusted",
            Mode::FullAccess => "never",
        }
    }

    /// `sandbox` of `thread/start`, `thread/resume` and `thread/fork` (`SandboxMode`).
    pub fn sandbox_mode(self) -> &'static str {
        match self {
            Mode::ReadOnly => "read-only",
            Mode::Ask | Mode::Auto | Mode::AutoReview => "workspace-write",
            Mode::FullAccess => "danger-full-access",
        }
    }

    /// `sandboxPolicy` of `turn/start` (`SandboxPolicy`).
    pub fn sandbox_policy(self) -> Value {
        match self {
            Mode::ReadOnly => json!({ "type": "readOnly" }),
            Mode::Ask | Mode::Auto | Mode::AutoReview => json!({ "type": "workspaceWrite" }),
            Mode::FullAccess => json!({ "type": "dangerFullAccess" }),
        }
    }

    /// `approvalsReviewer`: who answers the requests this mode asks about. Full access asks
    /// about nothing, so it leaves the thread's reviewer as it is.
    pub fn approvals_reviewer(self) -> Option<&'static str> {
        match self {
            Mode::AutoReview => Some("auto_review"),
            Mode::ReadOnly | Mode::Ask | Mode::Auto => Some("user"),
            Mode::FullAccess => None,
        }
    }

    /// The preset closest to what a thread runs with (`approvalPolicy`, `sandbox` policy,
    /// `approvalsReviewer`, where `guardian_subagent` is the older name of `auto_review`).
    pub fn of(approval: &Value, sandbox: &Value, reviewer: Option<&str>) -> Mode {
        match sandbox.get("type").and_then(Value::as_str) {
            Some("readOnly") => Mode::ReadOnly,
            Some("dangerFullAccess" | "externalSandbox") => Mode::FullAccess,
            _ if approval.as_str() == Some("untrusted") => Mode::Ask,
            _ if approval.as_str() == Some("on-request")
                && matches!(reviewer, Some("auto_review" | "guardian_subagent")) =>
            {
                Mode::AutoReview
            }
            _ => Mode::Auto,
        }
    }
}

/// What `configRequirements/read` allows: enterprise or locally managed requirements
/// restricting the session's settings. `None` lists mean the dimension is unrestricted;
/// a `Requirements` of `None` (the whole reply missing) means everything is.
#[derive(Clone, Debug, Default, PartialEq)]
pub(super) struct Requirements {
    /// `SandboxMode` values (`Mode::sandbox_mode`), or all when `None`.
    pub sandbox_modes: Option<Vec<String>>,
    /// `AskForApproval` values (`Mode::approval_policy`), or all when `None`.
    pub approval_policies: Option<Vec<String>>,
}

impl Requirements {
    /// From a `configRequirements/read` result.
    pub fn of(result: &Value) -> Requirements {
        fn list(v: &Value, key: &str) -> Option<Vec<String>> {
            let list = v.get(key)?.as_array()?;
            Some(list.iter().filter_map(Value::as_str).map(str::to_owned).collect())
        }
        let requirements = result.get("requirements").unwrap_or(&Value::Null);
        Requirements {
            sandbox_modes: list(requirements, "allowedSandboxModes"),
            approval_policies: list(requirements, "allowedApprovalPolicies"),
        }
    }

    /// Whether a mode's sandbox and approval are both allowed (an empty list allows nothing,
    /// but filtering must never leave the picker without modes).
    pub fn allows(&self, mode: Mode) -> bool {
        let listed = |allowed: &Option<Vec<String>>, value: &str| {
            allowed.as_ref().is_none_or(|list| list.iter().any(|a| a == value))
        };
        listed(&self.sandbox_modes, mode.sandbox_mode()) && listed(&self.approval_policies, mode.approval_policy())
    }

    /// The modes the requirements allow, in `Mode::ALL` order; when nothing is allowed, all
    /// of them, so the picker is never left empty and a session keeps its mode.
    pub fn allowed_modes(&self) -> Vec<Mode> {
        let allowed: Vec<Mode> = Mode::ALL.iter().copied().filter(|m| self.allows(*m)).collect();
        if allowed.is_empty() { Mode::ALL.to_vec() } else { allowed }
    }
}

/// A model `model/list` offers.
#[derive(Clone, Debug, PartialEq)]
pub(super) struct ModelInfo {
    pub id: String,
    /// The slug sent as `model`.
    pub model: String,
    pub name: String,
    pub description: Option<String>,
    /// `(effort, description)`.
    pub efforts: Vec<(String, String)>,
    pub default_effort: Option<String>,
    pub fast_tier: Option<String>,
    pub default_service_tier: Option<String>,
    pub is_default: bool,
    pub hidden: bool,
}

pub(super) fn models_of(list: &Value) -> Vec<ModelInfo> {
    let data = list.get("data").and_then(Value::as_array).map(Vec::as_slice).unwrap_or_default();
    data.iter()
        .filter_map(|m| {
            let id = m.get("id")?.as_str()?.to_owned();
            Some(ModelInfo {
                model: str_of(m, "model").unwrap_or_else(|| id.clone()),
                name: str_of(m, "displayName").filter(|n| !n.is_empty()).unwrap_or_else(|| id.clone()),
                description: str_of(m, "description").filter(|d| !d.is_empty()),
                efforts: m
                    .get("supportedReasoningEfforts")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                    .filter_map(|e| {
                        Some((
                            e.get("reasoningEffort")?.as_str()?.to_owned(),
                            str_of(e, "description").unwrap_or_default(),
                        ))
                    })
                    .collect(),
                default_effort: str_of(m, "defaultReasoningEffort"),
                fast_tier: m
                    .get("serviceTiers")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                    .filter_map(|tier| tier.get("id").and_then(Value::as_str))
                    .chain(
                        m.get("additionalSpeedTiers")
                            .and_then(Value::as_array)
                            .into_iter()
                            .flatten()
                            .filter_map(Value::as_str),
                    )
                    .find(|tier| is_fast_tier(tier))
                    .map(str::to_owned),
                default_service_tier: str_of(m, "defaultServiceTier"),
                is_default: m.get("isDefault").and_then(Value::as_bool) == Some(true),
                hidden: m.get("hidden").and_then(Value::as_bool) == Some(true),
                id,
            })
        })
        .collect()
}

/// What a session runs with; sent with every turn.
#[derive(Clone, Debug, PartialEq)]
pub(super) struct Settings {
    /// A model id from `model/list`, or the one the thread reported.
    pub model: String,
    pub effort: Option<String>,
    pub service_tier: Option<String>,
    /// No choice preserves the runtime's default; false explicitly selects Standard.
    pub fast_override: Option<bool>,
    pub mode: Mode,
    /// The thread reported its `approvalsReviewer`, so its app-server takes the field.
    pub reports_reviewer: bool,
    /// Codex's Default/Plan collaboration mode. It is sent with each turn because it is
    /// part of the turn contract rather than the sandbox permission mode above.
    pub collaboration_mode: String,
    /// A mode just chosen by the user, sent once even when it is Default so a resumed Plan
    /// thread is explicitly reset. Subsequent default turns can omit the field again.
    pub collaboration_mode_override: Option<String>,
}

impl Settings {
    /// From a `thread/start`, `thread/resume` or `thread/fork` result.
    pub fn of(result: &Value, models: &[ModelInfo]) -> Settings {
        let reviewer = result.get("approvalsReviewer").and_then(Value::as_str);
        let reported = str_of(result, "model").unwrap_or_default();
        let model = models
            .iter()
            .find(|m| m.model == reported || m.id == reported)
            .or_else(|| reported.is_empty().then(|| models.iter().find(|m| m.is_default)).flatten())
            .map_or(reported, |m| m.id.clone());
        let mut s = Settings {
            model,
            effort: str_of(result, "reasoningEffort"),
            service_tier: match result.get("serviceTier") {
                // A live thread can explicitly report Standard even when the catalog defaults to Fast.
                Some(Value::Null) => Some("default".into()),
                _ => str_of(result, "serviceTier"),
            },
            fast_override: None,
            mode: Mode::of(
                result.get("approvalPolicy").unwrap_or(&Value::Null),
                result.get("sandbox").unwrap_or(&Value::Null),
                reviewer,
            ),
            reports_reviewer: reviewer.is_some(),
            collaboration_mode: result
                .pointer("/collaborationMode/mode")
                .and_then(Value::as_str)
                .unwrap_or(DEFAULT_COLLABORATION_MODE)
                .to_owned(),
            collaboration_mode_override: None,
        };
        s.fit_effort(models);
        s
    }

    /// The effort, made one the model supports (its default when it isn't).
    pub fn fit_effort(&mut self, models: &[ModelInfo]) {
        let Some(m) = models.iter().find(|m| m.id == self.model) else { return };
        if m.efforts.is_empty() {
            self.effort = None;
        } else if !self.effort.as_ref().is_some_and(|e| m.efforts.iter().any(|(x, _)| x == e)) {
            self.effort = m.default_effort.clone().or_else(|| m.efforts.first().map(|(e, _)| e.clone()));
        }
    }

    /// `approvalsReviewer` to send with a turn or fork. An app-server that never reported one
    /// predates the field: it only gets it for Auto review and otherwise keeps its own default.
    pub fn approvals_reviewer(&self) -> Option<&'static str> {
        self.mode.approvals_reviewer().filter(|r| self.reports_reviewer || *r != "user")
    }

    /// The slug to send as `model`.
    pub fn model_slug(&self, models: &[ModelInfo]) -> String {
        models.iter().find(|m| m.id == self.model).map_or_else(|| self.model.clone(), |m| m.model.clone())
    }

    /// Applies `session/set_config_option`; `Err` names what is wrong. Modes
    /// `requirements` does not allow are rejected.
    pub fn set_allowed(
        &mut self,
        models: &[ModelInfo],
        option: &str,
        value: &str,
        requirements: Option<&Requirements>,
    ) -> Result<(), String> {
        match option {
            MODEL => {
                if !models.iter().any(|m| m.id == value) && value != self.model {
                    return Err(format!("unknown model {value}"));
                }
                self.model = value.to_owned();
                self.fit_effort(models);
            }
            EFFORT => {
                let m = models.iter().find(|m| m.id == self.model);
                if !m.is_some_and(|m| m.efforts.iter().any(|(e, _)| e == value)) {
                    return Err(format!("{} has no reasoning effort {value}", self.model));
                }
                self.effort = Some(value.to_owned());
            }
            SERVICE_TIER => {
                if !models.iter().any(|m| m.id == self.model && m.fast_tier.is_some()) {
                    return Err(format!("{} has no Fast mode", self.model));
                }
                self.fast_override = Some(match value {
                    "true" => true,
                    "false" => false,
                    _ => return Err(format!("unknown Fast mode {value}")),
                });
            }
            MODE => {
                let mode = Mode::parse(value).ok_or_else(|| format!("unknown mode {value}"))?;
                if let Some(r) = requirements
                    && !r.allows(mode)
                {
                    return Err(format!("mode {value} is not allowed here"));
                }
                self.mode = mode;
            }
            COLLABORATION_MODE => {
                if !matches!(value, DEFAULT_COLLABORATION_MODE | PLAN_COLLABORATION_MODE) {
                    return Err(format!("unknown collaboration mode {value}"));
                }
                self.collaboration_mode = value.to_owned();
                self.collaboration_mode_override = Some(value.to_owned());
            }
            _ => return Err(format!("unknown setting {option}")),
        }
        Ok(())
    }

    /// Runs `model`, which codex doesn't list: the previous model's effort isn't known to fit it.
    pub fn set_unlisted_model(&mut self, model: &str) {
        self.model = model.to_owned();
        self.effort = None;
    }

    /// Replaces a mode the requirements forbid with the closest allowed one: the most permissive
    /// of the stricter modes, else the strictest of the more permissive ones. A fallback never
    /// hands approvals to the reviewer agent. The mode stays when nothing is allowed at all
    /// (an empty picker would be worse than a rejected turn).
    pub fn fit_mode(&mut self, requirements: &Requirements) {
        if requirements.allows(self.mode) {
            return;
        }
        let at = Mode::ALL.iter().position(|m| *m == self.mode).unwrap_or(0);
        let closest = Mode::ALL[..at].iter().rev().chain(&Mode::ALL[at + 1..]);
        if let Some(mode) = closest.copied().find(|m| *m != Mode::AutoReview && requirements.allows(*m)) {
            self.mode = mode;
        }
    }

    /// `turn/start.serviceTier`: omission inherits; "default" explicitly resets Fast.
    pub fn service_tier_override<'a>(&self, models: &'a [ModelInfo]) -> Option<&'a str> {
        match self.fast_override {
            Some(true) => Some(
                models.iter().find(|m| m.id == self.model).and_then(|m| m.fast_tier.as_deref()).unwrap_or("default"),
            ),
            Some(false) => Some("default"),
            None => None,
        }
    }
}

pub(super) const MODEL: &str = "model";
pub(super) const EFFORT: &str = "reasoning_effort";
pub(super) const SERVICE_TIER: &str = "service_tier";
pub(super) const MODE: &str = "mode";
pub(super) const COLLABORATION_MODE: &str = "collaboration_mode";
pub(super) const DEFAULT_COLLABORATION_MODE: &str = "default";
pub(super) const PLAN_COLLABORATION_MODE: &str = "plan";

/// Reshapes a `config/read` result into what [`Settings::of`] reads, so discovery offers
/// the model, effort and mode new tasks actually run with instead of catalog defaults
/// (what Claude's `get_settings` does): the config file speaks `model_reasoning_effort`
/// kebab-case, a thread result spells it `reasoningEffort` and a sandbox object. Nulls
/// and empty strings mean unset and are dropped.
pub(super) fn config_as_thread_result(config: &Value) -> Value {
    let mut out = serde_json::Map::new();
    for (key, renamed) in [
        ("model", "model"),
        ("model_reasoning_effort", "reasoningEffort"),
        ("service_tier", "serviceTier"),
        ("approval_policy", "approvalPolicy"),
        ("approvals_reviewer", "approvalsReviewer"),
    ] {
        if let Some(value) = config.get(key).filter(|v| !v.is_null() && v.as_str().is_none_or(|s| !s.is_empty())) {
            out.insert(renamed.to_owned(), value.clone());
        }
    }
    if let Some(mode) = config.get("sandbox_mode").and_then(Value::as_str).filter(|mode| !mode.is_empty()) {
        out.insert(
            "sandbox".into(),
            json!({ "type": match mode {
                "read-only" => "readOnly",
                "workspace-write" => "workspaceWrite",
                "danger-full-access" => "dangerFullAccess",
                other => other,
            } }),
        );
    }
    Value::Object(out)
}

fn is_fast_tier(tier: &str) -> bool {
    matches!(tier, "fast" | "priority")
}

/// ACP `configOptions`: model, its supported settings and session modes. `requirements`
/// drops modes the codex baseline forbids; without any allowed, all are offered.
pub(super) fn config_options_allowed(models: &[ModelInfo], s: &Settings, requirements: Option<&Requirements>) -> Value {
    let mut model_values: Vec<Value> = models
        .iter()
        .filter(|m| !m.hidden || m.id == s.model)
        .map(|m| select_value(&m.id, &m.name, m.description.as_deref()))
        .collect();
    if !s.model.is_empty() && !models.iter().any(|m| m.id == s.model) {
        model_values.push(select_value(&s.model, &s.model, None));
    }
    let mut out = vec![json!({
        "id": MODEL, "name": "Model", "category": "model", "type": "select",
        "currentValue": s.model, "options": model_values,
    })];
    if let (Some(m), Some(effort)) = (models.iter().find(|m| m.id == s.model), &s.effort)
        && !m.efforts.is_empty()
    {
        let values: Vec<Value> = m
            .efforts
            .iter()
            .map(|(e, d)| select_value(e, &effort_name(e), Some(d).filter(|d| !d.is_empty()).map(String::as_str)))
            .collect();
        out.push(json!({
            "id": EFFORT, "name": "Reasoning", "category": "thought_level", "type": "select",
            "currentValue": effort, "options": values,
        }));
    }
    if let Some(model) = models.iter().find(|m| m.id == s.model && m.fast_tier.is_some()) {
        let fast = s.fast_override.unwrap_or_else(|| {
            s.service_tier.as_deref().or(model.default_service_tier.as_deref()).is_some_and(is_fast_tier)
        });
        out.push(json!({
            "id": SERVICE_TIER, "name": "Fast", "category": "model_config", "type": "select",
            "currentValue": if fast { "true" } else { "false" },
            "options": [select_value("false", "Standard", None), select_value("true", "Fast", None)],
        }));
    }
    let modes: Vec<Value> = requirements
        .map(|r| r.allowed_modes())
        .unwrap_or_else(|| Mode::ALL.to_vec())
        .into_iter()
        .map(|m| select_value(m.id(), m.name(), Some(m.description())))
        .collect();
    out.push(json!({
        "id": MODE, "name": "Mode", "category": "mode", "type": "select", "currentValue": s.mode.id(),
        "options": modes,
    }));
    out.push(json!({
        "id": COLLABORATION_MODE,
        "name": "Collaboration mode",
        "category": "collaboration_mode",
        "type": "select",
        "currentValue": s.collaboration_mode,
        "options": [
            select_value(DEFAULT_COLLABORATION_MODE, "Default", Some("Execute changes directly")),
            select_value(PLAN_COLLABORATION_MODE, "Plan", Some("Plan before making changes")),
        ],
    }));
    Value::Array(out)
}

/// `turn/start.collaborationMode`: the preset plus the selected model settings.
pub(super) fn collaboration_mode(settings: &Settings, models: &[ModelInfo]) -> Value {
    json!({
        "mode": settings.collaboration_mode_override.as_deref().unwrap_or(&settings.collaboration_mode),
        "settings": {
            "model": settings.model_slug(models),
            "reasoning_effort": settings.effort,
            "developer_instructions": null,
        },
    })
}

fn select_value(value: &str, name: &str, description: Option<&str>) -> Value {
    let mut v = json!({ "value": value, "name": name });
    if let Some(d) = description {
        v["description"] = json!(d);
    }
    v
}

fn effort_name(effort: &str) -> String {
    match effort {
        "xhigh" => "Extra high".into(),
        e => {
            let mut c = e.chars();
            c.next().map(|f| f.to_uppercase().chain(c).collect()).unwrap_or_default()
        }
    }
}

/// The enabled skills from `skills/list`, named as Codex ACP advertises them.
pub(super) fn skill_commands(result: &Value) -> Option<Value> {
    let entries = result.get("data")?.as_array()?;
    let mut seen = std::collections::HashSet::new();
    let commands: Vec<Value> = entries
        .iter()
        .filter_map(|entry| entry.get("skills").and_then(Value::as_array))
        .flatten()
        .filter_map(|skill| {
            let name = skill.get("name")?.as_str()?.trim();
            if name.is_empty() || skill.get("enabled") == Some(&Value::Bool(false)) || !seen.insert(name) {
                return None;
            }
            let description = skill
                .pointer("/interface/shortDescription")
                .and_then(Value::as_str)
                .or_else(|| skill.get("shortDescription").and_then(Value::as_str))
                .or_else(|| skill.get("description").and_then(Value::as_str))
                .unwrap_or(name);
            Some(json!({ "name": format!("${name}"), "description": description, "source": "skill", "input": null }))
        })
        .collect();
    Some(json!({ "sessionUpdate": "available_commands_update", "availableCommands": commands }))
}

/// ACP prompt content blocks as codex `UserInput`s. Embedded files become text.
pub(super) fn user_input(prompt: &Value) -> Vec<Value> {
    let blocks = prompt.as_array().map(Vec::as_slice).unwrap_or_default();
    blocks
        .iter()
        .filter_map(|b| match b.get("type").and_then(Value::as_str)? {
            "text" => Some(json!({ "type": "text", "text": b.get("text")?.as_str()? })),
            "image" => {
                let url = match (b.get("data").and_then(Value::as_str), b.get("uri").and_then(Value::as_str)) {
                    (Some(data), _) => {
                        format!(
                            "data:{};base64,{data}",
                            b.get("mimeType").and_then(Value::as_str).unwrap_or("image/png")
                        )
                    }
                    (None, Some(uri)) => uri.to_owned(),
                    _ => return None,
                };
                Some(json!({ "type": "image", "url": url }))
            }
            "resource" => {
                let r = b.get("resource")?;
                let path = crate::images::uri_path(r.get("uri").and_then(Value::as_str).unwrap_or_default());
                if let Some(text) = r.get("text").and_then(Value::as_str) {
                    Some(json!({ "type": "text", "text": format!("<file path=\"{path}\">\n{text}\n</file>") }))
                } else if !path.is_empty() {
                    Some(json!({ "type": "text", "text": path }))
                } else {
                    None
                }
            }
            "resource_link" => {
                Some(json!({ "type": "text", "text": crate::images::uri_path(b.get("uri")?.as_str()?) }))
            }
            _ => None,
        })
        .collect()
}

/// A `session/update` notification's `update` for content.
pub(super) fn chunk(kind: &str, text: &str) -> Value {
    json!({ "sessionUpdate": kind, "content": { "type": "text", "text": text } })
}

/// ACP tool status of a codex item `status`; items without one are running until they complete.
fn tool_status(item: &Value, done: bool) -> &'static str {
    match item.get("status").and_then(Value::as_str) {
        Some("completed") => "completed",
        Some("failed" | "declined") => "failed",
        Some(_) => "in_progress",
        None if done => "completed",
        None => "in_progress",
    }
}

/// The `tool_call` (or with `done`, the `tool_call_update`) for a tool-like item; `None`
/// for messages, reasoning and subagent bookkeeping. `output` is the command output
/// streamed so far, used when the item carries none.
pub(super) fn tool_call(item: &Value, done: bool, cwd: Option<&str>, output: Option<&str>) -> Option<Value> {
    let id = item.get("id")?.as_str()?;
    let ty = item.get("type")?.as_str()?;
    let mut call = Map::new();
    let (title, kind) = match ty {
        "commandExecution" => {
            let (title, kind, locations) = command_title(item, cwd);
            call.insert("rawInput".into(), json!({ "command": item.get("command"), "cwd": item.get("cwd") }));
            if !locations.is_empty() {
                call.insert("locations".into(), Value::Array(locations));
            }
            let text = item.get("aggregatedOutput").and_then(Value::as_str).or(output);
            if let Some(text) = text.filter(|t| !t.is_empty()) {
                call.insert("content".into(), json!([text_content(&tail(text))]));
            }
            if done && let Some(code) = item.get("exitCode").filter(|c| !c.is_null()) {
                call.insert("rawOutput".into(), json!({ "exitCode": code }));
            }
            (title, kind)
        }
        "fileChange" => {
            let changes = item.get("changes").and_then(Value::as_array).map(Vec::as_slice).unwrap_or_default();
            let diffs: Vec<Value> = changes.iter().filter_map(file_diff).collect();
            let locations: Vec<Value> =
                diffs.iter().filter_map(|d| d.get("path")).map(|p| json!({ "path": p })).collect();
            call.insert("locations".into(), Value::Array(locations));
            if !diffs.is_empty() {
                call.insert("content".into(), Value::Array(diffs));
            }
            file_change_title(changes, cwd)
        }
        "mcpToolCall" => {
            call.insert("rawInput".into(), item.get("arguments").cloned().unwrap_or(Value::Null));
            let mut content: Vec<Value> = item
                .pointer("/result/content")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter(|c| c.get("type").is_some())
                .map(|c| json!({ "type": "content", "content": c }))
                .collect();
            if let Some(message) = item.pointer("/error/message").and_then(Value::as_str) {
                content.push(text_content(message));
            }
            if !content.is_empty() {
                call.insert("content".into(), Value::Array(content));
            }
            let server = item.get("server").and_then(Value::as_str).unwrap_or_default();
            let tool = item.get("tool").and_then(Value::as_str).unwrap_or_default();
            (format!("{server}: {tool}"), "other")
        }
        "dynamicToolCall" => {
            call.insert("rawInput".into(), item.get("arguments").cloned().unwrap_or(Value::Null));
            let content: Vec<Value> = item
                .get("contentItems")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(|c| c.get("text").and_then(Value::as_str))
                .map(text_content)
                .collect();
            if !content.is_empty() {
                call.insert("content".into(), Value::Array(content));
            }
            (str_of(item, "tool").unwrap_or_default(), "other")
        }
        "webSearch" => (web_search_title(item), "fetch"),
        "imageView" => {
            let path = item.get("path").and_then(Value::as_str).unwrap_or_default();
            call.insert("locations".into(), json!([{ "path": path }]));
            if done && let Some(image) = crate::images::from_file(std::path::Path::new(path)) {
                call.insert("content".into(), json!([image_content(&image)]));
            }
            (format!("View {}", display_path(path, cwd)), "read")
        }
        "collabAgentToolCall" => {
            let title = match item.get("tool").and_then(Value::as_str) {
                Some("spawnAgent") => return None,
                Some("sendInput") => "Message an agent",
                Some("resumeAgent") => "Resume an agent",
                Some("wait") => "Wait for agents",
                Some("closeAgent") => "Close an agent",
                _ => "Coordinate agents",
            };
            (title.to_owned(), "other")
        }
        "contextCompaction" => ("Compact the conversation".to_owned(), "other"),
        "sleep" => ("Wait".to_owned(), "other"),
        "imageGeneration" => {
            if done && let Some(image) = generated_image(item) {
                call.insert("content".into(), json!([image_content(&image)]));
            }
            ("Generate an image".to_owned(), "other")
        }
        _ => return None,
    };
    call.insert("sessionUpdate".into(), json!(if done { "tool_call_update" } else { "tool_call" }));
    call.insert("toolCallId".into(), json!(id));
    call.insert("title".into(), json!(title));
    call.insert("kind".into(), json!(kind));
    call.insert("status".into(), json!(tool_status(item, done)));
    if ty == "contextCompaction" {
        call.insert("_meta".into(), json!({ "openidea": { "compaction": {} } }));
    } else if let Some(attribution) = codex_tool_attribution(ty, item) {
        call.insert("_meta".into(), json!({ "openidea": { "attribution": attribution } }));
    }
    Some(Value::Object(call))
}

fn codex_tool_attribution(ty: &str, item: &Value) -> Option<Value> {
    match ty {
        "mcpToolCall" => {
            let server = item.get("server").and_then(Value::as_str).unwrap_or_default();
            let tool = item.get("tool").and_then(Value::as_str).unwrap_or_default();
            Some(json!({
                "rawName": format!("mcp__{server}__{tool}"),
                "category": "mcp",
                "mcpServer": server,
                "mcpTool": tool,
                "confidence": "observed",
            }))
        }
        "commandExecution" | "fileChange" | "webSearch" | "imageView" | "imageGeneration" => Some(json!({
            "rawName": ty,
            "category": "builtin",
            "confidence": "observed",
        })),
        "collabAgentToolCall" => Some(json!({
            "rawName": item.get("tool").and_then(Value::as_str).unwrap_or(ty),
            "category": "subagent",
            "confidence": "observed",
        })),
        "dynamicToolCall" => Some(json!({
            "rawName": item.get("tool").and_then(Value::as_str).unwrap_or(ty),
            "category": "other",
            "confidence": "observed",
        })),
        _ => None,
    }
}

fn image_content(image: &crate::model::AgentImage) -> Value {
    json!({ "type": "content", "content": crate::images::content(image) })
}

/// A generated image: inline (base64 PNG) or, when codex saved it, the file.
fn generated_image(item: &Value) -> Option<crate::model::AgentImage> {
    if let Some(data) = item.get("result").and_then(Value::as_str).filter(|d| !d.is_empty()) {
        let image = crate::model::AgentImage {
            mime_type: "image/png".into(),
            data: data.into(),
            name: None,
            inline_number: None,
        };
        return Some(crate::model::AgentImage { mime_type: image.media_type().into(), ..image });
    }
    crate::images::from_file(std::path::Path::new(item.get("savedPath")?.as_str()?))
}

/// Ends the compaction `id` left open by a turn that ended with `status` and maybe an `error`.
pub(super) fn compaction_end(id: &str, status: Option<&str>, error: Option<&Value>) -> Value {
    let stopped = status == Some("interrupted");
    let ended = if status == Some("completed") && error.is_none() { "completed" } else { "failed" };
    let mut update = json!({ "sessionUpdate": "tool_call_update", "toolCallId": id, "status": ended,
        "_meta": { "openidea": { "compaction": { "stopped": stopped } } } });
    if let Some(error) = error.filter(|_| !stopped) {
        update["content"] = json!([text_content(&error_message(error))]);
    }
    update
}

/// The output of a running command, as a `tool_call_update`.
pub(super) fn command_output(id: &str, output: &str) -> Value {
    json!({ "sessionUpdate": "tool_call_update", "toolCallId": id, "content": [text_content(&tail(output))] })
}

fn text_content(text: &str) -> Value {
    json!({ "type": "content", "content": { "type": "text", "text": text } })
}

/// Title, ACP kind and locations of a command: what it does when codex recognised it
/// (reading, listing, searching), else the command itself.
fn command_title(item: &Value, cwd: Option<&str>) -> (String, &'static str, Vec<Value>) {
    let actions = item.get("commandActions").and_then(Value::as_array).map(Vec::as_slice).unwrap_or_default();
    let ty = |a: &Value| a.get("type").and_then(Value::as_str).unwrap_or("unknown").to_owned();
    let all = |t: &str| !actions.is_empty() && actions.iter().all(|a| ty(a) == t);
    if all("read") {
        let names: Vec<String> = actions.iter().filter_map(|a| str_of(a, "name")).collect();
        let locations = actions.iter().filter_map(|a| a.get("path")).map(|p| json!({ "path": p })).collect();
        return (format!("Read {}", names.join(", ")), "read", locations);
    }
    if all("listFiles") {
        let path =
            actions[0].get("path").and_then(Value::as_str).map_or_else(|| ".".to_owned(), |p| display_path(p, cwd));
        return (format!("List {path}"), "search", Vec::new());
    }
    if all("search") && actions.len() == 1 {
        let a = &actions[0];
        let query = a.get("query").and_then(Value::as_str);
        let path = a.get("path").and_then(Value::as_str).map(|p| display_path(p, cwd));
        let title = match (query, path) {
            (Some(q), Some(p)) => format!("Search {q} in {p}"),
            (Some(q), None) => format!("Search {q}"),
            (None, Some(p)) => format!("Search in {p}"),
            (None, None) => "Search".to_owned(),
        };
        return (title, "search", Vec::new());
    }
    // The command as the model wrote it, without the shell wrapper codex adds.
    let command = match actions {
        [one] => one.get("command").and_then(Value::as_str),
        _ => None,
    };
    let line = item.get("command").and_then(Value::as_str).unwrap_or_default();
    // Codex classifies few of the commands it runs in PowerShell.
    if actions.iter().all(|a| ty(a) == "unknown")
        && let Some(script) = crate::powershell_script(line)
        && let Some(title) = powershell::title(&script, cwd)
    {
        return title;
    }
    (command.unwrap_or(line).to_owned(), "execute", Vec::new())
}

fn file_change_title(changes: &[Value], cwd: Option<&str>) -> (String, &'static str) {
    let kind_of = |c: &Value| c.pointer("/kind/type").and_then(Value::as_str).unwrap_or("update").to_owned();
    let moved = |c: &Value| c.pointer("/kind/move_path").and_then(Value::as_str).map(str::to_owned);
    match changes {
        [one] => {
            let path = display_path(one.get("path").and_then(Value::as_str).unwrap_or_default(), cwd);
            match (kind_of(one).as_str(), moved(one)) {
                ("add", _) => (format!("Create {path}"), "edit"),
                ("delete", _) => (format!("Delete {path}"), "delete"),
                (_, Some(to)) => (format!("Move {path} to {}", display_path(&to, cwd)), "move"),
                _ => (format!("Edit {path}"), "edit"),
            }
        }
        _ if !changes.is_empty() && changes.iter().all(|c| kind_of(c) == "delete") => {
            (format!("Delete {} files", changes.len()), "delete")
        }
        _ => (format!("Edit {} files", changes.len()), "edit"),
    }
}

/// An ACP `diff` content item for a `FileUpdateChange`: a new file's `diff` is its
/// content, a deleted one's its old content, an update's a unified diff.
fn file_diff(change: &Value) -> Option<Value> {
    let path = change.get("path")?.as_str()?;
    let diff = change.get("diff").and_then(Value::as_str).unwrap_or_default();
    let (path, old, new) = match change.pointer("/kind/type").and_then(Value::as_str) {
        Some("add") => (path, String::new(), diff.to_owned()),
        Some("delete") => (path, diff.to_owned(), String::new()),
        _ => {
            let (old, new) = diff_sides(diff);
            (change.pointer("/kind/move_path").and_then(Value::as_str).unwrap_or(path), old, new)
        }
    };
    let mut item = json!({ "type": "diff", "path": path, "oldText": old, "newText": new });
    match change.pointer("/kind/type").and_then(Value::as_str) {
        Some("add" | "delete") => item["wholeFile"] = json!(true),
        _ => item["unifiedDiff"] = json!(diff),
    }
    Some(item)
}

/// The old and new text a unified diff's hunks cover (context included).
pub(super) fn diff_sides(diff: &str) -> (String, String) {
    let (mut old, mut new) = (String::new(), String::new());
    let mut in_hunk = false;
    for line in diff.split_inclusive('\n') {
        if line.starts_with("@@") {
            in_hunk = true;
            continue;
        }
        if !in_hunk {
            continue;
        }
        match line.as_bytes().first() {
            Some(b' ') => {
                old.push_str(&line[1..]);
                new.push_str(&line[1..]);
            }
            Some(b'-') => old.push_str(&line[1..]),
            Some(b'+') => new.push_str(&line[1..]),
            // `\ No newline at end of file`, or the next file's header.
            Some(b'\\') => {}
            Some(b'\n') => {
                old.push('\n');
                new.push('\n');
            }
            _ => in_hunk = false,
        }
    }
    (old, new)
}

fn web_search_title(item: &Value) -> String {
    let action = item.get("action");
    let field = |k: &str| action.and_then(|a| a.get(k)).and_then(Value::as_str).filter(|s| !s.is_empty());
    let query = item.get("query").and_then(Value::as_str).filter(|q| !q.is_empty());
    match action.and_then(|a| a.get("type")).and_then(Value::as_str) {
        Some("openPage") => field("url").map_or_else(|| "Open a page".to_owned(), |u| format!("Open {u}")),
        Some("findInPage") => match field("pattern") {
            Some(p) => format!("Find {p}"),
            None => "Find in page".to_owned(),
        },
        _ => field("query").or(query).map_or_else(|| "Search the web".to_owned(), |q| format!("Search the web: {q}")),
    }
}

/// `path` relative to `cwd` when it is inside it.
fn display_path(path: &str, cwd: Option<&str>) -> String {
    cwd.and_then(|c| path.strip_prefix(c.trim_end_matches('/')))
        .and_then(|rest| rest.strip_prefix('/'))
        .filter(|r| !r.is_empty())
        .unwrap_or(path)
        .to_owned()
}

/// `turn/plan/updated` as an ACP `plan`, with the explanation (the goal the steps work
/// toward) when the model gave one.
pub(super) fn plan(params: &Value) -> Value {
    let entries: Vec<Value> = params
        .get("plan")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .map(|s| {
            let status = match s.get("status").and_then(Value::as_str) {
                Some("completed") => "completed",
                Some("inProgress") => "in_progress",
                _ => "pending",
            };
            json!({ "content": s.get("step").and_then(Value::as_str).unwrap_or_default(), "priority": "medium", "status": status })
        })
        .collect();
    let mut update = json!({ "sessionUpdate": "plan", "entries": entries });
    if let Some(explanation) =
        params.get("explanation").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty())
    {
        update["explanation"] = json!(explanation);
    }
    update
}

/// `thread/tokenUsage/updated` as an ACP `usage_update`: what the last request put in
/// the context window, out of its size.
pub(super) fn usage(params: &Value) -> Option<Value> {
    let usage = params.get("tokenUsage")?;
    let used = usage.pointer("/last/totalTokens")?.as_u64()?;
    let size = usage.get("modelContextWindow")?.as_u64().filter(|s| *s > 0)?;
    Some(json!({ "sessionUpdate": "usage_update", "used": used, "size": size }))
}

/// The `total` or `last` input, cached and output tokens of a `thread/tokenUsage/updated`.
pub(super) fn token_counts(params: &Value, which: &str) -> Option<[u64; 3]> {
    let counts = params.get("tokenUsage")?.get(which)?;
    Some(
        ["inputTokens", "cachedInputTokens", "outputTokens"]
            .map(|k| counts.get(k).and_then(Value::as_u64).unwrap_or(0)),
    )
}

/// A thread name from the model's reply to the naming prompt: its first line, without
/// quotes or a closing period. `None` when nothing is left.
pub(super) fn thread_name(reply: &str) -> Option<String> {
    const MAX_NAME: usize = 80;
    let line = reply.lines().map(str::trim).find(|l| !l.is_empty())?;
    let line = line.trim_matches(|c: char| matches!(c, '"' | '\'' | '`' | '“' | '”' | '「' | '」' | '*'));
    let line = line.trim_end_matches(['.', '。']).trim();
    (!line.is_empty()).then(|| line.chars().take(MAX_NAME).collect())
}

/// How a failed turn is reported.
#[derive(Debug, PartialEq)]
pub(super) enum Failure {
    /// The account's usage limit; when it resets (ms since the epoch), when known.
    UsageLimit(Option<f64>),
    /// Signed out or refused.
    Auth,
    /// The server blocked the turn under a safety policy.
    Refusal,
    Other,
}

/// What kind of failure a `TurnError` is; `rate_limits` is the last
/// `account/rateLimits/updated` snapshot.
pub(super) fn classify(error: &Value, rate_limits: Option<&Value>) -> Failure {
    let info = error.get("codexErrorInfo").unwrap_or(&Value::Null);
    let http_status =
        info.as_object().and_then(|o| o.values().next()).and_then(|v| v.get("httpStatusCode")).and_then(Value::as_u64);
    let message = error.get("message").and_then(Value::as_str).unwrap_or_default().to_lowercase();
    match info.as_str() {
        Some("usageLimitExceeded") => return Failure::UsageLimit(resets_at(rate_limits)),
        Some("unauthorized") => return Failure::Auth,
        Some("cyberPolicy") => return Failure::Refusal,
        _ => {}
    }
    if http_status == Some(429) && info.get("responseTooManyFailedAttempts").is_some() {
        return Failure::UsageLimit(resets_at(rate_limits));
    }
    if http_status == Some(401) || message.contains("401 unauthorized") {
        return Failure::Auth;
    }
    Failure::Other
}

/// When the exhausted rate-limit window resets, in ms.
fn resets_at(rate_limits: Option<&Value>) -> Option<f64> {
    let limits = rate_limits?;
    let windows = ["primary", "secondary"].map(|w| limits.get(w).filter(|w| !w.is_null()));
    let exhausted = windows
        .iter()
        .flatten()
        .filter(|w| w.get("usedPercent").and_then(Value::as_f64).is_some_and(|p| p >= 100.0))
        .filter_map(|w| w.get("resetsAt").and_then(Value::as_f64))
        .fold(None, |acc: Option<f64>, t| Some(acc.map_or(t, |a| a.max(t))));
    exhausted.map(|s| s * 1000.0)
}

/// The text a failed turn reports: Codex's message, details and diagnostic code.
pub(super) fn error_message(error: &Value) -> String {
    let original =
        error.get("message").and_then(Value::as_str).map(str::trim).filter(|m| !m.is_empty()).unwrap_or("Codex failed");
    let mut message = original.to_owned();
    if let Some(details) =
        error.get("additionalDetails").and_then(Value::as_str).map(str::trim).filter(|d| !d.is_empty())
        && !original.contains(details)
    {
        message.push('\n');
        message.push_str(details);
    }
    let info = error.get("codexErrorInfo").unwrap_or(&Value::Null);
    let code = info.as_str().or_else(|| info.as_object()?.keys().next().map(String::as_str));
    if let Some(code) = code.map(str::trim).filter(|c| !c.is_empty()) {
        message.push_str(&format!("\nCodex error: {code}"));
        if let Some(status) = info.get(code).and_then(|details| details.get("httpStatusCode")).and_then(Value::as_u64) {
            message.push_str(&format!(" (HTTP {status})"));
        }
    }
    message
}

/// One choice of an approval: what ACP shows and what codex gets back.
#[derive(Clone, Debug, PartialEq)]
pub(super) struct Choice {
    pub option: Value,
    pub answer: Value,
}

/// The choices of a command or file-change approval: what codex offers
/// (`availableDecisions`), else the usual four; a way to decline is always there.
pub(super) fn decisions(params: &Value, command: bool) -> Vec<Choice> {
    let offered: Vec<Value> = match params.get("availableDecisions").and_then(Value::as_array) {
        Some(list) if !list.is_empty() => list.clone(),
        _ => ["accept", "acceptForSession", "decline", "cancel"].map(|d| json!(d)).to_vec(),
    };
    let mut list = offered;
    if !list.iter().any(|d| d == "decline") {
        let at = list.iter().position(|d| d == "cancel").unwrap_or(list.len());
        list.insert(at, json!("decline"));
    }
    let mut out: Vec<Choice> = Vec::new();
    for decision in list {
        let (id, name, kind) = match &decision {
            Value::String(s) => match s.as_str() {
                "accept" => {
                    ("accept".to_owned(), if command { "Allow once" } else { "Allow" }.to_owned(), "allow_once")
                }
                "acceptForSession" => {
                    ("acceptForSession".to_owned(), "Allow for this session".to_owned(), "allow_always")
                }
                "decline" => ("decline".to_owned(), "Decline".to_owned(), "reject_once"),
                "cancel" => ("cancel".to_owned(), "Decline and stop".to_owned(), "reject_once"),
                other => (other.to_owned(), other.to_owned(), "allow_once"),
            },
            Value::Object(o) => {
                let Some((key, v)) = o.iter().next() else { continue };
                match key.as_str() {
                    "acceptWithExecpolicyAmendment" => {
                        let prefix: Vec<&str> = v
                            .get("execpolicy_amendment")
                            .and_then(Value::as_array)
                            .into_iter()
                            .flatten()
                            .filter_map(Value::as_str)
                            .collect();
                        let shown = shell_unwrapped(&prefix);
                        (key.clone(), format!("Always allow `{shown}`"), "allow_always")
                    }
                    "applyNetworkPolicyAmendment" => {
                        let a = v.get("network_policy_amendment").unwrap_or(&Value::Null);
                        let host = a.get("host").and_then(Value::as_str).unwrap_or("this host");
                        match a.get("action").and_then(Value::as_str) {
                            Some("deny") => {
                                (format!("{key}:deny:{host}"), format!("Always block {host}"), "reject_always")
                            }
                            _ => (format!("{key}:allow:{host}"), format!("Always allow {host}"), "allow_always"),
                        }
                    }
                    other => (other.to_owned(), other.to_owned(), "allow_once"),
                }
            }
            _ => continue,
        };
        if out.iter().any(|c| c.option["optionId"] == json!(id)) {
            continue;
        }
        out.push(Choice {
            option: json!({ "optionId": id, "name": name, "kind": kind }),
            answer: json!({ "decision": decision }),
        });
    }
    out
}

/// One page of `thread/backgroundTerminals/list`: the running terminals as
/// `(processId, description)`.
pub(super) fn background_terminals(page: &Value) -> Vec<(String, String)> {
    let data = page.get("data").and_then(Value::as_array).map(Vec::as_slice).unwrap_or_default();
    data.iter()
        .filter_map(|t| {
            let process = t.get("processId").and_then(Value::as_str).filter(|p| !p.is_empty())?;
            let command = t.get("command").and_then(Value::as_str).unwrap_or_default();
            let description = crate::shell_script(command).unwrap_or_else(|| command.to_owned());
            Some((process.to_owned(), description))
        })
        .collect()
}

/// A command prefix as typed: the script of a `<shell> -lc <script>` wrapper, else the words.
fn shell_unwrapped(argv: &[&str]) -> String {
    match argv {
        [_, flag, script] if flag.starts_with('-') && flag.ends_with('c') => (*script).to_owned(),
        _ => argv.join(" "),
    }
}

/// The codex answer for an ACP `session/request_permission` result; a cancelled or
/// unknown outcome declines.
pub(super) fn answer_of(choices: &[Choice], outcome: &Value, decline: Value) -> Value {
    let chosen = outcome.pointer("/outcome/optionId").and_then(Value::as_str);
    let selected = outcome.pointer("/outcome/outcome").and_then(Value::as_str) == Some("selected");
    choices.iter().find(|c| selected && c.option["optionId"].as_str() == chosen).map_or(decline, |c| c.answer.clone())
}

/// The command a command approval is about: the request's own, else its item's.
pub(super) fn approval_command<'a>(params: &'a Value, item: Option<&'a Value>) -> Option<&'a str> {
    // Approval payloads can describe a different command from the item's earlier summary.
    let item = item.filter(|i| i.get("id") == params.get("itemId"));
    params
        .get("command")
        .and_then(Value::as_str)
        .filter(|c| !c.is_empty())
        .or_else(|| item.and_then(|i| i.get("command")).and_then(Value::as_str).filter(|c| !c.is_empty()))
}

/// The ACP title of a command approval.
pub(super) fn command_approval_title(params: &Value, item: Option<&Value>) -> String {
    if let Some(host) = params.pointer("/networkApprovalContext/host").and_then(Value::as_str) {
        return format!("Allow network access to {host}");
    }
    match approval_command(params, item) {
        Some(command) => format!("Run {}", crate::shell_script(command).unwrap_or_else(|| command.to_owned())),
        None => "Run a command".to_owned(),
    }
}

/// The ACP title of a file-change approval, from the item it is about.
pub(super) fn file_approval_title(item: Option<&Value>, cwd: Option<&str>) -> String {
    let changes = item.and_then(|i| i.get("changes")).and_then(Value::as_array).map(Vec::as_slice).unwrap_or_default();
    if changes.is_empty() {
        return "Edit files".to_owned();
    }
    file_change_title(changes, cwd).0
}

/// A thread's history (`Thread.turns`) as the `session/update`s an ACP agent replays on `session/load`.
pub(super) fn history(thread: &Value, cwd: Option<&str>) -> Vec<Value> {
    let mut out = Vec::new();
    for turn in thread.get("turns").and_then(Value::as_array).into_iter().flatten() {
        for item in turn.get("items").and_then(Value::as_array).into_iter().flatten() {
            match item.get("type").and_then(Value::as_str) {
                Some("userMessage") => {
                    for c in item.get("content").and_then(Value::as_array).into_iter().flatten() {
                        match c.get("type").and_then(Value::as_str) {
                            Some("text") => out.push(chunk(
                                "user_message_chunk",
                                c.get("text").and_then(Value::as_str).unwrap_or_default(),
                            )),
                            Some("image") => {
                                let url = c.get("url").and_then(Value::as_str).unwrap_or_default();
                                let content = crate::images::from_uri(url).map_or_else(
                                    || json!({ "type": "resource_link", "uri": url, "name": "image" }),
                                    |image| crate::images::content(&image),
                                );
                                out.push(json!({ "sessionUpdate": "user_message_chunk", "content": content }));
                            }
                            Some("localImage") => {
                                let path = c.get("path").and_then(Value::as_str).unwrap_or_default();
                                out.push(match crate::images::from_file(std::path::Path::new(path)) {
                                    Some(image) => json!({ "sessionUpdate": "user_message_chunk",
                                        "content": crate::images::content(&image) }),
                                    None => chunk("user_message_chunk", path),
                                });
                            }
                            Some("mention" | "skill") => {
                                let path = c.get("path").and_then(Value::as_str).unwrap_or_default();
                                out.push(chunk("user_message_chunk", path));
                            }
                            _ => {}
                        }
                    }
                }
                Some("agentMessage" | "plan") => {
                    let text = item.get("text").and_then(Value::as_str).unwrap_or_default();
                    if !text.is_empty() {
                        out.push(chunk("agent_message_chunk", text));
                    }
                    out.extend(question_update(item));
                }
                Some("reasoning") => {
                    let text = reasoning_text(item);
                    if !text.is_empty() {
                        out.push(chunk("agent_thought_chunk", &text));
                    }
                }
                // When it ran isn't kept: announced as already over, it shows no duration.
                Some("contextCompaction") => out.extend(tool_call(item, true, cwd, None).map(|mut call| {
                    call["sessionUpdate"] = json!("tool_call");
                    call
                })),
                _ => {
                    if let Some(call) = tool_call(item, false, cwd, None) {
                        out.push(call);
                        out.extend(tool_call(item, true, cwd, None));
                    }
                }
            }
        }
    }
    out
}

/// Structured async questions accompany a completed message, even when its text streamed already.
pub(super) fn question_update(item: &Value) -> Option<Value> {
    let id = item.get("id")?.as_str().filter(|id| !id.is_empty())?;
    let questions: Vec<Value> = item
        .get("questions")?
        .as_array()?
        .iter()
        .enumerate()
        .filter_map(|(index, q)| {
            let title = q.get("title")?.as_str().filter(|title| !title.trim().is_empty())?;
            let options: Vec<Value> = q
                .get("options")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .filter(|label| !label.trim().is_empty())
                .map(|label| json!({ "label": label, "description": "" }))
                .collect();
            Some(json!({ "answerKey": json!(["request_user_input_async", id, index]).to_string(),
            "question": title, "header": "", "multiSelect": false, "options": options }))
        })
        .collect();
    if questions.is_empty() {
        return None;
    }
    Some(json!({ "sessionUpdate": "user_question", "id": id,
        "title": questions[0]["question"], "questions": questions }))
}

/// A reasoning item's summary (or, without one, its raw text).
pub(super) fn reasoning_text(item: &Value) -> String {
    let parts = |k: &str| -> Vec<String> {
        item.get(k)
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .map(str::to_owned)
            .collect()
    };
    let summary = parts("summary");
    if summary.is_empty() { parts("content").join("\n\n") } else { summary.join("\n\n") }
}

/// The last characters of `text`, at most [`MAX_OUTPUT`] bytes.
pub(super) fn tail(text: &str) -> String {
    if text.len() <= MAX_OUTPUT {
        return text.to_owned();
    }
    let mut cut = text.len() - MAX_OUTPUT;
    while !text.is_char_boundary(cut) {
        cut += 1;
    }
    format!("…{}", &text[cut..])
}

fn str_of(v: &Value, key: &str) -> Option<String> {
    v.get(key).and_then(Value::as_str).map(str::to_owned)
}

/// Session-scoped MCP configuration, carried in thread/start, resume and fork.
pub(super) fn mcp_config(params: &Value) -> Option<Value> {
    let home = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")).map(std::path::PathBuf::from);
    let cwd = params.get("cwd").and_then(Value::as_str).map_or_else(|| std::path::Path::new("."), std::path::Path::new);
    let external = crate::mcp::codex_external_server_names(home.as_deref(), cwd);
    mcp_config_with_external(params, &external)
}

pub(super) fn mcp_config_with_external(
    params: &Value,
    external_names: &std::collections::BTreeSet<String>,
) -> Option<Value> {
    let mut servers = serde_json::Map::new();
    for server in params.get("mcpServers").and_then(Value::as_array).into_iter().flatten() {
        if server.get("type").and_then(Value::as_str) == Some("http") {
            // Streamable HTTP: the built-in server for an agent on another machine.
            let (Some(name), Some(url)) =
                (server.get("name").and_then(Value::as_str), server.get("url").and_then(Value::as_str))
            else {
                continue;
            };
            let headers: serde_json::Map<String, Value> = server
                .get("headers")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(|v| Some((v.get("name")?.as_str()?.to_owned(), v.get("value")?.clone())))
                .collect();
            servers.insert(name.into(), json!({ "url": url, "http_headers": headers }));
            continue;
        }
        if server.get("type").and_then(Value::as_str).is_some_and(|t| t != "stdio") {
            continue;
        }
        let (Some(name), Some(command)) =
            (server.get("name").and_then(Value::as_str), server.get("command").and_then(Value::as_str))
        else {
            continue;
        };
        let env: serde_json::Map<String, Value> = server
            .get("env")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|v| Some((v.get("name")?.as_str()?.to_owned(), v.get("value")?.clone())))
            .collect();
        servers.insert(
            name.into(),
            json!({"command":command,
            "args":server.get("args").cloned().unwrap_or_else(||json!([])),"env":env}),
        );
    }
    for name in params
        .pointer("/_meta/openidea/mcpServersOff")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
    {
        if !servers.contains_key(name) && external_names.contains(name) {
            servers.insert(name.to_owned(), json!({ "enabled": false }));
        }
    }
    (!servers.is_empty()).then(|| json!({"mcp_servers":servers}))
}
