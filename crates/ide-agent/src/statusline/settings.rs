use crate::{AgentTask, native::claude::cli};
use serde_json::Value;
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};

pub const MIN_REFRESH_INTERVAL_SECS: u32 = 5;

#[derive(Debug, PartialEq, Eq)]
pub struct StatusLineConfig {
    pub command: String,
    pub refresh_interval_secs: Option<u32>,
}

impl crate::AgentManager {
    pub fn statusline_settings(&self, task: &AgentTask, open_root: &Path, trusted: bool) -> Option<StatusLineConfig> {
        let env = self.shared.spec(&task.provider).map(|spec| spec.env).unwrap_or_default();
        load(task, open_root, &env, trusted)
    }
}

pub fn load(task: &AgentTask, open_root: &Path, env: &[(String, String)], trusted: bool) -> Option<StatusLineConfig> {
    let user = cli::config_dir(env);
    let project = trusted.then(|| project_dir(&task.cwd, super::project_root(task, open_root)));
    resolve(user.as_deref(), project.as_deref())
}

pub fn project_dir(cwd: &Path, project_root: &Path) -> PathBuf {
    let local = cwd.join(".claude");
    match local.try_exists() {
        Ok(false) => project_root.join(".claude"),
        _ => local,
    }
}

fn read_layer(path: &Path) -> Option<Value> {
    match fs::read(path) {
        Err(e) if e.kind() == ErrorKind::NotFound => return None,
        Ok(bytes) => {
            if let Ok(mut settings) = serde_json::from_slice::<Value>(&bytes) {
                return settings.get_mut("statusLine").map(Value::take);
            }
        }
        Err(_) => {}
    }
    tracing::warn!(path = %path.display(), "Could not parse Claude Code settings");
    None
}

pub fn resolve(user_dir: Option<&Path>, project_dir: Option<&Path>) -> Option<StatusLineConfig> {
    // A present but invalid statusLine must not re-enable a lower layer's command.
    let line = project_dir
        .and_then(|dir| read_layer(&dir.join("settings.local.json")).or_else(|| read_layer(&dir.join("settings.json"))))
        .or_else(|| read_layer(&user_dir?.join("settings.json")))?;
    if line["type"] != "command" {
        return None;
    }
    let command = line["command"].as_str().filter(|s| !s.trim().is_empty())?.to_owned();
    let refresh_interval_secs = line["refreshInterval"]
        .as_u64()
        .and_then(|n| u32::try_from(n).ok())
        .filter(|&n| n > 0)
        .map(|n| n.max(MIN_REFRESH_INTERVAL_SECS));
    Some(StatusLineConfig { command, refresh_interval_secs })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use tempfile::tempdir;

    fn command(name: &str) -> Value {
        json!({"type": "command", "command": name})
    }

    fn write(path: &Path, status_line: Value) {
        fs::write(path, json!({"statusLine": status_line}).to_string()).unwrap();
    }

    fn config(name: &str, refresh_interval_secs: Option<u32>) -> Option<StatusLineConfig> {
        Some(StatusLineConfig { command: name.into(), refresh_interval_secs })
    }

    #[test]
    fn only_trusted_tasks_use_project_settings_over_claude_config_dir() {
        let user = tempdir().unwrap();
        let root = tempdir().unwrap();
        let cwd = tempdir().unwrap();
        let env = [("CLAUDE_CONFIG_DIR".into(), user.path().to_string_lossy().into_owned())];
        write(&user.path().join("settings.json"), command("user"));
        fs::create_dir(root.path().join(".claude")).unwrap();
        write(&root.path().join(".claude/settings.local.json"), command("local"));
        let mut task = crate::statusline::test_task("claude");
        task.cwd = cwd.path().into();
        task.project_root = Some(root.path().into());
        assert_eq!(load(&task, cwd.path(), &env, false), config("user", None));
        assert_eq!(load(&task, cwd.path(), &env, true), config("local", None));
        task.project_root = None;
        assert_eq!(load(&task, root.path(), &env, true), config("local", None));
    }

    #[test]
    fn local_replaces_project_and_project_replaces_user() {
        let user = tempdir().unwrap();
        let project = tempdir().unwrap();
        let load = || resolve(Some(user.path()), Some(project.path()));
        let mut lower = command("user");
        lower["refreshInterval"] = json!(30);
        write(&user.path().join("settings.json"), lower);
        write(&project.path().join("settings.json"), command("project"));
        assert_eq!(load(), config("project", None));
        write(&project.path().join("settings.local.json"), command("local"));
        assert_eq!(load(), config("local", None));
    }

    #[test]
    fn missing_files_and_layers_without_status_line_are_skipped() {
        let user = tempdir().unwrap();
        let project = tempdir().unwrap();
        let load = || resolve(Some(user.path()), Some(project.path()));
        assert_eq!(load(), None);
        write(&user.path().join("settings.json"), command("user"));
        assert_eq!(load(), config("user", None));
        fs::write(project.path().join("settings.json"), "{}").unwrap();
        assert_eq!(load(), config("user", None));
    }

    #[test]
    fn malformed_json_falls_back_to_user() {
        let user = tempdir().unwrap();
        let project = tempdir().unwrap();
        write(&user.path().join("settings.json"), command("user"));
        fs::write(project.path().join("settings.json"), r#"{"statusLine":"#).unwrap();
        assert_eq!(resolve(Some(user.path()), Some(project.path())), config("user", None));
    }

    #[test]
    fn invalid_status_line_blocks_lower_layers() {
        let user = tempdir().unwrap();
        let project = tempdir().unwrap();
        write(&user.path().join("settings.json"), command("user"));
        write(&project.path().join("settings.json"), command("project"));
        for invalid in [
            json!("text"),
            Value::Null,
            json!({"type": "other", "command": "local"}),
            json!({"command": "local"}),
            json!({"type": "command"}),
            json!({"type": "command", "command": 42}),
            command(""),
            command("   "),
        ] {
            write(&project.path().join("settings.local.json"), invalid.clone());
            assert_eq!(resolve(Some(user.path()), Some(project.path())), None, "{invalid}");
        }
    }

    #[test]
    fn worktree_directory_excludes_both_root_files() {
        let root = tempdir().unwrap();
        let cwd = tempdir().unwrap();
        let root_dir = root.path().join(".claude");
        let worktree = cwd.path().join(".claude");
        fs::create_dir(&root_dir).unwrap();
        fs::create_dir(&worktree).unwrap();
        write(&root_dir.join("settings.json"), command("root"));
        write(&root_dir.join("settings.local.json"), command("root-local"));
        let dir = project_dir(cwd.path(), root.path());
        assert_eq!(dir, worktree);
        assert_eq!(resolve(None, Some(&dir)), None);
        write(&worktree.join("settings.json"), command("worktree"));
        assert_eq!(resolve(None, Some(&dir)), config("worktree", None));
        write(&worktree.join("settings.local.json"), command("worktree-local"));
        assert_eq!(resolve(None, Some(&dir)), config("worktree-local", None));
    }

    #[test]
    fn missing_worktree_directory_uses_both_root_files() {
        let root = tempdir().unwrap();
        let cwd = tempdir().unwrap();
        let root_dir = root.path().join(".claude");
        fs::create_dir(&root_dir).unwrap();
        write(&root_dir.join("settings.json"), command("root"));
        let dir = project_dir(cwd.path(), root.path());
        assert_eq!(dir, root_dir);
        assert_eq!(resolve(None, Some(&dir)), config("root", None));
        write(&root_dir.join("settings.local.json"), command("local"));
        assert_eq!(resolve(None, Some(&dir)), config("local", None));
    }

    #[test]
    fn missing_or_invalid_refresh_interval_disables_only_the_timer() {
        let user = tempdir().unwrap();
        let path = user.path().join("settings.json");
        let mut line = command("user");
        write(&path, line.clone());
        assert_eq!(resolve(Some(user.path()), None), config("user", None));
        for interval in [json!("30"), json!(-1), json!(0), json!(1.5)] {
            line["refreshInterval"] = interval;
            write(&path, line.clone());
            assert_eq!(resolve(Some(user.path()), None), config("user", None), "{line}");
        }
    }

    #[test]
    fn refresh_interval_has_a_five_second_minimum() {
        let user = tempdir().unwrap();
        for (seconds, expected) in [(1, 5), (2, 5), (3, 5), (4, 5), (5, 5), (30, 30)] {
            let mut line = command("user");
            line["refreshInterval"] = json!(seconds);
            write(&user.path().join("settings.json"), line);
            assert_eq!(resolve(Some(user.path()), None), config("user", Some(expected)), "{seconds}");
        }
    }
}
