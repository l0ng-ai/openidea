//! Theme-token foreground marks driven by a syntax snapshot the editor already has.
//!
//! Register with `register_plugin!(MyPlugin, syntax_decorations)` and declare
//! `kinds = ["syntax-decorations"]`. Node names belong to the editor's parser;
//! they are not a contract shared by every language. Tokens are `rainbow-1` …
//! `rainbow-5`, or a validated `fg:RRGGBB/RRGGBB` dark/light pair. Ranges are
//! UTF-16, the same as the rest of the API.

use crate::types::Range;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SyntaxDocument {
    pub path: String,
    pub language: String,
    pub version: u64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SyntaxNode {
    pub name: String,
    pub range: Range,
    pub parent: Option<u32>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SyntaxDecorationRequest {
    pub document: SyntaxDocument,
    pub ranges: Vec<Range>,
    pub nodes: Vec<SyntaxNode>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SyntaxMark {
    pub range: Range,
    pub token: String,
}

impl SyntaxMark {
    pub fn new(range: Range, token: impl Into<String>) -> Self {
        Self { range, token: token.into() }
    }
}

pub trait SyntaxDecorations {
    fn syntax_decorations(&mut self, request: &SyntaxDecorationRequest) -> Vec<SyntaxMark>;
}
