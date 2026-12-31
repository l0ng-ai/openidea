//! API 1.21 Project view panes and Git branch menus, through the fixture plugin.
use crate::common;

use ide_core::ipc_path::to_ipc;
use ide_host::plugins::commands::{plugin_project_view_modify, plugin_run_git_command};
use ide_host::plugins::{Consent, HostWorkspace, PluginHost};
use ide_host::{Host, ops};
use ide_plugin::{
    GitActionBranch, GitActionCommit, GitActionContext, Limits, ProjectViewNativeNode, ProjectViewNodeKind,
    ProjectViewProjectionNode,
};
use std::path::{Path, PathBuf};
use std::sync::Arc;

fn fixture() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../ide-plugin/tests/fixtures/project-view")
}

fn node(path: &Path, kind: ProjectViewNodeKind) -> ProjectViewNativeNode {
    ProjectViewNativeNode {
        id: to_ipc(path),
        path: to_ipc(path),
        label: path.file_name().unwrap().to_string_lossy().into_owned(),
        kind,
    }
}

async fn setup(tmp: &Path) -> (Arc<Host>, Arc<PluginHost>, PathBuf) {
    let root = ide_core::canonicalize(tmp).unwrap().join("project");
    std::fs::create_dir_all(root.join("src")).unwrap();
    for file in ["mod_a.go", "mod_b.go", "main.go"] {
        std::fs::write(root.join("src").join(file), "package main\n").unwrap();
    }
    ide_vcs::init(&root).unwrap();
    let host = Arc::new(Host::new(common::host_config(tmp)));
    host.open_project("main", &root).unwrap();
    ops::project::project_trust_set(&host, root.clone(), true, false).await.unwrap();
    host.project("main").unwrap().refresh_repositories();
    let plugins =
        Arc::new(PluginHost::new(tmp.join("plugins"), Arc::new(|_: Option<&str>, _| {}), Limits::default()).unwrap());
    plugins.set_workspace(Some(Arc::new(HostWorkspace(Arc::downgrade(&host)))));
    plugins.install_from_dir(&fixture(), &Consent::all()).unwrap();
    (host, plugins, root)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_pane_groups_native_children_under_a_virtual_folder() {
    let tmp = tempfile::tempdir().unwrap();
    let (host, plugins, root) = setup(tmp.path()).await;
    let src = root.join("src");
    let parent = node(&src, ProjectViewNodeKind::Directory);
    let children: Vec<_> =
        ["mod_a.go", "mod_b.go", "main.go"].map(|file| node(&src.join(file), ProjectViewNodeKind::File)).into();
    let modify = |view: &str, settings: &str| {
        plugin_project_view_modify(
            &host,
            &plugins,
            "main",
            "test.project-view".into(),
            view.into(),
            parent.clone(),
            children.clone(),
            settings.into(),
            None,
        )
    };

    let nodes = modify("grouped", "{}").await.unwrap().expect("the pane rearranges the children");
    assert_eq!(
        nodes,
        [
            ProjectViewProjectionNode::VirtualFolder {
                id: "mod".into(),
                parent: None,
                label: "mod".into(),
                icon: None
            },
            ProjectViewProjectionNode::ExistingNode { id: children[0].id.clone(), parent: Some("mod".into()) },
            ProjectViewProjectionNode::ExistingNode { id: children[1].id.clone(), parent: Some("mod".into()) },
        ]
    );
    assert_eq!(modify("grouped", r#"{"plain":true}"#).await.unwrap(), None, "the plugin keeps the native list");
    assert_eq!(modify("other", "{}").await.unwrap(), None, "a pane the plugin does not declare");
    assert_eq!(modify("grouped", "[]").await.unwrap(), None, "settings must be a JSON object");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_pane_inlines_a_folder() {
    let tmp = tempfile::tempdir().unwrap();
    let (host, plugins, root) = setup(tmp.path()).await;
    let src = node(&root.join("src"), ProjectViewNodeKind::Directory);
    let modify = |settings: &str| {
        plugin_project_view_modify(
            &host,
            &plugins,
            "main",
            "test.project-view".into(),
            "grouped".into(),
            node(&root, ProjectViewNodeKind::Directory),
            vec![src.clone()],
            settings.into(),
            None,
        )
    };
    let inlined = Some(vec![ProjectViewProjectionNode::InlineFolder { path: src.path.clone() }]);
    assert_eq!(modify("{}").await.unwrap(), inlined);
    // The budget of `modify-children` covers this call too; without an answer the pane keeps the folder's row.
    let slow = tokio::time::timeout(std::time::Duration::from_secs(10), modify(r#"{"slow":true}"#)).await;
    assert!(slow.expect("the call is stopped").is_err());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_git_branch_menu_command_receives_the_repository_and_full_ref() {
    let tmp = tempfile::tempdir().unwrap();
    let (host, plugins, _root) = setup(tmp.path()).await;
    let repo = to_ipc(host.project("main").unwrap().repos().primary().unwrap().root());
    let context = |repositories: Vec<String>| GitActionContext {
        repositories,
        branch: Some(GitActionBranch { name: "main".into(), full_ref: "refs/heads/main".into(), remote: false }),
        commits: Vec::new(),
    };
    let run = |context: GitActionContext| {
        plugin_run_git_command(&host, &plugins, "main", "test.project-view".into(), "branch".into(), context, None)
    };

    let answer = run(context(vec![repo.clone(), repo.clone()])).await.unwrap();
    assert_eq!(answer.as_deref(), Some(format!("{repo}|refs/heads/main").as_str()));

    let outside = tempfile::tempdir().unwrap();
    ide_vcs::init(outside.path()).unwrap();
    assert!(run(context(vec![to_ipc(outside.path())])).await.is_err(), "a repository outside the project");
    let mut wrong_ref = context(vec![repo]);
    wrong_ref.branch.as_mut().unwrap().full_ref = "refs/remotes/main".into();
    assert!(run(wrong_ref).await.is_err(), "the full ref must name the branch");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_git_log_menu_command_receives_selected_commits_and_repositories() {
    let tmp = tempfile::tempdir().unwrap();
    let (host, plugins, root) = setup(tmp.path()).await;
    let git = |args: &[&str]| {
        let out = std::process::Command::new("git").current_dir(&root).args(args).output().unwrap();
        assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
        String::from_utf8(out.stdout).unwrap().trim().to_owned()
    };
    for subject in ["initial commit", "second commit"] {
        git(&[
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
        ]);
    }
    let older = git(&["rev-parse", "HEAD~1"]);
    let newer = git(&["rev-parse", "HEAD"]);
    let repo = to_ipc(host.project("main").unwrap().repos().primary().unwrap().root());

    let context = GitActionContext {
        repositories: vec![repo.clone()],
        branch: None,
        commits: vec![
            GitActionCommit { repository: repo.clone(), hash: newer.clone(), subject: "ignored".into() },
            GitActionCommit { repository: repo.clone(), hash: older.clone(), subject: String::new() },
        ],
    };
    let answer = plugin_run_git_command(
        &host,
        &plugins,
        "main",
        "test.project-view".into(),
        "commits".into(),
        context.clone(),
        None,
    )
    .await
    .unwrap();
    assert_eq!(
        answer.as_deref(),
        Some(format!("{repo}|{repo}@{newer}=second commit;{repo}@{older}=initial commit").as_str())
    );

    // A command declared only for `git.branch.context` cannot run with `git.log.context` commits.
    assert!(
        plugin_run_git_command(&host, &plugins, "main", "test.project-view".into(), "branch".into(), context, None)
            .await
            .is_err()
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn git_log_context_enforces_vcs_read_and_api21_branch_plugins_still_work() {
    let tmp = tempfile::tempdir().unwrap();
    let (host, _, root) = setup(tmp.path()).await;
    let git = |args: &[&str]| {
        let out = std::process::Command::new("git").current_dir(&root).args(args).output().unwrap();
        assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
        String::from_utf8(out.stdout).unwrap().trim().to_owned()
    };
    git(&[
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "-c",
        "commit.gpgsign=false",
        "commit",
        "--allow-empty",
        "-qm",
        "only commit",
    ]);
    let head = git(&["rev-parse", "HEAD"]);
    let repo = to_ipc(host.project("main").unwrap().repos().primary().unwrap().root());

    let copy_fixture = |name: &str, manifest_edit: &dyn Fn(&str) -> String| {
        let dir = tmp.path().join(name);
        std::fs::create_dir_all(dir.join("dist")).unwrap();
        std::fs::copy(fixture().join("dist/plugin.wasm"), dir.join("dist/plugin.wasm")).unwrap();
        // A Windows checkout may have CRLF.
        let manifest = std::fs::read_to_string(fixture().join("plugin.toml")).unwrap().replace("\r\n", "\n");
        std::fs::write(dir.join("plugin.toml"), manifest_edit(&manifest)).unwrap();
        dir
    };

    // 1. Without `vcs.read` granted, both `git_action_context()` and `git_action_commits()` return empty/None.
    let no_vcs_dir = copy_fixture("no-vcs-read", &|m| {
        m.replace(
            "required = [\"project.read\", \"vcs.read\"]",
            "required = [\"project.read\"]\noptional = [\"vcs.read\"]",
        )
    });
    let no_vcs_plugins = Arc::new(
        PluginHost::new(tmp.path().join("plugins-no-vcs"), Arc::new(|_: Option<&str>, _| {}), Limits::default())
            .unwrap(),
    );
    no_vcs_plugins.set_workspace(Some(Arc::new(HostWorkspace(Arc::downgrade(&host)))));
    no_vcs_plugins.install_from_dir(&no_vcs_dir, &Consent::default()).unwrap();
    let commit_ctx = GitActionContext {
        repositories: vec![repo.clone()],
        branch: None,
        commits: vec![GitActionCommit { repository: repo.clone(), hash: head, subject: String::new() }],
    };
    let answer = plugin_run_git_command(
        &host,
        &no_vcs_plugins,
        "main",
        "test.project-view".into(),
        "commits".into(),
        commit_ctx,
        None,
    )
    .await
    .unwrap();
    assert_eq!(
        answer.as_deref(),
        Some("|"),
        "without vcs.read both git_action_context and git_action_commits are empty"
    );

    // 2. An API 1.21 manifest keeps working for `git.branch.context` on the 1.26 host.
    let api21_dir = copy_fixture("api21-branch", &|m| {
        m.replace("engines.openidea = \"^1.26\"", "engines.openidea = \"^1.21\"")
            .split("[[contributes.menus]]\nmenu = \"git.log.context\"")
            .next()
            .unwrap()
            .to_owned()
    });
    let api21_plugins = Arc::new(
        PluginHost::new(tmp.path().join("plugins-api21"), Arc::new(|_: Option<&str>, _| {}), Limits::default())
            .unwrap(),
    );
    api21_plugins.set_workspace(Some(Arc::new(HostWorkspace(Arc::downgrade(&host)))));
    api21_plugins.install_from_dir(&api21_dir, &Consent::all()).unwrap();
    let branch_ctx = GitActionContext {
        repositories: vec![repo.clone()],
        branch: Some(GitActionBranch { name: "main".into(), full_ref: "refs/heads/main".into(), remote: false }),
        commits: Vec::new(),
    };
    let branch_answer = plugin_run_git_command(
        &host,
        &api21_plugins,
        "main",
        "test.project-view".into(),
        "branch".into(),
        branch_ctx,
        None,
    )
    .await
    .unwrap();
    assert_eq!(branch_answer.as_deref(), Some(format!("{repo}|refs/heads/main").as_str()));
}
