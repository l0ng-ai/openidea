//! One source of truth for whether AI features run in a project.
//!
//! The user's global setting (`ai.enabled`, default on) can turn AI off everywhere;
//! a `.noai` marker file in the project root turns it off for that project alone.
//! Project settings cannot turn AI back on: `ai` is a user-only settings key.

use std::path::Path;

/// Marker file in a project root that disables AI features for that project.
pub const NOAI_FILE: &str = ".noai";

/// Whether the project at `root` carries a `.noai` marker file.
pub fn project_noai(root: &Path) -> bool {
    root.join(NOAI_FILE).is_file()
}

/// Effective policy: global setting on and no `.noai` marker in the project root.
pub fn ai_enabled(global_enabled: bool, root: &Path) -> bool {
    global_enabled && !project_noai(root)
}

/// Why AI features are off, or `None` when they are on.
pub fn disabled_reason(global_enabled: bool, root: Option<&Path>) -> Option<String> {
    if !global_enabled {
        return Some(
            "AI features are turned off in Settings › Appearance & Behavior › System Settings › AI".to_owned(),
        );
    }
    match root {
        Some(root) if project_noai(root) => {
            Some(format!("AI features are disabled for this project by its {NOAI_FILE} file"))
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn project(name: &str, noai: bool) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "openidea-ai-policy-{name}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        if noai {
            fs::write(dir.join(NOAI_FILE), "").unwrap();
        }
        dir
    }

    #[test]
    fn global_setting_defaults_to_on_and_project_settings_cannot_override_it() {
        assert!(crate::settings::Settings::default().ai.enabled);
        let root = project("on", false);
        assert!(ai_enabled(true, &root));
        assert!(disabled_reason(true, Some(&root)).is_none());
        assert!(!ai_enabled(false, &root));
        assert!(disabled_reason(false, Some(&root)).unwrap().contains("Settings"));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn noai_marker_disables_only_its_own_project() {
        let blocked = project("blocked", true);
        let other = project("other", false);
        assert!(!ai_enabled(true, &blocked));
        assert!(disabled_reason(true, Some(&blocked)).unwrap().contains(".noai"));
        assert!(ai_enabled(true, &other));
        let _ = fs::remove_dir_all(&blocked);
        let _ = fs::remove_dir_all(&other);
    }

    #[test]
    fn removing_the_marker_restores_the_project() {
        let root = project("removed", true);
        assert!(project_noai(&root));
        fs::remove_file(root.join(NOAI_FILE)).unwrap();
        assert!(!project_noai(&root));
        assert!(ai_enabled(true, &root));
        let _ = fs::remove_dir_all(&root);
    }
}
