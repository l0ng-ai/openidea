use crate::types::{Position, Range};

pub use crate::providers::Document;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Hover {
    pub markdown: String,
    pub range: Option<Range>,
}

impl Hover {
    pub fn new(markdown: impl Into<String>) -> Self {
        Self { markdown: markdown.into(), range: None }
    }

    pub fn range(mut self, range: Range) -> Self {
        self.range = Some(range);
        self
    }

    /// Shows the picture at `path` below the text (API 1.28): a PNG, JPEG, GIF or WebP file of
    /// the project, absolute or relative to the project root. Needs `project.read`. When the IDE
    /// can't show the file, the text shows alone.
    pub fn image(self, path: impl Into<String>) -> ImageHover {
        ImageHover { hover: self, image: Some(path.into()) }
    }
}

/// A [`Hover`] that can show a picture of the project (API 1.28).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ImageHover {
    pub hover: Hover,
    pub image: Option<String>,
}

impl From<Hover> for ImageHover {
    fn from(hover: Hover) -> Self {
        Self { hover, image: None }
    }
}

pub trait HoverProvider {
    fn hover(&mut self, doc: &Document, at: Position) -> Option<Hover>;

    /// [`hover`](Self::hover) with a picture (API 1.28). Called instead of it when the plugin
    /// registers `hover_image`: `register_plugin!(T, hover_image)`.
    fn hover_image(&mut self, doc: &Document, at: Position) -> Option<ImageHover> {
        self.hover(doc, at).map(ImageHover::from)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_hover_can_name_the_range_it_describes() {
        let range = Range { start: Position { line: 2, character: 4 }, end: Position { line: 2, character: 9 } };
        let hover = Hover::new("**route** `orders.index`").range(range);
        assert_eq!(hover.markdown, "**route** `orders.index`");
        assert_eq!(hover.range, Some(range));
        assert_eq!(Hover::new("x").range, None);
    }

    #[test]
    fn a_hover_without_a_picture_answers_for_both_exports() {
        struct TextOnly;
        impl HoverProvider for TextOnly {
            fn hover(&mut self, _: &Document, _: Position) -> Option<Hover> {
                Some(Hover::new("**logo**"))
            }
        }
        let doc = Document { path: "/p/a.wxml".into(), language: "xml".into(), version: 1, text: String::new() };
        let hover = TextOnly.hover_image(&doc, Position::default()).unwrap();
        assert_eq!(hover, ImageHover { hover: Hover::new("**logo**"), image: None });
        assert_eq!(Hover::new("**logo**").image("assets/logo.png").image.as_deref(), Some("assets/logo.png"));
    }
}
