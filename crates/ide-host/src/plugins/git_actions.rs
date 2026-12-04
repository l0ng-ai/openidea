//! Git context menu invocations and native revision comparisons for plugins.

use super::api::PluginApi;
use super::ui_points::{GIT_BRANCH_CONTEXT_MENU, GIT_BRANCHES_POPUP_MENU, MENUS};
use super::{PluginHost, RevisionComparisonLocation, WindowRequest};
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

fn validated_comparison(mut comparison: RevisionComparison, repos: &Repos) -> Result<RevisionComparison, HostError> {
    for id in [&mut comparison.left, &mut comparison.right] {
        if !ide_vcs::is_full_commit_id(id) {
            return Err(HostError::Invalid("expected full Git commit object IDs".into()));
        }
        id.make_ascii_lowercase();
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
        invocation: &Invocation,
        comparison: RevisionComparison,
        location: RevisionComparisonLocation,
        cancel: &CancellationToken,
        timeout: Duration,
    ) -> Result<(), HostError> {
        let workspace = self.shared.workspace().ok_or_else(|| HostError::NotFound("window project".into()))?;
        let client = invocation.client.as_deref().ok_or_else(|| HostError::NotFound("invoking window".into()))?;
        let (root, repos, closed) = workspace.git_comparison_project(client)?;
        if location != RevisionComparisonLocation::Window && invocation.workspace_root.as_deref() != Some(&root) {
            return Err(HostError::Cancelled);
        }
        let comparison = validated_comparison(comparison, &repos)?;
        let request = WindowRequest::RevisionComparison { comparison, location, project: to_ipc(&root) };
        match location {
            RevisionComparisonLocation::Window => self.window_request(client, request, cancel, timeout),
            RevisionComparisonLocation::Editor | RevisionComparisonLocation::Sidebar => {
                self.window_request_until(client, request, cancel, timeout, || {
                    closed.is_cancelled() || workspace.project_of(client).as_deref() != Some(&root)
                })
            }
        }
        .map(|_| ())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::plugins::{CommandAnswer, HostWorkspace, PluginEvent, PluginWorkspace};
    use std::sync::Arc;

    fn git(root: &Path, args: &[&str]) -> String {
        let output = std::process::Command::new("git").current_dir(root).args(args).output().unwrap();
        assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
        String::from_utf8(output.stdout).unwrap().trim().into()
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn git_comparison_routes_the_requested_location_to_the_invoking_window() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("project");
        std::fs::create_dir(&root).unwrap();
        ide_vcs::init(&root).unwrap();
        for subject in ["first", "second"] {
            git(
                &root,
                &[
                    "-c",
                    "user.name=Test",
                    "-c",
                    "user.email=test@example.com",
                    "-c",
                    "commit.gpgsign=false",
                    "commit",
                    "--allow-empty",
                    "-qm",
                    subject,
                ],
            );
        }
        let left = git(&root, &["rev-parse", "HEAD~1"]);
        let right = git(&root, &["rev-parse", "HEAD"]);
        let host = Arc::new(crate::Host::new(crate::HostConfig::for_test(temp.path())));
        host.trust.decide(&root, true, false).unwrap();
        let project = host.open_project("main", &root).unwrap();
        project.refresh_repositories();
        let (tx, rx) = std::sync::mpsc::channel();
        let plugins = PluginHost::new(
            temp.path().join("plugins"),
            Arc::new(move |client: Option<&str>, event| {
                if let PluginEvent::WindowRequest { request_id, request, .. } = event {
                    tx.send((client.map(str::to_owned), request_id, request)).unwrap();
                }
            }),
            ide_plugin::Limits::default(),
        )
        .unwrap();
        plugins.set_workspace(Some(Arc::new(HostWorkspace(Arc::downgrade(&host)))));
        let manifest = ide_extension::Manifest::parse(
            "id = \"test\"\nname = \"Test\"\nversion = \"1.0.0\"\nengines.openidea = \"^1.21\"\n",
        )
        .unwrap();
        let api =
            PluginApi { pkg: ide_extension::Package::new(manifest, root.clone()), shared: plugins.shared.clone() };
        let canonical_root = to_ipc(project.repos().primary().unwrap().root());
        let invocation = Invocation {
            client: Some("main".into()),
            workspace_root: Some(project.root.clone()),
            ..Default::default()
        };
        let comparison = RevisionComparison {
            repository: to_ipc(&root.join(".")),
            left: left.to_ascii_uppercase(),
            right: right.clone(),
            left_label: Some("Base".into()),
            right_label: None,
        };
        for (location, answer) in [
            (RevisionComparisonLocation::Window, CommandAnswer::Value(None)),
            (RevisionComparisonLocation::Editor, CommandAnswer::Failed("editor unavailable".into())),
            (RevisionComparisonLocation::Sidebar, CommandAnswer::Value(None)),
        ] {
            std::thread::scope(|scope| {
                let request = comparison.clone();
                let api = &api;
                let invocation = &invocation;
                let result = scope.spawn(move || {
                    api.open_git_comparison(
                        invocation,
                        request,
                        location,
                        &CancellationToken::new(),
                        Duration::from_secs(10),
                    )
                });
                let (client, id, request) = rx.recv_timeout(Duration::from_secs(2)).unwrap();
                assert_eq!(client.as_deref(), Some("main"));
                assert_eq!(
                    request,
                    WindowRequest::RevisionComparison {
                        comparison: RevisionComparison {
                            repository: canonical_root.clone(),
                            left: left.clone(),
                            ..comparison.clone()
                        },
                        location,
                        project: to_ipc(&project.root),
                    },
                );
                assert!(!result.is_finished());
                assert!(!plugins.answer_command("other", &id, CommandAnswer::Value(None)));
                let expected = match &answer {
                    CommandAnswer::Failed(error) => Err(HostError::Failed(error.clone())),
                    _ => Ok(()),
                };
                assert!(plugins.answer_command("main", &id, answer));
                assert_eq!(result.join().unwrap(), expected);
            });
        }
        let stale_invocation = Invocation { workspace_root: Some(temp.path().join("previous")), ..invocation.clone() };
        for location in [RevisionComparisonLocation::Editor, RevisionComparisonLocation::Sidebar] {
            assert!(matches!(
                api.open_git_comparison(
                    &stale_invocation,
                    comparison.clone(),
                    location,
                    &CancellationToken::new(),
                    Duration::ZERO,
                ),
                Err(HostError::Cancelled)
            ));
            assert!(rx.try_recv().is_err());
        }
        std::thread::scope(|scope| {
            let mut pending = Vec::new();
            for location in [RevisionComparisonLocation::Editor, RevisionComparisonLocation::Sidebar] {
                let (api, invocation, comparison) = (&api, &invocation, &comparison);
                let waiting = scope.spawn(move || {
                    api.open_git_comparison(
                        invocation,
                        comparison.clone(),
                        location,
                        &CancellationToken::new(),
                        Duration::from_secs(30),
                    )
                });
                let (_, id, _) = rx.recv_timeout(Duration::from_secs(10)).unwrap();
                pending.push((id, waiting));
            }
            host.close_project("main");
            let deadline = std::time::Instant::now() + Duration::from_secs(2);
            for (id, waiting) in pending {
                while !waiting.is_finished() && std::time::Instant::now() < deadline {
                    std::thread::sleep(Duration::from_millis(5));
                }
                assert!(waiting.is_finished());
                assert_eq!(waiting.join().unwrap(), Err(HostError::Cancelled));
                assert!(!plugins.answer_command("main", &id, CommandAnswer::Value(None)));
            }
        });
        assert!(matches!(
            api.open_git_comparison(
                &invocation,
                comparison,
                RevisionComparisonLocation::Editor,
                &CancellationToken::new(),
                Duration::ZERO,
            ),
            Err(HostError::NotFound(_))
        ));
        assert!(rx.try_recv().is_err());
    }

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
        let (_, group, _) = workspace.git_comparison_project("group").unwrap();
        let (_, direct, _) = workspace.git_comparison_project("direct").unwrap();
        assert!(group.at_root(&project).is_some());
        assert!(group.at_root(&member).is_some());
        assert!(direct.at_root(&member).is_some());
        assert!(direct.at_root(&project).is_none());
        host.close_project("direct");
        assert!(matches!(workspace.git_comparison_project("direct"), Err(HostError::NotFound(_))));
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
