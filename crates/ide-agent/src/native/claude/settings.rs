//! A session's settings as ACP config options: model, permission mode, effort and ultracode, from
//! what Claude Code reports in its `initialize` and `get_settings` responses.

use crate::AgentSubagentType;
use serde_json::{Value, json};

#[derive(Clone, Debug, Default)]
pub(super) struct Model {
    pub value: String,
    pub name: String,
    pub description: Option<String>,
    pub resolved: Option<String>,
    pub efforts: Vec<String>,
    pub auto_mode: bool,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub(super) struct Ultracode {
    /// Claude Code offers ultracode for this session (dynamic workflows are on, the model
    /// supports it); the option is listed only then.
    pub available: bool,
    /// Whether it is in effect.
    pub on: bool,
}

#[derive(Clone, Debug, Default)]
pub(super) struct Settings {
    pub models: Vec<Model>,
    /// The model option's value.
    pub model: String,
    /// `default`, or an effort level.
    pub effort: String,
    pub mode: String,
    /// `None` on a Claude Code that doesn't report ultracode.
    pub ultracode: Option<Ultracode>,
    /// ACP `availableCommands`.
    pub commands: Vec<Value>,
    pub subagent_types: Vec<AgentSubagentType>,
    /// Started without `--allow-dangerously-skip-permissions` (as root), so no bypass mode.
    pub no_bypass: bool,
}

pub(super) const MODEL: &str = "model";
pub(super) const MODE: &str = "mode";
pub(super) const EFFORT: &str = "effort";
pub(super) const ULTRACODE: &str = "ultracode";

const MODES: [(&str, &str, &str); 5] = [
    ("default", "Default", "Ask before edits and commands"),
    ("acceptEdits", "Accept edits", "Edit files without asking"),
    ("plan", "Plan", "Plan before making changes"),
    ("auto", "Auto", "Claude decides what needs asking"),
    ("bypassPermissions", "Bypass permissions", "Never ask"),
];

impl Settings {
    /// From the `initialize` response and `get_settings`' `applied` and `effective`.
    pub fn from_cli(init: &Value, settings: &Value) -> Self {
        let models: Vec<Model> = init
            .get("models")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|m| {
                let s = |k: &str| m.get(k).and_then(Value::as_str).map(str::to_owned);
                let value = s("value")?;
                let resolved = s("resolvedModel");
                // The default entry follows the account's default model, so "Default
                // (recommended)" hides what actually runs: name the model it resolves to.
                let name = match (value.as_str(), resolved.as_deref()) {
                    ("default", Some(r)) if !r.is_empty() => format!("Default ({r})"),
                    _ => s("displayName").unwrap_or_else(|| value.clone()),
                };
                Some(Model {
                    name,
                    description: s("description"),
                    resolved,
                    efforts: if m.get("supportsEffort").and_then(Value::as_bool) == Some(true) {
                        m.get("supportedEffortLevels")
                            .and_then(Value::as_array)
                            .into_iter()
                            .flatten()
                            .filter_map(|l| l.as_str().map(str::to_owned))
                            .collect()
                    } else {
                        Vec::new()
                    },
                    auto_mode: m.get("supportsAutoMode").and_then(Value::as_bool) == Some(true),
                    value,
                })
            })
            .collect();
        let applied = settings.pointer("/applied/model").and_then(Value::as_str);
        let configured = settings.pointer("/effective/model").and_then(Value::as_str);
        let mut out = Self {
            models,
            model: String::new(),
            effort: settings.pointer("/applied/effort").and_then(Value::as_str).unwrap_or("default").to_owned(),
            mode: init.get("current_permission_mode").and_then(Value::as_str).unwrap_or("default").to_owned(),
            ultracode: settings.pointer("/applied/ultracode").and_then(Value::as_bool).map(|on| Ultracode {
                available: settings
                    .pointer("/applied/ultracodeAvailable")
                    .and_then(Value::as_bool)
                    // Before the CLI reported availability, any session could turn it on.
                    .unwrap_or(true),
                on,
            }),
            commands: commands(init.get("commands"), &[]),
            subagent_types: subagent_types(init.get("agents")),
            no_bypass: false,
        };
        out.model = out.model_value(configured, applied);
        out
    }

    /// The model option's value for the configured alias and the model it runs.
    fn model_value(&mut self, configured: Option<&str>, applied: Option<&str>) -> String {
        let runs = |m: &Model| applied.is_none_or(|a| m.value == a || m.resolved.as_deref() == Some(a));
        // The configured alias, unless the session runs another model (`--model`).
        if let Some(c) = configured.filter(|c| self.models.iter().any(|m| m.value == *c && runs(m))) {
            return c.to_owned();
        }
        let Some(applied) = applied else { return self.models.first().map(|m| m.value.clone()).unwrap_or_default() };
        if configured.is_none() && self.models.iter().find(|m| m.value == "default").is_some_and(runs) {
            return "default".into();
        }
        if let Some(m) = self.models.iter().find(|m| runs(m)) {
            return m.value.clone();
        }
        self.list(applied);
        applied.to_owned()
    }

    /// Offers `model` even though Claude Code doesn't list it.
    fn list(&mut self, model: &str) {
        self.models.push(Model { value: model.to_owned(), name: model.to_owned(), ..Model::default() });
    }

    fn current_model(&self) -> Option<&Model> {
        self.models.iter().find(|m| m.value == self.model)
    }

    /// After a model change: an effort it doesn't offer goes back to the default.
    pub fn set_model(&mut self, value: &str) {
        if !self.models.iter().any(|m| m.value == value) {
            self.list(value);
        }
        self.model = value.to_owned();
        let efforts = self.current_model().map(|m| m.efforts.clone()).unwrap_or_default();
        if self.effort != "default" && !efforts.contains(&self.effort) {
            self.effort = "default".into();
        }
    }

    pub fn modes(&self) -> Vec<&'static str> {
        let auto = self.current_model().is_some_and(|m| m.auto_mode);
        MODES
            .iter()
            .map(|m| m.0)
            .filter(|m| *m != "auto" || auto)
            .filter(|m| *m != "bypassPermissions" || !self.no_bypass)
            .collect()
    }

    pub fn options(&self) -> Value {
        let mut out = vec![json!({
            "id": MODE, "name": "Mode", "category": "mode", "type": "select", "currentValue": self.mode,
            "options": MODES.iter().filter(|m| self.modes().contains(&m.0))
                .map(|(v, n, d)| json!({ "value": v, "name": n, "description": d })).collect::<Vec<_>>(),
        })];
        if !self.models.is_empty() {
            out.push(json!({
                "id": MODEL, "name": "Model", "category": "model", "type": "select", "currentValue": self.model,
                "options": self.models.iter().map(|m| {
                    let mut o = json!({ "value": m.value, "name": m.name });
                    if let Some(d) = &m.description { o["description"] = json!(d); }
                    o
                }).collect::<Vec<_>>(),
            }));
        }
        if let Some(effort) = self.current_model().and_then(|m| effort_option(m, &self.effort)) {
            out.push(effort);
        }
        out.extend(self.ultracode_option());
        Value::Array(out)
    }

    /// The ultracode switch, when Claude Code offers it for this session.
    fn ultracode_option(&self) -> Option<Value> {
        self.ultracode.as_ref().filter(|u| u.available).map(|u| {
            json!({
                "id": ULTRACODE, "name": "Ultracode", "category": "model_config", "type": "boolean",
                "description": "Run a dynamic workflow on every task, at any effort level",
                "currentValue": u.on,
            })
        })
    }

    /// Each model's settings by model value: its effort option (absent: it has no effort
    /// levels), then the ultracode switch when offered. What a new task offers once that
    /// model is picked, before any session has run it.
    pub fn settings_by_model(&self) -> Vec<(String, Vec<Value>)> {
        let ultracode = self.ultracode_option();
        self.models
            .iter()
            .map(|m| {
                let mut options = effort_option(m, &self.effort).into_iter().collect::<Vec<_>>();
                options.extend(ultracode.clone());
                (m.value.clone(), options)
            })
            .collect()
    }

    pub fn valid(&self, option: &str, value: &str) -> bool {
        if option == ULTRACODE {
            return self.ultracode.as_ref().is_some_and(|u| u.available && matches!(value, "true" | "false"));
        }
        self.options()
            .as_array()
            .into_iter()
            .flatten()
            .find(|o| o["id"] == option)
            .and_then(|o| o["options"].as_array())
            .is_some_and(|vs| vs.iter().any(|v| v["value"] == value))
    }
}

/// `model`'s effort option, with `effort` selected when the model offers it; `None` without efforts.
fn effort_option(model: &Model, effort: &str) -> Option<Value> {
    if model.efforts.is_empty() {
        return None;
    }
    let mut values = vec![json!({ "value": "default", "name": "Default" })];
    values.extend(model.efforts.iter().map(|e| json!({ "value": e, "name": capitalize(e) })));
    let current = if model.efforts.iter().any(|e| e == effort) { effort } else { "default" };
    Some(json!({
        "id": EFFORT, "name": "Effort", "category": "thought_level", "type": "select",
        "currentValue": current, "options": values,
    }))
}

/// Slash commands as ACP `availableCommands`, without those that need Claude Code's terminal.
pub(super) fn commands(list: Option<&Value>, terminal_only: &[String]) -> Vec<Value> {
    list.and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|c| {
            let name = c.get("name")?.as_str()?;
            if terminal_only.iter().any(|t| t == name) {
                return None;
            }
            let hint = c.get("argumentHint").and_then(Value::as_str).filter(|h| !h.is_empty());
            Some(json!({
                "name": name,
                "description": c.get("description").and_then(Value::as_str).unwrap_or_default(),
                "input": hint.map(|h| json!({ "hint": h })),
            }))
        })
        .collect()
}

/// The project's, the user's, the plugins' and the built-in subagents.
fn subagent_types(list: Option<&Value>) -> Vec<AgentSubagentType> {
    list.and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|a| {
            Some(AgentSubagentType {
                name: a.get("name")?.as_str()?.to_owned(),
                description: a.get("description").and_then(Value::as_str).unwrap_or_default().to_owned(),
            })
        })
        .collect()
}

fn capitalize(s: &str) -> String {
    let mut c = s.chars();
    c.next().map(|f| f.to_uppercase().chain(c).collect()).unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn init() -> Value {
        json!({
            "current_permission_mode": "default",
            "commands": [{"name": "review", "description": "Review", "argumentHint": "[pr]"}, {"name": "doctor", "description": "", "argumentHint": ""}],
            "models": [
                {"value": "default", "resolvedModel": "claude-sonnet-5-5", "displayName": "Default (recommended)",
                 "supportsEffort": true, "supportedEffortLevels": ["low", "high"], "supportsAutoMode": true},
                {"value": "opus", "resolvedModel": "claude-opus-5-5", "displayName": "Opus", "supportsEffort": true, "supportedEffortLevels": ["low", "max"]},
                {"value": "claude-haiku-4-5", "displayName": "Haiku 4.5"}
            ]
        })
    }

    #[test]
    fn current_model_from_settings() {
        let s = Settings::from_cli(&init(), &json!({"applied": {"model": "claude-sonnet-5-5", "effort": "high"}}));
        assert_eq!((s.model.as_str(), s.effort.as_str()), ("default", "high"));
        let s = Settings::from_cli(
            &init(),
            &json!({"effective": {"model": "opus"}, "applied": {"model": "claude-opus-5-5"}}),
        );
        assert_eq!(s.model, "opus");
        assert_eq!(s.modes(), ["default", "acceptEdits", "plan", "bypassPermissions"]);
        let flag = Settings::from_cli(
            &init(),
            &json!({"effective": {"model": "opus"}, "applied": {"model": "claude-sonnet-5-5"}}),
        );
        assert_eq!(flag.model, "default", "`--model` wins over the settings file");
        let s = Settings::from_cli(&init(), &json!({"applied": {"model": "claude-x-1"}}));
        assert_eq!(s.model, "claude-x-1");
    }

    #[test]
    fn the_default_entry_is_named_by_the_model_it_runs() {
        let s = Settings::from_cli(&init(), &json!({"applied": {"model": "claude-sonnet-5-5"}}));
        let names: Vec<_> = s.models.iter().map(|m| m.name.as_str()).collect();
        assert_eq!(names, ["Default (claude-sonnet-5-5)", "Opus", "Haiku 4.5"]);
        // Without a resolved model, the agent's own name stands.
        let s = Settings::from_cli(
            &json!({"models": [{"value": "default", "displayName": "Default (recommended)"}]}),
            &json!({}),
        );
        assert_eq!(s.models[0].name, "Default (recommended)");
    }

    #[test]
    fn options_follow_the_model() {
        let mut s = Settings::from_cli(&init(), &json!({"applied": {"model": "claude-sonnet-5-5", "effort": "high"}}));
        let o = s.options();
        assert_eq!(o[0]["options"].as_array().unwrap().len(), 5);
        assert_eq!(o[2]["currentValue"], "high");
        assert!(s.valid("effort", "low") && !s.valid("effort", "max"));
        s.set_model("opus");
        assert_eq!(s.effort, "default");
        s.set_model("claude-haiku-4-5");
        assert_eq!(s.options().as_array().unwrap().len(), 2, "no effort option without levels");
        let cmds = commands(init().get("commands"), &["doctor".into()]);
        assert_eq!(cmds, vec![json!({"name": "review", "description": "Review", "input": {"hint": "[pr]"}})]);
    }

    #[test]
    fn subagents_keep_their_name_and_description() {
        let agents = json!({ "agents": [
            { "name": "code-reviewer", "description": "Reviews a finished change", "model": "sonnet" },
            { "name": "Release Notes Writer", "description": "Writes the release notes" }
        ] });
        let subagent = |name: &str, description: &str| AgentSubagentType {
            name: name.to_owned(),
            description: description.to_owned(),
        };
        assert_eq!(
            Settings::from_cli(&agents, &json!({})).subagent_types,
            [
                subagent("code-reviewer", "Reviews a finished change"),
                subagent("Release Notes Writer", "Writes the release notes")
            ]
        );
        assert_eq!(Settings::from_cli(&init(), &json!({})).subagent_types, []);
    }

    #[test]
    fn every_model_offers_its_own_efforts() {
        let s = Settings::from_cli(&init(), &json!({"applied": {"model": "claude-sonnet-5-5", "effort": "high"}}));
        let settings = s.settings_by_model();
        let values = |model: &str| {
            let (_, options) = settings.iter().find(|(m, _)| m == model).unwrap();
            let effort = options.iter().find(|o| o["id"] == EFFORT).unwrap();
            let values: Vec<_> = effort["options"].as_array().unwrap().iter().map(|v| v["value"].clone()).collect();
            (values, effort["currentValue"].clone())
        };
        assert_eq!(values("default"), (vec![json!("default"), json!("low"), json!("high")], json!("high")));
        // The configured effort only where the model offers it.
        assert_eq!(values("opus"), (vec![json!("default"), json!("low"), json!("max")], json!("default")));
        assert!(
            settings.iter().find(|(m, _)| m == "claude-haiku-4-5").unwrap().1.is_empty(),
            "no effort option without levels"
        );
    }

    #[test]
    fn ultracode_is_a_switch_only_while_claude_code_offers_it() {
        let applied = |on: bool, available: bool| json!({ "applied": { "model": "claude-sonnet-5-5", "ultracode": on, "ultracodeAvailable": available } });
        let ids = |s: &Settings| s.options().as_array().unwrap().iter().map(|o| o["id"].clone()).collect::<Vec<_>>();
        let s = Settings::from_cli(&init(), &applied(false, true));
        assert_eq!(ids(&s), [json!("mode"), json!("model"), json!("effort"), json!("ultracode")]);
        let options = s.options();
        let switch = &options.as_array().unwrap()[3];
        assert_eq!(
            (switch["type"].as_str(), switch["category"].as_str(), switch["currentValue"].as_bool()),
            (Some("boolean"), Some("model_config"), Some(false))
        );
        assert!(s.valid("ultracode", "true") && s.valid("ultracode", "false") && !s.valid("ultracode", "on"));
        // Each model a new task can pick offers the switch too.
        let offered = |s: &Settings, model: &str| {
            s.settings_by_model().iter().find(|(m, _)| m == model).unwrap().1.iter().any(|o| o["id"] == ULTRACODE)
        };
        assert!(offered(&s, "opus") && offered(&s, "claude-haiku-4-5"));

        let s = Settings::from_cli(&init(), &applied(true, true));
        assert_eq!(s.options().as_array().unwrap()[3]["currentValue"], true);

        // Not available for this session: no switch, and the choice is refused.
        let s = Settings::from_cli(&init(), &applied(false, false));
        assert_eq!(ids(&s), [json!("mode"), json!("model"), json!("effort")]);
        assert!(!s.valid("ultracode", "true") && !offered(&s, "opus"));

        // A Claude Code that predates the availability field can turn it on.
        let s =
            Settings::from_cli(&init(), &json!({ "applied": { "model": "claude-sonnet-5-5", "ultracode": false } }));
        assert!(s.valid("ultracode", "true"));
        // A Claude Code that doesn't report ultracode at all.
        let s = Settings::from_cli(&init(), &json!({ "applied": { "model": "claude-sonnet-5-5" } }));
        assert_eq!(ids(&s), [json!("mode"), json!("model"), json!("effort")]);
        assert!(!s.valid("ultracode", "true"));
    }
}
