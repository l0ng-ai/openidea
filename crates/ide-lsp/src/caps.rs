//! Client capabilities we advertise and the server capabilities we consult.

use crate::text::Encoding;
use globset::{GlobBuilder, GlobMatcher};
use serde_json::{Value, json};
use std::path::Path;

pub fn client_capabilities() -> Value {
    let symbol_kinds: Vec<u32> = (1..=26).collect();
    let completion_kinds: Vec<u32> = (1..=25).collect();
    json!({
        "general": {
            "positionEncodings": ["utf-16"],
            "staleRequestSupport": {
                "cancel": true,
                "retryOnContentModified": [
                    "textDocument/diagnostic",
                    "textDocument/semanticTokens/full",
                    "textDocument/inlayHint",
                    "textDocument/codeLens"
                ]
            },
            "markdown": { "parser": "marked", "version": "1.1.0" }
        },
        "window": {
            "workDoneProgress": true,
            "showMessage": { "messageActionItem": { "additionalPropertiesSupport": false } },
            "showDocument": { "support": true }
        },
        "workspace": {
            "applyEdit": true,
            "workspaceEdit": {
                "documentChanges": true,
                "resourceOperations": ["create", "rename", "delete"],
                "failureHandling": "abort",
                "normalizesLineEndings": true,
                "changeAnnotationSupport": { "groupsOnLabel": false }
            },
            "workspaceFolders": true,
            "fileOperations": { "dynamicRegistration": true, "willRename": true, "didRename": true },
            "configuration": true,
            "didChangeConfiguration": { "dynamicRegistration": false },
            "didChangeWatchedFiles": { "dynamicRegistration": true, "relativePatternSupport": true },
            "symbol": {
                "dynamicRegistration": false,
                "symbolKind": { "valueSet": symbol_kinds },
                "tagSupport": { "valueSet": [1] },
                "resolveSupport": { "properties": ["location.range"] }
            },
            "executeCommand": { "dynamicRegistration": false },
            "semanticTokens": { "refreshSupport": true },
            "codeLens": { "refreshSupport": true },
            "inlayHint": { "refreshSupport": true },
            "diagnostics": { "refreshSupport": true },
            "textDocumentContent": { "dynamicRegistration": true }
        },
        "textDocument": {
            "synchronization": {
                "dynamicRegistration": false,
                "willSave": false,
                "willSaveWaitUntil": false,
                "didSave": true
            },
            "completion": {
                "dynamicRegistration": false,
                "contextSupport": true,
                "insertTextMode": 1,
                "completionItem": {
                    "snippetSupport": true,
                    "commitCharactersSupport": true,
                    "documentationFormat": ["markdown", "plaintext"],
                    "deprecatedSupport": true,
                    "preselectSupport": true,
                    "tagSupport": { "valueSet": [1] },
                    "insertReplaceSupport": true,
                    "resolveSupport": {
                        "properties": ["documentation", "detail", "additionalTextEdits", "command"]
                    },
                    "insertTextModeSupport": { "valueSet": [1] },
                    "labelDetailsSupport": true
                },
                "completionItemKind": { "valueSet": completion_kinds },
                "completionList": {
                    "itemDefaults": ["commitCharacters", "editRange", "insertTextFormat", "insertTextMode", "data"]
                }
            },
            "hover": { "dynamicRegistration": false, "contentFormat": ["markdown", "plaintext"] },
            "signatureHelp": {
                "dynamicRegistration": false,
                "contextSupport": true,
                "signatureInformation": {
                    "documentationFormat": ["markdown", "plaintext"],
                    "parameterInformation": { "labelOffsetSupport": true },
                    "activeParameterSupport": true
                }
            },
            "declaration": { "dynamicRegistration": false, "linkSupport": true },
            "definition": { "dynamicRegistration": false, "linkSupport": true },
            "typeDefinition": { "dynamicRegistration": false, "linkSupport": true },
            "implementation": { "dynamicRegistration": false, "linkSupport": true },
            "references": { "dynamicRegistration": false },
            "documentHighlight": { "dynamicRegistration": false },
            "documentSymbol": {
                "dynamicRegistration": false,
                "symbolKind": { "valueSet": symbol_kinds },
                "hierarchicalDocumentSymbolSupport": true,
                "tagSupport": { "valueSet": [1] },
                "labelSupport": true
            },
            "codeAction": {
                "dynamicRegistration": false,
                "codeActionLiteralSupport": {
                    "codeActionKind": {
                        "valueSet": [
                            "", "quickfix", "refactor", "refactor.extract", "refactor.inline",
                            "refactor.rewrite", "source", "source.organizeImports", "source.fixAll"
                        ]
                    }
                },
                "isPreferredSupport": true,
                "disabledSupport": true,
                "dataSupport": true,
                "resolveSupport": { "properties": ["edit", "command"] },
                "honorsChangeAnnotations": false
            },
            "codeLens": { "dynamicRegistration": false },
            "documentLink": { "dynamicRegistration": false, "tooltipSupport": true },
            "colorProvider": { "dynamicRegistration": false },
            "formatting": { "dynamicRegistration": false },
            "rangeFormatting": { "dynamicRegistration": false },
            "rename": {
                "dynamicRegistration": false,
                "prepareSupport": true,
                "prepareSupportDefaultBehavior": 1,
                "honorsChangeAnnotations": false
            },
            "diagnostic": { "dynamicRegistration": false, "relatedDocumentSupport": false },
            "publishDiagnostics": {
                "relatedInformation": true,
                "tagSupport": { "valueSet": [1, 2] },
                "versionSupport": true,
                "codeDescriptionSupport": true,
                "dataSupport": true
            },
            "semanticTokens": {
                "dynamicRegistration": false,
                "requests": { "range": true, "full": { "delta": true } },
                "tokenTypes": [
                    "namespace", "type", "class", "enum", "interface", "struct", "typeParameter",
                    "parameter", "variable", "property", "enumMember", "event", "function", "method",
                    "macro", "keyword", "modifier", "comment", "string", "number", "regexp",
                    "operator", "decorator"
                ],
                // The native TypeScript server only sends modifiers the client advertises.
                "tokenModifiers": [
                    "declaration", "definition", "readonly", "static", "deprecated", "abstract",
                    "async", "modification", "documentation", "defaultLibrary", "local"
                ],
                "formats": ["relative"],
                "overlappingTokenSupport": false,
                "multilineTokenSupport": false,
                "serverCancelSupport": true,
                "augmentsSyntaxTokens": true
            },
            "inlayHint": { "dynamicRegistration": false },
            "inlineCompletion": { "dynamicRegistration": true },
            "callHierarchy": { "dynamicRegistration": false },
            "typeHierarchy": { "dynamicRegistration": false }
        },
        // rust-analyzer: report when the project has loaded (`quiescent`).
        // java-analyzer: Spring bean and AOP markers of open documents may have changed
        // (`spring_beans.rs`, `spring_aop.rs`).
        "experimental": {
            "serverStatusNotification": true,
            "java-analyzer/springBeanMarkersChanged": true,
            "java-analyzer/springAopMarkersChanged": true,
            "java-analyzer/springEventMarkersChanged": true
        },
        // Jupyter notebooks: code cells are synced with `notebookDocument/*` (see `notebook.rs`).
        "notebookDocument": { "synchronization": { "dynamicRegistration": false, "executionSummarySupport": false } }
    })
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SyncKind {
    None,
    Full,
    Incremental,
}

/// Parsed view of `InitializeResult.capabilities`, kept as raw JSON so unusual
/// server payloads never fail deserialization.
#[derive(Clone, Debug)]
pub struct ServerCaps {
    pub raw: Value,
    pub encoding: Encoding,
    pub open_close: bool,
    pub sync: SyncKind,
    /// `Some(include_text)` when the server wants `didSave`.
    pub save: Option<bool>,
    pub semantic_legend: Option<(Vec<String>, Vec<String>)>,
    /// Applied to what the server announces, now and in later registrations.
    pub restriction: Restriction,
    /// Registrations for the documents their `documentSelector` picks ([`Self::for_document`]).
    pub scoped: Vec<ScopedRegistration>,
}

/// A dynamic registration limited to some documents, e.g. Roslyn's Razor features for
/// `{ language: "aspnetcorerazor", pattern: "**/*.{razor,cshtml}" }`.
#[derive(Clone, Debug)]
pub struct ScopedRegistration {
    id: String,
    method: String,
    selector: Vec<DocumentFilter>,
    /// The registration options without the selector.
    options: Value,
}

/// An LSP `DocumentFilter`: every part it has must match. File documents only.
#[derive(Clone, Debug)]
struct DocumentFilter {
    language: Option<String>,
    scheme: Option<String>,
    pattern: Option<GlobMatcher>,
}

/// Language ids servers use for one of the IDE's, which the selectors they send name.
const LANGUAGE_ALIASES: &[(&str, &str)] = &[("aspnetcorerazor", "razor")];

impl DocumentFilter {
    /// `None` when the filter can't be read: not an object, a field this doesn't know (a
    /// notebook's), or one of the wrong type. Such a filter selects no document, rather than
    /// more documents than the server meant.
    fn parse(filter: &Value) -> Option<Self> {
        let fields = filter.as_object()?;
        if fields.keys().any(|key| !matches!(key.as_str(), "language" | "scheme" | "pattern")) {
            return None;
        }
        let text = |key: &str| match fields.get(key) {
            None | Some(Value::Null) => Some(None),
            Some(Value::String(s)) => Some(Some(s.clone())),
            Some(_) => None,
        };
        let (language, scheme) = (text("language")?, text("scheme")?);
        let pattern = match fields.get("pattern") {
            None | Some(Value::Null) => None,
            // A relative pattern (`{ baseUri, pattern }`) is matched below its base.
            Some(Value::String(glob)) => Some(glob.clone()),
            Some(relative @ Value::Object(_)) => {
                let base = relative.get("baseUri").and_then(|b| b.as_str().or_else(|| b.get("uri")?.as_str()));
                let glob = relative.get("pattern").and_then(Value::as_str)?;
                let base = base.and_then(crate::uri::uri_to_path)?;
                Some(format!("{}/{glob}", base.to_string_lossy().replace('\\', "/").trim_end_matches('/')))
            }
            Some(_) => return None,
        };
        let pattern = match pattern {
            Some(glob) => Some(GlobBuilder::new(&glob).literal_separator(true).build().ok()?.compile_matcher()),
            None => None,
        };
        let filter = Self { language, scheme, pattern };
        (filter.language.is_some() || filter.scheme.is_some() || filter.pattern.is_some()).then_some(filter)
    }

    fn selects(&self, language: &str, path: &Path) -> bool {
        let language_matches = self.language.as_deref().is_none_or(|l| {
            l == language || LANGUAGE_ALIASES.iter().any(|&(theirs, ours)| theirs == l && ours == language)
        });
        language_matches
            && self.scheme.as_deref().is_none_or(|s| s == "file")
            && self.pattern.as_ref().is_none_or(|p| p.is_match(path))
    }
}

/// LSP request method → server capability key, for features and dynamic registration.
pub fn capability_key(method: &str) -> Option<&'static str> {
    Some(match method {
        "textDocument/completion" => "completionProvider",
        "textDocument/hover" => "hoverProvider",
        "textDocument/signatureHelp" => "signatureHelpProvider",
        "textDocument/definition" => "definitionProvider",
        "textDocument/declaration" => "declarationProvider",
        "textDocument/typeDefinition" => "typeDefinitionProvider",
        "textDocument/implementation" => "implementationProvider",
        "textDocument/references" => "referencesProvider",
        "textDocument/documentHighlight" => "documentHighlightProvider",
        "textDocument/documentSymbol" => "documentSymbolProvider",
        "workspace/symbol" => "workspaceSymbolProvider",
        "textDocument/codeAction" => "codeActionProvider",
        "workspace/executeCommand" => "executeCommandProvider",
        "textDocument/rename" => "renameProvider",
        "textDocument/formatting" => "documentFormattingProvider",
        "textDocument/rangeFormatting" => "documentRangeFormattingProvider",
        "textDocument/inlayHint" => "inlayHintProvider",
        "textDocument/inlineCompletion" => "inlineCompletionProvider",
        "textDocument/semanticTokens" | "textDocument/semanticTokens/full" => "semanticTokensProvider",
        "textDocument/codeLens" => "codeLensProvider",
        "textDocument/documentLink" => "documentLinkProvider",
        "textDocument/prepareCallHierarchy" => "callHierarchyProvider",
        "textDocument/prepareTypeHierarchy" => "typeHierarchyProvider",
        "textDocument/onTypeFormatting" => "documentOnTypeFormattingProvider",
        "textDocument/documentColor" => "colorProvider",
        "textDocument/foldingRange" => "foldingRangeProvider",
        "textDocument/selectionRange" => "selectionRangeProvider",
        "textDocument/linkedEditingRange" => "linkedEditingRangeProvider",
        _ => return None,
    })
}

/// Names for a server's `features` → the capability keys each one keeps.
pub const FEATURES: &[(&str, &[&str])] = &[
    ("completion", &["completionProvider"]),
    ("inline-completion", &["inlineCompletionProvider"]),
    ("hover", &["hoverProvider"]),
    ("signature-help", &["signatureHelpProvider"]),
    ("definition", &["definitionProvider"]),
    ("declaration", &["declarationProvider"]),
    ("type-definition", &["typeDefinitionProvider"]),
    ("implementation", &["implementationProvider"]),
    ("references", &["referencesProvider"]),
    ("document-highlight", &["documentHighlightProvider"]),
    ("document-symbol", &["documentSymbolProvider"]),
    ("workspace-symbol", &["workspaceSymbolProvider"]),
    ("code-action", &["codeActionProvider", "executeCommandProvider"]),
    ("code-lens", &["codeLensProvider", "executeCommandProvider"]),
    ("rename", &["renameProvider"]),
    (
        "formatting",
        &["documentFormattingProvider", "documentRangeFormattingProvider", "documentOnTypeFormattingProvider"],
    ),
    ("inlay-hint", &["inlayHintProvider"]),
    ("semantic-tokens", &["semanticTokensProvider"]),
    ("document-link", &["documentLinkProvider"]),
    ("call-hierarchy", &["callHierarchyProvider"]),
    ("type-hierarchy", &["typeHierarchyProvider"]),
    ("folding-range", &["foldingRangeProvider"]),
    ("selection-range", &["selectionRangeProvider"]),
    ("diagnostics", &["diagnosticProvider"]),
];

/// A server's `features` and `code-action-kinds`: the part of its capabilities
/// the IDE uses.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Restriction {
    /// Allowed `*Provider` keys; `None` allows all.
    keys: Option<Vec<&'static str>>,
    /// Code action kind prefixes kept; empty keeps all.
    action_kinds: Vec<String>,
}

impl Restriction {
    /// Unknown feature names are logged and ignored.
    pub fn new(server: &str, features: &[String], action_kinds: &[String]) -> Self {
        let keys = (!features.is_empty()).then(|| {
            let mut keys = Vec::new();
            for name in features {
                match FEATURES.iter().find(|(n, _)| n == name) {
                    Some((_, k)) => keys.extend_from_slice(k),
                    None => tracing::warn!("{server}: unknown feature `{name}` in `features`"),
                }
            }
            keys
        });
        Self { keys, action_kinds: action_kinds.to_vec() }
    }

    fn allows(&self, key: &str) -> bool {
        self.keys.as_ref().is_none_or(|k| k.contains(&key))
    }

    /// Whether the server is used for go-to-implementation navigation (Spring bean markers too).
    pub fn implementation(&self) -> bool {
        self.allows("implementationProvider")
    }

    /// Whether the server is used for go-to-definition navigation (Go to Source Definition too).
    pub fn definition(&self) -> bool {
        self.allows("definitionProvider")
    }

    /// Whether the server's `publishDiagnostics` are shown.
    pub fn diagnostics(&self) -> bool {
        self.allows("diagnosticProvider")
    }

    /// Whether a code action of `kind` is kept; one without a kind only when
    /// every kind is.
    pub fn keeps_action(&self, kind: Option<&str>) -> bool {
        self.action_kinds.is_empty() || kind.is_some_and(|k| self.action_kinds.iter().any(|p| kind_within(k, p)))
    }

    /// The kinds the server can still return: those it lists that are kept,
    /// narrowed to the kept prefixes below them (`refactor` → `refactor.extract`).
    fn advertised_kinds(&self, listed: Option<Vec<String>>) -> Vec<String> {
        let Some(listed) = listed else { return self.action_kinds.clone() };
        let mut out = Vec::new();
        for k in &listed {
            let narrowed: Vec<&String> = if self.keeps_action(Some(k)) {
                vec![k]
            } else {
                self.action_kinds.iter().filter(|p| kind_within(p, k)).collect()
            };
            for k in narrowed {
                if !out.contains(k) {
                    out.push(k.clone());
                }
            }
        }
        out
    }
}

/// `kind` is `prefix` or below it (`refactor.extract` within `refactor`).
fn kind_within(kind: &str, prefix: &str) -> bool {
    kind.strip_prefix(prefix).is_some_and(|rest| rest.is_empty() || rest.starts_with('.'))
}

fn truthy(v: Option<&Value>) -> bool {
    !matches!(v, None | Some(Value::Null) | Some(Value::Bool(false)))
}

impl ServerCaps {
    pub fn parse(raw: Value) -> Self {
        let encoding = Encoding::parse(raw.get("positionEncoding").and_then(Value::as_str));
        let (open_close, sync, save) = match raw.get("textDocumentSync") {
            Some(Value::Number(n)) => (true, sync_kind(n.as_u64()), None),
            Some(Value::Object(o)) => {
                let save = match o.get("save") {
                    Some(Value::Bool(true)) => Some(false),
                    Some(Value::Object(s)) => Some(s.get("includeText").and_then(Value::as_bool).unwrap_or(false)),
                    _ => None,
                };
                let sync = sync_kind(o.get("change").and_then(Value::as_u64));
                (o.get("openClose").and_then(Value::as_bool).unwrap_or(false), sync, save)
            }
            _ => (false, SyncKind::None, None),
        };
        let semantic_legend = raw.pointer("/semanticTokensProvider/legend").map(|l| {
            let strings = |key: &str| -> Vec<String> {
                l.get(key)
                    .and_then(Value::as_array)
                    .map(|a| a.iter().filter_map(|s| s.as_str().map(str::to_owned)).collect())
                    .unwrap_or_default()
            };
            (strings("tokenTypes"), strings("tokenModifiers"))
        });
        Self {
            raw,
            encoding,
            open_close,
            sync,
            save,
            semantic_legend,
            restriction: Restriction::default(),
            scoped: Vec::new(),
        }
    }

    /// Drops the capabilities outside the server's `features`, and code action
    /// kinds outside its `code-action-kinds`. Document sync, workspace options
    /// and `experimental` stay.
    pub fn restrict(&mut self, restriction: Restriction) {
        if let Some(o) = self.raw.as_object_mut() {
            o.retain(|key, _| !key.ends_with("Provider") || restriction.allows(key));
        }
        if self.has("codeActionProvider") && !restriction.action_kinds.is_empty() {
            let kinds = restriction.advertised_kinds(self.code_action_kinds());
            if kinds.is_empty() {
                // It lists only kinds that aren't kept: nothing to ask it for.
                if let Some(o) = self.raw.as_object_mut() {
                    o.remove("codeActionProvider");
                }
            } else {
                if !self.raw["codeActionProvider"].is_object() {
                    self.raw["codeActionProvider"] = json!({});
                }
                self.raw["codeActionProvider"]["codeActionKinds"] = json!(kinds);
            }
        }
        if !restriction.allows("semanticTokensProvider") {
            self.semantic_legend = None;
        }
        self.restriction = restriction;
    }

    /// Whether the server statically advertises the capability under `key`.
    pub fn has(&self, key: &str) -> bool {
        truthy(self.raw.get(key))
    }

    /// `provider.sub == true`, e.g. `completionProvider.resolveProvider`.
    pub fn has_sub(&self, key: &str, sub: &str) -> bool {
        self.raw.get(key).and_then(|v| v.get(sub)).and_then(Value::as_bool).unwrap_or(false)
    }

    pub fn semantic_tokens_full(&self) -> bool {
        match self.raw.get("semanticTokensProvider") {
            Some(Value::Object(o)) => truthy(o.get("full")),
            _ => false,
        }
    }

    /// The server answers `textDocument/semanticTokens/range`.
    pub fn semantic_tokens_range(&self) -> bool {
        self.raw.pointer("/semanticTokensProvider/range").is_some_and(|v| truthy(Some(v)))
    }

    /// The server answers `textDocument/semanticTokens/full/delta`.
    pub fn semantic_tokens_delta(&self) -> bool {
        self.raw.pointer("/semanticTokensProvider/full/delta").and_then(Value::as_bool) == Some(true)
    }

    pub fn completion_triggers(&self) -> Vec<String> {
        self.raw
            .pointer("/completionProvider/triggerCharacters")
            .and_then(Value::as_array)
            .map(|a| a.iter().filter_map(|s| s.as_str().map(str::to_owned)).collect())
            .unwrap_or_default()
    }

    /// `codeActionProvider.codeActionKinds`; `None` when the server does not list them.
    pub fn code_action_kinds(&self) -> Option<Vec<String>> {
        self.raw
            .pointer("/codeActionProvider/codeActionKinds")
            .and_then(Value::as_array)
            .map(|a| a.iter().filter_map(|s| s.as_str().map(str::to_owned)).collect())
    }

    pub fn commands(&self) -> Vec<String> {
        self.raw
            .pointer("/executeCommandProvider/commands")
            .and_then(Value::as_array)
            .map(|a| a.iter().filter_map(|s| s.as_str().map(str::to_owned)).collect())
            .unwrap_or_default()
    }

    /// URI schemes served by `workspace/textDocumentContent` (LSP 3.18).
    pub fn content_schemes(&self) -> Vec<String> {
        self.raw
            .pointer("/workspace/textDocumentContent/schemes")
            .and_then(Value::as_array)
            .map(|a| a.iter().filter_map(|s| s.as_str().map(str::to_owned)).collect())
            .unwrap_or_default()
    }

    /// Whether `notebookDocumentSync` takes Jupyter notebooks (`file:`) with cells of `language`:
    /// a selector that names no notebook, or `jupyter-notebook` / `*`, and no cell languages or
    /// `language` among them.
    pub fn syncs_notebooks(&self, language: &str) -> bool {
        let Some(selectors) = self.raw.pointer("/notebookDocumentSync/notebookSelector").and_then(Value::as_array)
        else {
            return false;
        };
        selectors.iter().any(|s| {
            let notebook = match s.get("notebook") {
                None | Some(Value::Null) => true,
                Some(Value::String(kind)) => kind == "jupyter-notebook" || kind == "*",
                Some(filter) => {
                    filter
                        .get("notebookType")
                        .and_then(Value::as_str)
                        .is_none_or(|t| t == "jupyter-notebook" || t == "*")
                        && filter.get("scheme").and_then(Value::as_str).is_none_or(|s| s == "file")
                }
            };
            let cells = match s.get("cells").and_then(Value::as_array) {
                None => true,
                Some(cells) => cells.iter().any(|c| c.get("language").and_then(Value::as_str) == Some(language)),
            };
            notebook && cells && (s.get("notebook").is_some() || s.get("cells").is_some())
        })
    }

    /// `workspace.fileOperations.<op>` registration options (`op`: `willRename`, `didRename`).
    pub fn file_operation(&self, op: &str) -> Option<&Value> {
        self.raw.pointer(&format!("/workspace/fileOperations/{op}")).filter(|v| v.is_object())
    }

    /// Applies a `client/registerCapability` registration (best effort).
    pub fn register(&mut self, method: &str, options: Option<&Value>) {
        if let Some(op) = file_operation_key(method)
            && let Some(opts) = options
        {
            if !self.raw.get("workspace").is_some_and(Value::is_object) {
                self.raw["workspace"] = json!({});
            }
            if !self.raw["workspace"].get("fileOperations").is_some_and(Value::is_object) {
                self.raw["workspace"]["fileOperations"] = json!({});
            }
            self.raw["workspace"]["fileOperations"][op] = opts.clone();
            return;
        }
        if method == "workspace/textDocumentContent"
            && let Some(opts) = options
        {
            if !self.raw.get("workspace").is_some_and(Value::is_object) {
                self.raw["workspace"] = json!({});
            }
            self.raw["workspace"]["textDocumentContent"] = opts.clone();
            return;
        }
        if let Some(key) = capability_key(method)
            && !self.restriction.allows(key)
        {
            return;
        }
        if method == "textDocument/semanticTokens"
            && let Some(opts) = options
        {
            self.raw["semanticTokensProvider"] = opts.clone();
            let restriction = std::mem::take(&mut self.restriction);
            let scoped = std::mem::take(&mut self.scoped);
            *self = Self::parse(std::mem::take(&mut self.raw));
            self.restriction = restriction;
            self.scoped = scoped;
            return;
        }
        // JDT LS registers the commands of bundles that were not loaded when it initialized.
        if method == "workspace/executeCommand"
            && let Some(added) = options.and_then(|o| o.get("commands")).and_then(Value::as_array)
        {
            if !self.raw.get("executeCommandProvider").is_some_and(Value::is_object) {
                self.raw["executeCommandProvider"] = json!({ "commands": [] });
            }
            let provider = &mut self.raw["executeCommandProvider"];
            if !provider.get("commands").is_some_and(Value::is_array) {
                provider["commands"] = json!([]);
            }
            let commands = provider["commands"].as_array_mut().expect("commands");
            for command in added {
                if !commands.contains(command) {
                    commands.push(command.clone());
                }
            }
            return;
        }
        if method == "textDocument/didSave" {
            let include = options.and_then(|o| o.get("includeText")).and_then(Value::as_bool).unwrap_or(false);
            self.save = Some(include);
            return;
        }
        if method == "textDocument/didChange" {
            self.sync = sync_kind(options.and_then(|o| o.get("syncKind")).and_then(Value::as_u64));
            return;
        }
        if method == "textDocument/didOpen" || method == "textDocument/didClose" {
            self.open_close = true;
            return;
        }
        if let Some(key) = capability_key(method)
            && !self.has(key)
        {
            self.raw[key] = options.cloned().filter(|o| o.is_object()).unwrap_or(Value::Bool(true));
            if key == "codeActionProvider" {
                // Registered kinds go through the same narrowing as announced ones.
                let restriction = std::mem::take(&mut self.restriction);
                self.restrict(restriction);
            }
        }
    }

    /// Takes a registration with a `documentSelector` as one for the documents it selects; false
    /// when it has none, or a `null` one (the server's own documents), or isn't for a feature.
    pub fn register_scoped(&mut self, id: &str, method: &str, options: Option<&Value>) -> bool {
        let Some(key) = capability_key(method) else { return false };
        let selector: Vec<DocumentFilter> = match options.and_then(|o| o.get("documentSelector")) {
            None | Some(Value::Null) => return false,
            Some(Value::Array(filters)) => filters.iter().filter_map(DocumentFilter::parse).collect(),
            // Scoped all the same: a filter that can't be read selects no document, and a
            // selector without filters none at all, rather than every document of the server.
            Some(_) => Vec::new(),
        };
        if !self.restriction.allows(key) {
            return true;
        }
        let mut options = options.cloned().unwrap_or(Value::Null);
        if let Some(o) = options.as_object_mut() {
            o.remove("documentSelector");
        }
        self.scoped.retain(|s| s.id != id);
        self.scoped.push(ScopedRegistration { id: id.to_owned(), method: method.to_owned(), selector, options });
        true
    }

    /// Drops the scoped registration `id`; false when there is none.
    pub fn unregister_scoped(&mut self, id: &str) -> bool {
        let before = self.scoped.len();
        self.scoped.retain(|s| s.id != id);
        self.scoped.len() != before
    }

    /// The capabilities for a document of `language` at `path` when scoped registrations select
    /// it: these, with each of them in place of what the server announced for its feature.
    pub fn for_document(&self, language: &str, path: &Path) -> Option<ServerCaps> {
        let mut selected =
            self.scoped.iter().filter(|s| s.selector.iter().any(|f| f.selects(language, path))).peekable();
        selected.peek()?;
        let mut caps = ServerCaps { scoped: Vec::new(), ..self.clone() };
        for s in selected {
            let Some(key) = capability_key(&s.method) else { continue };
            caps.raw[key] = if s.options.as_object().is_some_and(|o| !o.is_empty()) {
                s.options.clone()
            } else {
                Value::Bool(true)
            };
        }
        // The legend, code action kinds and the rest follow from the raw capabilities.
        let restriction = std::mem::take(&mut caps.restriction);
        let (encoding, open_close, sync, save) = (caps.encoding, caps.open_close, caps.sync, caps.save);
        caps = ServerCaps { encoding, open_close, sync, save, ..Self::parse(caps.raw) };
        caps.restrict(restriction);
        Some(caps)
    }

    pub fn unregister(&mut self, method: &str) {
        if let Some(op) = file_operation_key(method) {
            if let Some(ops) = self.raw.pointer_mut("/workspace/fileOperations").and_then(Value::as_object_mut) {
                ops.remove(op);
            }
            return;
        }
        if let Some(key) = capability_key(method)
            && let Some(o) = self.raw.as_object_mut()
        {
            o.remove(key);
        }
    }
}

fn file_operation_key(method: &str) -> Option<&'static str> {
    match method {
        "workspace/willRenameFiles" => Some("willRename"),
        "workspace/didRenameFiles" => Some("didRename"),
        _ => None,
    }
}

fn sync_kind(n: Option<u64>) -> SyncKind {
    match n {
        Some(1) => SyncKind::Full,
        Some(2) => SyncKind::Incremental,
        _ => SyncKind::None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_sync_and_features() {
        let c = ServerCaps::parse(json!({
            "positionEncoding": "utf-8",
            "textDocumentSync": { "openClose": true, "change": 2, "save": { "includeText": true } },
            "completionProvider": { "resolveProvider": true, "triggerCharacters": [".", ":"] },
            "hoverProvider": true,
            "definitionProvider": false,
            "semanticTokensProvider": { "legend": { "tokenTypes": ["a"], "tokenModifiers": ["m"] }, "full": { "delta": true } }
        }));
        assert_eq!(c.encoding, Encoding::Utf8);
        assert_eq!(c.sync, SyncKind::Incremental);
        assert!(c.open_close);
        assert_eq!(c.save, Some(true));
        assert!(c.has("hoverProvider") && !c.has("definitionProvider") && !c.has("renameProvider"));
        assert!(c.has_sub("completionProvider", "resolveProvider"));
        assert_eq!(c.completion_triggers(), vec![".", ":"]);
        assert!(c.semantic_tokens_full());
        assert_eq!(c.semantic_legend, Some((vec!["a".into()], vec!["m".into()])));

        let c = ServerCaps::parse(json!({ "textDocumentSync": 1 }));
        assert_eq!((c.sync, c.open_close, c.save), (SyncKind::Full, true, None));
    }

    /// Roslyn's C# capabilities, and the Razor registrations it sends (cohosting).
    fn roslyn_with_razor() -> ServerCaps {
        let mut c = ServerCaps::parse(json!({
            "textDocumentSync": { "openClose": true, "change": 2 },
            "completionProvider": { "resolveProvider": true, "triggerCharacters": [".", " "] },
            "hoverProvider": true,
            "semanticTokensProvider": { "legend": { "tokenTypes": ["class", "keyword"], "tokenModifiers": ["static"] }, "full": true, "range": true }
        }));
        let razor = json!([{ "language": "aspnetcorerazor", "pattern": "**/*.{razor,cshtml}" }]);
        for (id, method, options) in [
            (
                "1",
                "textDocument/completion",
                json!({ "documentSelector": razor, "resolveProvider": true, "triggerCharacters": ["@", "<", "."] }),
            ),
            (
                "2",
                "textDocument/semanticTokens",
                json!({
                    "documentSelector": razor,
                    "legend": { "tokenTypes": ["class", "keyword", "razorTransition"], "tokenModifiers": ["static", "razorCode"] },
                    "full": true
                }),
            ),
            ("3", "textDocument/documentColor", json!({ "documentSelector": razor })),
        ] {
            assert!(c.register_scoped(id, method, Some(&options)), "{method}");
        }
        c
    }

    #[test]
    fn registrations_with_a_selector_apply_to_the_documents_it_selects() {
        let c = roslyn_with_razor();
        let razor = c.for_document("razor", Path::new("/p/Views/Home/Index.cshtml")).expect("selected");
        assert_eq!(razor.completion_triggers(), vec!["@", "<", "."]);
        assert_eq!(
            razor.semantic_legend,
            Some((
                vec!["class".into(), "keyword".into(), "razorTransition".into()],
                vec!["static".into(), "razorCode".into()]
            ))
        );
        assert!(razor.semantic_tokens_full() && razor.has("colorProvider") && razor.has("hoverProvider"));
        assert!(razor.open_close && razor.sync == SyncKind::Incremental && razor.scoped.is_empty());
        // C# files keep Roslyn's own capabilities.
        assert!(c.for_document("csharp", Path::new("/p/Controllers/HomeController.cs")).is_none());
        assert_eq!(c.completion_triggers(), vec![".", " "]);
        assert!(!c.has("colorProvider"));
        // Both parts of the filter must match: language (Roslyn's name for it) and pattern.
        assert!(c.for_document("html", Path::new("/p/Index.cshtml")).is_none());
        assert!(c.for_document("razor", Path::new("/p/Counter.razor")).is_some());
        assert!(c.for_document("razor", Path::new("/p/notes.txt")).is_none());
    }

    #[test]
    fn scoped_registrations_unregister_by_id_and_respect_features() {
        let mut c = roslyn_with_razor();
        assert!(c.unregister_scoped("3"));
        assert!(!c.unregister_scoped("3"));
        let razor = c.for_document("razor", Path::new("/p/Index.cshtml")).unwrap();
        assert!(!razor.has("colorProvider"));
        // Without a selector, a registration is the server's (the existing behaviour).
        assert!(!c.register_scoped("4", "textDocument/rename", Some(&json!({ "prepareProvider": true }))));
        // A feature the server is restricted from stays off for the documents too.
        c.restrict(Restriction::new("roslyn", &["completion".into()], &[]));
        let selector = json!({ "documentSelector": [{ "pattern": "**/*.cshtml" }] });
        assert!(c.register_scoped("5", "textDocument/documentColor", Some(&selector)));
        assert!(!c.for_document("razor", Path::new("/p/Index.cshtml")).unwrap().has("colorProvider"));
    }

    #[test]
    fn selectors_that_select_nothing_stay_scoped() {
        let mut c = roslyn_with_razor();
        for (id, selector) in [
            ("6", json!([])),
            ("7", json!([{ "pattern": "**/*.{cshtml" }])),
            ("8", json!([{ "notebook": "jupyter-notebook" }])),
            ("9", json!("**/*.cshtml")),
            // A field of the wrong type doesn't drop out, widening the filter to the others.
            ("10", json!([{ "language": 42, "scheme": "file" }])),
            ("11", json!([{ "scheme": "file", "pattern": 7 }])),
            ("12", json!([{ "language": "razor", "notebookType": "x" }])),
            ("13", json!([7])),
        ] {
            let options = json!({ "documentSelector": selector });
            assert!(c.register_scoped(id, "textDocument/formatting", Some(&options)), "{selector}");
        }
        assert!(!c.has("documentFormattingProvider"));
        assert!(!c.for_document("razor", Path::new("/p/Index.cshtml")).unwrap().has("documentFormattingProvider"));
        assert!(c.for_document("csharp", Path::new("/p/Home.cs")).is_none());
        // A null selector is the server's own documents.
        let options = json!({ "documentSelector": null });
        assert!(!c.register_scoped("14", "textDocument/formatting", Some(&options)));
    }

    #[test]
    fn dynamic_registration() {
        let mut c = ServerCaps::parse(json!({}));
        c.register("textDocument/formatting", None);
        assert!(c.has("documentFormattingProvider"));
        c.unregister("textDocument/formatting");
        assert!(!c.has("documentFormattingProvider"));
        c.register("textDocument/didChange", Some(&json!({ "syncKind": 2 })));
        assert_eq!(c.sync, SyncKind::Incremental);
        assert!(c.file_operation("willRename").is_none());
        c.register("workspace/willRenameFiles", Some(&json!({ "filters": [] })));
        assert!(c.file_operation("willRename").is_some());
        c.unregister("workspace/willRenameFiles");
        assert!(c.file_operation("willRename").is_none());
        // Commands registered later join those announced at initialization.
        let mut c = ServerCaps::parse(json!({ "executeCommandProvider": { "commands": ["a"] } }));
        c.register("workspace/executeCommand", Some(&json!({ "commands": ["b", "a"] })));
        assert_eq!(c.commands(), vec!["a", "b"]);
        let mut c = ServerCaps::parse(json!({}));
        c.register("workspace/executeCommand", Some(&json!({ "commands": ["b"] })));
        assert_eq!(c.commands(), vec!["b"]);
    }

    fn restriction(features: &[&str], kinds: &[&str]) -> Restriction {
        let owned = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        Restriction::new("test", &owned(features), &owned(kinds))
    }

    #[test]
    fn features_drop_other_capabilities() {
        let mut c = ServerCaps::parse(json!({
            "textDocumentSync": 2,
            "completionProvider": {},
            "hoverProvider": true,
            "documentFormattingProvider": true,
            "foldingRangeProvider": true,
            "codeActionProvider": { "resolveProvider": true },
            "executeCommandProvider": { "commands": ["rope.extract"] },
            "semanticTokensProvider": { "legend": { "tokenTypes": [], "tokenModifiers": [] }, "full": true },
            "workspace": { "fileOperations": { "willRename": { "filters": [] } } },
            "experimental": { "x": true }
        }));
        c.restrict(restriction(&["code-action", "nope"], &[]));
        assert!(c.has("codeActionProvider") && c.has_sub("codeActionProvider", "resolveProvider"));
        assert_eq!(c.commands(), ["rope.extract"]);
        for key in ["completionProvider", "hoverProvider", "documentFormattingProvider", "foldingRangeProvider"] {
            assert!(!c.has(key), "{key}");
        }
        assert!(c.semantic_legend.is_none() && !c.semantic_tokens_full());
        assert_eq!((c.sync, c.open_close), (SyncKind::Incremental, true));
        assert!(c.file_operation("willRename").is_some() && c.raw["experimental"]["x"] == true);
        assert!(!c.restriction.diagnostics());
        assert_eq!(c.code_action_kinds(), None, "no kind filter: the server may return any kind");

        // Later registrations go through the same filter.
        c.register("textDocument/hover", None);
        c.register("textDocument/semanticTokens", Some(&json!({ "legend": {}, "full": true })));
        assert!(!c.has("hoverProvider") && !c.has("semanticTokensProvider"));
        c.register("textDocument/didSave", None);
        assert_eq!(c.save, Some(false));

        let mut c = ServerCaps::parse(json!({ "hoverProvider": true, "semanticTokensProvider": { "full": true } }));
        c.restrict(Restriction::default());
        assert!(c.has("hoverProvider") && c.restriction.diagnostics(), "no `features`: everything");
        c.restrict(restriction(&["semantic-tokens", "diagnostics"], &[]));
        c.register("textDocument/semanticTokens", Some(&json!({ "legend": {}, "full": true })));
        assert!(!c.has("hoverProvider") && c.semantic_tokens_full() && c.restriction.diagnostics());
        c.register("textDocument/hover", None);
        assert!(!c.has("hoverProvider"), "the restriction survives re-parsing semantic tokens");
    }

    #[test]
    fn code_action_kinds_narrow_what_is_asked_and_kept() {
        let r = restriction(&[], &["refactor", "source.fixAll"]);
        assert!(r.keeps_action(Some("refactor")) && r.keeps_action(Some("refactor.extract.function")));
        assert!(r.keeps_action(Some("source.fixAll.ruff")));
        assert!(!r.keeps_action(Some("refactorx")) && !r.keeps_action(Some("source")) && !r.keeps_action(None));
        assert!(Restriction::default().keeps_action(None));

        let kinds = |provider: Value| {
            let mut c = ServerCaps::parse(json!({ "codeActionProvider": provider }));
            c.restrict(r.clone());
            c.has("codeActionProvider").then(|| c.code_action_kinds().unwrap())
        };
        assert_eq!(kinds(json!(true)), Some(vec!["refactor".into(), "source.fixAll".into()]));
        assert_eq!(
            kinds(json!({ "codeActionKinds": ["quickfix", "refactor.extract", "source"] })),
            Some(vec!["refactor.extract".into(), "source.fixAll".into()]),
        );
        assert_eq!(kinds(json!({ "codeActionKinds": ["quickfix"] })), None, "nothing it lists is kept");

        let mut c = ServerCaps::parse(json!({}));
        c.restrict(r.clone());
        c.register("textDocument/codeAction", Some(&json!({ "codeActionKinds": ["quickfix", "refactor.inline"] })));
        assert_eq!(c.code_action_kinds(), Some(vec!["refactor.inline".into()]));
    }

    #[test]
    fn notebook_sync_selectors() {
        let syncs = |selector: Value| {
            ServerCaps::parse(json!({ "notebookDocumentSync": { "notebookSelector": [selector] } }))
                .syncs_notebooks("python")
        };
        // basedpyright
        assert!(syncs(json!({
            "notebook": { "scheme": "file", "notebookType": "jupyter-notebook" }, "cells": [{ "language": "python" }]
        })));
        // Ruff: any notebook with Python cells.
        assert!(syncs(json!({ "cells": [{ "language": "python" }] })));
        assert!(syncs(json!({ "notebook": "*" })));
        assert!(!syncs(json!({ "notebook": "interactive" })));
        assert!(!syncs(json!({ "notebook": { "notebookType": "jupyter-notebook", "scheme": "untitled" } })));
        assert!(!syncs(json!({ "cells": [{ "language": "r" }] })));
        assert!(!syncs(json!({})));
        assert!(!ServerCaps::parse(json!({ "textDocumentSync": 2 })).syncs_notebooks("python"));
    }

    #[test]
    fn language_definitions_use_known_feature_names() {
        for lang in ide_language::LanguageRegistry::load(None).unwrap().all() {
            for server in &lang.language_servers {
                for name in &server.features {
                    assert!(FEATURES.iter().any(|(n, _)| n == name), "{}: unknown feature `{name}`", server.name);
                }
            }
        }
    }

    #[test]
    fn feature_names_cover_every_capability_the_ide_asks_for() {
        let named: Vec<&str> = FEATURES.iter().flat_map(|(_, keys)| keys.iter().copied()).collect();
        for method in [
            "textDocument/completion",
            "textDocument/hover",
            "textDocument/signatureHelp",
            "textDocument/definition",
            "textDocument/declaration",
            "textDocument/typeDefinition",
            "textDocument/implementation",
            "textDocument/references",
            "textDocument/documentHighlight",
            "textDocument/documentSymbol",
            "workspace/symbol",
            "textDocument/codeAction",
            "workspace/executeCommand",
            "textDocument/rename",
            "textDocument/formatting",
            "textDocument/rangeFormatting",
            "textDocument/inlayHint",
            "textDocument/inlineCompletion",
            "textDocument/semanticTokens",
            "textDocument/codeLens",
            "textDocument/documentLink",
            "textDocument/prepareCallHierarchy",
            "textDocument/prepareTypeHierarchy",
        ] {
            let key = capability_key(method).unwrap();
            assert!(named.contains(&key), "{method} ({key}) has no feature name");
        }
    }
}
