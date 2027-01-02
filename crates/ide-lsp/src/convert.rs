//! `lsp-types` ⇄ IDE type mapping, including position-encoding conversion.

use crate::text::{DocText, Encoding, convert_offsets};
use crate::types::*;
use crate::uri::{uri_target, uri_to_path};
use ide_core::{
    Diagnostic, FileEdit, Location, OutlineItem, Pos, Range, ServerId, Severity, SymbolKind, TextEdit, WorkspaceEdit,
};
use lsp_types as lsp;
use parking_lot::Mutex;
use serde_json::Value;
use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::Arc;

pub type Lookup<'a> = Box<dyn Fn(&Path) -> Option<Arc<DocText>> + Send + Sync + 'a>;

/// Converts server positions to IDE coordinates. For UTF-16 servers this is
/// the identity; otherwise line text comes from open documents or disk.
type MapLocation<'a> = Box<dyn Fn(Location) -> Option<Location> + Send + Sync + 'a>;
type MapEdit<'a> = Box<dyn Fn(&mut WorkspaceEdit) + Send + Sync + 'a>;
type MapVersion<'a> = Box<dyn Fn(&Path, i32) -> i32 + Send + Sync + 'a>;

pub struct Conv<'a> {
    pub enc: Encoding,
    map_location: Option<MapLocation<'a>>,
    map_edit: Option<MapEdit<'a>>,
    map_version: Option<MapVersion<'a>>,
    lookup: Lookup<'a>,
    cache: Mutex<HashMap<PathBuf, Option<Arc<DocText>>>>,
}

impl<'a> Conv<'a> {
    pub fn new(enc: Encoding, lookup: impl Fn(&Path) -> Option<Arc<DocText>> + Send + Sync + 'a) -> Self {
        Self {
            enc,
            lookup: Box::new(lookup),
            cache: Mutex::new(HashMap::new()),
            map_location: None,
            map_edit: None,
            map_version: None,
        }
    }

    pub fn with_injections(
        mut self,
        location: impl Fn(Location) -> Option<Location> + Send + Sync + 'a,
        edit: impl Fn(&mut WorkspaceEdit) + Send + Sync + 'a,
    ) -> Self {
        self.map_location = Some(Box::new(location));
        self.map_edit = Some(Box::new(edit));
        self
    }

    /// Maps a version the servers hold for `path` to the editor's own, since a
    /// revision swap moves the servers' counter away from the editor's.
    pub fn with_versions(mut self, version: impl Fn(&Path, i32) -> i32 + Send + Sync + 'a) -> Self {
        self.map_version = Some(Box::new(version));
        self
    }

    #[cfg(test)]
    pub fn utf16() -> Conv<'static> {
        Conv::new(Encoding::Utf16, |_| None)
    }

    fn text(&self, path: &Path) -> Option<Arc<DocText>> {
        // A hit is the common case (`pos` runs for every token, diagnostic and edit), so look
        // it up by borrowed key rather than allocating one. The lookup and file read of a miss
        // run outside the lock: they can be slow and lookup takes locks of its own.
        let cached = self.cache.lock().get(path).cloned();
        if let Some(cached) = cached {
            return cached;
        }
        let text =
            (self.lookup)(path).or_else(|| std::fs::read_to_string(path).ok().map(|t| Arc::new(DocText::new(&t))));
        self.cache.lock().entry(path.to_owned()).or_insert(text).clone()
    }

    pub fn pos(&self, path: &Path, p: lsp::Position) -> Pos {
        if self.enc == Encoding::Utf16 {
            return Pos::new(p.line, p.character);
        }
        match self.text(path) {
            Some(text) => text.lsp_to_ide(self.enc, p),
            None => Pos::new(p.line, p.character),
        }
    }

    /// IDE → server, for a file that may not be open; `None` when its text can't be read.
    pub fn lsp_pos(&self, path: &Path, p: Pos) -> Option<lsp::Position> {
        if self.enc == Encoding::Utf16 {
            return Some(lsp::Position::new(p.line, p.col));
        }
        Some(self.text(path)?.ide_to_lsp(self.enc, p))
    }

    pub fn range(&self, path: &Path, r: lsp::Range) -> Range {
        Range::new(self.pos(path, r.start), self.pos(path, r.end))
    }

    /// Non-`file:` targets (library classes from `jdt://` and the like) are
    /// kept as virtual locations rather than dropped.
    pub fn location(&self, loc: &lsp::Location) -> Option<Location> {
        let (path, uri) = uri_target(loc.uri.as_str());
        let range = self.range(&path, loc.range);
        let loc = Location { path: path.into(), range, uri };
        match &self.map_location {
            Some(map) => map(loc),
            None => Some(loc),
        }
    }

    pub fn text_edit(&self, path: &Path, e: lsp::TextEdit) -> TextEdit {
        TextEdit { range: self.range(path, e.range), new_text: e.new_text }
    }

    pub fn text_edits(&self, path: &Path, edits: Vec<lsp::TextEdit>) -> Vec<TextEdit> {
        edits.into_iter().map(|e| self.text_edit(path, e)).collect()
    }
}

/// IDE → server for positions inside an open document.
pub fn lsp_range(text: &DocText, enc: Encoding, r: Range) -> lsp::Range {
    lsp::Range::new(text.ide_to_lsp(enc, r.start), text.ide_to_lsp(enc, r.end))
}

pub fn lsp_text_edit(text: &DocText, enc: Encoding, e: &TextEdit) -> lsp::TextEdit {
    lsp::TextEdit { range: lsp_range(text, enc, e.range), new_text: e.new_text.clone() }
}

/// Saturates the `line` and `character` of each position in a server's message to `u32`, the type
/// they are read into, where one out of range rejects the whole message. bash-language-server
/// formats a file up to `Number.MAX_VALUE` (a float on the wire); applying an edit clamps a
/// position past the end of the text.
pub(crate) fn clamp_positions(value: &mut Value) {
    match value {
        Value::Array(values) => values.iter_mut().for_each(clamp_positions),
        Value::Object(fields) => {
            if fields.contains_key("line") && fields.contains_key("character") {
                for key in ["line", "character"] {
                    if let Some(number) = fields.get_mut(key) {
                        saturate(number);
                    }
                }
            }
            for (key, value) in fields.iter_mut() {
                // Opaque payloads must survive resolve/execute round trips unchanged.
                if !matches!(key.as_str(), "data" | "arguments") {
                    clamp_positions(value);
                }
            }
        }
        _ => {}
    }
}

/// Makes a number that isn't a `u32` one: saturated, without its fraction.
fn saturate(number: &mut Value) {
    let Some(n) = number.as_f64() else { return };
    let saturated = n.clamp(0.0, f64::from(u32::MAX)) as u32;
    if number.as_u64() != Some(u64::from(saturated)) {
        *number = saturated.into();
    }
}

// ---------------------------------------------------------------- kinds

pub fn symbol_kind(k: lsp::SymbolKind) -> SymbolKind {
    use lsp::SymbolKind as L;
    match k {
        L::FILE => SymbolKind::File,
        L::MODULE => SymbolKind::Module,
        L::NAMESPACE => SymbolKind::Namespace,
        L::PACKAGE => SymbolKind::Package,
        L::CLASS => SymbolKind::Class,
        L::METHOD => SymbolKind::Method,
        L::PROPERTY => SymbolKind::Property,
        L::FIELD => SymbolKind::Field,
        L::CONSTRUCTOR => SymbolKind::Constructor,
        L::ENUM => SymbolKind::Enum,
        L::INTERFACE => SymbolKind::Interface,
        L::FUNCTION => SymbolKind::Function,
        L::VARIABLE | L::ARRAY | L::OBJECT => SymbolKind::Variable,
        L::CONSTANT | L::STRING | L::NUMBER | L::BOOLEAN | L::NULL => SymbolKind::Constant,
        L::KEY => SymbolKind::Key,
        L::ENUM_MEMBER => SymbolKind::EnumMember,
        L::STRUCT => SymbolKind::Struct,
        L::EVENT => SymbolKind::Event,
        L::OPERATOR => SymbolKind::Operator,
        L::TYPE_PARAMETER => SymbolKind::TypeParameter,
        _ => SymbolKind::Unknown,
    }
}

pub fn completion_kind(k: lsp::CompletionItemKind) -> Option<CompletionKind> {
    use CompletionKind as C;
    use lsp::CompletionItemKind as L;
    Some(match k {
        L::TEXT => C::Text,
        L::METHOD => C::Method,
        L::FUNCTION => C::Function,
        L::CONSTRUCTOR => C::Constructor,
        L::FIELD => C::Field,
        L::VARIABLE => C::Variable,
        L::CLASS => C::Class,
        L::INTERFACE => C::Interface,
        L::MODULE => C::Module,
        L::PROPERTY => C::Property,
        L::UNIT => C::Unit,
        L::VALUE => C::Value,
        L::ENUM => C::Enum,
        L::KEYWORD => C::Keyword,
        L::SNIPPET => C::Snippet,
        L::COLOR => C::Color,
        L::FILE => C::File,
        L::REFERENCE => C::Reference,
        L::FOLDER => C::Folder,
        L::ENUM_MEMBER => C::EnumMember,
        L::CONSTANT => C::Constant,
        L::STRUCT => C::Struct,
        L::EVENT => C::Event,
        L::OPERATOR => C::Operator,
        L::TYPE_PARAMETER => C::TypeParameter,
        _ => return None,
    })
}

pub fn lsp_completion_kind(k: CompletionKind) -> lsp::CompletionItemKind {
    use CompletionKind as C;
    use lsp::CompletionItemKind as L;
    match k {
        C::Text => L::TEXT,
        C::Method => L::METHOD,
        C::Function => L::FUNCTION,
        C::Constructor => L::CONSTRUCTOR,
        C::Field => L::FIELD,
        C::Variable => L::VARIABLE,
        C::Class => L::CLASS,
        C::Interface => L::INTERFACE,
        C::Module => L::MODULE,
        C::Property => L::PROPERTY,
        C::Unit => L::UNIT,
        C::Value => L::VALUE,
        C::Enum => L::ENUM,
        C::Keyword => L::KEYWORD,
        C::Snippet => L::SNIPPET,
        C::Color => L::COLOR,
        C::File => L::FILE,
        C::Reference => L::REFERENCE,
        C::Folder => L::FOLDER,
        C::EnumMember => L::ENUM_MEMBER,
        C::Constant => L::CONSTANT,
        C::Struct => L::STRUCT,
        C::Event => L::EVENT,
        C::Operator => L::OPERATOR,
        C::TypeParameter => L::TYPE_PARAMETER,
    }
}

// ---------------------------------------------------------------- markup

pub fn markup_content(m: lsp::MarkupContent) -> Markup {
    let kind = match m.kind {
        lsp::MarkupKind::Markdown => "markdown",
        lsp::MarkupKind::PlainText => "plaintext",
    };
    Markup { kind: kind.into(), value: m.value }
}

pub fn documentation(d: lsp::Documentation) -> Option<Markup> {
    let m = match d {
        lsp::Documentation::String(s) => Markup { kind: "plaintext".into(), value: s },
        lsp::Documentation::MarkupContent(m) => markup_content(m),
    };
    (!m.value.trim().is_empty()).then_some(m)
}

fn lsp_documentation(m: &Markup) -> lsp::Documentation {
    lsp::Documentation::MarkupContent(lsp::MarkupContent {
        kind: if m.kind == "markdown" { lsp::MarkupKind::Markdown } else { lsp::MarkupKind::PlainText },
        value: m.value.clone(),
    })
}

fn marked_string(m: lsp::MarkedString) -> String {
    match m {
        lsp::MarkedString::String(s) => s,
        lsp::MarkedString::LanguageString(ls) => format!("```{}\n{}\n```", ls.language, ls.value),
    }
}

pub fn hover(conv: &Conv, path: &Path, h: lsp::Hover) -> Option<Hover> {
    let contents = match h.contents {
        lsp::HoverContents::Scalar(m) => Markup { kind: "markdown".into(), value: marked_string(m) },
        lsp::HoverContents::Array(ms) => Markup {
            kind: "markdown".into(),
            value: ms.into_iter().map(marked_string).filter(|s| !s.trim().is_empty()).collect::<Vec<_>>().join("\n\n"),
        },
        lsp::HoverContents::Markup(m) => markup_content(m),
    };
    if contents.value.trim().is_empty() {
        return None;
    }
    Some(Hover { contents, range: h.range.map(|r| conv.range(path, r)), image: None })
}

// ---------------------------------------------------------------- completion

/// Applies `CompletionList.itemDefaults` (LSP 3.17) to a raw item.
pub fn apply_item_defaults(item: &mut Value, defaults: Option<&Value>) {
    let (Some(defaults), Some(obj)) = (defaults.and_then(Value::as_object), item.as_object_mut()) else { return };
    for key in ["commitCharacters", "insertTextFormat", "insertTextMode", "data"] {
        if let Some(v) = defaults.get(key)
            && !obj.contains_key(key)
        {
            obj.insert(key.into(), v.clone());
        }
    }
    if let Some(range) = defaults.get("editRange")
        && !obj.contains_key("textEdit")
    {
        let new_text = obj
            .get("textEditText")
            .or_else(|| obj.get("insertText"))
            .or_else(|| obj.get("label"))
            .cloned()
            .unwrap_or_default();
        let edit = if range.get("insert").is_some() {
            serde_json::json!({ "newText": new_text, "insert": range["insert"], "replace": range["replace"] })
        } else {
            serde_json::json!({ "newText": new_text, "range": range })
        };
        obj.insert("textEdit".into(), edit);
    }
}

/// Parses a `textDocument/completion` result (array, list, or null).
pub fn parse_completion_response(v: Value) -> (bool, Vec<lsp::CompletionItem>) {
    let (incomplete, items, defaults) = match v {
        Value::Array(items) => (false, items, None),
        Value::Object(mut o) => {
            let incomplete = o.get("isIncomplete").and_then(Value::as_bool).unwrap_or(false);
            let items = match o.remove("items") {
                Some(Value::Array(a)) => a,
                _ => Vec::new(),
            };
            (incomplete, items, o.remove("itemDefaults"))
        }
        _ => (false, Vec::new(), None),
    };
    let items = items
        .into_iter()
        .filter_map(|mut item| {
            apply_item_defaults(&mut item, defaults.as_ref());
            serde_json::from_value(item).map_err(|e| tracing::debug!("skipping completion item: {e}")).ok()
        })
        .collect();
    (incomplete, items)
}

pub fn completion_item(conv: &Conv, path: &Path, item: lsp::CompletionItem, server: ServerId) -> CompletionItem {
    let mut out = CompletionItem {
        label: item.label.clone(),
        label_detail: None,
        label_description: None,
        detail: None,
        kind: None,
        documentation: None,
        sort_text: None,
        filter_text: None,
        preselect: false,
        deprecated: false,
        insert_text: String::new(),
        is_snippet: false,
        replace_range: None,
        replace_range_tab: None,
        additional_edits: Vec::new(),
        commit_characters: Vec::new(),
        command: None,
        data: None,
        server,
        distance: None,
    };
    overlay_completion(conv, path, &mut out, item, true);
    out
}

/// Writes the fields present in `item` onto `out`. With `full`, absent fields
/// reset to defaults (fresh items); otherwise they keep `out`'s values (resolve).
pub fn overlay_completion(conv: &Conv, path: &Path, out: &mut CompletionItem, item: lsp::CompletionItem, full: bool) {
    let lsp::CompletionItem {
        label,
        label_details,
        kind,
        detail,
        documentation: docs,
        deprecated,
        preselect,
        sort_text,
        filter_text,
        insert_text,
        insert_text_format,
        text_edit,
        additional_text_edits,
        command: cmd,
        commit_characters,
        data,
        tags,
        ..
    } = item;
    let description = label_details.as_ref().and_then(|d| d.description.clone());
    if let Some(d) = label_details.and_then(|d| d.detail) {
        out.label_detail = Some(d);
    }
    if let Some(d) = description.clone() {
        out.label_description = Some(d);
    }
    if let Some(d) = detail.or(description) {
        out.detail = Some(d);
    }
    if let Some(k) = kind.and_then(completion_kind) {
        out.kind = Some(k);
    }
    if let Some(d) = docs.and_then(documentation) {
        out.documentation = Some(d);
    }
    if sort_text.is_some() || full {
        out.sort_text = sort_text;
    }
    if filter_text.is_some() || full {
        out.filter_text = filter_text;
    }
    if let Some(p) = preselect {
        out.preselect = p;
    }
    let tagged_deprecated = tags.is_some_and(|t| t.contains(&lsp::CompletionItemTag::DEPRECATED));
    if deprecated.is_some() || tagged_deprecated || full {
        out.deprecated = deprecated.unwrap_or(false) || tagged_deprecated;
    }
    let has_insert = text_edit.is_some() || insert_text.is_some();
    if has_insert || full {
        out.is_snippet = insert_text_format == Some(lsp::InsertTextFormat::SNIPPET);
        match text_edit {
            Some(lsp::CompletionTextEdit::Edit(e)) => {
                out.replace_range = Some(conv.range(path, e.range));
                out.replace_range_tab = None;
                out.insert_text = e.new_text;
            }
            Some(lsp::CompletionTextEdit::InsertAndReplace(e)) => {
                let insert = conv.range(path, e.insert);
                let replace = conv.range(path, e.replace);
                out.replace_range = Some(insert);
                out.replace_range_tab = (replace != insert).then_some(replace);
                out.insert_text = e.new_text;
            }
            None => {
                out.replace_range = None;
                out.replace_range_tab = None;
                out.insert_text = insert_text.unwrap_or(label);
            }
        }
    }
    if let Some(edits) = additional_text_edits {
        out.additional_edits = conv.text_edits(path, edits);
    } else if full {
        out.additional_edits.clear();
    }
    if let Some(c) = commit_characters {
        out.commit_characters = c;
    }
    if let Some(c) = cmd {
        out.command = Some(command(c));
    }
    if data.is_some() || full {
        out.data = data;
    }
}

/// Rebuilds the server-side item for `completionItem/resolve`.
pub fn lsp_completion_item(text: &DocText, enc: Encoding, item: &CompletionItem) -> lsp::CompletionItem {
    let text_edit = item.replace_range.map(|insert| match item.replace_range_tab {
        Some(replace) => lsp::CompletionTextEdit::InsertAndReplace(lsp::InsertReplaceEdit {
            new_text: item.insert_text.clone(),
            insert: lsp_range(text, enc, insert),
            replace: lsp_range(text, enc, replace),
        }),
        None => lsp::CompletionTextEdit::Edit(lsp::TextEdit {
            range: lsp_range(text, enc, insert),
            new_text: item.insert_text.clone(),
        }),
    });
    lsp::CompletionItem {
        label: item.label.clone(),
        label_details: (item.label_detail.is_some() || item.label_description.is_some()).then(|| {
            lsp::CompletionItemLabelDetails {
                detail: item.label_detail.clone(),
                description: item.label_description.clone(),
            }
        }),
        kind: item.kind.map(lsp_completion_kind),
        detail: item.detail.clone(),
        documentation: item.documentation.as_ref().map(lsp_documentation),
        deprecated: item.deprecated.then_some(true),
        preselect: item.preselect.then_some(true),
        sort_text: item.sort_text.clone(),
        filter_text: item.filter_text.clone(),
        insert_text: text_edit.is_none().then(|| item.insert_text.clone()),
        insert_text_format: Some(if item.is_snippet {
            lsp::InsertTextFormat::SNIPPET
        } else {
            lsp::InsertTextFormat::PLAIN_TEXT
        }),
        insert_text_mode: None,
        text_edit,
        additional_text_edits: (!item.additional_edits.is_empty())
            .then(|| item.additional_edits.iter().map(|e| lsp_text_edit(text, enc, e)).collect()),
        command: item.command.as_ref().map(lsp_command),
        commit_characters: (!item.commit_characters.is_empty()).then(|| item.commit_characters.clone()),
        data: item.data.clone(),
        tags: None,
    }
}

// ---------------------------------------------------------------- inline completion

/// `InlineCompletionList | InlineCompletionItem[] | null` → items (malformed ones skipped).
pub fn inline_completion_items(conv: &Conv, path: &Path, v: Value, server: ServerId) -> Vec<InlineCompletionItem> {
    let items = match v {
        Value::Array(a) => a,
        Value::Object(mut o) => match o.remove("items") {
            Some(Value::Array(a)) => a,
            _ => Vec::new(),
        },
        _ => Vec::new(),
    };
    items
        .into_iter()
        .filter_map(|it| {
            let insert_text = match it.get("insertText")? {
                Value::String(s) => s.clone(),
                Value::Object(o) if o.get("kind").and_then(Value::as_str) == Some("snippet") => {
                    snippet_text(o.get("value")?.as_str()?)
                }
                _ => return None,
            };
            let range = it
                .get("range")
                .and_then(|r| serde_json::from_value::<lsp::Range>(r.clone()).ok())
                .map(|r| conv.range(path, r));
            let filter_text = it.get("filterText").and_then(Value::as_str).map(str::to_owned);
            let cmd = it.get("command").and_then(|c| serde_json::from_value::<lsp::Command>(c.clone()).ok());
            Some(InlineCompletionItem { insert_text, range, filter_text, command: cmd.map(command), server })
        })
        .filter(|i| !i.insert_text.is_empty())
        .collect()
}

/// The text a snippet inserts with every placeholder at its default:
/// `foo(${1:a}, $2)$0` → `foo(a, )`; a choice takes its first option.
pub fn snippet_text(snippet: &str) -> String {
    fn parse(chars: &[char], i: &mut usize, out: &mut String, nested: bool) {
        while let Some(&ch) = chars.get(*i) {
            let next = chars.get(*i + 1).copied();
            match ch {
                '\\' if next.is_some() => {
                    out.extend(next);
                    *i += 2;
                }
                '}' if nested => {
                    *i += 1;
                    return;
                }
                '$' if next.is_some_and(|c| c.is_ascii_digit()) => {
                    *i += 1;
                    while chars.get(*i).is_some_and(char::is_ascii_digit) {
                        *i += 1;
                    }
                }
                '$' if next == Some('{') => {
                    *i += 2;
                    while chars.get(*i).is_some_and(|c| c.is_ascii_alphanumeric() || *c == '_') {
                        *i += 1;
                    }
                    match chars.get(*i) {
                        Some(':') => {
                            *i += 1;
                            parse(chars, i, out, true);
                        }
                        Some('|') => {
                            *i += 1;
                            let mut first = true;
                            while let Some(&c) = chars.get(*i).filter(|c| **c != '|') {
                                first &= c != ',';
                                if first {
                                    out.push(c);
                                }
                                *i += 1;
                            }
                            *i = (*i + 2).min(chars.len());
                        }
                        // `${1}`, or a variable without a default.
                        Some('}') => *i += 1,
                        _ => {}
                    }
                }
                _ => {
                    out.push(ch);
                    *i += 1;
                }
            }
        }
    }
    let chars: Vec<char> = snippet.chars().collect();
    let mut out = String::new();
    parse(&chars, &mut 0, &mut out, false);
    out
}

// ---------------------------------------------------------------- commands & actions

pub fn command(c: lsp::Command) -> Command {
    Command { title: c.title, command: c.command, arguments: c.arguments.unwrap_or_default() }
}

pub fn lsp_command(c: &Command) -> lsp::Command {
    lsp::Command {
        title: c.title.clone(),
        command: c.command.clone(),
        arguments: (!c.arguments.is_empty()).then(|| c.arguments.clone()),
    }
}

pub fn code_action(
    conv: &Conv,
    path: &Path,
    a: lsp::CodeActionOrCommand,
    server: ServerId,
    server_name: &str,
) -> CodeAction {
    match a {
        lsp::CodeActionOrCommand::Command(c) => CodeAction {
            title: c.title.clone(),
            diagnostics: Vec::new(),
            original_diagnostics: None,
            kind: None,
            is_preferred: false,
            disabled_reason: None,
            edit: None,
            command: Some(command(c)),
            data: None,
            server,
        },
        lsp::CodeActionOrCommand::CodeAction(a) => CodeAction {
            title: a.title,
            original_diagnostics: a.diagnostics.as_ref().and_then(|d| serde_json::to_string(d).ok()),
            diagnostics: a
                .diagnostics
                .unwrap_or_default()
                .into_iter()
                .map(|d| diagnostic(conv, path, d, server_name))
                .collect(),
            kind: a.kind.map(|k| k.as_str().to_owned()),
            is_preferred: a.is_preferred.unwrap_or(false),
            disabled_reason: a.disabled.map(|d| d.reason),
            edit: a.edit.map(|e| workspace_edit(conv, e)),
            command: a.command.map(command),
            data: a.data,
            server,
        },
    }
}

pub fn lsp_code_action(a: &CodeAction) -> lsp::CodeAction {
    lsp::CodeAction {
        title: a.title.clone(),
        kind: a.kind.clone().map(lsp::CodeActionKind::from),
        diagnostics: a.original_diagnostics.as_deref().and_then(|d| serde_json::from_str(d).ok()),
        edit: None,
        command: a.command.as_ref().map(lsp_command),
        is_preferred: a.is_preferred.then_some(true),
        disabled: a.disabled_reason.clone().map(|reason| lsp::CodeActionDisabled { reason }),
        data: a.data.clone(),
    }
}

/// Merges a resolved action into the original, keeping fields the server omitted.
pub fn merge_code_action(conv: &Conv, mut original: CodeAction, resolved: lsp::CodeAction) -> CodeAction {
    if let Some(e) = resolved.edit {
        original.edit = Some(workspace_edit(conv, e));
    }
    if let Some(c) = resolved.command {
        original.command = Some(command(c));
    }
    if resolved.data.is_some() {
        original.data = resolved.data;
    }
    if let Some(d) = resolved.disabled {
        original.disabled_reason = Some(d.reason);
    }
    original
}

// ---------------------------------------------------------------- workspace edits

fn uri_path(uri: &lsp::Uri) -> Option<PathBuf> {
    let p = uri_to_path(uri.as_str());
    if p.is_none() {
        tracing::debug!("ignoring non-file URI {}", uri.as_str());
    }
    p
}

#[derive(Clone, PartialEq, Eq, PartialOrd, Ord)]
enum NotebookCell {
    /// basedpyright's internal name of a cell: the notebook's `file:` URI with the code-cell index.
    Index(usize),
    /// An open notebook's `vscode-notebook-cell:` URI: the cell's id.
    Id(String),
}

/// A notebook cell of a workspace edit, never the notebook's raw JSON: both basedpyright's
/// `file.ipynb#<code-cell-index>` and the `vscode-notebook-cell:` form of an open notebook.
fn notebook_cell(uri: &lsp::Uri) -> Option<(PathBuf, NotebookCell)> {
    let uri = uri.as_str();
    if let Some(rest) = uri.strip_prefix("vscode-notebook-cell:") {
        let (path, fragment) = rest.rsplit_once('#')?;
        let path = percent_encoding::percent_decode_str(path).decode_utf8().ok()?;
        if notebook_path(&path) {
            let id = percent_encoding::percent_decode_str(fragment).decode_utf8().ok()?;
            return Some((PathBuf::from(path.as_ref()), NotebookCell::Id(id.into_owned())));
        }
        return None;
    }
    let (file, fragment) = uri.rsplit_once('#')?;
    if !file.get(..7).is_some_and(|scheme| scheme.eq_ignore_ascii_case("file://")) {
        return None;
    }
    let path = uri_to_path(file)?;
    notebook_path(&path.to_string_lossy()).then_some((path, NotebookCell::Index(fragment.parse().ok()?)))
}

fn notebook_path(path: &str) -> bool {
    path.rsplit(['/', '\\'])
        .next()
        .and_then(|name| name.rsplit_once('.'))
        .is_some_and(|(_, e)| e.eq_ignore_ascii_case("ipynb"))
}

/// Notebook cell edits, grouped by notebook and, within it, by cell.
type NotebookEdits = BTreeMap<PathBuf, BTreeMap<NotebookCell, Vec<lsp::TextEdit>>>;

/// Turns a server's cell edits into one edit that rewrites the notebook's JSON: each cell's ranges
/// are in that cell's source, so they are applied to the cell (validated to still parse as a
/// notebook), never to the raw JSON coordinates the lossy `uri_to_path` would otherwise give.
fn notebook_file_edit(
    enc: Encoding,
    path: &Path,
    cells: BTreeMap<NotebookCell, Vec<lsp::TextEdit>>,
) -> Result<FileEdit, String> {
    let before = std::fs::read_to_string(path).map_err(|e| e.to_string())?;
    let mut notebook =
        ide_notebook::NotebookDocument::from_text(path.to_owned(), before.clone()).map_err(|e| e.message)?;
    let snapshot = notebook.snapshot();
    let code: Vec<&ide_notebook::NotebookCell> = snapshot.cells.iter().filter(|c| c.cell_type == "code").collect();
    for (cell, edits) in cells {
        let cell = match &cell {
            NotebookCell::Index(index) => *code.get(*index).ok_or_else(|| format!("code cell {index} gone"))?,
            NotebookCell::Id(id) => {
                snapshot.cells.iter().find(|c| &c.id == id).ok_or_else(|| format!("cell {id} gone"))?
            }
        };
        let source = DocText::new(&cell.source);
        if edits
            .iter()
            .any(|e| [e.range.start, e.range.end].into_iter().any(|p| p.line as usize >= source.line_count()))
        {
            return Err(format!("an edit is outside cell {}", cell.id));
        }
        let edits: Vec<TextEdit> = edits
            .into_iter()
            .map(|e| TextEdit {
                range: Range::new(source.lsp_to_ide(enc, e.range.start), source.lsp_to_ide(enc, e.range.end)),
                new_text: e.new_text,
            })
            .collect();
        let mut changed = ide_text::Document::new(&cell.source);
        changed.apply_edits(&edits).map_err(|e| e.message)?;
        let version = notebook.version();
        notebook
            .edit(version, ide_notebook::NotebookEdit::SetSource { cell: cell.id.clone(), source: changed.text() })
            .map_err(|e| e.message)?;
    }
    let after = notebook.to_text();
    ide_notebook::NotebookDocument::from_text(path.to_owned(), after.clone()).map_err(|e| e.message)?;
    let original = ide_text::Document::new(&before);
    let end = original.offset_to_pos(original.len_utf16());
    Ok(FileEdit::Edit {
        path: path.into(),
        edits: vec![TextEdit { range: Range::new(Pos::default(), end), new_text: after }],
        version: None,
    })
}

pub fn workspace_edit(conv: &Conv, e: lsp::WorkspaceEdit) -> WorkspaceEdit {
    let mut files = Vec::new();
    let mut notebooks = NotebookEdits::new();
    let doc_edit = |files: &mut Vec<FileEdit>, notebooks: &mut NotebookEdits, e: lsp::TextDocumentEdit| {
        let edits: Vec<lsp::TextEdit> = e
            .edits
            .into_iter()
            .map(|e| match e {
                lsp::OneOf::Left(e) => e,
                lsp::OneOf::Right(a) => a.text_edit,
            })
            .collect();
        if let Some((path, cell)) = notebook_cell(&e.text_document.uri) {
            notebooks.entry(path).or_default().entry(cell).or_default().extend(edits);
            return;
        }
        let Some(path) = uri_path(&e.text_document.uri) else { return };
        let edits = edits.into_iter().map(|e| conv.text_edit(&path, e)).collect();
        let version = e.text_document.version.map(|v| match &conv.map_version {
            Some(map) => map(&path, v),
            None => v,
        });
        files.push(FileEdit::Edit { path: path.into(), edits, version });
    };
    if let Some(changes) = e.document_changes {
        match changes {
            lsp::DocumentChanges::Edits(edits) => {
                edits.into_iter().for_each(|e| doc_edit(&mut files, &mut notebooks, e))
            }
            lsp::DocumentChanges::Operations(ops) => {
                for op in ops {
                    match op {
                        lsp::DocumentChangeOperation::Edit(e) => doc_edit(&mut files, &mut notebooks, e),
                        // An operation its `ignoreIfExists` / `ignoreIfNotExists` makes a no-op is
                        // left out (vtsls' extractions "create" the file they then edit).
                        lsp::DocumentChangeOperation::Op(lsp::ResourceOp::Create(c)) => {
                            if let Some(path) = uri_path(&c.uri) {
                                let overwrite = c.options.as_ref().and_then(|o| o.overwrite).unwrap_or(false);
                                let ignore = c.options.and_then(|o| o.ignore_if_exists).unwrap_or(false);
                                if !(ignore && !overwrite && path.exists()) {
                                    files.push(FileEdit::Create { path: path.into(), overwrite });
                                }
                            }
                        }
                        lsp::DocumentChangeOperation::Op(lsp::ResourceOp::Rename(r)) => {
                            if let (Some(from), Some(to)) = (uri_path(&r.old_uri), uri_path(&r.new_uri)) {
                                let o = r.options.as_ref();
                                let overwrite = o.and_then(|o| o.overwrite).unwrap_or(false);
                                let ignore = o.and_then(|o| o.ignore_if_exists).unwrap_or(false);
                                if !(ignore && !overwrite && to.exists()) {
                                    files.push(FileEdit::Rename { from: from.into(), to: to.into() });
                                }
                            }
                        }
                        lsp::DocumentChangeOperation::Op(lsp::ResourceOp::Delete(d)) => {
                            if let Some(path) = uri_path(&d.uri) {
                                let recursive = d.options.as_ref().and_then(|o| o.recursive).unwrap_or(false);
                                let ignore = d.options.and_then(|o| o.ignore_if_not_exists).unwrap_or(false);
                                if !(ignore && !path.exists()) {
                                    files.push(FileEdit::Delete { path: path.into(), recursive });
                                }
                            }
                        }
                    }
                }
            }
        }
    } else if let Some(changes) = e.changes {
        let mut changes: Vec<_> = changes.into_iter().collect();
        changes.sort_by(|a, b| a.0.as_str().cmp(b.0.as_str()));
        for (uri, edits) in changes {
            if let Some((path, cell)) = notebook_cell(&uri) {
                notebooks.entry(path).or_default().entry(cell).or_default().extend(edits);
            } else if let Some(path) = uri_path(&uri) {
                let edits = conv.text_edits(&path, edits);
                files.push(FileEdit::Edit { path: path.into(), edits, version: None });
            }
        }
    }
    for (path, cells) in notebooks {
        match notebook_file_edit(conv.enc, &path, cells) {
            Ok(edit) => files.push(edit),
            Err(error) => tracing::warn!("ignoring invalid notebook edit for {}: {error}", path.display()),
        }
    }
    let mut edit = WorkspaceEdit { files, ..Default::default() };
    if let Some(map) = &conv.map_edit {
        map(&mut edit);
    }
    edit.deduplicate();
    edit
}

/// Adds the changes of `extra`, another server's edit for the same request, to
/// `edit` where they leave its own alone: what only the other server sees
/// (Angular templates next to vtsls's TypeScript).
pub fn merge_workspace_edit(edit: &mut WorkspaceEdit, extra: WorkspaceEdit) {
    edit.preconditions.extend(extra.preconditions);
    let overlap =
        |a: &TextEdit, b: &TextEdit| a.range == b.range || (a.range.start < b.range.end && b.range.start < a.range.end);
    for file in extra.files {
        let FileEdit::Edit { path, edits, version } = file else {
            if !edit.files.contains(&file) {
                edit.files.push(file);
            }
            continue;
        };
        let own = edit.files.iter_mut().find_map(|f| match f {
            FileEdit::Edit { path: p, edits, version } if *p == path => Some((edits, version)),
            _ => None,
        });
        match own {
            Some((own, own_version)) => {
                // Conflicting versions cannot describe one consistent edit. Keep both
                // operations so transaction preflight rejects them instead of dropping a guard.
                if own_version.is_some() && version.is_some() && *own_version != version {
                    edit.files.push(FileEdit::Edit { path, edits, version });
                    continue;
                }
                *own_version = own_version.or(version);
                let added: Vec<TextEdit> = edits.into_iter().filter(|e| !own.iter().any(|o| overlap(o, e))).collect();
                if !added.is_empty() {
                    own.extend(added);
                    own.sort_by_key(|e| e.range.start);
                }
            }
            None => edit.files.push(FileEdit::Edit { path, edits, version }),
        }
    }
}

// ---------------------------------------------------------------- navigation

pub fn goto_response(conv: &Conv, r: lsp::GotoDefinitionResponse) -> Vec<Location> {
    let mut out: Vec<Location> = match r {
        lsp::GotoDefinitionResponse::Scalar(l) => conv.location(&l).into_iter().collect(),
        lsp::GotoDefinitionResponse::Array(ls) => ls.iter().filter_map(|l| conv.location(l)).collect(),
        lsp::GotoDefinitionResponse::Link(links) => links
            .into_iter()
            .filter_map(|l| conv.location(&lsp::Location::new(l.target_uri, l.target_selection_range)))
            .collect(),
    };
    dedup_locations(&mut out);
    out
}

/// Incremental location canonicalizer and deduplicator shared across whole-list
/// and streaming reference passes so each unique path is canonicalized at most once.
#[derive(Default)]
pub(crate) struct LocationDeduper {
    canonical: HashMap<ide_core::IpcPath, Option<PathBuf>>,
    seen: std::collections::HashSet<Location>,
}

impl LocationDeduper {
    /// Canonicalizes `location` (preserving Roslyn metadata source spellings) and
    /// returns `true` when this location has not been seen before.
    pub(crate) fn insert(&mut self, location: &mut Location) -> bool {
        let mut key = location.clone();
        if location.uri.is_none() {
            let real = self
                .canonical
                .entry(location.path.clone())
                .or_insert_with(|| ide_core::canonicalize(&location.path).ok());
            if let Some(real) = real {
                key.path = real.clone().into();
                if !roslyn_metadata_source(&location.path) || !roslyn_metadata_source(real) {
                    location.path = key.path.clone();
                }
            }
        }
        self.seen.insert(key)
    }
}

/// Canonicalizes ordinary file locations for project membership and collapses aliases. Roslyn's
/// generated metadata sources keep their spelling so Roslyn recognizes them when opened.
pub fn dedup_locations(v: &mut Vec<Location>) {
    let mut deduper = LocationDeduper::default();
    v.retain_mut(|location| deduper.insert(location));
}

fn roslyn_metadata_source(path: &Path) -> bool {
    path.ancestors().skip(1).any(|dir| {
        dir.parent().and_then(Path::file_name).is_some_and(|name| name == "MetadataAsSource")
            && dir
                .file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|id| id.len() == 32 && id.bytes().all(|byte| byte.is_ascii_hexdigit()))
    })
}

pub fn highlight(conv: &Conv, path: &Path, h: lsp::DocumentHighlight) -> Highlight {
    let kind = match h.kind {
        Some(lsp::DocumentHighlightKind::READ) => HighlightKind::Read,
        Some(lsp::DocumentHighlightKind::WRITE) => HighlightKind::Write,
        _ => HighlightKind::Text,
    };
    Highlight { range: conv.range(path, h.range), kind }
}

pub fn document_symbols(conv: &Conv, path: &Path, r: lsp::DocumentSymbolResponse) -> Vec<OutlineItem> {
    match r {
        lsp::DocumentSymbolResponse::Nested(syms) => syms.into_iter().map(|s| document_symbol(conv, path, s)).collect(),
        lsp::DocumentSymbolResponse::Flat(syms) => {
            let mut flat: Vec<OutlineItem> = syms
                .into_iter()
                .filter(|s| uri_target(s.location.uri.as_str()).0 == path)
                .map(|s| {
                    let range = conv.range(path, s.location.range);
                    OutlineItem {
                        name: s.name,
                        detail: s.container_name,
                        kind: symbol_kind(s.kind),
                        range,
                        selection_range: range,
                        children: Vec::new(),
                        visibility: None,
                        implements: None,
                        self_type: None,
                        flavor: None,
                    }
                })
                .collect();
            // Containers first: by start, then larger extent first.
            flat.sort_by(|a, b| a.range.start.cmp(&b.range.start).then(b.range.end.cmp(&a.range.end)));
            nest(flat)
        }
    }
}

fn document_symbol(conv: &Conv, path: &Path, s: lsp::DocumentSymbol) -> OutlineItem {
    OutlineItem {
        name: s.name,
        detail: s.detail.filter(|d| !d.is_empty()),
        kind: symbol_kind(s.kind),
        range: conv.range(path, s.range),
        selection_range: conv.range(path, s.selection_range),
        children: s.children.unwrap_or_default().into_iter().map(|c| document_symbol(conv, path, c)).collect(),
        visibility: None,
        implements: None,
        self_type: None,
        flavor: None,
    }
}

/// Builds a tree from flat items sorted by (start asc, end desc) using range containment.
fn nest(sorted: Vec<OutlineItem>) -> Vec<OutlineItem> {
    fn contains(outer: &Range, inner: &Range) -> bool {
        outer.start <= inner.start && inner.end <= outer.end && outer != inner
    }
    let mut roots: Vec<OutlineItem> = Vec::new();
    let mut stack: Vec<OutlineItem> = Vec::new();
    for item in sorted {
        while let Some(top) = stack.last() {
            if contains(&top.range, &item.range) {
                break;
            }
            let done = stack.pop().expect("non-empty");
            match stack.last_mut() {
                Some(parent) => parent.children.push(done),
                None => roots.push(done),
            }
        }
        stack.push(item);
    }
    while let Some(done) = stack.pop() {
        match stack.last_mut() {
            Some(parent) => parent.children.push(done),
            None => roots.push(done),
        }
    }
    roots
}

pub fn workspace_symbols(conv: &Conv, r: lsp::WorkspaceSymbolResponse) -> Vec<WorkspaceSymbol> {
    match r {
        lsp::WorkspaceSymbolResponse::Flat(syms) => syms
            .into_iter()
            .filter_map(|s| {
                Some(WorkspaceSymbol {
                    location: conv.location(&s.location)?,
                    name: s.name,
                    kind: symbol_kind(s.kind),
                    container: s.container_name,
                })
            })
            .collect(),
        lsp::WorkspaceSymbolResponse::Nested(syms) => syms
            .into_iter()
            .filter_map(|s| {
                let location = match s.location {
                    lsp::OneOf::Left(l) => conv.location(&l)?,
                    lsp::OneOf::Right(w) => {
                        let (path, uri) = uri_target(w.uri.as_str());
                        {
                            let loc = Location { path: path.into(), range: Range::default(), uri };
                            match &conv.map_location {
                                Some(map) => map(loc)?,
                                None => loc,
                            }
                        }
                    }
                };
                Some(WorkspaceSymbol { name: s.name, kind: symbol_kind(s.kind), container: s.container_name, location })
            })
            .collect(),
    }
}

fn is_word(c: char) -> bool {
    c.is_alphanumeric() || c == '_'
}

/// The first `(` or `[` right after a name (`Take(`, `Echo<T>(`, `Grid[`), else the label's start.
fn parameter_list_start(label: &str) -> usize {
    label
        .match_indices(['(', '['])
        .find(|(i, _)| label[..*i].chars().next_back().is_some_and(|c| is_word(c) || c == '>'))
        .map_or(0, |(i, _)| i)
}

/// Where the string parameter label `name` is in `label`, at or after `from`: as a whole word
/// (`a` is not the one in `max`), else anywhere.
fn find_parameter(label: &str, name: &str, from: usize) -> Option<usize> {
    let whole = |start: usize| {
        let glued = |a: Option<char>, b: Option<char>| a.is_some_and(is_word) && b.is_some_and(is_word);
        !glued(label[..start].chars().next_back(), name.chars().next())
            && !glued(name.chars().next_back(), label[start + name.len()..].chars().next())
    };
    let rest = &label[from..];
    let mut found = rest.match_indices(name).map(|(i, _)| from + i);
    found.find(|&start| whole(start)).or_else(|| rest.find(name).map(|i| from + i))
}

pub fn signature_help(conv_enc: Encoding, h: lsp::SignatureHelp) -> Option<SignatureHelp> {
    if h.signatures.is_empty() {
        return None;
    }
    let active_signature = h.active_signature.unwrap_or(0).min(h.signatures.len() as u32 - 1);
    let sig_active_param = h.signatures.get(active_signature as usize).and_then(|s| s.active_parameter);
    let active_parameter = sig_active_param.or(h.active_parameter).unwrap_or(0);
    let signatures = h
        .signatures
        .into_iter()
        .map(|s| {
            // Byte offset in the label: string labels are looked up from the parameter list on,
            // so a name in front of it isn't taken for the parameter.
            let mut search_from = parameter_list_start(&s.label);
            let parameters = s
                .parameters
                .unwrap_or_default()
                .into_iter()
                .map(|p| match p.label {
                    lsp::ParameterLabel::LabelOffsets([a, b]) => {
                        convert_offsets(&s.label, a as usize, b as usize, conv_enc)
                    }
                    lsp::ParameterLabel::Simple(name) => match find_parameter(&s.label, &name, search_from) {
                        Some(start) => {
                            search_from = start + name.len();
                            convert_offsets(&s.label, start, search_from, Encoding::Utf8)
                        }
                        None => (0, 0),
                    },
                })
                .collect();
            Signature { label: s.label, documentation: s.documentation.and_then(documentation), parameters }
        })
        .collect();
    Some(SignatureHelp { signatures, active_signature, active_parameter })
}

// ---------------------------------------------------------------- decorations

pub fn inlay_hint(conv: &Conv, path: &Path, h: lsp::InlayHint) -> InlayHint {
    let tooltip_text = |t: lsp::InlayHintTooltip| match t {
        lsp::InlayHintTooltip::String(s) => s,
        lsp::InlayHintTooltip::MarkupContent(m) => m.value,
    };
    let (label, parts) = match h.label {
        lsp::InlayHintLabel::String(s) => (s, Vec::new()),
        lsp::InlayHintLabel::LabelParts(parts) => {
            let label = parts.iter().map(|p| p.value.as_str()).collect();
            let parts = parts
                .into_iter()
                .map(|p| InlayLabelPart {
                    value: p.value,
                    tooltip: p.tooltip.map(|t| match t {
                        lsp::InlayHintLabelPartTooltip::String(s) => s,
                        lsp::InlayHintLabelPartTooltip::MarkupContent(m) => m.value,
                    }),
                    location: p.location.as_ref().and_then(|l| conv.location(l)),
                })
                .collect();
            (label, parts)
        }
    };
    let kind = match h.kind {
        Some(lsp::InlayHintKind::TYPE) => InlayKind::Type,
        Some(lsp::InlayHintKind::PARAMETER) => InlayKind::Parameter,
        _ => InlayKind::Other,
    };
    let tooltip = h.tooltip.map(tooltip_text);
    let text_edits = conv.text_edits(path, h.text_edits.unwrap_or_default());
    InlayHint {
        position: conv.pos(path, h.position),
        label,
        kind,
        padding_left: h.padding_left.unwrap_or(false),
        padding_right: h.padding_right.unwrap_or(false),
        tooltip,
        parts,
        text_edits,
    }
}

/// Decodes relative semantic token data into absolute UTF-16 quintuples, sorted by position.
/// Deltas are read as signed because some servers (JDT LS) emit tokens out of order; tokens that
/// land before the document start are dropped and exact duplicates removed.
pub fn decode_semantic_tokens(data: &[i64], enc: Encoding, text: Option<&DocText>) -> Vec<u32> {
    // Most servers emit tokens in document order: collect straight into the flat output, dropping
    // exact adjacent duplicates — what the stable sort + dedup below does on ordered input.
    let mut out: Vec<u32> = Vec::with_capacity(data.len() / 5 * 5);
    let mut prev_key = None;
    for token in semantic_token_quints(data, enc, text) {
        let key = (token[0], token[1]);
        if prev_key.is_some_and(|prev| key < prev) {
            // Out-of-order (JDT LS): decode again and sort stably, as before.
            let mut tokens: Vec<[u32; 5]> = semantic_token_quints(data, enc, text).collect();
            tokens.sort_by_key(|t| (t[0], t[1]));
            tokens.dedup();
            return tokens.into_flattened();
        }
        prev_key = Some(key);
        if !out.ends_with(&token) {
            out.extend_from_slice(&token);
        }
    }
    out
}

fn semantic_token_quints<'a>(
    data: &'a [i64],
    enc: Encoding,
    text: Option<&'a DocText>,
) -> impl Iterator<Item = [u32; 5]> + 'a {
    let (mut line, mut start) = (0i64, 0i64);
    data.as_chunks::<5>().0.iter().filter_map(move |&[dl, ds, len, ty, mods]| {
        if dl == 0 {
            start = start.saturating_add(ds);
        } else {
            line = line.saturating_add(dl);
            start = ds;
        }
        let (Ok(line), Ok(start), Ok(len)) = (u32::try_from(line), u32::try_from(start), u32::try_from(len)) else {
            return None;
        };
        let (col, len16) = match (enc, text) {
            (Encoding::Utf16, _) | (_, None) => (start, len),
            (_, Some(t)) => {
                let (a, b) = convert_offsets(t.line(line as usize), start as usize, start as usize + len as usize, enc);
                (a, b - a)
            }
        };
        Some([line, col, len16, ty as u32, mods as u32])
    })
}

/// Applies a `SemanticTokensDelta`'s `edits` to the raw (relative) data they were computed
/// from. `None` when an edit is malformed, overlaps another or falls outside `base`.
pub fn apply_semantic_token_edits(base: &[i64], edits: &[Value]) -> Option<Vec<i64>> {
    let mut parsed = Vec::with_capacity(edits.len());
    for edit in edits {
        let start = usize::try_from(edit.get("start")?.as_u64()?).ok()?;
        let delete = usize::try_from(edit.get("deleteCount")?.as_u64()?).ok()?;
        let data = match edit.get("data") {
            None | Some(Value::Null) => &[][..],
            Some(Value::Array(a)) => a.as_slice(),
            Some(_) => return None,
        };
        parsed.push((start, delete, data));
    }
    parsed.sort_by_key(|&(start, ..)| start);
    let inserted: usize = parsed.iter().map(|(_, _, d)| d.len()).sum();
    let mut out = Vec::with_capacity(base.len() + inserted);
    let mut at = 0;
    for (start, delete, data) in parsed {
        if start < at || start.checked_add(delete)? > base.len() {
            return None;
        }
        out.extend_from_slice(&base[at..start]);
        for n in data {
            out.push(n.as_i64()?);
        }
        at = start + delete;
    }
    out.extend_from_slice(&base[at..]);
    Some(out)
}

pub fn code_lens(conv: &Conv, path: &Path, l: lsp::CodeLens) -> CodeLens {
    CodeLens { range: conv.range(path, l.range), command: l.command.map(command) }
}

pub fn document_link(conv: &Conv, path: &Path, l: lsp::DocumentLink) -> Option<DocumentLink> {
    let target = l.target?;
    let target = target.as_str();
    let (file, url) = match uri_to_path(target) {
        Some(p) => (Some(p), None),
        None => (None, Some(target.to_owned())),
    };
    let fragment = file
        .as_ref()
        .and_then(|_| target.split_once('#'))
        .map(|(_, f)| percent_encoding::percent_decode_str(f).decode_utf8_lossy().into_owned())
        .filter(|f| !f.is_empty());
    Some(DocumentLink {
        range: conv.range(path, l.range),
        path: file.map(Into::into),
        fragment,
        url,
        tooltip: l.tooltip,
    })
}

pub fn document_color(conv: &Conv, path: &Path, server: ServerId, c: lsp::ColorInformation) -> DocumentColor {
    let unit = |v: f32| if v.is_finite() { v.clamp(0.0, 1.0) } else { 0.0 };
    DocumentColor {
        range: conv.range(path, c.range),
        red: unit(c.color.red),
        green: unit(c.color.green),
        blue: unit(c.color.blue),
        alpha: unit(c.color.alpha),
        server,
        resource: false,
    }
}

/// Without its own edit, a presentation's label replaces the color.
pub fn color_presentation(conv: &Conv, path: &Path, range: Range, p: lsp::ColorPresentation) -> ColorPresentation {
    let main = match p.text_edit {
        Some(e) => conv.text_edit(path, e),
        None => TextEdit { range, new_text: p.label.clone() },
    };
    let mut edits = vec![main];
    edits.extend(conv.text_edits(path, p.additional_text_edits.unwrap_or_default()));
    ColorPresentation { label: p.label, edits }
}

pub fn call_item(conv: &Conv, item: &lsp::CallHierarchyItem, from_ranges: Vec<Range>) -> Option<HierarchyItem> {
    let (path, uri) = uri_target(item.uri.as_str());
    Some(HierarchyItem {
        name: item.name.clone(),
        kind: symbol_kind(item.kind),
        detail: item.detail.clone(),
        range: conv.range(&path, item.range),
        selection_range: conv.range(&path, item.selection_range),
        path: path.into(),
        uri,
        from_ranges,
        from_path: None,
    })
}

/// A `TypeHierarchyItem` from JSON; `tags` is dropped since lsp-types expects
/// a single tag where the protocol (and jdtls) sends an array.
pub fn type_item_from_json(value: &serde_json::Value) -> Option<lsp::TypeHierarchyItem> {
    let mut v = value.clone();
    if let Some(o) = v.as_object_mut() {
        o.remove("tags");
    }
    serde_json::from_value(v).ok()
}

pub fn type_item(conv: &Conv, item: &lsp::TypeHierarchyItem) -> Option<HierarchyItem> {
    let (path, uri) = uri_target(item.uri.as_str());
    Some(HierarchyItem {
        name: item.name.clone(),
        kind: symbol_kind(item.kind),
        detail: item.detail.clone(),
        range: conv.range(&path, item.range),
        selection_range: conv.range(&path, item.selection_range),
        path: path.into(),
        uri,
        from_ranges: Vec::new(),
        from_path: None,
    })
}

// ---------------------------------------------------------------- diagnostics

pub fn diagnostic(conv: &Conv, path: &Path, d: lsp::Diagnostic, server_name: &str) -> Diagnostic {
    let severity = match d.severity {
        Some(lsp::DiagnosticSeverity::WARNING) => Severity::Warning,
        Some(lsp::DiagnosticSeverity::INFORMATION) => Severity::Info,
        Some(lsp::DiagnosticSeverity::HINT) => Severity::Hint,
        _ => Severity::Error,
    };
    let tags = d.tags.unwrap_or_default();
    // svelte-language-server reports an unused selector without the tag; IDEA greys it as unused code.
    let unused_selector = d.source.as_deref() == Some("svelte")
        && matches!(&d.code, Some(lsp::NumberOrString::String(c)) if c == "css_unused_selector" || c == "css-unused-selector");
    Diagnostic {
        range: conv.range(path, d.range),
        severity,
        message: d.message,
        source: Some(d.source.unwrap_or_else(|| server_name.to_owned())),
        code: d.code.map(|c| match c {
            lsp::NumberOrString::Number(n) => n.to_string(),
            lsp::NumberOrString::String(s) => s,
        }),
        unnecessary: unused_selector || tags.contains(&lsp::DiagnosticTag::UNNECESSARY),
        deprecated: tags.contains(&lsp::DiagnosticTag::DEPRECATED),
        server: Some(server_name.to_owned()),
    }
}

pub fn ranges_overlap(a: lsp::Range, b: lsp::Range) -> bool {
    let key = |p: lsp::Position| (p.line, p.character);
    key(a.start) <= key(b.end) && key(b.start) <= key(a.end)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn positions_are_saturated_to_u32_and_nothing_else_changes() {
        let mut value = json!({
            "range": { "start": { "line": -1, "character": 2.5 }, "end": { "line": f64::MAX, "character": 7 } },
            "position": { "line": 4_294_967_296_u64, "character": 3 },
            "foldingRange": { "startLine": 1e10, "endLine": 2 },
            "data": { "line": -1, "character": 0.5 },
        });
        clamp_positions(&mut value);
        assert_eq!(
            value,
            json!({
                "range": { "start": { "line": 0, "character": 2 }, "end": { "line": u32::MAX, "character": 7 } },
                "position": { "line": u32::MAX, "character": 3 },
                "foldingRange": { "startLine": 1e10, "endLine": 2 },
                "data": { "line": -1, "character": 0.5 },
            })
        );
    }

    #[test]
    fn code_action_diagnostics_use_ide_coordinates_and_round_trip_for_resolve() {
        let path = Path::new("/go.mod");
        let conv = Conv::new(Encoding::Utf8, |_| Some(Arc::new(DocText::new("😀 dependency"))));
        let raw: lsp::Diagnostic = serde_json::from_value(json!({
            "range": { "start": { "line": 0, "character": 5 }, "end": { "line": 0, "character": 15 } },
            "message": "github.com/sergi/go-diff is not used in this module",
            "severity": 2,
            "code": 123,
            "source": "go mod tidy",
            "data": { "fix": "remove" }
        }))
        .unwrap();
        let incoming = lsp::CodeAction {
            title: "Remove dependency: github.com/sergi/go-diff".into(),
            diagnostics: Some(vec![raw.clone()]),
            ..Default::default()
        };
        let action = code_action(&conv, path, lsp::CodeActionOrCommand::CodeAction(incoming), ServerId(1), "gopls");
        assert_eq!(action.diagnostics, vec![diagnostic(&conv, path, raw.clone(), "gopls")]);
        assert_eq!(action.diagnostics[0].range, Range::new(Pos::new(0, 3), Pos::new(0, 13)));
        assert_eq!(action.diagnostics[0].code.as_deref(), Some("123"));
        let action: CodeAction = serde_json::from_value(serde_json::to_value(action).unwrap()).unwrap();
        assert_eq!(lsp_code_action(&action).diagnostics, Some(vec![raw.clone()]));
        let resolved = merge_code_action(&conv, action, lsp::CodeAction::default());
        assert_eq!(lsp_code_action(&resolved).diagnostics, Some(vec![raw]));
        assert_eq!(resolved.diagnostics.len(), 1);
    }

    #[test]
    fn code_actions_without_diagnostics_keep_them_absent_for_resolve() {
        let conv = Conv::utf16();
        for incoming in [
            lsp::CodeActionOrCommand::CodeAction(lsp::CodeAction { title: "Fix".into(), ..Default::default() }),
            lsp::CodeActionOrCommand::Command(lsp::Command {
                title: "Fix".into(),
                command: "fix".into(),
                arguments: None,
            }),
        ] {
            let action = code_action(&conv, Path::new("/a"), incoming, ServerId(1), "srv");
            assert!(action.diagnostics.is_empty());
            assert!(lsp_code_action(&action).diagnostics.is_none());
        }
        let raw = lsp::Diagnostic::new_simple(lsp::Range::default(), "problem".into());
        let expected = diagnostic(&conv, Path::new("/a"), raw.clone(), "srv");
        let action = code_action(
            &conv,
            Path::new("/a"),
            lsp::CodeActionOrCommand::CodeAction(lsp::CodeAction {
                diagnostics: Some(vec![raw]),
                ..Default::default()
            }),
            ServerId(1),
            "srv",
        );
        assert_eq!(action.diagnostics, vec![expected]);
        assert_eq!(action.diagnostics[0].source.as_deref(), Some("srv"));
    }

    #[test]
    fn merged_rename_edits_keep_the_first_servers_ones() {
        let edit = |l: u32, c: u32, text: &str| TextEdit {
            range: Range::new(Pos::new(l, c), Pos::new(l, c + 5)),
            new_text: text.into(),
        };
        let file =
            |p: &str, edits: Vec<TextEdit>| FileEdit::Edit { path: PathBuf::from(p).into(), edits, version: None };
        // vtsls renames a shorthand property with an alias; the Angular server
        // renames it plainly and adds the template.
        let mut merged = WorkspaceEdit {
            files: vec![file("/a.ts", vec![edit(3, 2, "items: entries"), edit(9, 4, "entries")])],
            ..Default::default()
        };
        let angular = WorkspaceEdit {
            files: vec![
                file("/a.ts", vec![edit(9, 4, "entries"), edit(3, 2, "entries"), edit(1, 14, "entries")]),
                file("/a.html", vec![edit(0, 7, "entries")]),
            ],
            ..Default::default()
        };
        merge_workspace_edit(&mut merged, angular);
        assert_eq!(
            merged.files,
            [
                file("/a.ts", vec![edit(1, 14, "entries"), edit(3, 2, "items: entries"), edit(9, 4, "entries")]),
                file("/a.html", vec![edit(0, 7, "entries")]),
            ]
        );
    }

    #[test]
    fn snippet_text_takes_placeholder_defaults() {
        assert_eq!(snippet_text("foo(${1:a}, $2)$0"), "foo(a, )");
        assert_eq!(snippet_text("${1:outer ${2:inner}} \\$x ${3|one,two|}${TM_FILENAME}"), "outer inner $x one");
        assert_eq!(snippet_text("plain"), "plain");
    }

    #[test]
    fn inline_completion_shapes() {
        let conv = Conv::utf16();
        let path = Path::new("/a.rs");
        let list = inline_completion_items(&conv, path, json!([{ "insertText": "x" }]), ServerId(1));
        assert_eq!(list.len(), 1);
        assert!(inline_completion_items(&conv, path, Value::Null, ServerId(1)).is_empty());
        assert!(
            inline_completion_items(&conv, path, json!({ "items": [{ "label": "no text" }] }), ServerId(1)).is_empty()
        );
    }

    fn p(l: u32, c: u32) -> Pos {
        Pos::new(l, c)
    }

    #[test]
    fn type_hierarchy_items_accept_tag_arrays() {
        let r = json!({ "start": { "line": 2, "character": 13 }, "end": { "line": 2, "character": 16 } });
        let item = json!({
            "name": "Base", "kind": 5, "tags": [1], "uri": "file:///p/Base.java",
            "range": r, "selectionRange": r, "data": { "element": "=x" }
        });
        let parsed = type_item_from_json(&item).expect("parsed");
        assert_eq!(parsed.name, "Base");
        assert!(type_item_from_json(&json!({ "name": "x" })).is_none());
    }

    #[test]
    fn locations_keep_virtual_targets() {
        let conv = Conv::utf16();
        let jdt = "jdt://contents/a.jar/p/C.class?=x/%5C/a.jar%3Cp%28C.class";
        let range = lsp::Range::new(lsp::Position::new(1, 2), lsp::Position::new(1, 5));
        let links = lsp::GotoDefinitionResponse::Link(vec![lsp::LocationLink {
            origin_selection_range: None,
            target_uri: jdt.parse().unwrap(),
            target_range: range,
            target_selection_range: range,
        }]);
        let locs = goto_response(&conv, links);
        assert_eq!(
            locs,
            vec![Location { path: jdt.into(), range: Range::new(p(1, 2), p(1, 5)), uri: Some(jdt.into()) }]
        );

        #[cfg(unix)]
        {
            let file = conv.location(&lsp::Location::new("file:///src/a.rs".parse().unwrap(), range)).unwrap();
            assert_eq!(file, Location::file(PathBuf::from("/src/a.rs"), Range::new(p(1, 2), p(1, 5))));
        }

        let item = lsp::TypeHierarchyItem {
            name: "C".into(),
            kind: lsp::SymbolKind::CLASS,
            tags: None,
            detail: None,
            uri: jdt.parse().unwrap(),
            range,
            selection_range: range,
            data: None,
        };
        let h = type_item(&conv, &item).unwrap();
        assert_eq!((h.path.into_path_buf(), h.uri.as_deref()), (PathBuf::from(jdt), Some(jdt)));

        // Flat document symbols of a virtual document match by URI.
        let flat = lsp::DocumentSymbolResponse::Flat(vec![
            #[allow(deprecated)]
            lsp::SymbolInformation {
                name: "C".into(),
                kind: lsp::SymbolKind::CLASS,
                tags: None,
                deprecated: None,
                location: lsp::Location::new(jdt.parse().unwrap(), range),
                container_name: None,
            },
        ]);
        assert_eq!(document_symbols(&conv, Path::new(jdt), flat).len(), 1);
    }

    #[test]
    fn completion_with_defaults_and_insert_replace() {
        let (incomplete, items) = parse_completion_response(json!({
            "isIncomplete": true,
            "itemDefaults": {
                "editRange": { "insert": {"start": {"line":0,"character":4}, "end": {"line":0,"character":6}},
                               "replace": {"start": {"line":0,"character":4}, "end": {"line":0,"character":9}} },
                "insertTextFormat": 2,
                "data": {"k": 1}
            },
            "items": [
                { "label": "println!", "kind": 3, "insertText": "println!($0)", "labelDetails": {"detail": "(…)", "description": "std"} },
                { "label": "bad", "kind": "not-a-number" },
                { "label": "x", "textEdit": {"range": {"start": {"line":0,"character":0}, "end": {"line":0,"character":1}}, "newText": "xx"},
                  "insertTextFormat": 1, "tags": [1], "data": {"own": true} }
            ]
        }));
        assert!(incomplete);
        assert_eq!(items.len(), 2);
        let conv = Conv::utf16();
        let path = Path::new("/a.rs");
        let a = completion_item(&conv, path, items[0].clone(), ServerId(1));
        assert_eq!(a.insert_text, "println!($0)");
        assert!(a.is_snippet);
        assert_eq!(a.label_detail.as_deref(), Some("(…)"));
        assert_eq!(a.label_description.as_deref(), Some("std"));
        assert_eq!(a.detail.as_deref(), Some("std"), "no `detail` from the server: the description stands in");
        assert_eq!(a.kind, Some(CompletionKind::Function));
        assert_eq!(a.replace_range, Some(Range::new(p(0, 4), p(0, 6))));
        assert_eq!(a.replace_range_tab, Some(Range::new(p(0, 4), p(0, 9))));
        assert_eq!(a.data, Some(json!({"k": 1})));
        let b = completion_item(&conv, path, items[1].clone(), ServerId(1));
        assert_eq!(b.insert_text, "xx");
        assert!(!b.is_snippet && b.deprecated);
        assert_eq!(b.replace_range_tab, None);
        assert_eq!(b.data, Some(json!({"own": true})));

        // Round trip for resolve.
        let text = DocText::new("let printl");
        let back = lsp_completion_item(&text, Encoding::Utf16, &a);
        assert_eq!(back.data, Some(json!({"k": 1})));
        assert!(matches!(back.text_edit, Some(lsp::CompletionTextEdit::InsertAndReplace(_))));
        let details = back.label_details.expect("label details survive the resolve round trip");
        assert_eq!(details.detail.as_deref(), Some("(…)"));
        assert_eq!(details.description.as_deref(), Some("std"));
    }

    #[test]
    fn jdtls_completion_defaults_preserve_prefix_range_and_edit_text() {
        // JDT.LS 1.63: request after `System.out.` or `System.out.Print`.
        for end in [19, 24] {
            let (_, items) = parse_completion_response(json!({
                "isIncomplete": false,
                "itemDefaults": {
                    "editRange": {
                        "insert": {"start": {"line":2,"character":19}, "end": {"line":2,"character":end}},
                        "replace": {"start": {"line":2,"character":19}, "end": {"line":2,"character":end}}
                    },
                    "insertTextFormat": 2,
                    "data": {"completionKinds": [2, 6]}
                },
                "items": [{
                    "label": "print",
                    "labelDetails": {"detail": "(Object obj)", "description": "void"},
                    "kind": 2,
                    "detail": "PrintStream.print(Object obj) : void",
                    "filterText": "print(Object obj) : void",
                    "insertText": "print",
                    "textEditText": "print(${0});",
                    "data": {"pid": "0", "rid": "0"}
                }]
            }));
            let item = completion_item(&Conv::utf16(), Path::new("/Main.java"), items[0].clone(), ServerId(1));
            assert_eq!(item.replace_range, Some(Range::new(p(2, 19), p(2, end))));
            assert_eq!(item.replace_range_tab, None);
            // The list shows `print (Object obj)` and `void`; the long signature is only for the docs panel.
            assert_eq!(item.label_detail.as_deref(), Some("(Object obj)"));
            assert_eq!(item.label_description.as_deref(), Some("void"));
            assert_eq!(item.detail.as_deref(), Some("PrintStream.print(Object obj) : void"));
            assert_eq!(item.filter_text.as_deref(), Some("print(Object obj) : void"));
            assert_eq!(item.insert_text, "print(${0});");
            assert!(item.is_snippet);
        }
    }

    #[test]
    fn hover_normalisation() {
        let conv = Conv::utf16();
        let h: lsp::Hover = serde_json::from_value(json!({
            "contents": [ "plain *md*", { "language": "rust", "value": "fn f()" } ]
        }))
        .unwrap();
        let h = hover(&conv, Path::new("/a"), h).unwrap();
        assert_eq!(h.contents.kind, "markdown");
        assert_eq!(h.contents.value, "plain *md*\n\n```rust\nfn f()\n```");
        let empty: lsp::Hover =
            serde_json::from_value(json!({ "contents": { "kind": "markdown", "value": " " } })).unwrap();
        assert!(hover(&conv, Path::new("/a"), empty).is_none());
    }

    #[test]
    fn signature_parameters() {
        let h: lsp::SignatureHelp = serde_json::from_value(json!({
            "signatures": [
                { "label": "fn f(a: i32, b: 😀)", "parameters": [ { "label": "a: i32" }, { "label": "b: 😀" } ], "activeParameter": 1 },
                { "label": "g(x)", "parameters": [ { "label": [2, 3] } ] }
            ],
            "activeSignature": 0
        }))
        .unwrap();
        let s = signature_help(Encoding::Utf16, h).unwrap();
        assert_eq!(s.signatures[0].parameters, vec![(5, 11), (13, 18)]);
        assert_eq!(s.signatures[1].parameters, vec![(2, 3)]);
        assert_eq!(s.active_parameter, 1);
    }

    #[test]
    fn string_parameter_labels_are_whole_words_in_the_parameter_list() {
        let bolded = |label: &str, parameters: &[&str]| {
            let h: lsp::SignatureHelp = serde_json::from_value(json!({ "signatures": [{
                "label": label,
                "parameters": parameters.iter().map(|p| json!({ "label": p })).collect::<Vec<_>>(),
            }] }))
            .unwrap();
            let units: Vec<u16> = label.encode_utf16().collect();
            signature_help(Encoding::Utf16, h).unwrap().signatures[0]
                .parameters
                .iter()
                .map(|&(a, b)| (a, String::from_utf16(&units[a as usize..b as usize]).unwrap()))
                .collect::<Vec<_>>()
        };
        let at = |expected: &[(u32, &str)]| expected.iter().map(|&(a, p)| (a, p.to_owned())).collect::<Vec<_>>();
        // Roslyn labels parameters by name: not the `a` of `Take`, the `t` of `string` or the method `count`.
        assert_eq!(bolded("void Demo.Take(int a, int n)", &["a", "n"]), at(&[(19, "a"), (26, "n")]));
        assert_eq!(bolded("void Demo.Log(string t)", &["t"]), at(&[(21, "t")]));
        assert_eq!(bolded("int Demo.count(int count)", &["count"]), at(&[(19, "count")]));
        // Generic methods, indexers, a tuple return type, type arguments without a parameter list.
        assert_eq!(bolded("int Echo<value>(value value)", &["value"]), at(&[(16, "value")]));
        assert_eq!(bolded("int Grid[int row, int r]", &["row", "r"]), at(&[(13, "row"), (22, "r")]));
        assert_eq!(bolded("(int a, int b) Demo.Pair(int a)", &["a"]), at(&[(29, "a")]));
        assert_eq!(bolded("Demo.Echo<T>", &["T"]), at(&[(10, "T")]));
        // UTF-16 offsets after multi-byte names.
        assert_eq!(bolded("void 日本😀.f(int 名前)", &["名前"]), at(&[(16, "名前")]));
        // Not a whole word anywhere: the first occurrence, as before.
        assert_eq!(bolded("f(xs)", &["x", "gone"]), at(&[(2, "x"), (0, "")]));
    }

    #[test]
    fn location_links_use_target_selection_range() {
        let conv = Conv::utf16();
        let r: lsp::GotoDefinitionResponse = serde_json::from_value(json!([{
            "targetUri": "file:///x/a.rs",
            "targetRange": {"start": {"line": 1, "character": 0}, "end": {"line": 5, "character": 1}},
            "targetSelectionRange": {"start": {"line": 1, "character": 3}, "end": {"line": 1, "character": 7}}
        }]))
        .unwrap();
        let locs = goto_response(&conv, r);
        assert_eq!(locs.len(), 1);
        assert_eq!(locs[0].range, Range::new(p(1, 3), p(1, 7)));
        assert_eq!(locs[0].path, PathBuf::from("/x/a.rs"));
    }

    #[test]
    fn flat_symbols_nest_by_range() {
        let conv = Conv::utf16();
        let sym = |name: &str, kind: u32, l0: u32, l1: u32| {
            json!({ "name": name, "kind": kind, "location": { "uri": "file:///a.ts",
                "range": {"start": {"line": l0, "character": 0}, "end": {"line": l1, "character": 0}} } })
        };
        let r: lsp::DocumentSymbolResponse = serde_json::from_value(json!([
            sym("m", 6, 2, 3),
            sym("C", 5, 1, 9),
            sym("f", 12, 10, 12),
            sym("n", 6, 4, 5)
        ]))
        .unwrap();
        let out = document_symbols(&conv, Path::new("/a.ts"), r);
        assert_eq!(out.len(), 2);
        assert_eq!(out[0].name, "C");
        assert_eq!(out[0].kind, SymbolKind::Class);
        assert_eq!(out[0].children.iter().map(|c| c.name.as_str()).collect::<Vec<_>>(), vec!["m", "n"]);
        assert_eq!(out[1].name, "f");
    }

    #[test]
    fn workspace_edit_leaves_out_operations_their_ignore_options_make_no_ops() {
        let conv = Conv::utf16();
        let dir = tempfile::tempdir().unwrap();
        let existing = dir.path().join("e.ts");
        std::fs::write(&existing, "").unwrap();
        let missing = dir.path().join("m.ts");
        let uri = |p: &Path| crate::uri::path_to_uri_string(p);
        let e: lsp::WorkspaceEdit = serde_json::from_value(json!({
            "documentChanges": [
                { "kind": "create", "uri": uri(&existing), "options": { "ignoreIfExists": true } },
                { "kind": "create", "uri": uri(&missing), "options": { "ignoreIfExists": true } },
                { "kind": "rename", "oldUri": uri(&missing), "newUri": uri(&existing), "options": { "ignoreIfExists": true } },
                { "kind": "delete", "uri": uri(&dir.path().join("gone.ts")), "options": { "ignoreIfNotExists": true } },
                { "kind": "delete", "uri": uri(&existing), "options": { "ignoreIfNotExists": true } }
            ]
        }))
        .unwrap();
        let w = workspace_edit(&conv, e);
        assert_eq!(
            w.files,
            [
                FileEdit::Create { path: missing.into(), overwrite: false },
                FileEdit::Delete { path: existing.into(), recursive: false },
            ]
        );
    }

    #[test]
    fn workspace_edit_document_changes() {
        let conv = Conv::utf16();
        let e: lsp::WorkspaceEdit = serde_json::from_value(json!({
            "documentChanges": [
                { "kind": "create", "uri": "file:///n.rs", "options": { "overwrite": true } },
                { "textDocument": { "uri": "file:///n.rs", "version": null },
                  "edits": [ { "range": {"start": {"line":0,"character":0}, "end": {"line":0,"character":0}}, "newText": "x" },
                             { "range": {"start": {"line":1,"character":0}, "end": {"line":1,"character":0}}, "newText": "y", "annotationId": "a" } ] },
                { "kind": "rename", "oldUri": "file:///a.rs", "newUri": "file:///b.rs" },
                { "kind": "delete", "uri": "file:///d", "options": { "recursive": true } }
            ]
        }))
        .unwrap();
        let w = workspace_edit(&conv, e);
        assert_eq!(w.files.len(), 4);
        assert_eq!(w.files[0], FileEdit::Create { path: "/n.rs".into(), overwrite: true });
        match &w.files[1] {
            FileEdit::Edit { path, edits, .. } => {
                assert_eq!(path, Path::new("/n.rs"));
                assert_eq!(edits.len(), 2);
                assert_eq!(edits[1].new_text, "y");
            }
            other => panic!("{other:?}"),
        }
        assert_eq!(w.files[2], FileEdit::Rename { from: "/a.rs".into(), to: "/b.rs".into() });
        assert_eq!(w.files[3], FileEdit::Delete { path: "/d".into(), recursive: true });

        let e: lsp::WorkspaceEdit = serde_json::from_value(json!({ "changes": { "file:///z.rs": [
            { "range": {"start": {"line":0,"character":0}, "end": {"line":0,"character":1}}, "newText": "q" } ] } }))
        .unwrap();
        assert!(matches!(&workspace_edit(&conv, e).files[0], FileEdit::Edit { edits, .. } if edits[0].new_text == "q"));
    }

    #[test]
    fn workspace_edit_renames_a_closed_notebook_code_cell_as_notebook_json() {
        let conv = Conv::utf16();
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("closed.ipynb");
        let before = r##"{
 "cells": [
  {"cell_type":"markdown","id":"notes","metadata":{},"source":["# notes"]},
  {"cell_type":"code","execution_count":1,"id":"code-a","metadata":{},"outputs":[{"name":"stdout","output_type":"stream","text":["kept\n"]}],"source":["from my_model import langchain_db_url\n","print(langchain_db_url)\n"]}
 ],
 "metadata": {},
 "nbformat": 4,
 "nbformat_minor": 5
}
"##;
        std::fs::write(&path, before).unwrap();
        let cell_uri = format!("{}#0", crate::uri::path_to_uri_string(&path));
        let e = serde_json::from_value(json!({
            "documentChanges": [{
                "textDocument": { "uri": cell_uri, "version": null },
                "edits": [
                    { "range": {"start": {"line":0,"character":21}, "end": {"line":0,"character":37}}, "newText": "langgraph_db_url" },
                    { "range": {"start": {"line":1,"character":6}, "end": {"line":1,"character":22}}, "newText": "langgraph_db_url" }
                ]
            }]
        }))
        .unwrap();
        let w = workspace_edit(&conv, e);
        let FileEdit::Edit { path: edited, edits, .. } = &w.files[0] else { panic!("expected a notebook edit") };
        assert_eq!(edited, &ide_core::canonicalize(&path).unwrap());
        assert_eq!(edits.len(), 1, "the notebook is replaced as valid JSON, not edited at cell coordinates");
        let document = ide_notebook::NotebookDocument::from_text(path, edits[0].new_text.clone()).unwrap();
        let snapshot = document.snapshot();
        assert_eq!(snapshot.cells[0].source, "# notes");
        assert_eq!(snapshot.cells[1].source, "from my_model import langgraph_db_url\nprint(langgraph_db_url)\n");
        assert_eq!(snapshot.cells[1].outputs[0]["text"], json!(["kept\n"]));
    }

    #[test]
    fn workspace_edit_rejects_an_out_of_range_notebook_cell_edit() {
        let conv = Conv::utf16();
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("closed.ipynb");
        std::fs::write(
            &path,
            r#"{"cells":[{"cell_type":"code","execution_count":null,"id":"code-a","metadata":{},"outputs":[],"source":["value = 1\n"]}],"metadata":{},"nbformat":4,"nbformat_minor":5}"#,
        )
        .unwrap();
        let cell_uri = format!("{}#0", crate::uri::path_to_uri_string(&path));
        let e = serde_json::from_value(json!({
            "changes": { cell_uri: [{ "range": {"start": {"line":20,"character":0}, "end": {"line":20,"character":1}}, "newText": "bad" }] }
        }))
        .unwrap();
        assert!(workspace_edit(&conv, e).files.is_empty());
    }

    #[test]
    fn workspace_edits_preserve_document_versions_and_merge_guards() {
        let conv = Conv::utf16();
        let incoming = |version| {
            serde_json::from_value(json!({
            "documentChanges": [{
                "textDocument": { "uri": "file:///a.rs", "version": version },
                "edits": [{ "range": { "start": { "line": 0, "character": 0 }, "end": { "line": 0, "character": 1 } }, "newText": "x" }]
            }]
        })).unwrap()
        };
        let mut edit = workspace_edit(&conv, incoming(Some(7)));
        assert!(matches!(edit.files[0], FileEdit::Edit { version: Some(7), .. }));
        merge_workspace_edit(&mut edit, workspace_edit(&conv, incoming(None::<i32>)));
        assert!(matches!(edit.files[0], FileEdit::Edit { version: Some(7), .. }));
        merge_workspace_edit(&mut edit, workspace_edit(&conv, incoming(Some(8))));
        assert_eq!(edit.files.len(), 2, "inconsistent version guards must not be discarded");
        assert!(matches!(edit.files[1], FileEdit::Edit { version: Some(8), .. }));
    }

    /// A revision swap moves the servers' counter away from the editor's: their
    /// guards still name the editor's version, which is what applying checks.
    #[test]
    fn workspace_edits_map_swapped_versions_back_to_the_editor() {
        let conv = Conv::utf16().with_versions(|_, v| v - 2);
        let incoming = serde_json::from_value(json!({
            "documentChanges": [{
                "textDocument": { "uri": "file:///a.rs", "version": 7 },
                "edits": [{ "range": { "start": { "line": 0, "character": 0 }, "end": { "line": 0, "character": 1 } }, "newText": "x" }]
            }]
        }))
        .unwrap();
        assert!(matches!(workspace_edit(&conv, incoming).files[0], FileEdit::Edit { version: Some(5), .. }));
    }

    #[test]
    fn semantic_token_decoding() {
        let data: [i64; 15] = [1, 2, 3, 0, 1, 0, 5, 2, 1, 0, 2, 0, 4, 2, 3];
        let out = decode_semantic_tokens(&data, Encoding::Utf16, None);
        assert_eq!(out, vec![1, 2, 3, 0, 1, 1, 7, 2, 1, 0, 3, 0, 4, 2, 3]);
        // UTF-8 server: "😀ab" token "ab" at byte 4 len 2 → utf16 col 2 len 2.
        let text = DocText::new("😀ab");
        assert_eq!(decode_semantic_tokens(&[0, 4, 2, 0, 0], Encoding::Utf8, Some(&text)), vec![0, 2, 2, 0, 0]);
    }

    #[test]
    fn semantic_tokens_out_of_order() {
        // JDT LS for `public class Repro<T extends Number> extends\n        ArrayList<T> {`: the bound's
        // `extends` comes after `Number`, the superclass is emitted twice and the line goes backwards.
        let data: [i64; 95] = [
            0, 8, 4, 0, 0, 2, 7, 4, 0, 4096, 0, 5, 4, 0, 4096, 0, 5, 9, 1, 5184, 2, 0, 6, 11, 0, 0, 7, 5, 11, 0, 0, 6,
            5, 1, 1104, 0, 6, 1, 6, 16, 0, 10, 6, 1, 65, 0, -8, 7, 11, 0, 1, 8, 9, 1, 1088, 0, 10, 1, 6, 2048, -1, 37,
            7, 11, 0, 1, 8, 9, 1, 1088, 0, 10, 1, 6, 2048, 1, 4, 7, 11, 0, 0, 12, 5, 8, 144, 2, 9, 1, 7, 1040, 1, 8, 5,
            8, 128,
        ];
        let out = decode_semantic_tokens(&data, Encoding::Utf16, None);
        let positions: Vec<(u32, u32)> = out.chunks(5).map(|t| (t[0], t[1])).collect();
        #[rustfmt::skip]
        assert_eq!(positions, [
            (0, 8), (2, 7), (2, 12), (2, 17),
            (4, 0), (4, 7), (4, 13), (4, 19), (4, 21), (4, 29), (4, 37),
            (5, 8), (5, 18), (6, 4), (6, 16), (8, 9), (9, 8),
        ]);
        // A token that would start before the document is dropped rather than wrapped.
        assert_eq!(decode_semantic_tokens(&[0, -1, 2, 0, 0, 0, 5, 1, 0, 0], Encoding::Utf16, None), [0, 4, 1, 0, 0]);
    }

    #[test]
    fn semantic_tokens_sorted_keeps_same_position_types_and_dedups() {
        #[rustfmt::skip]
        let data: [i64; 35] = [
            // (0, 0) type 1, then its exact duplicate.
            0, 0, 3, 1, 0, 0, 0, 3, 1, 0,
            // Same position, different type: kept, as is a later token equal to the first.
            0, 0, 2, 2, 1, 0, 0, 2, 2, 1, 0, 0, 3, 1, 0,
            // (0, 5), then (1, 0).
            0, 5, 4, 3, 2, 1, 0, 1, 4, 0,
        ];
        #[rustfmt::skip]
        assert_eq!(decode_semantic_tokens(&data, Encoding::Utf16, None), [
            0, 0, 3, 1, 0,
            0, 0, 2, 2, 1,
            0, 0, 3, 1, 0,
            0, 5, 4, 3, 2,
            1, 0, 1, 4, 0,
        ]);
    }

    #[test]
    fn semantic_tokens_out_of_order_dedups_after_sorting() {
        // (0, 0) A, (0, 5) B twice, then back to (0, 0) for C and A again: the stable sort
        // groups the (0, 0) tokens in input order and dedup drops only adjacent duplicates.
        #[rustfmt::skip]
        let data: [i64; 25] = [
            0, 0, 3, 1, 0,
            0, 5, 2, 2, 0,
            0, 0, 2, 2, 0,
            0, -5, 4, 3, 0,
            0, 0, 3, 1, 0,
        ];
        #[rustfmt::skip]
        assert_eq!(decode_semantic_tokens(&data, Encoding::Utf16, None), [
            0, 0, 3, 1, 0,
            0, 0, 4, 3, 0,
            0, 0, 3, 1, 0,
            0, 5, 2, 2, 0,
        ]);
    }

    #[test]
    fn semantic_tokens_later_out_of_order_falls_back() {
        // Ordered prefix (0, 0), (0, 4), (1, 2), then the column moves backwards on line 1.
        #[rustfmt::skip]
        let data: [i64; 25] = [
            0, 0, 1, 1, 0,
            0, 4, 2, 2, 0,
            1, 2, 3, 3, 0,
            0, -1, 4, 4, 0,
            0, 2, 5, 5, 0,
        ];
        #[rustfmt::skip]
        assert_eq!(decode_semantic_tokens(&data, Encoding::Utf16, None), [
            0, 0, 1, 1, 0,
            0, 4, 2, 2, 0,
            1, 1, 4, 4, 0,
            1, 2, 3, 3, 0,
            1, 3, 5, 5, 0,
        ]);
    }

    #[test]
    fn semantic_token_edits() {
        let base = [0, 0, 3, 1, 0, 1, 2, 4, 2, 0, 0, 6, 1, 3, 0];
        let edits = |v: Value| v.as_array().unwrap().clone();
        // Replace the second token, append one, out of order (the spec doesn't sort them).
        let out = apply_semantic_token_edits(
            &base,
            &edits(serde_json::json!([
                { "start": 15, "deleteCount": 0, "data": [1, 0, 2, 5, 0] },
                { "start": 5, "deleteCount": 5, "data": [1, 4, 4, 2, 1] },
            ])),
        );
        assert_eq!(out.unwrap(), [0, 0, 3, 1, 0, 1, 4, 4, 2, 1, 0, 6, 1, 3, 0, 1, 0, 2, 5, 0]);
        // A deletion without `data`.
        let out = apply_semantic_token_edits(&base, &edits(serde_json::json!([{ "start": 0, "deleteCount": 5 }])));
        assert_eq!(out.unwrap(), base[5..]);
        // Past the end, overlapping or malformed: rejected, so the caller asks for everything.
        for bad in [
            serde_json::json!([{ "start": 14, "deleteCount": 2 }]),
            serde_json::json!([{ "start": 0, "deleteCount": 6 }, { "start": 5, "deleteCount": 0, "data": [] }]),
            serde_json::json!([{ "start": 0, "deleteCount": 0, "data": ["x"] }]),
            serde_json::json!([{ "deleteCount": 0 }]),
        ] {
            assert_eq!(apply_semantic_token_edits(&base, &edits(bad)), None);
        }
    }

    #[test]
    fn diagnostics_mapping() {
        let conv = Conv::utf16();
        let d: lsp::Diagnostic = serde_json::from_value(json!({
            "range": {"start": {"line":0,"character":1}, "end": {"line":0,"character":2}},
            "severity": 2, "code": 42, "message": "unused", "tags": [1, 2]
        }))
        .unwrap();
        let d = diagnostic(&conv, Path::new("/a"), d, "srv");
        assert_eq!(d.severity, Severity::Warning);
        assert_eq!(d.code.as_deref(), Some("42"));
        assert_eq!(d.source.as_deref(), Some("srv"));
        assert!(d.unnecessary && d.deprecated);
    }

    #[test]
    fn svelte_unused_selector_is_unnecessary() {
        let conv = Conv::utf16();
        let svelte = |code: &str| {
            let d: lsp::Diagnostic = serde_json::from_value(json!({
                "range": {"start": {"line":5,"character":2}, "end": {"line":5,"character":15}},
                "severity": 2, "code": code, "source": "svelte", "message": "Unused CSS selector \".unused-class\""
            }))
            .unwrap();
            diagnostic(&conv, Path::new("/a.svelte"), d, crate::svelte::SERVER)
        };
        // Svelte 5 and Svelte 4 codes; the server sends no `Unnecessary` tag for them.
        let unused = svelte("css_unused_selector");
        assert!(unused.unnecessary);
        assert_eq!((unused.severity, unused.code.as_deref()), (Severity::Warning, Some("css_unused_selector")));
        assert!(svelte("css-unused-selector").unnecessary);
        assert!(!svelte("a11y_missing_attribute").unnecessary);
    }

    #[test]
    fn utf8_conversion_uses_lookup() {
        let lookup = |_: &Path| Some(Arc::new(DocText::new("é = 1")));
        let conv = Conv::new(Encoding::Utf8, lookup);
        assert_eq!(conv.pos(Path::new("/a"), lsp::Position::new(0, 2)), p(0, 1));
    }

    /// A miss runs the lookup outside the cache lock: converting another path from a second
    /// thread must not wait for it.
    #[test]
    fn lookup_runs_without_holding_the_cache_lock() {
        let state = Arc::new((std::sync::Mutex::new((false, false)), std::sync::Condvar::new()));
        let lookup_state = state.clone();
        let conv = Arc::new(Conv::new(Encoding::Utf8, move |path: &Path| {
            if path == Path::new("/slow") {
                let (lock, condvar) = &*lookup_state;
                let mut flags = lock.lock().unwrap();
                flags.0 = true;
                condvar.notify_all();
                let (_guard, timeout) =
                    condvar.wait_timeout_while(flags, std::time::Duration::from_secs(5), |f| !f.1).unwrap();
                assert!(!timeout.timed_out(), "the cache lock was held across the lookup");
            }
            Some(Arc::new(DocText::new("ab")))
        }));
        let slow = {
            let conv = conv.clone();
            std::thread::spawn(move || conv.pos(Path::new("/slow"), lsp::Position::new(0, 1)))
        };
        let (lock, condvar) = &*state;
        let mut flags = lock.lock().unwrap();
        while !flags.0 {
            flags = condvar.wait(flags).unwrap();
        }
        drop(flags);
        assert_eq!(conv.pos(Path::new("/fast"), lsp::Position::new(0, 1)), p(0, 1));
        lock.lock().unwrap().1 = true;
        condvar.notify_all();
        assert_eq!(slow.join().unwrap(), p(0, 1));
    }

    #[test]
    fn inlay_label_parts_join() {
        let conv = Conv::utf16();
        let h: lsp::InlayHint = serde_json::from_value(json!({
            "position": {"line": 0, "character": 3}, "label": [{"value": ": "}, {"value": "Vec<u8>"}], "kind": 1,
            "paddingLeft": true
        }))
        .unwrap();
        let h = inlay_hint(&conv, Path::new("/a"), h);
        assert_eq!(h.label, ": Vec<u8>");
        assert_eq!(h.kind, InlayKind::Type);
        assert!(h.padding_left && !h.padding_right);
        assert_eq!(h.parts.len(), 2);
        assert!(h.parts.iter().all(|p| p.location.is_none()));
        assert!(h.text_edits.is_empty());
    }

    #[test]
    fn inlay_text_edits_carry_over() {
        let conv = Conv::utf16();
        let h: lsp::InlayHint = serde_json::from_value(json!({
            "position": {"line": 2, "character": 5}, "label": ": Any", "kind": 1,
            "textEdits": [
                {"range": {"start": {"line": 2, "character": 5}, "end": {"line": 2, "character": 5}}, "newText": ": Any"},
                {"range": {"start": {"line": 0, "character": 0}, "end": {"line": 0, "character": 0}}, "newText": "from typing import Any\n"}
            ]
        }))
        .unwrap();
        let h = inlay_hint(&conv, Path::new("/a"), h);
        let edits: Vec<_> = h.text_edits.iter().map(|e| (e.range.start, e.new_text.as_str())).collect();
        assert_eq!(edits, [(p(2, 5), ": Any"), (p(0, 0), "from typing import Any\n")]);
    }

    #[cfg(unix)]
    #[test]
    fn inlay_label_parts_keep_locations() {
        let conv = Conv::utf16();
        let h: lsp::InlayHint = serde_json::from_value(json!({
            "position": {"line": 0, "character": 3},
            "label": [
                {"value": ": "},
                {"value": "Foo", "tooltip": "struct Foo",
                 "location": {"uri": "file:///p/foo.rs", "range": {"start": {"line": 4, "character": 7}, "end": {"line": 4, "character": 10}}}}
            ]
        }))
        .unwrap();
        let h = inlay_hint(&conv, Path::new("/a"), h);
        assert_eq!(h.label, ": Foo");
        let part = &h.parts[1];
        assert_eq!(part.value, "Foo");
        assert_eq!(part.tooltip.as_deref(), Some("struct Foo"));
        let loc = part.location.as_ref().unwrap();
        assert_eq!(loc.path, PathBuf::from("/p/foo.rs"));
        assert_eq!(loc.range.start, p(4, 7));
        assert_eq!(h.kind, InlayKind::Other);
    }

    #[test]
    fn document_colors_keep_their_server_and_clamp_components() {
        let conv = Conv::utf16();
        let info = serde_json::from_value::<lsp::ColorInformation>(json!({
            "range": { "start": { "line": 2, "character": 14 }, "end": { "line": 2, "character": 24 } },
            "color": { "red": 0.937, "green": 0.267, "blue": 0.267, "alpha": 1.5 },
        }))
        .unwrap();
        let c = document_color(&conv, Path::new("/p/a.html"), ServerId(3), info);
        assert_eq!(c.range, Range::new(p(2, 14), p(2, 24)));
        assert_eq!((c.red, c.green, c.blue, c.alpha), (0.937, 0.267, 0.267, 1.0));
        assert_eq!(c.server, ServerId(3));
    }

    #[test]
    fn color_presentations_replace_the_color_unless_the_server_gives_an_edit() {
        let conv = Conv::utf16();
        let here = Path::new("/p/a.css");
        let color = Range::new(p(0, 7), p(0, 10));
        let plain = serde_json::from_value::<lsp::ColorPresentation>(json!({ "label": "#00ff00" })).unwrap();
        let plain = color_presentation(&conv, here, color, plain);
        assert_eq!(plain.label, "#00ff00");
        assert_eq!(plain.edits, vec![TextEdit { range: color, new_text: "#00ff00".into() }]);
        let edited = serde_json::from_value::<lsp::ColorPresentation>(json!({
            "label": "rgb(0 255 0)",
            "textEdit": {
                "range": { "start": { "line": 0, "character": 7 }, "end": { "line": 0, "character": 10 } },
                "newText": "rgb(0 255 0)",
            },
            "additionalTextEdits": [{
                "range": { "start": { "line": 0, "character": 0 }, "end": { "line": 0, "character": 0 } },
                "newText": "/* x */",
            }],
        }))
        .unwrap();
        let edited = color_presentation(&conv, here, color, edited);
        assert_eq!(
            edited.edits,
            vec![
                TextEdit { range: color, new_text: "rgb(0 255 0)".into() },
                TextEdit { range: Range::new(p(0, 0), p(0, 0)), new_text: "/* x */".into() },
            ]
        );
    }

    #[cfg(unix)]
    #[test]
    fn document_links_split_file_targets_and_urls() {
        let conv = Conv::utf16();
        let link = |target: Option<&str>| {
            serde_json::from_value::<lsp::DocumentLink>(json!({
                "range": { "start": { "line": 0, "character": 6 }, "end": { "line": 0, "character": 15 } },
                "target": target,
            }))
            .unwrap()
        };
        let here = Path::new("/p/index.html");
        let file = document_link(&conv, here, link(Some("file:///p/a%20b.md#L12"))).unwrap();
        assert_eq!(file.path.as_deref(), Some(Path::new("/p/a b.md")));
        assert_eq!(file.fragment.as_deref(), Some("L12"));
        assert_eq!(file.range, Range::new(p(0, 6), p(0, 15)));
        let web = document_link(&conv, here, link(Some("https://example.com/#top"))).unwrap();
        assert_eq!((web.path, web.url.as_deref(), web.fragment), (None, Some("https://example.com/#top"), None));
        assert!(document_link(&conv, here, link(None)).is_none());
    }
}

#[cfg(all(test, unix))]
mod alias_tests {
    use super::*;

    #[test]
    fn a_single_alias_outside_the_workspace_resolves_inside_it() {
        let dir = tempfile::tempdir().unwrap();
        let workspace = dir.path().join("workspace");
        let src = workspace.join("Main.cs");
        let alias = dir.path().join("alias.cs");
        std::fs::create_dir(&workspace).unwrap();
        std::fs::write(&src, "class Main {}").unwrap();
        std::os::unix::fs::symlink(&src, &alias).unwrap();
        let mut locations =
            vec![Location { path: alias.into(), range: Range::new(Pos::new(0, 6), Pos::new(0, 10)), uri: None }];
        dedup_locations(&mut locations);
        assert_eq!(locations[0].path.as_ref(), ide_core::canonicalize(src).unwrap());
    }

    #[test]
    fn references_to_a_file_and_its_symlink_are_one_location() {
        let dir = tempfile::tempdir().unwrap();
        let real = dir.path().join("main.cpp");
        let alias = dir.path().join("alias.cpp");
        std::fs::write(&real, "add()").unwrap();
        std::os::unix::fs::symlink(&real, &alias).unwrap();
        let mut locations: Vec<Location> = [real.clone(), alias]
            .into_iter()
            .map(|p| Location { path: p.into(), range: Range::new(Pos::new(0, 0), Pos::new(0, 3)), uri: None })
            .collect();
        dedup_locations(&mut locations);
        assert_eq!(locations.len(), 1);
        assert_eq!(locations[0].path.as_ref(), ide_core::canonicalize(real).unwrap());
    }

    #[test]
    fn roslyn_metadata_locations_keep_the_servers_spelling() {
        let dir = tempfile::tempdir().unwrap();
        let link = dir.path().join("link");
        std::os::unix::fs::symlink(dir.path(), &link).unwrap();
        let file = link.join("MetadataAsSource/0123456789abcdef0123456789abcdef/DecompilationMetadataAsSourceFileProvider/JsonConvert.cs");
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(&file, "class JsonConvert {}").unwrap();
        let at = |line| Location {
            path: file.clone().into(),
            range: Range::new(Pos::new(line, 0), Pos::new(line, 1)),
            uri: None,
        };
        let mut locations =
            vec![at(0), Location { path: ide_core::canonicalize(&file).unwrap().into(), ..at(0) }, at(2)];
        dedup_locations(&mut locations);
        assert_eq!(locations, vec![at(0), at(2)]);
    }
}
