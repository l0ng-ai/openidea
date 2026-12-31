use super::{PluginHost, ui_points::PROJECT_VIEW_PANES};
use ide_core::{CancellationToken, IdeError, IdeResult};
use ide_extension::Capability;
use ide_plugin::{HostError, Invocation, ProjectViewNativeNode, ProjectViewNodeKind, ProjectViewProjectionNode};
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

pub(super) const CALL_BUDGET: Duration = Duration::from_secs(2);
const GUEST_BUDGET: Duration = Duration::from_millis(300);
const MAX_CHILDREN: usize = 4096;
const MAX_PATH: usize = 16 * 1024;
const MAX_ID: usize = 16 * 1024;
const MAX_BYTES: usize = 2 * 1024 * 1024;

pub(super) fn resolve_path(root: &Path, path: &str) -> Result<PathBuf, HostError> {
    let requested = Path::new(path);
    if path.is_empty()
        || path.len() > MAX_PATH
        || path.contains('\0')
        || requested.components().any(|part| matches!(part, Component::ParentDir))
    {
        return Err(HostError::Invalid("invalid project view path".into()));
    }
    let native_path = |base: &Path| {
        // Validate the real target but keep the alias displayed in the Project tree.
        let alias: PathBuf = base.join(requested).components().collect();
        ide_plugin::resolve_in_root(base, &ide_core::ipc_path::to_ipc(&alias)).map(|_| alias)
    };
    native_path(root)
        .or_else(|project_error| {
            crate::project::workspace_member_roots(root)
                .iter()
                .find_map(|member| native_path(member).ok())
                .ok_or(project_error)
        })
        .map_err(HostError::Invalid)
}

fn native_bytes(node: &ProjectViewNativeNode) -> usize {
    node.id.len() + node.path.len() + node.label.len()
}

fn valid_request(parent: &ProjectViewNativeNode, children: &[ProjectViewNativeNode], settings: &str) -> bool {
    let path = Path::new(&parent.path);
    let valid = |node: &ProjectViewNativeNode| {
        let p = Path::new(&node.path);
        !node.id.is_empty()
            && node.id.len() <= MAX_ID
            && node.path.len() <= MAX_PATH
            && !node.path.contains('\0')
            && p.is_absolute()
            && p.components().all(|c| !matches!(c, Component::ParentDir))
    };
    parent.kind == ProjectViewNodeKind::Directory
        && valid(parent)
        && children.len() <= MAX_CHILDREN
        && settings.len() <= MAX_PATH
        && serde_json::from_str::<serde_json::Value>(settings).is_ok_and(|v| v.is_object())
        && children.iter().all(|n| valid(n) && Path::new(&n.path) != path && Path::new(&n.path).starts_with(path))
        && native_bytes(parent) + children.iter().map(native_bytes).sum::<usize>() <= MAX_BYTES
}

fn valid_result(parent: &ProjectViewNativeNode, nodes: &[ProjectViewProjectionNode]) -> bool {
    let below_parent = |path: &str| {
        let p = Path::new(path);
        path.len() <= MAX_PATH
            && !path.contains('\0')
            && p.starts_with(&parent.path)
            && p.components().all(|c| !matches!(c, Component::ParentDir))
    };
    let mut bytes = 0;
    for node in nodes {
        let (id, parent) = match node {
            ProjectViewProjectionNode::ExistingNode { id, parent } => (id, parent),
            ProjectViewProjectionNode::VirtualFolder { id, parent, label, icon } => {
                if id.contains('\0')
                    || label.trim().is_empty()
                    || label.len() > 1024
                    || label.chars().any(char::is_control)
                    || icon.as_ref().is_some_and(|icon| icon.len() > 128)
                {
                    return false;
                }
                bytes += label.len() + icon.as_ref().map_or(0, String::len);
                (id, parent)
            }
            ProjectViewProjectionNode::InlineFolder { path } => {
                bytes += path.len();
                if !below_parent(path) || bytes > MAX_BYTES {
                    return false;
                }
                continue;
            }
        };
        let parent_bytes = parent.as_ref().map_or(0, String::len);
        if id.is_empty() || id.len() > MAX_ID || parent_bytes > MAX_ID {
            return false;
        }
        bytes += id.len() + parent_bytes;
        if bytes > MAX_BYTES {
            return false;
        }
    }
    true
}

pub(super) struct ModifyProjectView {
    pub view: String,
    pub parent: ProjectViewNativeNode,
    pub children: Vec<ProjectViewNativeNode>,
    pub settings: String,
}

impl PluginHost {
    pub(super) fn modify_project_view(
        self: &Arc<Self>,
        plugin: &str,
        invocation: Invocation,
        input: Arc<ModifyProjectView>,
        cancel: &CancellationToken,
    ) -> IdeResult<Option<Vec<ProjectViewProjectionNode>>> {
        let loaded = self.get(plugin)?;
        let Some(root) = invocation.workspace_root.as_deref() else { return Ok(None) };
        let eligible = || {
            let allowed = {
                let meta = loaded.meta.lock();
                meta.status.is_live() && meta.pending.is_empty() && meta.granted.contains(&Capability::ProjectRead)
            };
            allowed
                && self.enabled_for_project(&loaded, Some(root))
                && self.shared.workspace().is_some_and(|w| w.trusted(root))
                && self.ui.items(PROJECT_VIEW_PANES, Some(plugin)).iter().any(|pane| pane.key == input.view)
                && self.plugins.read().get(plugin).is_some_and(|p| Arc::ptr_eq(p, &loaded))
        };
        if !valid_request(&input.parent, &input.children, &input.settings) || !eligible() {
            return Ok(None);
        }
        if !resolve_path(root, &input.parent.path).is_ok_and(|p| p.is_dir()) {
            return Ok(None);
        }
        let request = input.clone();
        let expected_plugin = loaded.clone();
        let dispatch_host = self.clone();
        let plugin_id = plugin.to_owned();
        let result = self.code_call_with_budget(
            plugin,
            invocation.clone(),
            "grouping project view children",
            Some(cancel),
            Some(CALL_BUDGET),
            move |runtime, context| {
                let current =
                    dispatch_host.plugins.read().get(&plugin_id).is_some_and(|p| Arc::ptr_eq(p, &expected_plugin));
                if !current {
                    return Ok(None);
                }
                runtime.modify_project_view_children(
                    &request.view,
                    &request.parent,
                    &request.children,
                    &request.settings,
                    context,
                    GUEST_BUDGET,
                )
            },
        )?;
        if !eligible() || cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        Ok(result.filter(|nodes| valid_result(&input.parent, nodes)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn providers_only_receive_children_below_the_native_parent() {
        let tmp = tempfile::tempdir().unwrap();
        let parent = tmp.path().join("src");
        let native = |path: PathBuf, kind| ProjectViewNativeNode {
            id: ide_core::ipc_path::to_ipc(&path),
            path: ide_core::ipc_path::to_ipc(&path),
            label: path.file_name().unwrap().to_string_lossy().into_owned(),
            kind,
        };
        let directory = native(parent.clone(), ProjectViewNodeKind::Directory);
        let child = native(parent.join("main.go"), ProjectViewNodeKind::File);
        assert!(valid_request(&directory, &[child], "{}"));
        let sibling = native(tmp.path().join("main.go"), ProjectViewNodeKind::File);
        assert!(!valid_request(&directory, &[sibling], "{}"));
        let traversal = native(parent.join("../main.go"), ProjectViewNodeKind::File);
        assert!(!valid_request(&directory, &[traversal], "{}"));
        assert!(!valid_request(&directory, &[], "[]"));

        let inline =
            |path: PathBuf| ProjectViewProjectionNode::InlineFolder { path: ide_core::ipc_path::to_ipc(&path) };
        assert!(valid_result(&directory, &[inline(parent.clone()), inline(parent.join("main"))]));
        assert!(!valid_result(&directory, &[inline(tmp.path().to_owned())]));
        assert!(!valid_result(&directory, &[inline(parent.join("../other"))]));
    }

    #[test]
    fn project_view_positions_use_paths_from_the_native_tree() {
        let tmp = tempfile::tempdir().unwrap();
        let file = tmp.path().join("src").join("main.go");
        std::fs::create_dir(file.parent().unwrap()).unwrap();
        std::fs::write(&file, "package main").unwrap();
        assert_eq!(resolve_path(tmp.path(), "./src//main.go").unwrap(), file);
        assert_eq!(resolve_path(tmp.path(), &ide_core::ipc_path::to_ipc(&file)).unwrap(), file);
    }

    #[cfg(unix)]
    #[test]
    fn project_view_paths_keep_native_aliases_within_workspace() {
        let tmp = tempfile::tempdir().unwrap();
        let target = tmp.path().join("original.go");
        let alias = tmp.path().join("alias.go");
        std::fs::write(&target, "package main").unwrap();
        std::os::unix::fs::symlink(&target, &alias).unwrap();
        assert_eq!(resolve_path(tmp.path(), "alias.go").unwrap(), alias);

        let outside = tempfile::NamedTempFile::new().unwrap();
        std::os::unix::fs::symlink(outside.path(), tmp.path().join("external.go")).unwrap();
        assert!(resolve_path(tmp.path(), "external.go").is_err());
    }
}
