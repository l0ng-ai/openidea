//! API 1.21 Project view panes and Git branch menus, through the fixture plugin.
use crate::common;

use ide_core::ipc_path::to_ipc;
use ide_host::plugins::commands::{plugin_project_view_modify, plugin_run_git_command};
use ide_host::plugins::{Consent, HostWorkspace, PluginHost};
use ide_host::{Host, ops};
use ide_plugin::{
    GitActionBranch, GitActionContext, Limits, ProjectViewNativeNode, ProjectViewNodeKind, ProjectViewProjectionNode,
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
async fn a_git_branch_menu_command_receives_the_repository_and_full_ref() {
    let tmp = tempfile::tempdir().unwrap();
    let (host, plugins, _root) = setup(tmp.path()).await;
    let repo = to_ipc(host.project("main").unwrap().repos().primary().unwrap().root());
    let context = |repositories: Vec<String>| GitActionContext {
        repositories,
        branch: Some(GitActionBranch { name: "main".into(), full_ref: "refs/heads/main".into(), remote: false }),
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
