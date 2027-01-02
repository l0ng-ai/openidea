use crate::AgentTask;
use serde_json::{Value, json};
use std::path::Path;

pub fn build(task: &AgentTask, open_root: &Path) -> Value {
    let mut input = json!({
        "cwd": task.cwd,
        "workspace": {
            "current_dir": task.cwd,
            "project_dir": ide_core::ipc_path::to_ipc(super::project_root(task, open_root)),
        }
    });

    let model = task.config.iter().find(|o| o.category.as_deref() == Some("model"));
    let selected = task.model.as_deref().or_else(|| model?.current.as_deref());
    if let Some(id) = selected.filter(|id| !id.trim().is_empty()) {
        // Claude's "default" follows the account and can have a label without a concrete model id.
        if id != "default" {
            input["model"]["id"] = json!(id);
        }
        if let Some(choice) = model.and_then(|o| o.values.iter().find(|v| v.value == id))
            && !choice.name.trim().is_empty()
        {
            input["model"]["display_name"] = json!(choice.name);
        }
    }

    if let Some(usage) = &task.usage {
        let percentage =
            (usage.size > 0).then(|| (100.0 * f64::from(usage.used) / f64::from(usage.size)).round().min(100.0) as u32);
        input["context_window"] = json!({
            "context_window_size": usage.size,
            "used_percentage": percentage,
        });
        if let Some(cost) = &usage.cost
            && cost.currency == "USD"
            && cost.amount.is_finite()
        {
            input["cost"] = json!({"total_cost_usd": cost.amount});
        }
    }

    if let Some(level) = effort(task) {
        input["effort"] = json!({"level": level});
    }
    input
}

fn effort(task: &AgentTask) -> Option<&str> {
    if !matches!(task.provider.as_str(), "claude" | "claude-acp") {
        return None;
    }
    let option = task.config.iter().find(|o| {
        o.boolean.is_none()
            && (o.category.as_deref() == Some("thought_level")
                || matches!(o.id.as_str(), "effort" | "reasoning_effort"))
    })?;
    let level = option.current.as_deref()?;
    if matches!(level.trim(), "" | "default" | "auto") {
        return None;
    }
    option.values.iter().any(|v| v.value == level).then_some(level)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{AgentCost, AgentUsage, config::parse_options, statusline::test_task};

    #[test]
    fn native_uses_only_known_session_fields() {
        let mut task = test_task("claude");
        task.project_root = Some("/original".into());
        task.model = Some("sonnet".into());
        task.config = parse_options(&json!([
            {"id": "model", "currentValue": "sonnet", "options": [{"value": "sonnet", "name": "Sonnet"}]},
            {"id": "effort", "currentValue": "high", "options": [{"value": "high"}]},
            {"id": "env", "currentValue": "ANTHROPIC_API_KEY=secret"}
        ]));
        task.usage = Some(AgentUsage {
            used: 2,
            size: 3,
            cost: Some(Box::new(AgentCost { amount: 0.75, currency: "USD".into() })),
        });
        let input = build(&task, Path::new("/open"));
        assert_eq!(
            input,
            json!({
                "cwd": "/worktree",
                "workspace": {"current_dir": "/worktree", "project_dir": "/original"},
                "model": {"id": "sonnet", "display_name": "Sonnet"},
                "effort": {"level": "high"},
                "context_window": {"context_window_size": 3, "used_percentage": 67},
                "cost": {"total_cost_usd": 0.75}
            })
        );
    }

    #[test]
    fn acp_omits_unknown_model_credits_and_unsupported_effort() {
        let mut task = test_task("claude-acp");
        task.usage = Some(AgentUsage {
            used: 42,
            size: 0,
            cost: Some(Box::new(AgentCost { amount: 10.0, currency: "credits".into() })),
        });
        assert_eq!(
            build(&task, Path::new("/open")),
            json!({
                "cwd": "/worktree",
                "workspace": {"current_dir": "/worktree", "project_dir": "/open"},
                "context_window": {"context_window_size": 0, "used_percentage": null}
            })
        );
    }

    #[test]
    fn both_providers_omit_private_data_and_unreported_usage() {
        for provider in ["claude", "claude-acp"] {
            let mut task = test_task(provider);
            task.error = Some("API_TOKEN=secret".into());
            task.config = parse_options(&json!([{"id":"env", "currentValue":"secret"}]));
            let input = build(&task, Path::new("/open"));
            for key in ["session_id", "transcript_path", "rate_limits", "version", "context_window", "env", "effort"] {
                assert!(input.get(key).is_none(), "{provider}: {key}");
            }
            assert!(!input.to_string().contains("secret"));
        }
    }

    #[test]
    fn model_id_and_label_are_independent() {
        let mut task = test_task("claude");
        task.config = parse_options(&json!([{
            "id": "model", "currentValue": "default", "options": [{"value": "default", "name": "Default (Sonnet)"}]
        }]));
        let root = Path::new("/open");
        assert_eq!(build(&task, root)["model"], json!({"display_name": "Default (Sonnet)"}));
        task.model = Some("custom".into());
        assert_eq!(build(&task, root)["model"], json!({"id": "custom"}));
    }

    #[test]
    fn acp_clamps_usage_and_only_reports_supported_effort() {
        let mut task = test_task("claude-acp");
        task.usage = Some(AgentUsage { used: 120, size: 100, cost: None });
        task.config = parse_options(&json!([{
            "id": "reasoning_effort", "category": "thought_level", "currentValue": "low",
            "options": [{"value": "default"}, {"value": "low"}]
        }]));
        let root = Path::new("/open");
        let input = build(&task, root);
        assert_eq!(input["context_window"]["used_percentage"], 100);
        assert!(input["context_window"].get("total_input_tokens").is_none());
        assert_eq!(input["effort"]["level"], "low");
        for level in ["default", "high"] {
            task.config[0].current = Some(level.into());
            assert!(build(&task, root).get("effort").is_none());
        }
    }
}
