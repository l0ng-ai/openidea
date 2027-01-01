//! Deferred augmentation of native mouse-hover documentation.

/// The language server's documentation, without the editor buffer or other
/// plugins' hover output.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct HoverDocumentation {
    pub language: String,
    /// `markdown` or `plaintext`.
    pub kind: String,
    pub value: String,
}

/// Register with `register_plugin!(MyPlugin, hover_append)` and declare a
/// `hover-append` provider for the languages handled. A host calls this only
/// with the `code.semantics` grant and while a mouse hover is open. Return
/// Markdown or `None` to leave the visible hover unchanged.
pub trait HoverAppendProvider {
    fn append_hover(&mut self, doc: &HoverDocumentation) -> Option<String>;
}
