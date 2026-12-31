//! One source of truth for whether AI features run in a project.
//!
//! A `.noai` marker file in the project root turns AI features off for that project
//! alone; other projects keep working.

use std::path::Path;

/// Marker file in a project root that disables AI features for that project.
pub const NOAI_FILE: &str = ".noai";

/// Whether the project at `root` carries a `.noai` marker file.
pub fn project_noai(root: &Path) -> bool {
    root.join(NOAI_FILE).is_file()
}

/// Why AI features are off for the project at `root`, or `None` when they are on.
pub fn disabled_reason(root: &Path) -> Option<String> {
    project_noai(root).then(|| format!("AI features are disabled for this project by its {NOAI_FILE} file"))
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
    fn noai_marker_disables_only_its_own_project() {
        let blocked = project("blocked", true);
        let other = project("other", false);
        assert!(project_noai(&blocked));
        assert!(disabled_reason(&blocked).unwrap().contains(".noai"));
        assert!(!project_noai(&other));
        assert!(disabled_reason(&other).is_none());
        let _ = fs::remove_dir_all(&blocked);
        let _ = fs::remove_dir_all(&other);
    }

    #[test]
    fn removing_the_marker_restores_the_project() {
        let root = project("removed", true);
        assert!(project_noai(&root));
        fs::remove_file(root.join(NOAI_FILE)).unwrap();
        assert!(!project_noai(&root));
        assert!(disabled_reason(&root).is_none());
        let _ = fs::remove_dir_all(&root);
    }
}
