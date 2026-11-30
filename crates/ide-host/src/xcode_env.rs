//! The project's Xcode (`languages.swift.xcode`): every child started in the project gets it as
//! `DEVELOPER_DIR` through [`ide_core::project_env`] — sourcekit-lsp, `xcodebuild` and `xcrun` of
//! runs, tests, coverage and debugging, and terminals.

use crate::project::Project;
use ide_core::settings::SwiftSettings;
use std::path::PathBuf;

/// The `DEVELOPER_DIR` a project's children get. Only a trusted project's: the setting lives in the
/// repository (`.openidea/settings.toml`), and the `/usr/bin` shims (`git`, `xcrun`, `clang`, …)
/// run `$DEVELOPER_DIR/usr/bin/<tool>`, so an untrusted one could point them at its own binaries.
fn developer_dir(trusted: bool, swift: &SwiftSettings) -> Option<PathBuf> {
    trusted.then(|| swift.developer_dir()).flatten()
}

/// Applies the project's Xcode to its environment, or clears it for an untrusted project; returns
/// whether it changed.
pub fn apply(project: &Project) -> bool {
    let trusted = project.is_trusted() && !project.light;
    let dir = developer_dir(trusted, &project.settings.effective().languages.swift).map(Into::into);
    let root = ide_core::project_env::set_developer_dir(&project.root, dir.clone());
    let worktrees = ide_core::project_env::set_developer_dir(project.agents.worktrees_dir(), dir);
    root || worktrees
}

/// [`apply`], then restarts a running sourcekit-lsp when the Xcode changed.
pub async fn apply_and_restart(project: &Project) {
    if !apply(project) {
        return;
    }
    for server in project.lsp.servers().into_iter().filter(|s| s.name == "sourcekit-lsp") {
        if let Err(e) = project.lsp.restart(server.id).await {
            tracing::warn!("restarting sourcekit-lsp for the new Xcode: {e}");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_trusted_project_gets_its_xcode() {
        let swift = SwiftSettings { xcode: "./x.app".into() };
        assert_eq!(developer_dir(false, &swift), None, "untrusted: the repository's own binaries must not run");
        assert_eq!(developer_dir(true, &swift), Some("./x.app/Contents/Developer".into()));
        assert_eq!(developer_dir(true, &SwiftSettings::default()), None);
    }
}
