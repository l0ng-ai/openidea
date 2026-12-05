use openidea_plugin::{Error, Invocation, Plugin, register_plugin};

#[derive(Default)]
struct CustomEditorToolbarSample;

impl Plugin for CustomEditorToolbarSample {
    fn run_command(&mut self, id: &str, ctx: &Invocation, _arg: Option<&str>) -> Result<Option<String>, Error> {
        let editor = ctx.editor().ok_or("no active editor")?;
        let lines = editor.document()?.text.lines().count();
        match id {
            "run" => Ok(Some(format!("run:{}:{lines}", editor.path()))),
            "submit" => Ok(Some(format!("submit:{}:{lines}", editor.path()))),
            "inspect" => Ok(Some(format!("inspect:{}:{lines}", editor.path()))),
            _ => Err(Error::NotFound(format!("command {id}"))),
        }
    }
}

register_plugin!(CustomEditorToolbarSample);
