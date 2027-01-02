use openidea_plugin::hover::{Document, Hover, HoverProvider, ImageHover};
use openidea_plugin::{Error, Invocation, Plugin, Position, Range, register_plugin, text};

#[derive(Default)]
struct Fixture;

impl Plugin for Fixture {
    fn run_command(&mut self, id: &str, _: &Invocation, _: Option<&str>) -> Result<Option<String>, Error> {
        Err(Error::NotFound(id.into()))
    }
}

impl HoverProvider for Fixture {
    fn hover(&mut self, doc: &Document, at: Position) -> Option<Hover> {
        self.hover_image(doc, at).map(|h| h.hover)
    }

    fn hover_image(&mut self, doc: &Document, at: Position) -> Option<ImageHover> {
        let text = doc.text.as_str();
        let offset = text::offset(text, at)?;
        let start = text[..offset].rfind("src=\"")? + "src=\"".len();
        let end = start + text[start..].find('"')?;
        if offset > end {
            return None;
        }
        let range = Range { start: text::position(text, start), end: text::position(text, end) };
        let src = &text[start..end];
        Some(Hover::new(format!("Image `{src}`")).range(range).image(src))
    }
}

register_plugin!(Fixture, hover_image);
