use openidea_plugin::syntax_decorations::{SyntaxDecorationRequest, SyntaxDecorations, SyntaxMark};
use openidea_plugin::{Error, Invocation, Plugin, register_plugin};

#[derive(Default)]
struct Fixture;

impl Plugin for Fixture {
    fn run_command(&mut self, id: &str, _: &Invocation, _: Option<&str>) -> Result<Option<String>, Error> {
        Err(Error::NotFound(id.into()))
    }
}

impl SyntaxDecorations for Fixture {
    fn syntax_decorations(&mut self, request: &SyntaxDecorationRequest) -> Vec<SyntaxMark> {
        if request.document.version == 0 {
            return Vec::new();
        }
        // Version 7 asks for colour marks: one valid, one the host must drop.
        if request.document.version == 7 {
            let Some(node) = request.nodes.iter().find(|node| node.parent.is_some()) else { return Vec::new() };
            return vec![
                SyntaxMark::colored(node.range, "#80CBC4", "#23766f"),
                SyntaxMark::colored(node.range, "#80CBC4;color:red", "#23766f"),
            ];
        }
        request
            .nodes
            .iter()
            .find(|node| node.parent.is_some())
            .map(|node| SyntaxMark::new(node.range, "rainbow-1"))
            .into_iter()
            .collect()
    }
}

register_plugin!(Fixture, syntax_decorations);
