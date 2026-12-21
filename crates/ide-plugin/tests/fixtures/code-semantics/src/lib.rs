use openidea_plugin::{Error, Invocation, Plugin, Position, register_plugin};

#[derive(Default)]
struct CodeSemanticsFixture;

impl Plugin for CodeSemanticsFixture {
    fn run_command(&mut self, id: &str, inv: &Invocation, arg: Option<&str>) -> Result<Option<String>, Error> {
        let project = inv.project().ok_or("no project")?;
        let path = arg.unwrap_or("main.txt");
        match id {
            "definition" => {
                let locs = project.lsp_definition(path, Position::new(0, 0))?;
                let joined = locs.into_iter().map(|l| l.path).collect::<Vec<_>>().join("\n");
                Ok(Some(joined))
            }
            "hover" => project.lsp_hover_info(path, Position::new(0, 0)),
            "symbols" => {
                let syms = project.lsp_document_symbols(path)?;
                let joined = syms.into_iter().map(|s| format!("{}:{}", s.kind, s.name)).collect::<Vec<_>>().join(",");
                Ok(Some(joined))
            }
            _ => Err(Error::NotFound(id.into())),
        }
    }
}

register_plugin!(CodeSemanticsFixture);
