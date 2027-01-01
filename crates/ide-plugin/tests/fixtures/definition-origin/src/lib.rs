//! API 1.28 fixture: hyphenated class names are one token, and definition
//! names that whole range as the hover origin.
use openidea_plugin::providers::{DefinitionOrigin, Document, Providers};
use openidea_plugin::{Error, Invocation, Location, Plugin, Position, Range, register_plugin, text};

#[derive(Default)]
struct Fixture;

impl Plugin for Fixture {
    fn run_command(&mut self, id: &str, _: &Invocation, _: Option<&str>) -> Result<Option<String>, Error> {
        Err(Error::NotFound(id.into()))
    }
}

fn class_at(text: &str, at: Position) -> Option<(usize, usize)> {
    let offset = text::offset(text, at)?;
    let class = |c: char| c.is_ascii_alphanumeric() || c == '_' || c == '-';
    if offset < text.len() && !class(text[offset..].chars().next()?) && offset > 0 {
        let prev = text[..offset].chars().next_back()?;
        if !class(prev) {
            return None;
        }
    }
    let start = text[..offset].rfind(|c: char| !class(c)).map_or(0, |i| i + 1);
    let end = text[offset..].find(|c: char| !class(c)).map_or(text.len(), |n| offset + n);
    (start < end && text[start..end].contains('-')).then_some((start, end))
}

impl Providers for Fixture {
    fn definition(&mut self, doc: &Document, at: Position) -> Vec<Location> {
        self.definition_origin(doc, at).targets
    }

    fn definition_origin(&mut self, doc: &Document, at: Position) -> DefinitionOrigin {
        let Some((start, end)) = class_at(&doc.text, at) else {
            return DefinitionOrigin::default();
        };
        let origin = Range { start: text::position(&doc.text, start), end: text::position(&doc.text, end) };
        DefinitionOrigin {
            targets: vec![Location {
                path: doc.path.replace(".wxml", ".wxss"),
                range: Range {
                    start: Position { line: 0, character: 1 },
                    end: Position { line: 0, character: 1 + (end - start) as u32 },
                },
            }],
            origin: Some(origin),
        }
    }
}

register_plugin!(Fixture, providers, definition_origin);
