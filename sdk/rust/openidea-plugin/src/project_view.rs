//! Native Project tool window panes (API 1.21).

use crate::Invocation;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum NodeKind {
    File,
    Directory,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NativeNode {
    pub id: String,
    pub path: String,
    pub label: String,
    pub kind: NodeKind,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ProjectionKind {
    ExistingNode,
    VirtualFolder { label: String, icon: Option<String> },
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ProjectionNode {
    /// A returned native child's id or a stable virtual id local to this native parent.
    pub id: String,
    /// A virtual parent id in the same response, or `None` for a direct child.
    pub parent: Option<String>,
    pub kind: ProjectionKind,
}

/// Implement for panes declared in `[[contributes.projectViewPanes]]` and
/// register with `register_plugin!(MyPlugin, project_view)`.
pub trait ProjectViewProvider {
    /// Transform one native directory's direct children; `None` keeps the native order.
    /// Omitted native children remain in the pane. The settings are view options as JSON.
    fn modify_children(
        &mut self,
        view_id: &str,
        parent: &NativeNode,
        children: &[NativeNode],
        settings: &str,
        ctx: &Invocation<'_>,
    ) -> Option<Vec<ProjectionNode>>;
}
