//! Language registry and syntax-tree powered structure.
//!
//! Every language is described by `languages/<id>.toml` at the repo root
//! (embedded at build time). Tree-sitter gives zero-config outline, folding
//! and symbol tags; LSP/DAP configs are consumed by `ide-lsp` / `ide-dap`.

use ide_core::{LanguageId, Range, SymbolKind};
use serde::{Deserialize, Serialize};
use specta::Type;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

/// Pinned Compose Specification JSON Schema URL associated with `yaml-language-server`.
pub const COMPOSE_SCHEMA_URL: &str =
    "https://raw.githubusercontent.com/compose-spec/compose-go/v2.16.2/schema/compose-spec.json";

mod markers;
pub mod plugin_point;
mod registry;
pub mod shader_languages;
mod syntax;
pub mod ui_toolkit;
pub mod unity_asmdef;
pub use markers::{arduino_sketch_root, is_arduino_sketch_dir, marked_root, project_spelling};
pub use plugin_point::{PluginLanguages, ServerDecl, parse_server_declaration};
pub use registry::{FileTypes, LanguageRegistry, NameClassifier, wildcard_match};
pub use syntax::{
    CSS_CLASS, CSS_ID, CSS_VARIABLE, ClassBases, ConfigurationKey, ExternalFold, ExternalSymbol, ExternalSyntax,
    ExternalToken, FileReference, Literal, LiteralKind, MAX_CACHED_TREES, MAX_PARSE_BYTES, ParsedTree, SpellingKind,
    SpellingRegion, Syntax, SyntaxCache, SyntaxCacheStats, SyntaxHighlightKind, SyntaxHighlights, TreeError,
    VueComponentImport, VueRefAccess, VueRefElement, WebReference, WebReferenceKind, maven_placeholders, merge_flavors,
    merge_impl_traits, merge_kinds, merge_visibility, set_external_syntax, shift_pos, shift_range,
};
pub use syntax::{
    MethodBody, PhpAlignment, PropertyKey, PydanticBaseRef, PydanticClassInfo, PydanticFieldDecl, PydanticModule,
    PytestFixture, PytestFixtureSlot, PytestFixtureUse, PytestFixtureUseKind, PytestImport, PytestModule,
    PythonCallTarget, PythonClassFacts, PythonFacts, PythonMethodFacts, PythonShadowing, PythonSuppression,
    bundler_additional_data, bundler_aliases, parse_pydantic_module, python_call_targets, resolve_fixture,
    visible_fixtures,
};

/// Parsed form of `languages/<id>.toml`. Backend-only; the UI gets [`LanguageInfo`].
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub struct LanguageConfig {
    pub id: LanguageId,
    pub name: String,
    #[serde(default)]
    pub extensions: Vec<String>,
    /// Exact file names, e.g. `Cargo.lock`, `Dockerfile`.
    #[serde(default)]
    pub filenames: Vec<String>,
    /// First-line regex, e.g. shebang `^#!.*\bpython`.
    #[serde(default)]
    pub first_line: Option<String>,
    #[serde(default)]
    pub line_comment: Option<String>,
    #[serde(default)]
    pub block_comment: Option<(String, String)>,
    #[serde(default)]
    pub indent: Option<IndentConfig>,
    /// Name of the CodeMirror/Lezer language the UI should load for instant highlighting.
    #[serde(default)]
    pub ui_mode: Option<String>,
    /// Modes replacing `ui_mode` in a framework's projects (Angular templates);
    /// the first one whose root marker is found applies.
    #[serde(default)]
    pub framework_ui_modes: Vec<FrameworkUiMode>,
    /// Files of this language in a framework's projects that their extension alone would
    /// give to another language (Django templates are `.html` files in `templates`).
    #[serde(default)]
    pub framework_files: Vec<FrameworkFiles>,
    #[serde(default)]
    pub tree_sitter: Option<String>,
    /// Also highlight the languages embedded in a file (the grammar's `injections.scm`), such as
    /// the SQL of a `<cfquery>`. Off unless the language was checked with it.
    #[serde(default)]
    pub injections: bool,
    #[serde(default)]
    pub language_servers: Vec<LanguageServerConfig>,
    #[serde(default)]
    pub debugger: Option<DebuggerConfig>,
    /// External formatter used when no language server can format, or selected in settings.
    #[serde(default)]
    pub formatter: Option<FormatterConfig>,
    /// Content of a new scratch file; `$END$` marks where the caret goes.
    #[serde(default)]
    pub scratch_template: Option<String>,
    /// Syntax nodes of the editor's grammar whose `<` `>` rainbow brackets colour.
    #[serde(default)]
    pub rainbow_brackets: RainbowBracketNodes,
    /// Typing rules for the editor's generic indentation and pairing.
    #[serde(default)]
    pub editing: EditingRules,
}

/// `[editing]` of a language definition: plain data for the editor's typing rules where the
/// language has no editor mode of its own (indentation) and everywhere (pairing), like the
/// rules built in for Python.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct EditingRules {
    /// A line whose code ends with one of these indents the next line (`{ ( [` always do).
    #[serde(alias = "indent-after")]
    pub indent_after: Vec<String>,
    /// A statement starting with one of these words dedents the next line.
    #[serde(alias = "dedent-after")]
    pub dedent_after: Vec<String>,
    /// Quotes auto-closed besides `'` and `"`, such as triple quotes.
    pub pairs: Vec<String>,
    /// String prefixes that may come right before a paired quote (`r`, `b`).
    #[serde(alias = "string-prefixes")]
    pub string_prefixes: Vec<String>,
    /// Backspace in leading whitespace goes to the nearest indent position.
    #[serde(alias = "indentation-based")]
    pub indentation_based: bool,
}

impl EditingRules {
    const MAX_ENTRIES: usize = 16;
    const MAX_ENTRY: usize = 8;

    /// The definition's `[editing]` lists: 1–8 characters each, no whitespace, at most 16.
    pub fn validate(&self) -> Result<(), String> {
        for (key, list) in [
            ("indent-after", &self.indent_after),
            ("dedent-after", &self.dedent_after),
            ("pairs", &self.pairs),
            ("string-prefixes", &self.string_prefixes),
        ] {
            if list.len() > Self::MAX_ENTRIES {
                return Err(format!("editing.{key}: at most {} entries", Self::MAX_ENTRIES));
            }
            if let Some(bad) = list
                .iter()
                .find(|e| e.is_empty() || e.chars().count() > Self::MAX_ENTRY || e.chars().any(char::is_whitespace))
            {
                return Err(format!(
                    "editing.{key}: {bad:?} must be 1–{} characters without whitespace",
                    Self::MAX_ENTRY
                ));
            }
        }
        if let Some(bad) = self.dedent_after.iter().find(|w| !w.chars().all(|c| c.is_alphanumeric() || c == '_')) {
            return Err(format!("editing.dedent-after: {bad:?} is not a word"));
        }
        if let Some(bad) = self.string_prefixes.iter().find(|w| !w.chars().all(char::is_alphanumeric)) {
            return Err(format!("editing.string-prefixes: {bad:?} must be letters or digits"));
        }
        Ok(())
    }
}

/// `[rainbow-brackets]` of a language definition: node names of its editor (Lezer)
/// grammar, so angle brackets are coloured only where the syntax tree says they
/// delimit something, never in comparisons or shifts.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(default)]
pub struct RainbowBracketNodes {
    /// Nodes spanning `<` … `>` whose delimiters pair up: type argument and parameter lists.
    pub angle: Vec<String>,
    /// Markup tags (`<a>`, `</a>`, `<a/>`); an element's start and end tags pair up.
    pub tags: Vec<String>,
}

/// An external formatting tool and its language-specific parser.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub struct FormatterConfig {
    pub tool: String,
    pub parser: String,
    #[serde(default)]
    pub range: bool,
}

/// A CodeMirror mode for the files of a framework's projects.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub struct FrameworkUiMode {
    pub ui_mode: String,
    /// Files whose presence in a directory above a file, up to the project
    /// folder, marks the framework's project, e.g. `angular.json`; matched like
    /// language servers' `root-markers`.
    pub root_markers: Vec<String>,
}

/// Files in a framework's folder: a file with one of `extensions` below a folder named
/// `folder`, which has a root marker in a directory above it.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub struct FrameworkFiles {
    pub folder: String,
    /// Without the dot, compared ignoring case.
    pub extensions: Vec<String>,
    /// Matched like language servers' `root-markers`, e.g. `manage.py`.
    pub root_markers: Vec<String>,
    /// Require the marker directly beside `folder`.
    #[serde(default)]
    pub root_marker_in_parent: bool,
    /// Markers of a project the rule is not for. With these or `stop-markers`, the nearest
    /// directory above decides (`exclude-markers` first), and the user's File Types
    /// associations of the extension win over the rule.
    #[serde(default)]
    pub exclude_markers: Vec<String>,
    /// The search does not go above a directory with one of these, nor into the home folder.
    #[serde(default)]
    pub stop_markers: Vec<String>,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all(serialize = "camelCase", deserialize = "kebab-case"))]
pub struct IndentConfig {
    // Plugin languages also round-trip through the desktop's JSON representation.
    #[serde(alias = "tabSize")]
    pub tab_size: u32,
    #[serde(alias = "insertSpaces")]
    pub insert_spaces: bool,
}

/// Additions to the tsserver project of a tree without `tsconfig.json` / `jsconfig.json`.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct TsserverProjectExtras {
    /// File extensions a tsserver plugin handles, registered with the sources (`vue`).
    pub extensions: Vec<String>,
    /// `compilerOptions.paths` with absolute targets: the bundler's module aliases
    /// (`@/*` → `<root>/src/*` in a Vue CLI project).
    pub paths: BTreeMap<String, Vec<String>>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub struct LanguageServerConfig {
    /// Stable name, e.g. `rust-analyzer`.
    pub name: String,
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub env: BTreeMap<String, String>,
    /// Environment variables the server can't start without (PowerShell Editor
    /// Services' `PSES_BUNDLE_PATH`): while one is unset it counts as missing.
    #[serde(default)]
    pub requires_env: Vec<String>,
    /// Files whose presence marks a workspace root, e.g. `Cargo.toml`;
    /// `file#table` requires the TOML file to contain that dotted table, e.g.
    /// `pyproject.toml#tool.ruff`, or the JSON file that dotted key, e.g.
    /// `package.json#devDependencies.tailwindcss`.
    #[serde(default)]
    pub root_markers: Vec<String>,
    /// Serve only files below a root marker, not the whole project: a framework's
    /// server (Angular) next to the language's own one.
    #[serde(default)]
    pub require_root_marker: bool,
    /// JSON passed as `initializationOptions`.
    #[serde(default)]
    pub initialization_options: Option<toml::Value>,
    /// Answers `workspace/configuration`; without it the sections are looked up
    /// in `initialization_options`.
    #[serde(default)]
    pub settings: Option<serde_json::Value>,
    /// Human hint shown when the binary is missing.
    #[serde(default)]
    pub install_hint: Option<String>,
    /// `host:port` of a server that speaks LSP over TCP (Godot's editor). Connects
    /// there when something listens; otherwise starts `command` (when installed)
    /// and connects once it accepts: to `127.0.0.1:${port}` when the arguments
    /// contain `${port}` (a free port), else to this address. `${root}` in the
    /// arguments is the workspace root. A server reached without starting it is
    /// never shut down or killed by the IDE.
    #[serde(default)]
    pub connect: Option<String>,
    /// An alternative to the servers listed before it (pyright after
    /// basedpyright): only used while none of those is installed.
    #[serde(default)]
    pub fallback: bool,
    /// Names of servers listed after this one that it makes redundant (a PHP server
    /// with its own Laravel support replaces `laravel-lsp`): they aren't used while
    /// this one serves the file.
    #[serde(default)]
    pub replaces: Vec<String>,
    /// The server registers for the documents of other languages it reads (a framework's
    /// configuration files), by document selector: it is sent those too, wherever it runs.
    #[serde(default)]
    pub dynamic_documents: bool,
    /// The `languageId` this server is told for the language's documents, when it
    /// knows them under another one (`php` for a PHP server on a Blade view).
    #[serde(default)]
    pub language_id: Option<String>,
    /// Another language whose server of this name also reads this language's files
    /// (the PHP server on the project's Twig templates and `.env`). The server is
    /// used only below one of its root markers, and only while it is the one that
    /// language uses there. Joins use the other language's direct server definitions.
    #[serde(default)]
    pub joins: Option<String>,
    /// Glob patterns of the files of the language the server reads (`**/lang/**/*.json`);
    /// empty means every one. `*` stays within a path segment.
    #[serde(default)]
    pub files: Vec<String>,
    /// What the server is used for (`completion`, `code-action`, `diagnostics`,
    /// … `FEATURES` in `ide-lsp/src/caps.rs`); empty means everything. The other
    /// capabilities it announces are ignored, so a refactoring-only server next
    /// to the language's own one adds no completion, hover or formatting.
    #[serde(default)]
    pub features: Vec<String>,
    /// Code action kinds kept from the server, matched like LSP's `only`
    /// (`refactor` keeps `refactor.extract`); empty keeps every kind.
    #[serde(default)]
    pub code_action_kinds: Vec<String>,
    /// Newest Java release the server runs on (kotlin-language-server: 21). A
    /// newer `JAVA_HOME` is replaced by the newest installed JDK that fits.
    #[serde(default)]
    pub max_java: Option<u32>,
    /// Set by the settings hook when the server can't run here (jdtls without
    /// a JDK 21+); reported as the failure instead of launching it.
    #[serde(skip)]
    pub launch_error: Option<String>,
    /// Register source files with tsserver when no project configuration exists.
    #[serde(default)]
    pub tsserver_project: bool,
    /// Set by the settings hook: what that registered project adds to its defaults.
    #[serde(skip)]
    pub tsserver_project_extras: TsserverProjectExtras,
    /// Re-sends the open documents (unchanged) once `workspace/configuration` is answered:
    /// the server (Intelephense) applies some settings, such as the PHP version, only when
    /// it parses a document.
    #[serde(default)]
    pub resync_on_configuration: bool,
    /// Server-created work-done tokens to ignore, including slash-delimited suffixes.
    /// Client-created request tokens are handled independently.
    #[serde(default)]
    pub ignored_progress_token_prefixes: Vec<String>,
    /// Set by the settings hook: what the user sees as the server when another program serves
    /// in its place (TypeScript 7's own `tsc --lsp` for vtsls).
    #[serde(skip)]
    pub display_name: Option<String>,
    /// Set on plugin languages: start exactly this approved program.
    #[serde(skip)]
    pub pinned: Option<ServerPin>,
}

/// A declaration belongs to its plugin even when two servers use the same tool.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ServerPin {
    pub plugin: String,
    pub binary: ProgramPin,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub struct DebuggerConfig {
    /// DAP adapter name, e.g. `codelldb`, `debugpy`, `js-debug`, `delve`.
    pub adapter: String,
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    /// `stdio` or `tcp`.
    #[serde(default = "default_transport")]
    pub transport: String,
    /// `tcp` only: `host:port` of an adapter running inside another program (the
    /// Godot editor). Used when it accepts connections; otherwise `command` is started.
    #[serde(default)]
    pub connect: Option<String>,
    #[serde(default)]
    pub install_hint: Option<String>,
    /// The adapter's lazy values (DAP `presentationHint.lazy`) are renderings such as `toString()`,
    /// safe to compute for every value shown: they are resolved before the UI sees them, as IDEA
    /// shows `toString()` at once. Off (getters with side effects), a value resolves when opened.
    #[serde(default)]
    pub resolve_lazy_variables: bool,
    /// Set on plugin languages: start exactly this approved program.
    #[serde(skip)]
    pub pinned: Option<ProgramPin>,
}

/// The program a plugin's `process:` grant approved:
/// a plugin language's server or debug adapter starts from this exact path,
/// and only while the file still has the approved content. Set by the plugin
/// host, never read from a definition.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ProgramPin {
    pub path: PathBuf,
    /// blake3 of the file when approved.
    pub hash: String,
}

impl ProgramPin {
    /// Approves `path` as it is now.
    pub fn approve(path: impl Into<PathBuf>) -> std::io::Result<Self> {
        let path = path.into();
        let hash = ide_extension::ledger::file_hash(&path)?;
        Ok(Self { path, hash })
    }

    /// Checks the file right before it is started; the error tells the user what to do.
    pub fn verify(&self) -> Result<&Path, String> {
        match ide_extension::ledger::file_hash(&self.path) {
            Ok(hash) if hash == self.hash => Ok(&self.path),
            Ok(_) => Err(format!(
                "{} changed since it was approved; review the plugin's permissions in Settings › Plugins",
                self.path.display()
            )),
            Err(e) => Err(format!("{}: {e}", self.path.display())),
        }
    }
}

fn default_transport() -> String {
    "stdio".into()
}

/// The UI-facing view of a language.
#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct LanguageInfo {
    pub id: LanguageId,
    pub name: String,
    pub extensions: Vec<String>,
    pub ui_mode: Option<String>,
    pub line_comment: Option<String>,
    pub block_comment: Option<(String, String)>,
    pub indent: Option<IndentConfig>,
    /// A debug adapter is configured (breakpoints make sense in these files).
    #[serde(default)]
    #[specta(optional)]
    pub debuggable: bool,
    /// The configured debug adapter (`[debugger] adapter`), offered for run configurations.
    #[serde(default)]
    #[specta(optional)]
    pub debug_adapter: Option<String>,
    /// Names of the configured language servers (Settings › Inspections).
    #[serde(default)]
    #[specta(optional)]
    pub language_servers: Vec<String>,
    /// Exact file names and file-name patterns of the definition (Settings › File Types).
    #[serde(default)]
    #[specta(optional)]
    pub filenames: Vec<String>,
    /// First-line regex of the definition (shebangs, `<?php`).
    #[serde(default)]
    #[specta(optional)]
    pub first_line: Option<String>,
    /// Content of a new scratch file; `$END$` marks where the caret goes.
    #[serde(default)]
    #[specta(optional)]
    pub scratch_template: Option<String>,
    /// Syntax nodes whose `<` `>` rainbow brackets colour (Color Scheme › Rainbow brackets).
    #[serde(default)]
    #[specta(optional)]
    pub rainbow_brackets: RainbowBracketNodes,
    /// Typing rules (`[editing]`): indentation where the language has no editor mode, pairing.
    #[serde(default)]
    #[specta(optional)]
    pub editing: EditingRules,
}

impl From<&LanguageConfig> for LanguageInfo {
    fn from(c: &LanguageConfig) -> Self {
        Self {
            id: c.id.clone(),
            name: c.name.clone(),
            extensions: c.extensions.clone(),
            ui_mode: c.ui_mode.clone(),
            line_comment: c.line_comment.clone(),
            block_comment: c.block_comment.clone(),
            indent: c.indent,
            debuggable: c.debugger.is_some(),
            debug_adapter: c.debugger.as_ref().map(|d| d.adapter.clone()),
            language_servers: c.language_servers.iter().map(|s| s.name.clone()).collect(),
            filenames: c.filenames.clone(),
            first_line: c.first_line.clone(),
            scratch_template: c.scratch_template.clone(),
            rainbow_brackets: c.rainbow_brackets.clone(),
            editing: c.editing.clone(),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum FoldKind {
    Region,
    Comment,
    Imports,
    Compact,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct FoldRange {
    pub start_line: u32,
    pub end_line: u32,
    pub kind: FoldKind,
}

/// A symbol definition extracted for the project index.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SymbolTag {
    pub name: String,
    pub kind: SymbolKind,
    /// Enclosing symbol, e.g. class name for a method.
    pub container: Option<String>,
    pub range: Range,
    /// Whether the declaration carries its implementation (a function body, a class
    /// body) rather than only announcing the name (`int f(void);` in C/C++).
    #[serde(default)]
    pub definition: bool,
    /// Bare base names written in a class definition (`class X(A, B)`); empty for
    /// every other symbol, and for languages whose classes carry none.
    #[serde(default)]
    pub bases: Vec<String>,
    /// Kotlin `object`, `annotation class` and `abstract class`: a class whose icon differs.
    #[serde(default)]
    pub flavor: Option<ide_core::TypeFlavor>,
}

/// One inline TS/JS `<script>` block of a Vue SFC / HTML document.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ScriptRegion {
    /// Document-absolute UTF-8 byte offset of `text`, for tree-sitter parsing.
    /// Convert to UTF-16 positions before exposing ranges through IPC.
    pub base: usize,
    /// The language the block's `lang` attribute picks.
    pub language: LanguageId,
    /// The script text.
    pub text: String,
}
