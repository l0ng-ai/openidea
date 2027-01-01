use openidea_plugin::editor_tab_title::{EditorTabPresentation, EditorTabTitleProvider};
use openidea_plugin::{Error, Invocation, Plugin, register_plugin};

#[derive(Default)]
struct Fixture {
    refreshed: bool,
}

impl Plugin for Fixture {
    fn run_command(&mut self, id: &str, ctx: &Invocation, _: Option<&str>) -> Result<Option<String>, Error> {
        if id != "refresh" {
            return Err(Error::NotFound(id.into()));
        }
        self.refreshed = true;
        if let Some(project) = ctx.project() {
            project.refresh_tab_titles(None)?;
        }
        Ok(None)
    }
}

impl EditorTabTitleProvider for Fixture {
    fn present_tab(&mut self, project: &str, path: &str) -> Option<EditorTabPresentation> {
        if !path.ends_with("/module.yaml") && !path.ends_with(".catalog") {
            return None;
        }
        Some(EditorTabPresentation {
            title: Some(if self.refreshed { "module: refreshed" } else { "module: app" }.into()),
            tooltip: Some(format!("{path} ({project})")),
        })
    }
}

register_plugin!(Fixture, editor_tab_title);
