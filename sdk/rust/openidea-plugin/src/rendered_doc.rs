//! Alternate rendered documentation for doc comments.

/// One doc comment, as an editor renders it in place (Render Documentation Comments).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RenderedDoc {
    /// The file the comment is in (absolute path).
    pub path: String,
    pub language: String,
    /// `block` or `line`.
    pub style: String,
    /// Comment offsets in the document: `start` inclusive, `end` exclusive.
    pub start: u32,
    pub end: u32,
    /// The comment verbatim, markers included.
    pub text: String,
    /// The HTML the IDE rendered from `text`.
    pub html: String,
}

/// Register with `register_plugin!(MyPlugin, rendered_doc)` and declare a
/// `rendered-doc` provider for the languages handled. An editor rendering a
/// file's doc comments asks this after rendering the original HTML; return the
/// HTML to show instead (a translation, for instance), or `None` to keep it.
/// Answer from memory and call `Project::refresh_rendered_docs` when it changes.
pub trait RenderedDocProvider {
    fn render(&mut self, doc: &RenderedDoc) -> Option<String>;
}
