//! Theme-token foreground marks driven by a syntax snapshot the editor already has.
//!
//! Register with `register_plugin!(MyPlugin, syntax_decorations)` and declare
//! `kinds = ["syntax-decorations"]`. Node names belong to the editor's parser;
//! they are not a contract shared by every language. A mark is a theme token
//! (`rainbow-1` … `rainbow-5`) or its own colours for dark and light themes
//! ([`SyntaxMark::colored`]). Ranges are UTF-16, the same as the rest of the API.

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
    pub foreground: Option<SyntaxForeground>,
}

/// `#rrggbb` or `#rrggbbaa` colours for dark and for light themes. A mark with an
/// invalid colour is dropped by the host.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SyntaxForeground {
    pub dark: String,
    pub light: String,
}

impl SyntaxMark {
    /// A mark in a theme token, `rainbow-1` … `rainbow-5`.
    pub fn new(range: Range, token: impl Into<String>) -> Self {
        Self { range, token: token.into(), foreground: None }
    }

    /// A mark in its own colours: `dark` on dark themes, `light` on light ones.
    pub fn colored(range: Range, dark: impl Into<String>, light: impl Into<String>) -> Self {
        Self {
            range,
            token: String::new(),
            foreground: Some(SyntaxForeground { dark: dark.into(), light: light.into() }),
        }
    }
}

pub trait SyntaxDecorations {
    fn syntax_decorations(&mut self, request: &SyntaxDecorationRequest) -> Vec<SyntaxMark>;
}
