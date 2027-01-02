//! A merge editor that resolves at once: `open` gets the conflicted file as its argument and
//! selected path, keeps the file as it is and marks it resolved. It answers with the path and
//! the selected paths, so a test sees both.
use openidea_plugin::{Error, Invocation, Plugin, register_plugin};

#[derive(Default)]
struct Fixture;

impl Plugin for Fixture {
    fn run_command(&mut self, id: &str, ctx: &Invocation, arg: Option<&str>) -> Result<Option<String>, Error> {
        if id != "open" {
            return Err(Error::NotFound(id.into()));
        }
        let path = arg.ok_or_else(|| Error::Invalid("no conflicted file".into()))?;
        let project = ctx.project().ok_or_else(|| Error::NotFound("no project".into()))?;
        project.vcs_mark_resolved(path)?;
        Ok(Some(format!("{path}|{}", ctx.selected_paths().join(","))))
    }
}

register_plugin!(Fixture);
