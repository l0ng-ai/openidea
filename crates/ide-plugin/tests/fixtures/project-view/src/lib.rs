use openidea_plugin::project_view::{NativeNode, ProjectViewProvider, ProjectionKind, ProjectionNode};
use openidea_plugin::{Error, Invocation, Plugin, RevisionComparison, host, register_plugin};

#[derive(Default)]
struct Fixture;

impl Plugin for Fixture {
    fn run_command(&mut self, id: &str, ctx: &Invocation, arg: Option<&str>) -> Result<Option<String>, Error> {
        if id == "compare" {
            // `repository|left|right`
            let mut parts = arg.unwrap_or_default().split('|').map(str::to_owned);
            let (Some(repository), Some(left), Some(right)) = (parts.next(), parts.next(), parts.next()) else {
                return Err(Error::Invalid("expected repository|left|right".into()));
            };
            let comparison =
                RevisionComparison { repository, left, right, left_label: Some("Base".into()), right_label: None };
            host::open_revision_comparison(&comparison)?;
            return Ok(None);
        }
        if id == "commits" {
            let repos = ctx.git_action_context().map(|c| c.repositories.join(",")).unwrap_or_default();
            let commits: Vec<_> = ctx
                .git_action_commits()
                .into_iter()
                .map(|c| format!("{}@{}={}", c.repository, c.hash, c.subject))
                .collect();
            return Ok(Some(format!("{repos}|{}", commits.join(";"))));
        }
        if id != "branch" {
            return Err(Error::NotFound(id.into()));
        }
        let context = ctx.git_action_context().ok_or_else(|| Error::NotFound("git menu context".into()))?;
        let branch = context.branch.map(|branch| branch.full_ref).unwrap_or_default();
        Ok(Some(format!("{}|{branch}", context.repositories.join(","))))
    }
}

impl ProjectViewProvider for Fixture {
    fn modify_children(
        &mut self,
        _view_id: &str,
        _parent: &NativeNode,
        children: &[NativeNode],
        settings: &str,
        _ctx: &Invocation<'_>,
    ) -> Option<Vec<ProjectionNode>> {
        if settings.contains("\"plain\":true") {
            return None;
        }
        let grouped: Vec<_> = children.iter().filter(|node| node.label.starts_with("mod_")).collect();
        if grouped.is_empty() {
            return None;
        }
        let folder = ProjectionKind::VirtualFolder { label: "mod".into(), icon: None };
        let mut nodes = vec![ProjectionNode { id: "mod".into(), parent: None, kind: folder }];
        nodes.extend(grouped.into_iter().map(|node| ProjectionNode {
            id: node.id.clone(),
            parent: Some("mod".into()),
            kind: ProjectionKind::ExistingNode,
        }));
        Some(nodes)
    }

    fn inline_folders(
        &mut self,
        _view_id: &str,
        _parent: &NativeNode,
        children: &[NativeNode],
        settings: &str,
        _ctx: &Invocation<'_>,
    ) -> Vec<String> {
        while settings.contains("\"slow\":true") {
            std::hint::spin_loop();
        }
        children.iter().filter(|node| node.label == "src").map(|node| node.path.clone()).collect()
    }
}

register_plugin!(Fixture, project_view);
