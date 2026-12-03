//! Git context menu invocations and native revision comparisons for plugins.

use super::api::PluginApi;
use super::ui_points::{GIT_BRANCH_CONTEXT_MENU, GIT_BRANCHES_POPUP_MENU, MENUS};
use super::{PluginHost, WindowRequest};
use ide_core::{CancellationToken, IdeError, IdeResult, ipc_path::to_ipc};
use ide_plugin::{GitActionBranch, GitActionContext, HostError, Invocation, RevisionComparison};
use ide_vcs::{Repo, Repos};
use std::{collections::HashSet, path::Path, time::Duration};

fn repository<'a>(repos: &'a Repos, path: &str) -> Option<&'a Repo> {
    let path = Path::new(path);
    if !path.is_absolute() {
        return None;
    }
    repos.at_root(path).filter(|repo| !repo.is_stale()).map(AsRef::as_ref)
}

fn valid_branch(branch: &GitActionBranch) -> bool {
    let namespace = if branch.remote { "refs/remotes/" } else { "refs/heads/" };
    !branch.name.is_empty()
        && branch.full_ref.len() <= 4096
        && branch.full_ref.strip_prefix(namespace) == Some(branch.name.as_str())
        && ide_vcs::is_valid_reference_name(&branch.full_ref)
}

fn validated_context(mut context: GitActionContext, repos: &Repos) -> IdeResult<GitActionContext> {
    if context.repositories.is_empty() || context.branch.as_ref().is_some_and(|branch| !valid_branch(branch)) {
        return Err(IdeError::invalid("invalid Git menu context"));
    }
    let mut seen = HashSet::new();
    let mut repositories = Vec::with_capacity(context.repositories.len());
    for path in &context.repositories {
        let repo =
            repository(repos, path).ok_or_else(|| IdeError::not_found("Git repository is outside this project"))?;
        let root = to_ipc(repo.root());
        if seen.insert(root.clone()) {
            repositories.push(root);
        }
    }
    context.repositories = repositories;
    Ok(context)
}

impl PluginHost {
    pub(super) fn run_git_command(
        &self,
        plugin: &str,
        command: &str,
        mut invocation: Invocation,
        context: GitActionContext,
        repos: &Repos,
    ) -> IdeResult<Option<String>> {
        let menu = if context.branch.is_some() { GIT_BRANCH_CONTEXT_MENU } else { GIT_BRANCHES_POPUP_MENU };
        let key = format!("{menu}/{command}");
        if !self.ui.items(MENUS, Some(plugin)).iter().any(|item| item.key == key) {
            return Err(IdeError::not_found("the plugin does not declare this Git menu command"));
        }
        invocation.git_action = Some(validated_context(context, repos)?);
        self.run_command(plugin, command, None, invocation)
    }
}

fn valid_commit_id(id: &str) -> bool {
    matches!(id.len(), 40 | 64) && id.bytes().all(|b| b.is_ascii_hexdigit())
}

fn validated_comparison(mut comparison: RevisionComparison, repos: &Repos) -> Result<RevisionComparison, HostError> {
    for id in [&comparison.left, &comparison.right] {
        if !valid_commit_id(id) {
            return Err(HostError::Invalid("expected full Git commit object IDs".into()));
        }
    }
    for label in [&comparison.left_label, &comparison.right_label].into_iter().flatten() {
        super::execution::label(label, 256)?;
    }
    let repo = repository(repos, &comparison.repository)
        .ok_or_else(|| HostError::NotFound("Git repository is outside this project".into()))?;
    for id in [&comparison.left, &comparison.right] {
        if !repo.contains_commit_id(id).map_err(|error| HostError::Failed(error.message))? {
            return Err(HostError::NotFound(format!("commit {id} is not in this repository")));
        }
    }
    comparison.repository = to_ipc(repo.root());
    Ok(comparison)
}

impl PluginApi {
    pub(super) fn open_git_comparison(
        &self,
        client: &str,
        comparison: RevisionComparison,
        cancel: &CancellationToken,
        timeout: Duration,
    ) -> Result<(), HostError> {
        let workspace = self.shared.workspace().ok_or_else(|| HostError::NotFound("window project".into()))?;
        let comparison = validated_comparison(comparison, &workspace.git_repositories_in_window(client)?)?;
        self.window_request(client, WindowRequest::RevisionComparison { comparison }, cancel, timeout).map(|_| ())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::plugins::{HostWorkspace, PluginWorkspace};
    use std::sync::Arc;

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn git_comparison_repositories_follow_the_invoking_window_for_a_shared_member() {
        let temp = tempfile::tempdir().unwrap();
        let project = temp.path().join("project");
        let member = temp.path().join("member");
        let host = Arc::new(crate::Host::new(crate::HostConfig::for_test(temp.path())));
        for root in [&project, &member] {
            std::fs::create_dir(root).unwrap();
            ide_vcs::init(root).unwrap();
            host.trust.decide(root, true, false).unwrap();
        }
        host.open_project("group", &project).unwrap();
        crate::ops::project::attach_workspace(&host, "group", &member).unwrap();
        host.open_project("direct", &member).unwrap();
        let workspace = HostWorkspace(Arc::downgrade(&host));
        let group = workspace.git_repositories_in_window("group").unwrap();
        let direct = workspace.git_repositories_in_window("direct").unwrap();
        assert!(group.at_root(&project).is_some());
        assert!(group.at_root(&member).is_some());
        assert!(direct.at_root(&member).is_some());
        assert!(direct.at_root(&project).is_none());
        host.close_project("direct");
        assert!(matches!(workspace.git_repositories_in_window("direct"), Err(HostError::NotFound(_))));
    }

    #[test]
    fn git_action_context_keeps_the_full_ref_and_known_roots() {
        let project = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        ide_vcs::init(project.path()).unwrap();
        ide_vcs::init(outside.path()).unwrap();
        let repos = Repos::discover(project.path(), &|_| false).unwrap();
        let root = to_ipc(repos.primary().unwrap().root());
        let mut context = GitActionContext {
            repositories: vec![root.clone(), root.clone()],
            branch: Some(GitActionBranch {
                name: "origin/release".into(),
                full_ref: "refs/remotes/origin/release".into(),
                remote: true,
            }),
        };
        let checked = validated_context(context.clone(), &repos).unwrap();
        assert_eq!(checked.repositories, [root]);
        assert_eq!(checked.branch, context.branch);
        context.branch.as_mut().unwrap().full_ref = "refs/heads/origin/release".into();
        assert!(validated_context(context, &repos).is_err());
        let other = GitActionContext { repositories: vec![to_ipc(outside.path())], branch: None };
        assert!(validated_context(other, &repos).is_err());
    }

    #[test]
    fn git_comparisons_reject_refs_and_missing_objects() {
        let project = tempfile::tempdir().unwrap();
        ide_vcs::init(project.path()).unwrap();
        let repos = Repos::discover(project.path(), &|_| false).unwrap();
        let mut comparison = RevisionComparison {
            repository: to_ipc(repos.primary().unwrap().root()),
            left: "HEAD~1".into(),
            right: "b".repeat(40),
            left_label: None,
            right_label: None,
        };
        assert!(matches!(validated_comparison(comparison.clone(), &repos), Err(HostError::Invalid(_))));
        comparison.left = "a".repeat(40);
        assert!(matches!(validated_comparison(comparison, &repos), Err(HostError::NotFound(_))));
    }
}
