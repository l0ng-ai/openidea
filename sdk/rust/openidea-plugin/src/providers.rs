//! Editor providers: implement [`Providers`] and register with
//! `register_plugin!(T, providers)`, then declare the kinds and languages in
//! `plugin.toml`:
//!
//! ```toml
//! [[contributes.providers]]
//! kinds = ["completion", "definition"]   # also inline-completion, code-actions, line-markers
//! languages = ["xml"]
//! ```
//!
//! They run on the editing path: answer within ~50 ms (later results are
//! dropped; at 500 ms the call is interrupted). Definition, implementation and
//! type definition requests have 500 ms and 2 s instead. Inline completion may take
//! longer (it may use the network) but is cancelled when the user types on.
//!
//! Completion that depends on what has been typed (API 1.16) overrides
//! [`Providers::completion_list`] and registers it too:
//! `register_plugin!(T, providers, completion_list)`.
//!
//! Ghost text with several variants (API 1.26) overrides
//! [`Providers::inline_completions`] and registers it too:
//! `register_plugin!(T, providers, inline_completions)`.
//!
//! Definition that names the hover source range (API 1.28) overrides
//! [`Providers::definition_origin`] and registers it too:
//! `register_plugin!(T, providers, definition_origin)`.

use crate::types::{Location, Position, Range, TextEdit};

/// The document a request is about.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Document {
    pub path: String,
    pub language: String,
    pub version: u64,
    pub text: String,
}

/// Icon and sort group of a completion item.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
#[non_exhaustive]
pub enum CompletionKind {
    Text,
    Method,
    Function,
    Constructor,
    Field,
    Variable,
    Class,
    Interface,
    Module,
    Property,
    Unit,
    Value,
    Enum,
    Keyword,
    Snippet,
    Color,
    File,
    Reference,
    Folder,
    EnumMember,
    Constant,
    Struct,
    Event,
    Operator,
    TypeParameter,
}

impl CompletionKind {
    /// The name the plugin API uses (`completion-item.kind`).
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Text => "text",
            Self::Method => "method",
            Self::Function => "function",
            Self::Constructor => "constructor",
            Self::Field => "field",
            Self::Variable => "variable",
            Self::Class => "class",
            Self::Interface => "interface",
            Self::Module => "module",
            Self::Property => "property",
            Self::Unit => "unit",
            Self::Value => "value",
            Self::Enum => "enum",
            Self::Keyword => "keyword",
            Self::Snippet => "snippet",
            Self::Color => "color",
            Self::File => "file",
            Self::Reference => "reference",
            Self::Folder => "folder",
            Self::EnumMember => "enum-member",
            Self::Constant => "constant",
            Self::Struct => "struct",
            Self::Event => "event",
            Self::Operator => "operator",
            Self::TypeParameter => "type-parameter",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CompletionItem {
    pub label: String,
    pub detail: Option<String>,
    pub kind: Option<CompletionKind>,
    /// With `snippet`, tab stops and placeholders (`$1`, `${1:name}`, `$0`).
    pub insert_text: String,
    pub snippet: bool,
    /// Replaced on accept; `None`: the word at the caret.
    pub replace: Option<Range>,
    pub sort_text: Option<String>,
    /// Matched against what was typed instead of `label`.
    pub filter_text: Option<String>,
    /// Markdown.
    pub documentation: Option<String>,
    /// Applied with the item elsewhere in the document (an import).
    pub additional_edits: Vec<TextEdit>,
}

/// Completion items, and whether typing on should ask again (API 1.16).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct CompletionList {
    pub items: Vec<CompletionItem>,
    /// While the user types on in the same word, the host asks this plugin
    /// again with the new text instead of filtering `items`; the language
    /// server and the other plugins are not asked again.
    pub incomplete: bool,
}

impl From<Vec<CompletionItem>> for CompletionList {
    fn from(items: Vec<CompletionItem>) -> Self {
        Self { items, incomplete: false }
    }
}

impl CompletionItem {
    pub fn new(label: &str, kind: CompletionKind) -> Self {
        Self {
            label: label.into(),
            detail: None,
            kind: Some(kind),
            insert_text: label.into(),
            snippet: false,
            replace: None,
            sort_text: None,
            filter_text: None,
            documentation: None,
            additional_edits: Vec::new(),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct InlineSuggestion {
    pub insert_text: String,
    /// Replaced range; `None` inserts at the caret.
    pub replace: Option<Range>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CodeAction {
    pub title: String,
    /// `quickfix`, `refactor`, …
    pub kind: Option<String>,
    pub preferred: bool,
    /// (absolute path, edits) per file.
    pub edits: Vec<(String, Vec<TextEdit>)>,
    /// The plugin's own reference: with it and no `edits`, the edits come
    /// from [`Providers::resolve_code_action`] once the user picks the action.
    pub data: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LineMarker {
    /// 0-based.
    pub line: u32,
    /// `navigate` (default), `implemented`, `implementing`, `run`.
    pub icon: Option<String>,
    pub tooltip: String,
    /// Opened on click.
    pub target: Option<Location>,
}

/// What a plugin provides in the editor. Only the kinds declared in
/// `plugin.toml` are ever called; the defaults return nothing.
pub trait Providers {
    fn completion(&mut self, _doc: &Document, _at: Position, _trigger: Option<&str>) -> Vec<CompletionItem> {
        Vec::new()
    }

    /// [`Providers::completion`] with an `incomplete` flag (API 1.16). Called
    /// instead of `completion` once registered with
    /// `register_plugin!(T, providers, completion_list)`; by default it returns
    /// `completion`'s items, complete.
    fn completion_list(&mut self, doc: &Document, at: Position, trigger: Option<&str>) -> CompletionList {
        self.completion(doc, at, trigger).into()
    }

    fn inline_completion(&mut self, _doc: &Document, _at: Position) -> Option<InlineSuggestion> {
        None
    }

    /// Several ghost text variants, best first (API 1.26), cycled with Show
    /// Next/Previous Inline Proposal. Called instead of `inline_completion`
    /// once registered with `register_plugin!(T, providers, inline_completions)`;
    /// by default it returns `inline_completion`'s suggestion. The host keeps
    /// the first 8.
    fn inline_completions(&mut self, doc: &Document, at: Position) -> Vec<InlineSuggestion> {
        self.inline_completion(doc, at).into_iter().collect()
    }

    fn code_actions(&mut self, _doc: &Document, _selection: Range) -> Vec<CodeAction> {
        Vec::new()
    }

    /// The edits of an action [`Providers::code_actions`] returned with
    /// `data`, when the user picks it (the command budget applies, not 50 ms).
    /// `host::pick`, `pick_many`, `input` and `confirm` ask in the editor's
    /// window, excluding the wait from that budget. Dismissal returns `None`
    /// (or `false` for `confirm`); return `Error::Cancelled` or no edits to stop.
    /// Other command/event-only APIs remain unavailable.
    fn resolve_code_action(&mut self, _doc: &Document, action: CodeAction) -> Result<CodeAction, crate::Error> {
        Ok(action)
    }

    fn definition(&mut self, _doc: &Document, _at: Position) -> Vec<Location> {
        Vec::new()
    }

    /// [`Providers::definition`] plus an optional source range (API 1.28).
    /// Called instead of `definition` once registered with
    /// `register_plugin!(T, providers, definition_origin)`; by default it
    /// returns `definition`'s targets and no origin, so the editor tokenizes
    /// the word.
    fn definition_origin(&mut self, doc: &Document, at: Position) -> DefinitionOrigin {
        DefinitionOrigin { targets: self.definition(doc, at), origin: None }
    }

    fn line_markers(&mut self, _doc: &Document) -> Vec<LineMarker> {
        Vec::new()
    }
}

/// Targets of Go to Declaration, and the source range the ⌘-hover underline
/// and ⌘-click hit area use when `origin` is set (API 1.28).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct DefinitionOrigin {
    pub targets: Vec<Location>,
    pub origin: Option<Range>,
}

/// Completion item carrying an opaque token resolved lazily on focus (API 1.21).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ResolvableCompletionItem {
    pub item: CompletionItem,
    pub data: Option<String>,
}

/// Completion list returned by [`CompletionResolveProvider::completion`] (API 1.21).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ResolvableCompletionList {
    pub items: Vec<ResolvableCompletionItem>,
    pub incomplete: bool,
}

/// Lazy completion resolution provider (API 1.21): register with `register_plugin!(T, completion_resolve)`.
pub trait CompletionResolveProvider {
    fn completion(&mut self, _doc: &Document, _at: Position, _trigger: Option<&str>) -> ResolvableCompletionList;

    fn resolve(&mut self, _doc: &Document, item: ResolvableCompletionItem) -> Result<CompletionItem, crate::Error> {
        Ok(item.item)
    }
}

/// Target range and optional placeholder for inline/dialog rename (API 1.21).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PrepareRename {
    pub range: Range,
    pub placeholder: Option<String>,
}

/// Cross-language rename provider (API 1.21): register with `register_plugin!(T, rename)`.
pub trait RenameProvider {
    fn prepare_rename(&mut self, _doc: &Document, _at: Position) -> Option<PrepareRename> {
        None
    }

    fn rename(
        &mut self,
        _doc: &Document,
        _at: Position,
        _new_name: &str,
    ) -> Result<Vec<(String, Vec<TextEdit>)>, crate::Error>;
}

/// Whether a declared rename policy covers the symbol and permits renaming.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum RenamePolicyDecision {
    NotApplicable,
    Allowed,
    Rejected(String),
}

/// Optional rename policy (API 1.27): register with `register_plugin!(T, rename_policy)`.
/// A plugin returns NotApplicable for symbols it does not own.
pub trait RenamePolicyProvider {
    fn rename_veto(&mut self, _doc: &Document, _at: Position) -> RenamePolicyDecision {
        RenamePolicyDecision::NotApplicable
    }

    fn validate_name(&mut self, _doc: &Document, _at: Position, _new_name: &str) -> Option<String> {
        None
    }

    fn check_rename(&mut self, doc: &Document, at: Position, new_name: Option<&str>) -> RenamePolicyDecision {
        match self.rename_veto(doc, at) {
            RenamePolicyDecision::Allowed => new_name
                .and_then(|name| self.validate_name(doc, at, name))
                .map_or(RenamePolicyDecision::Allowed, RenamePolicyDecision::Rejected),
            other => other,
        }
    }
}
