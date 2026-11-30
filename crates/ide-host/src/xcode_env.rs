//! The project's Xcode (`languages.swift.xcode`): every child started in the project gets it as
//! `DEVELOPER_DIR` through [`ide_core::project_env`] — sourcekit-lsp, `xcodebuild` and `xcrun` of
//! runs, tests, coverage and debugging, and terminals.

use crate::project::Project;

/// Applies the project's Xcode to its environment; returns whether it changed.
pub fn apply(project: &Project) -> bool {
    let dir = project.settings.effective().languages.swift.developer_dir().map(Into::into);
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
