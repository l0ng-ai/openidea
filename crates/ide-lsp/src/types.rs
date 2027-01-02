//! IDE-side, IPC-stable equivalents of the LSP types we surface.

use ide_core::event::ServerStatus;
use ide_core::settings::ExternalFormatter;
use ide_core::{Diagnostic, IpcPath, Location, Range, ServerId, SymbolKind, TextEdit, WorkspaceEdit};
use serde::{Deserialize, Serialize};
use specta::Type;

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct CompletionList {
    pub is_incomplete: bool,
    pub items: Vec<CompletionItem>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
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

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct CompletionItem {
    pub label: String,
    /// e.g. `(req: CreateOrderRequest)` shown right after the label.
    pub label_detail: Option<String>,
    /// `labelDetails.description`: a return type or module path, shown right-aligned. Servers
    /// such as JDT.LS also send the whole signature as `detail`, which would repeat the label.
    pub label_description: Option<String>,
    /// The signature or type when the server sent no `label_description`; the documentation panel
    /// shows it either way.
    pub detail: Option<String>,
    pub kind: Option<CompletionKind>,
    pub documentation: Option<Markup>,
    pub sort_text: Option<String>,
    pub filter_text: Option<String>,
    pub preselect: bool,
    pub deprecated: bool,
    /// Text to insert; snippet syntax when `is_snippet`.
    pub insert_text: String,
    pub is_snippet: bool,
    /// Range replaced on accept; `None` = word at cursor.
    pub replace_range: Option<Range>,
    /// IDEA "Replace" (⇥) range when it differs from insert range.
    pub replace_range_tab: Option<Range>,
    pub additional_edits: Vec<TextEdit>,
    pub commit_characters: Vec<String>,
    pub command: Option<Command>,
    /// Opaque server data for `completionItem/resolve`.
    #[specta(type = Option<String>)]
    pub data: Option<serde_json::Value>,
    pub server: ServerId,
    /// How far the candidate's declaration is from the document being edited, when the index
    /// knows it. The relevance order ranks by this; `None` (a server candidate the index has no
    /// declaration for) ranks after every known one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub distance: Option<u32>,
}

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct Markup {
    /// `markdown` or `plaintext`.
    pub kind: String,
    pub value: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct Hover {
    pub contents: Markup,
    pub range: Option<Range>,
    /// Shown below `contents`.
    #[serde(default)]
    #[specta(optional)]
    pub image: Option<HoverImage>,
}

/// A picture of the project in a plugin's hover. The host checked the file and its size.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct HoverImage {
    pub path: IpcPath,
    pub width: u32,
    pub height: u32,
}

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SignatureHelp {
    pub signatures: Vec<Signature>,
    pub active_signature: u32,
    pub active_parameter: u32,
}

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct Signature {
    pub label: String,
    pub documentation: Option<Markup>,
    /// UTF-16 ranges of each parameter within `label`.
    pub parameters: Vec<(u32, u32)>,
}

/// A file vtsls opens for a document: its project's configuration or the TS Server log.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum TypeScriptFile {
    ProjectConfig,
    ServerLog,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum GotoKind {
    Definition,
    Declaration,
    TypeDefinition,
    Implementation,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum HighlightKind {
    Text,
    Read,
    Write,
}

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
pub struct Highlight {
    pub range: Range,
    pub kind: HighlightKind,
}

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceSymbol {
    pub name: String,
    pub kind: SymbolKind,
    pub container: Option<String>,
    pub location: Location,
}

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct Command {
    pub title: String,
    pub command: String,
    #[specta(type = Vec<String>)]
    pub arguments: Vec<serde_json::Value>,
}

/// An answer of gopls's experimental interactive command protocol. Every input type the
/// client supports (string, enum, lazyEnum, file) answers with a string: text as typed,
/// an entry's `value` or a document URI.
#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct FormAnswer {
    pub id: String,
    pub value: String,
}

/// One option of an `enum` form field, or of a `lazyEnum`'s `interactive/listEnum` response.
#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct FormEnumEntry {
    pub value: String,
    pub description: String,
}

/// The input kind of an interactive form field (gopls's experimental protocol). Only the
/// kinds the client renders are parsed; anything else stays unsupported.
#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum FormFieldType {
    String,
    Enum {
        entries: Vec<FormEnumEntry>,
    },
    #[serde(rename_all = "camelCase")]
    LazyEnum {
        source: String,
        #[serde(default)]
        #[specta(type = Option<String>)]
        config: Option<serde_json::Value>,
    },
    #[serde(rename_all = "camelCase")]
    File {
        existence: u32,
        #[serde(rename = "type")]
        file_type: u32,
        #[serde(default)]
        filters: Vec<String>,
    },
}

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct FormField {
    pub id: String,
    pub description: String,
    #[serde(rename = "type")]
    pub field_type: FormFieldType,
    pub required: bool,
    #[serde(default)]
    pub default: Option<String>,
    #[serde(default)]
    pub error: Option<String>,
}

/// The entries a `lazyEnum` form field offers for `query` (`interactive/listEnum`).
#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct EnumQuery {
    pub source: String,
    #[serde(default)]
    #[specta(type = Option<String>)]
    pub config: Option<serde_json::Value>,
    pub query: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct CommandForm {
    pub command: Command,
    pub form_fields: Vec<FormField>,
    pub form_answers: Vec<FormAnswer>,
}

/// One `textDocument/inlineCompletion` suggestion (ghost text at the caret).
#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct InlineCompletionItem {
    /// Text that replaces `range`; snippets arrive as their plain text.
    pub insert_text: String,
    /// Replaced range; `None` inserts at the caret.
    pub range: Option<Range>,
    /// What the typed text is matched against while the suggestion stays shown (default: `insert_text`).
    pub filter_text: Option<String>,
    /// Run after the suggestion is accepted.
    pub command: Option<Command>,
    pub server: ServerId,
}

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct CodeAction {
    pub title: String,
    /// Diagnostics this action fixes, in IDE coordinates.
    #[serde(default)]
    #[specta(optional)]
    pub diagnostics: Vec<Diagnostic>,
    /// Original server diagnostics, including encoding and data, for codeAction/resolve.
    #[serde(default)]
    #[specta(optional)]
    pub original_diagnostics: Option<String>,
    /// LSP kind, e.g. `quickfix`, `refactor.extract`, `source.organizeImports`.
    pub kind: Option<String>,
    pub is_preferred: bool,
    pub disabled_reason: Option<String>,
    pub edit: Option<WorkspaceEdit>,
    pub command: Option<Command>,
    #[specta(type = Option<String>)]
    pub data: Option<serde_json::Value>,
    pub server: ServerId,
}

/// Code actions at a range plus the kinds the servers advertise
/// (`codeActionProvider.codeActionKinds`), so the UI can tell "not available
/// here" from "not supported by the server".
#[derive(Clone, Debug, Default, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct CodeActionQuery {
    pub actions: Vec<CodeAction>,
    /// Union of the advertised kinds; `None` when a server does not list them.
    pub advertised_kinds: Option<Vec<String>>,
}

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct FormatOptions {
    pub tab_size: u32,
    pub insert_spaces: bool,
    #[serde(default)]
    #[specta(optional)]
    pub on_save: bool,
    /// External formatter to run whatever the settings select.
    #[serde(default)]
    #[specta(optional)]
    pub tool: Option<ExternalFormatter>,
    /// Run only the language server (skip external and plugin formatters), without waiting for startup.
    #[serde(default)]
    #[specta(optional)]
    pub lsp_only: bool,
    /// The indent was chosen for the file in the status bar: a formatting profile doesn't replace it.
    #[serde(default)]
    #[specta(optional)]
    pub indent_chosen: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum InlayKind {
    Type,
    Parameter,
    Other,
    /// What a closing bracket ends, at the end of its line (the Dart server's closing labels).
    ClosingLabel,
}

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct InlayHint {
    pub position: ide_core::Pos,
    pub label: String,
    pub kind: InlayKind,
    pub padding_left: bool,
    pub padding_right: bool,
    pub tooltip: Option<String>,
    /// The label's parts when the server split it (empty for a plain label);
    /// their values concatenate to `label`.
    pub parts: Vec<InlayLabelPart>,
    /// The edits that turn the hint into code (an annotation and any import it needs).
    pub text_edits: Vec<TextEdit>,
}

/// One part of an inlay hint label, e.g. a type name that navigates to its declaration.
#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct InlayLabelPart {
    pub value: String,
    pub tooltip: Option<String>,
    /// Declaration the part stands for (⌘-click navigates there).
    pub location: Option<Location>,
}

/// Decoded semantic tokens (absolute positions) with the server legend applied.
#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SemanticTokens {
    /// Flattened `[line, col, len, typeIdx, modifierBits]` quintuples (absolute).
    pub data: Vec<u32>,
    pub token_types: Vec<String>,
    pub token_modifiers: Vec<String>,
    /// The server can't send the whole file's tokens (gopls refuses files over 100 KB): `data`
    /// is empty, and the editor asks `lsp_semantic_tokens_range` for the lines it shows.
    #[serde(default)]
    pub by_range: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct CodeLens {
    pub range: Range,
    pub command: Option<Command>,
}

/// A link in a document (`textDocument/documentLink`): an HTML `href`, a
/// Markdown link, an `#include`, a JSON `$schema`…
#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct DocumentLink {
    pub range: Range,
    /// A `file:` target.
    pub path: Option<ide_core::IpcPath>,
    /// The `#fragment` of a `file:` target (`L12`, `L12,5`, a heading or element id).
    pub fragment: Option<String>,
    /// Any other target (`https:`, …).
    pub url: Option<String>,
    pub tooltip: Option<String>,
}

/// A color a server found in a document (`textDocument/documentColor`); components are 0–1.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct DocumentColor {
    pub range: Range,
    pub red: f32,
    pub green: f32,
    pub blue: f32,
    pub alpha: f32,
    pub server: ServerId,
    /// The color of a resource the range only names (Android's `@color/x`): a gutter icon, which
    /// the picker cannot write back.
    pub resource: bool,
}

/// One way to write a picked color (`textDocument/colorPresentation`): `edits` replace the
/// color's range (with `label` unless the server gave its own edit), then any extra edits.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ColorPresentation {
    pub label: String,
    pub edits: Vec<TextEdit>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum HierarchyDirection {
    /// Callers / supertypes.
    Incoming,
    /// Callees / subtypes.
    Outgoing,
}

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct HierarchyItem {
    pub name: String,
    pub kind: SymbolKind,
    pub detail: Option<String>,
    /// File path, or the URI of a virtual document (see `uri`).
    pub path: ide_core::IpcPath,
    /// Set for non-`file:` items (library classes).
    #[specta(optional)]
    pub uri: Option<String>,
    pub range: Range,
    pub selection_range: Range,
    /// Call sites, for call hierarchy.
    pub from_ranges: Vec<Range>,
    /// The file of `from_ranges` when it is not the item's own: for an outgoing call, the
    /// file of the prepared item that makes it (a path, or the URI of a virtual document).
    #[serde(default)]
    #[specta(optional)]
    pub from_path: Option<ide_core::IpcPath>,
}

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ServerInfo {
    pub id: ServerId,
    pub name: String,
    pub root: ide_core::IpcPath,
    pub languages: Vec<ide_core::LanguageId>,
    pub status: ServerStatus,
    /// OS process of the running instance (for memory attribution).
    pub pid: Option<u32>,
    /// What the user sees as the server when another program serves in its place.
    #[serde(default)]
    #[specta(optional)]
    pub label: Option<String>,
}

/// Read-only contents a language server provides for a non-`file:` URI
/// (library class source or decompiled code from `jdt://`, …).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct VirtualDocument {
    pub uri: String,
    pub text: String,
    pub language_id: ide_core::LanguageId,
    /// Tab title, e.g. `SpringApplication.class` (decompiled) or `SpringApplication.java`.
    pub title: String,
    /// Origin shown in the tooltip / banner, e.g. the jar path.
    pub description: Option<String>,
    /// Generated Java from a decompiler, rather than real source or a disassembler stub.
    pub decompiled: bool,
    /// Charset the content was decoded with (a WHATWG label, e.g. `gbk`);
    /// `utf-8` for text the server decoded itself.
    pub encoding: String,
    pub has_bom: bool,
    /// "Reload with Encoding" can re-decode the origin's bytes (archive
    /// entries, JDT sources with an editable attachment encoding); false for
    /// server-generated content such as decompiled code.
    pub can_reload_encoding: bool,
}

/// Reference updates for a file / folder move (`workspace/willRenameFiles`).
#[derive(Clone, Debug, Default, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct FileRenameEdits {
    /// Edits of every server that took part, in terms of the paths before the move.
    pub edit: WorkspaceEdit,
    /// Servers asked (their filters matched one of the moved paths).
    pub servers: Vec<String>,
    /// Servers that failed; their references are not updated.
    pub errors: Vec<String>,
}

/// Why a references search may have missed usages.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum ReferencesIncomplete {
    /// A language server was still indexing.
    Indexing,
    /// More project files mention the name than were checked.
    TooManyFiles,
    /// Files that mention the name were too large or unreadable to check.
    FilesSkipped,
    /// A native query failed; indexed anchors are still available.
    ServerFailed,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct References {
    /// Semantic classifications supplied by a language extension. Missing entries are unknown.
    #[serde(default)]
    #[specta(optional)]
    pub classified: Vec<ClassifiedReference>,
    pub locations: Vec<Location>,
    pub incomplete: Option<ReferencesIncomplete>,
    /// The dependencies and the JDK were not searched (asked for without `libraries`).
    #[serde(default)]
    #[specta(optional)]
    pub libraries_skipped: bool,
    /// This search covers the dependencies and the JDK, also while it still goes on.
    #[serde(default)]
    #[specta(optional)]
    pub libraries_searched: bool,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct Renamed {
    /// Indexed names always require preview, including a single-file rename.
    #[serde(default)]
    #[specta(optional)]
    pub preview: bool,
    pub edit: WorkspaceEdit,
    pub incomplete: Option<ReferencesIncomplete>,
}

/// A TypeScript rename's original text, captured before the rename is applied.
#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct RenameCheckBaseline {
    /// Passed back to the post-rename check.
    pub token: u32,
}

/// TypeScript errors a rename added, checked after the rename was applied.
#[derive(Clone, Debug, Default, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct RenameCheck {
    /// Errors the project did not have before the rename.
    pub errors: Vec<RenameCheckError>,
}

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct RenameCheckError {
    pub path: IpcPath,
    /// 0-based line.
    pub line: u32,
    pub message: String,
    pub code: Option<String>,
}

/// IDEA's class-hierarchy refactorings.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum HierarchyRefactoring {
    PullUp,
    PushDown,
}

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct HierarchyClass {
    /// Server-owned identity, passed back as the pull-up destination.
    pub id: String,
    pub name: String,
    pub qualified_name: String,
    pub interface: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum HierarchyMemberKind {
    Field,
    Method,
    Type,
}

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct HierarchyMember {
    pub id: String,
    /// `name(Params) : Type`, as the server renders it.
    pub label: String,
    pub kind: HierarchyMemberKind,
    /// The member at the caret.
    pub selected: bool,
    /// Can be declared abstract in the destination (pull up) or kept abstract (push down).
    pub abstractable: bool,
}

/// The exception class a caret names: a reference to it, its declaration, or a throw of it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ExceptionClassRef {
    /// The binary name (`app.Outer$Failure`), as exception breakpoints take it.
    pub qualified_name: String,
    /// The simple name (`Failure`).
    pub display_name: String,
}

/// The class at a position and what can move: pull-up destinations, or the subclasses
/// members are pushed into.
#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct HierarchyMembers {
    pub class_name: String,
    pub targets: Vec<HierarchyClass>,
    pub members: Vec<HierarchyMember>,
}

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct HierarchyChoice {
    pub id: String,
    pub make_abstract: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum ProblemSeverity {
    Info,
    Warning,
    Error,
    /// The refactoring can't run at all; there is no edit.
    Fatal,
}

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct RefactoringProblem {
    pub severity: ProblemSeverity,
    pub message: String,
    /// Where the problem was found, when the server can say.
    #[serde(default)]
    #[specta(optional)]
    pub location: Option<Location>,
}

/// A checked refactoring: what the server found, and the edit unless a problem is fatal.
#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct HierarchyRefactored {
    pub problems: Vec<RefactoringProblem>,
    pub edit: Option<WorkspaceEdit>,
}

/// The kind of element Move (F6) would move, as java-analyzer reports it.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum MoveKind {
    Type,
    StaticMember,
    InstanceMethod,
}

/// One local destination Move can go to (`newFile`, `field` or `parameter`). Classes and
/// packages are chosen by the client, so the server does not list them.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct MoveDestination {
    /// `newFile`, `field` or `parameter`.
    pub kind: String,
    /// Server-owned identity, passed back unchanged.
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub qualified_name: String,
    #[serde(default)]
    pub detail: String,
    #[serde(default)]
    pub current: bool,
    /// For field/parameter destinations: the type of the field or parameter.
    #[serde(default)]
    pub target_type: String,
    #[serde(default)]
    pub is_field: bool,
}

/// The element at a position and where Move can take it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct MoveInfo {
    pub kind: MoveKind,
    /// The element being moved, as the server renders it.
    pub label: String,
    pub destinations: Vec<MoveDestination>,
    /// Only a top-level type can be moved to a package.
    #[serde(default)]
    #[specta(optional)]
    pub top_level: bool,
}

/// A Move destination choice, as the dialog sends it back. `class` and `package` are
/// client-chosen; `newFile` carries the name the user typed.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct MoveChoice {
    pub kind: String,
    pub id: String,
    /// New file name for `newFile`; empty for `class` and `package`.
    #[serde(default)]
    #[specta(optional)]
    pub name: String,
}

/// A parameter in Change Signature: its type, name, the value passed at existing calls when it is
/// added, and its index in the current signature (-1 for an added one).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SignatureParameter {
    #[serde(rename = "type")]
    pub type_name: String,
    pub name: String,
    pub default_value: String,
    pub original_index: i32,
}

/// A declared exception (`throws`), with the server's handle of its type.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SignatureException {
    #[serde(rename = "type")]
    pub type_name: String,
    pub type_handle_identifier: String,
}

/// The signature of the method at a position, as Change Signature edits it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct MethodSignature {
    /// The server's handle of the method, passed back unchanged.
    pub method_identifier: String,
    /// `public`, `protected`, `private`, or empty for package-private.
    pub modifier: String,
    pub return_type: String,
    pub method_name: String,
    pub parameters: Vec<SignatureParameter>,
    pub exceptions: Vec<SignatureException>,
    /// A constructor has no return type; the dialog hides that field.
    #[serde(default)]
    pub is_constructor: bool,
    /// jdtls can keep the old signature as a delegating overload; java-analyzer cannot.
    #[serde(default = "default_true")]
    pub delegate_supported: bool,
}

fn default_true() -> bool {
    true
}

/// A member Extract Interface can declare in the new interface.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct InterfaceMember {
    pub name: String,
    /// The method's return type or the field's type.
    pub type_name: String,
    /// The method's parameter types; `None` for a field.
    pub parameters: Option<Vec<String>>,
    /// The server's handle of the member, passed back unchanged.
    pub handle_identifier: String,
}

/// What Extract Interface starts from: the file's class, the members the interface can declare and
/// the packages it can go to (as JSON, passed back unchanged).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ExtractInterfaceInfo {
    pub class_name: String,
    pub members: Vec<InterfaceMember>,
    pub packages: Vec<String>,
}

/// The archive entry a library file in java-analyzer's cache was extracted or generated from.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct LibrarySourceOrigin {
    /// The sources jar or `src.zip` of extracted sources; the class jar or directory of a generated stub.
    pub archive: String,
    /// The path inside `archive`, with the module directory in a JDK 9+ `src.zip`.
    pub entry: String,
    /// The class jar when `archive` is a sources jar.
    pub binary_archive: Option<String>,
    /// Whether the file is a stub generated from bytecode without sources.
    pub decompiled: bool,
}

impl LibrarySourceOrigin {
    /// The binary `.jar` behind this class, when it comes from a jar (not a JDK image or class directory).
    pub fn binary_jar(&self) -> Option<std::path::PathBuf> {
        let is_jar = |p: &str| std::path::Path::new(p).extension().is_some_and(|e| e.eq_ignore_ascii_case("jar"));
        if let Some(binary) = self.binary_archive.as_deref() {
            return is_jar(binary).then(|| std::path::PathBuf::from(binary));
        }
        is_jar(&self.archive).then(|| std::path::PathBuf::from(&self.archive))
    }
}

/// A refactoring checked by the server (Change Signature, Move, Extract Interface): problems to show, the edit when
/// none is fatal, and the token that confirms going on despite warnings.
#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ServerRefactored {
    pub problems: Vec<RefactoringProblem>,
    pub edit: Option<WorkspaceEdit>,
    pub confirmation: Option<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct CallHierarchy {
    /// The symbol the hierarchy is for: the first item the server prepared at the position.
    #[serde(default)]
    #[specta(optional)]
    pub root: Option<HierarchyItem>,
    pub items: Vec<HierarchyItem>,
    pub incomplete: Option<ReferencesIncomplete>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct TypeHierarchy {
    /// The type the hierarchy is for; `None` when the server prepared several at the position.
    #[serde(default)]
    #[specta(optional)]
    pub root: Option<HierarchyItem>,
    pub items: Vec<HierarchyItem>,
}

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum ReferenceKind {
    Getter,
    Setter,
    Field,
    Unknown,
}

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum ReferenceAccess {
    Read,
    Write,
    ReadWrite,
    Unknown,
}

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
pub struct ClassifiedReference {
    /// Optional for older Java extensions; missing means unclassified.
    #[serde(default)]
    #[specta(optional)]
    pub access: Option<ReferenceAccess>,
    pub location: Location,
    pub kind: ReferenceKind,
    /// The usage's line, when the server has it at hand (a library class's).
    #[serde(default)]
    #[specta(optional)]
    pub text: Option<String>,
}

/// The arguments the Flutter Property Editor edits: those of the widget (or other) call at a
/// position, as the Dart server's `dart/textDocument/editableArguments` reports them.
#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct EditableArguments {
    /// The widget's (or callee's) name.
    pub name: Option<String>,
    pub documentation: Option<String>,
    pub arguments: Vec<EditableArgument>,
}

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct EditableArgument {
    pub name: String,
    pub documentation: Option<String>,
    /// How to edit it: `string`, `int`, `double`, `bool` or `enum`.
    #[serde(rename = "type")]
    pub kind: String,
    /// The literal value in the code (only while `has_argument`); an expression has `display_value`.
    pub value: Option<ArgumentValue>,
    #[serde(default)]
    pub has_argument: bool,
    pub default_value: Option<ArgumentValue>,
    pub display_value: Option<String>,
    // Absent from older Dart SDKs (`isDeprecated` came later): read as false rather than
    // failing the whole list.
    #[serde(default)]
    pub is_required: bool,
    #[serde(default)]
    pub is_nullable: bool,
    #[serde(default)]
    pub is_deprecated: bool,
    #[serde(default = "editable_by_default")]
    pub is_editable: bool,
    pub not_editable_reason: Option<String>,
    /// An enum's values, as `EnumName.value`.
    pub options: Option<Vec<String>>,
}

fn editable_by_default() -> bool {
    true
}

/// A literal argument value. Ints stay ints: the server rejects `1.0` for an `int` parameter.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(untagged)]
pub enum ArgumentValue {
    Bool(bool),
    Int(i64),
    Double(f64),
    Text(String),
}

/// A Spring bean navigation marker on a name in a Java document: an injection point
/// (`ToBean`) or a bean declaration (`ToInjectionPoint`), whichever server found it.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SpringBeanMarker {
    /// The name the marker is on.
    pub range: Range,
    pub name: String,
    pub direction: SpringBeanDirection,
    /// Never empty.
    pub targets: Vec<SpringBeanTarget>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum SpringBeanDirection {
    ToBean,
    ToInjectionPoint,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SpringBeanTarget {
    pub location: Location,
    pub label: String,
    pub resolution: SpringBeanResolution,
}

/// `Candidate`: one of several beans the injection point could receive.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum SpringBeanResolution {
    Resolved,
    Candidate,
}

/// A Spring AOP marker on a Java method: an advised method (`ToAdvice`) or an advice
/// method (`ToAdvised`), whichever server found it.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SpringAopMarker {
    /// The method's name range.
    pub range: Range,
    pub name: String,
    pub direction: SpringAopDirection,
    /// The number of targets: non-zero.
    pub target_count: u32,
    /// Never empty on a `ToAdvice` marker: the advices applied to the method, inline. Empty on a
    /// `ToAdvised` marker, whose targets are fetched on click with `spring_aop_advised`.
    pub targets: Vec<SpringAopTarget>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum SpringAopDirection {
    /// On an advised method: its targets are the advices applied to it.
    ToAdvice,
    /// On an advice method: the methods it advises, counted in `target_count`; `targets` is
    /// empty and the methods are fetched on click.
    ToAdvised,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SpringAopTarget {
    pub location: Location,
    pub label: String,
    /// Set on an advice target; `None` on an advised method.
    pub advice_kind: Option<SpringAopAdviceKind>,
    /// The advice's Spring `order`; `None` when it has none.
    pub order: Option<i32>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum SpringAopAdviceKind {
    Before,
    After,
    AfterReturning,
    AfterThrowing,
    Around,
}

/// A Spring event marker on a Java file: a place that publishes an event (`ToListener`) or a
/// listener (`ToPublisher`), whichever server found it.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SpringEventMarker {
    /// The name of the publishing call, the listener method or the listener class.
    pub range: Range,
    pub name: String,
    pub direction: SpringEventDirection,
    /// Never empty.
    pub targets: Vec<SpringEventTarget>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum SpringEventDirection {
    /// On a publisher: its targets are the listeners that receive the event.
    ToListener,
    /// On a listener: its targets are the places that publish an event it receives.
    ToPublisher,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SpringEventTarget {
    pub location: Location,
    pub label: String,
}
