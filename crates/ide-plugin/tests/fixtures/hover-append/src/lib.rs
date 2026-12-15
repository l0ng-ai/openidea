use openidea_plugin::hover::{Document, Hover, HoverProvider};
use openidea_plugin::hover_append::{HoverAppendProvider, HoverDocumentation};
use openidea_plugin::{Error, Invocation, Plugin, Position, register_plugin};

#[derive(Default)]
struct Fixture;

impl Plugin for Fixture {
    fn run_command(&mut self, id: &str, _: &Invocation, _: Option<&str>) -> Result<Option<String>, Error> {
        Err(Error::NotFound(id.into()))
    }
}

impl HoverProvider for Fixture {
    fn hover(&mut self, _: &Document, _: Position) -> Option<Hover> {
        Some(Hover::new("Immediate fixture content"))
    }
}

impl HoverAppendProvider for Fixture {
    fn append_hover(&mut self, doc: &HoverDocumentation) -> Option<String> {
        (doc.language == "java" && doc.kind == "markdown" && doc.value.contains("Creates a widget."))
            .then(|| "Delayed documentation fixture".into())
    }
}

register_plugin!(Fixture, hover, hover_append);
