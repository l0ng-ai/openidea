pub mod input;
pub mod run;
pub mod settings;

fn project_root<'a>(task: &'a crate::AgentTask, open_root: &'a std::path::Path) -> &'a std::path::Path {
    task.project_root.as_deref().unwrap_or(open_root)
}

#[cfg(test)]
fn test_task(provider: &str) -> crate::AgentTask {
    serde_json::from_value(serde_json::json!({
        "id": "ide-task", "title": "private title", "provider": provider,
        "status": "ready", "isolation": "worktree", "cwd": "/worktree",
        "createdMs": 0, "updatedMs": 0, "config": [], "commands": [], "queue": []
    }))
    .unwrap()
}
