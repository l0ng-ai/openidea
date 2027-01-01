use openidea_plugin::rendered_doc::{RenderedDoc, RenderedDocProvider};
use openidea_plugin::{Error, Invocation, Plugin, register_plugin};

#[derive(Default)]
struct Fixture;

impl Plugin for Fixture {
    fn run_command(&mut self, id: &str, _: &Invocation, _: Option<&str>) -> Result<Option<String>, Error> {
        Err(Error::NotFound(id.into()))
    }
}

impl RenderedDocProvider for Fixture {
    fn render(&mut self, doc: &RenderedDoc) -> Option<String> {
        (doc.language == "java" && doc.style == "block" && doc.text.contains("Doc."))
            .then(|| format!("<p>Translated documentation of {}</p>", doc.start))
    }
}

register_plugin!(Fixture, rendered_doc);
