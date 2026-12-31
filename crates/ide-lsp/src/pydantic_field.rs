//! Workaround for `basedpyright` and `pyright` reporting `reportCallIssue` missing-argument
//! errors on Pydantic models whose optional fields pass defaults positionally to `Field(...)`
//! (e.g. `output: Any = Field(None, description="...")` or `truncated: bool = Field(False)`).
//!
//! Under PEP 681 (`@dataclass_transform`), static type checkers only recognize `default=`
//! passed by keyword, whereas Pydantic accepts the first positional argument as the default
//! value (except `...`, `Ellipsis`, `PydanticUndefined`, and `Undefined`). PyCharm treats
//! these fields as optional; drop or trim only the parameters backed by a positional
//! `Field(...)` default on a confirmed Pydantic model without a custom `__init__`, keeping
//! genuinely missing required arguments and all other diagnostics intact.

use crate::server::{Running, Server};
use crate::text::{DocText, Encoding, units};
use crate::uri::{path_to_uri, uri_to_path};
use crate::{LspManager, Target, scope};
use ide_core::LanguageId;
use ide_language::{
    MAX_PARSE_BYTES, PydanticClassInfo, PydanticModule, PythonCallTarget, parse_pydantic_module, python_call_targets,
};
use lsp_types as lsp;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

/// Maximum inheritance hops walked when checking whether a class inherits from Pydantic `BaseModel`.
const MAX_BASE_DEPTH: usize = 6;
/// Maximum wall-clock time spent resolving cross-file definitions for one diagnostic batch.
const BATCH_TIMEOUT: Duration = Duration::from_secs(2);
/// Per-request timeout for `textDocument/definition`.
const DEFINITION_TIMEOUT: Duration = Duration::from_millis(800);

/// Whether `server_name` is a Pyright-family server (`basedpyright` or `pyright`).
pub(crate) fn is_pyright_server(server_name: &str) -> bool {
    crate::python_lsp::SERVERS.contains(&server_name)
}

/// Fast check: true when `server_name` is `basedpyright`/`pyright` and at least one diagnostic
/// is a missing-argument `reportCallIssue` (or legacy `reportGeneralTypeIssues`).
pub(crate) fn has_candidates(server_name: &str, diagnostics: &[lsp::Diagnostic]) -> bool {
    is_pyright_server(server_name) && diagnostics.iter().any(|d| parse_missing_args(d).is_some())
}

/// Unresolved cross-file candidates handed off from `publish_diagnostics` to an async task.
struct PendingBatch {
    path: PathBuf,
    uri: lsp::Uri,
    doc_text: Arc<DocText>,
    enc: Encoding,
    /// `(diagnostic_index, parsed_missing_args, call_target)`
    entries: Vec<(usize, MissingArgs, PythonCallTarget)>,
}

/// Sanitizes `diagnostics` end-to-end asynchronously (used by `inspect::snapshot_diagnostics`).
pub(crate) async fn sanitize_async(
    mgr: &LspManager,
    target: &Target,
    path: &Path,
    uri: &lsp::Uri,
    doc_text: Arc<DocText>,
    diagnostics: &mut Vec<lsp::Diagnostic>,
) {
    let enc = target.enc();
    let can_def = target.run.caps.read().has("definitionProvider");
    let mut actions = HashMap::new();
    let Some(pending) =
        collect_sync_and_pending(&target.server.name, path, uri, doc_text, enc, can_def, diagnostics, &mut actions)
    else {
        apply_actions(diagnostics, &actions);
        return;
    };
    resolve_pending_async(mgr, &target.server, &target.run, &pending, &mut actions).await;
    apply_actions(diagnostics, &actions);
}

/// Unresolved cross-file work produced by [`begin_sanitize`] to finish asynchronously.
pub(crate) struct PendingWork {
    batch: PendingBatch,
    resolved: HashMap<usize, FilterAction>,
}

/// Synchronous entry point for `publish_diagnostics`: returns `None` when sanitization completed
/// synchronously (with `diagnostics` already updated), or `Some(PendingWork)` when cross-file
/// `textDocument/definition` lookups are needed.
pub(crate) fn begin_sanitize(
    server_name: &str,
    path: &Path,
    uri: &lsp::Uri,
    doc_text: Option<Arc<DocText>>,
    enc: Encoding,
    can_goto_definition: bool,
    diagnostics: &mut Vec<lsp::Diagnostic>,
) -> Option<PendingWork> {
    if !has_candidates(server_name, diagnostics) {
        return None;
    }
    let doc_text = doc_text?;
    let mut resolved = HashMap::new();
    match collect_sync_and_pending(
        server_name,
        path,
        uri,
        doc_text,
        enc,
        can_goto_definition,
        diagnostics,
        &mut resolved,
    ) {
        Some(batch) => Some(PendingWork { batch, resolved }),
        None => {
            apply_actions(diagnostics, &resolved);
            None
        }
    }
}

/// Finishes [`PendingWork`] asynchronously using `textDocument/definition`, then updates `diagnostics`.
pub(crate) async fn finish_sanitize(
    mgr: &LspManager,
    server: &Arc<Server>,
    run: &Running,
    mut work: PendingWork,
    diagnostics: &mut Vec<lsp::Diagnostic>,
) {
    resolve_pending_async(mgr, server, run, &work.batch, &mut work.resolved).await;
    apply_actions(diagnostics, &work.resolved);
}

#[allow(clippy::too_many_arguments)]
fn collect_sync_and_pending(
    server_name: &str,
    path: &Path,
    uri: &lsp::Uri,
    doc_text: Arc<DocText>,
    enc: Encoding,
    can_goto_definition: bool,
    diagnostics: &[lsp::Diagnostic],
    resolved: &mut HashMap<usize, FilterAction>,
) -> Option<PendingBatch> {
    if !has_candidates(server_name, diagnostics) {
        return None;
    }
    let mut candidate_indices = Vec::new();
    let mut parsed_args = Vec::new();
    let mut byte_ranges = Vec::new();
    for (idx, diag) in diagnostics.iter().enumerate() {
        if let Some(missing) = parse_missing_args(diag) {
            let start_ide = doc_text.lsp_to_ide(enc, diag.range.start);
            let end_ide = doc_text.lsp_to_ide(enc, diag.range.end);
            candidate_indices.push(idx);
            parsed_args.push(missing);
            byte_ranges.push((doc_text.byte_offset(start_ide), doc_text.byte_offset(end_ide)));
        }
    }
    if candidate_indices.is_empty() {
        return None;
    }

    let targets = python_call_targets(doc_text.as_str(), &byte_ranges);
    let mut same_file_module: Option<PydanticModule> = None;
    let mut same_file_cache: HashMap<String, SameFileResolution> = HashMap::new();
    let mut pending = Vec::new();

    for ((idx, missing), target) in candidate_indices.into_iter().zip(parsed_args).zip(targets) {
        let Some(target) = target else { continue };
        if target.scope_byte == 0 && target.expr == target.name {
            let module = same_file_module.get_or_insert_with(|| parse_pydantic_module(doc_text.as_str()));
            if module.top_level_class(&target.name).is_some() {
                let res = same_file_cache
                    .entry(target.name.clone())
                    .or_insert_with(|| resolve_same_file(module, &target.name));
                match res {
                    SameFileResolution::Pydantic(defaults) => {
                        if let Some(action) = filter_action(&missing, defaults) {
                            resolved.insert(idx, action);
                        }
                        continue;
                    }
                    SameFileResolution::NotPydantic => continue,
                    SameFileResolution::NeedsExternalBase => {}
                }
            }
        }
        if can_goto_definition {
            pending.push((idx, missing, target));
        }
    }

    (!pending.is_empty()).then(|| PendingBatch {
        path: path.to_owned(),
        uri: uri.clone(),
        doc_text,
        enc,
        entries: pending,
    })
}

async fn resolve_pending_async(
    mgr: &LspManager,
    server: &Arc<Server>,
    run: &Running,
    batch: &PendingBatch,
    resolved: &mut HashMap<usize, FilterAction>,
) {
    let deadline = Instant::now() + BATCH_TIMEOUT;
    let mut resolver = CrossFileResolver::new(mgr, server, run, batch.enc, deadline);
    resolver.seed_module(batch.path.clone(), batch.doc_text.as_str().to_owned());

    // Deduplicate lookups across multiple calls to the same model in one file (e.g. 50 calls to `ToolResult`).
    let mut callee_cache: HashMap<(usize, String), Option<HashSet<String>>> = HashMap::new();

    for (idx, missing, target) in &batch.entries {
        if Instant::now() >= deadline {
            break;
        }
        let key = (target.scope_byte, target.expr.clone());
        let defaults = if let Some(cached) = callee_cache.get(&key) {
            cached.clone()
        } else {
            let line = batch.doc_text.line(target.ident_line as usize);
            let col = units(&line[..target.ident_byte_col.min(line.len())], batch.enc) as u32;
            let pos = lsp::Position::new(target.ident_line, col);
            let computed = resolver.resolve_call_target(&batch.uri, pos).await;
            callee_cache.insert(key, computed.clone());
            computed
        };
        if let Some(defaults) = defaults
            && let Some(action) = filter_action(missing, &defaults)
        {
            resolved.insert(*idx, action);
        }
    }
}

// ------------------------------------------------------------------ cross-file class & MRO resolution

struct LoadedModule {
    text: String,
    parsed: PydanticModule,
}

struct CrossFileResolver<'a> {
    mgr: &'a LspManager,
    server: &'a Arc<Server>,
    run: &'a Running,
    enc: Encoding,
    deadline: Instant,
    modules: HashMap<PathBuf, Option<LoadedModule>>,
    /// Memoized `(class_file, class_line)` → positional-default parameter names (`None` if not
    /// a Pydantic model or if it has a custom `__init__`).
    class_cache: HashMap<(PathBuf, u32), Option<HashSet<String>>>,
}

impl<'a> CrossFileResolver<'a> {
    fn new(mgr: &'a LspManager, server: &'a Arc<Server>, run: &'a Running, enc: Encoding, deadline: Instant) -> Self {
        Self { mgr, server, run, enc, deadline, modules: HashMap::new(), class_cache: HashMap::new() }
    }

    fn seed_module(&mut self, path: PathBuf, text: String) {
        let parsed = parse_pydantic_module(&text);
        self.modules.insert(path, Some(LoadedModule { text, parsed }));
    }

    async fn resolve_call_target(&mut self, uri: &lsp::Uri, pos: lsp::Position) -> Option<HashSet<String>> {
        let (def_path, def_line) = self.goto_definition(uri, pos).await?;
        self.resolve_class_at(def_path, def_line).await
    }

    async fn resolve_class_at(&mut self, start_path: PathBuf, start_line: u32) -> Option<HashSet<String>> {
        let cache_key = (start_path.clone(), start_line);
        if let Some(cached) = self.class_cache.get(&cache_key) {
            return cached.clone();
        }
        let result = self.walk_hierarchy(start_path, start_line).await;
        self.class_cache.insert(cache_key, result.clone());
        result
    }

    async fn walk_hierarchy(&mut self, start_path: PathBuf, start_line: u32) -> Option<HashSet<String>> {
        let mut confirmed_pydantic = false;
        let mut field_defaults: HashMap<String, bool> = HashMap::new();
        let mut visited: HashSet<(PathBuf, u32)> = HashSet::new();
        // DFS stack in reverse base order so left-most bases are visited first (subclass → bases).
        let mut stack: Vec<(PathBuf, u32, usize)> = vec![(start_path, start_line, 0)];

        while let Some((path, line, depth)) = stack.pop() {
            if depth > MAX_BASE_DEPTH || Instant::now() >= self.deadline {
                continue;
            }
            if !visited.insert((path.clone(), line)) {
                continue;
            }
            let Some(loaded) = self.load_module(&path) else {
                continue;
            };
            let Some(cls) = loaded.parsed.class_at_line(line).cloned() else {
                // Target is not a `class_definition` (e.g. a function, method, or variable).
                if depth == 0 {
                    return None;
                }
                continue;
            };

            if is_pydantic_library_base(&path, &cls.name) {
                confirmed_pydantic = true;
                continue;
            }
            if cls.has_custom_init {
                // Explicit `def __init__` replaces Pydantic's synthesized `__init__`.
                return None;
            }

            record_class_fields(&cls, &mut field_defaults);

            // Resolve bases left-to-right; push onto LIFO stack in reverse so left-most runs first.
            let mut next_bases = Vec::new();
            for base in &cls.bases {
                if base.is_pydantic_base {
                    confirmed_pydantic = true;
                    continue;
                }
                if depth >= MAX_BASE_DEPTH {
                    continue;
                }
                if let Some(local) =
                    self.modules.get(&path).and_then(Option::as_ref).and_then(|m| m.parsed.class_by_name(&base.name))
                {
                    next_bases.push((path.clone(), local.class_line));
                    continue;
                }
                if let Some(target) = self.goto_definition_in_file(&path, base.ident_line, base.ident_byte_col).await {
                    next_bases.push(target);
                }
            }
            for (base_path, base_line) in next_bases.into_iter().rev() {
                stack.push((base_path, base_line, depth + 1));
            }
        }

        if !confirmed_pydantic {
            return None;
        }
        let defaults: HashSet<String> =
            field_defaults.into_iter().filter_map(|(name, has_default)| has_default.then_some(name)).collect();
        (!defaults.is_empty()).then_some(defaults)
    }

    fn load_module(&mut self, path: &Path) -> Option<&LoadedModule> {
        if !self.modules.contains_key(path) {
            let text =
                self.mgr.text_for_path(path).map(|doc| doc.as_str().to_owned()).or_else(|| read_bounded_file(path));
            let loaded = text.map(|t| {
                let parsed = parse_pydantic_module(&t);
                LoadedModule { text: t, parsed }
            });
            self.modules.insert(path.to_owned(), loaded);
        }
        self.modules.get(path).and_then(Option::as_ref)
    }

    async fn goto_definition_in_file(&mut self, path: &Path, line: u32, byte_col: usize) -> Option<(PathBuf, u32)> {
        let enc = self.enc;
        let (text, col) = {
            let loaded = self.load_module(path)?;
            let line_str = loaded.text.split('\n').nth(line as usize).unwrap_or("");
            let line_str = line_str.strip_suffix('\r').unwrap_or(line_str);
            let col = units(&line_str[..byte_col.min(line_str.len())], enc) as u32;
            (loaded.text.clone(), col)
        };
        let uri = path_to_uri(path);
        let pos = lsp::Position::new(line, col);
        let already_open = self.mgr.docs.lock().values().any(|d| {
            d.path == path && d.servers.iter().any(|a| a.server.id == self.server.id && a.opened_gen.is_some())
        });
        if already_open {
            return self.goto_definition(&uri, pos).await;
        }
        // Hold closed file transiently (with diagnostics suppressed) so `textDocument/definition` works.
        let target = Target::new(self.server.clone(), self.run.clone());
        let mut transient = scope::TransientFiles::empty(self.mgr, &target);
        transient.hold(path, &LanguageId::new("python"), &text);
        let result = self.goto_definition(&uri, pos).await;
        drop(transient);
        result
    }

    async fn goto_definition(&self, uri: &lsp::Uri, pos: lsp::Position) -> Option<(PathBuf, u32)> {
        let remaining = self.deadline.checked_duration_since(Instant::now())?;
        let timeout = remaining.min(DEFINITION_TIMEOUT);
        let params = json!({
            "textDocument": { "uri": uri.as_str() },
            "position": { "line": pos.line, "character": pos.character },
        });
        let resp = tokio::time::timeout(
            timeout,
            self.run.peer.request::<Value, Value>("textDocument/definition", params, None),
        )
        .await
        .ok()?
        .ok()?;
        extract_first_definition_location(&resp)
    }
}

fn extract_first_definition_location(value: &Value) -> Option<(PathBuf, u32)> {
    let first = match value {
        Value::Null => return None,
        Value::Array(arr) => arr.first()?,
        Value::Object(_) => value,
        _ => return None,
    };
    // `Location`: `{ uri, range }`; `LocationLink`: `{ targetUri, targetSelectionRange, targetRange }`.
    let uri = first.get("targetUri").or_else(|| first.get("uri")).and_then(Value::as_str)?;
    let line = first
        .get("targetSelectionRange")
        .or_else(|| first.get("targetRange"))
        .or_else(|| first.get("range"))
        .and_then(|r| r.get("start"))
        .and_then(|s| s.get("line"))
        .and_then(Value::as_u64)?;
    let path = uri_to_path(uri)?;
    Some((path, line as u32))
}

fn read_bounded_file(path: &Path) -> Option<String> {
    let meta = std::fs::metadata(path).ok()?;
    if meta.len() as usize > MAX_PARSE_BYTES {
        return None;
    }
    std::fs::read_to_string(path).ok()
}

/// True when `path` is inside an installed `pydantic` / `pydantic_settings` / `sqlmodel` package
/// and `class_name` is one of their model base classes (handles re-exports like `from compat import BaseModel`).
fn is_pydantic_library_base(path: &Path, class_name: &str) -> bool {
    if !matches!(class_name, "BaseModel" | "BaseSettings" | "SQLModel") {
        return false;
    }
    path.components()
        .any(|c| c.as_os_str().to_str().is_some_and(|s| matches!(s, "pydantic" | "pydantic_settings" | "sqlmodel")))
}

fn record_class_fields(cls: &PydanticClassInfo, field_defaults: &mut HashMap<String, bool>) {
    for field in &cls.fields {
        for param in &field.param_names {
            // Subclass (visited first) overrides base class.
            field_defaults.entry(param.clone()).or_insert(field.has_positional_field_default);
        }
    }
}

// ------------------------------------------------------------------ same-file fast resolution

enum SameFileResolution {
    Pydantic(HashSet<String>),
    NotPydantic,
    NeedsExternalBase,
}

fn resolve_same_file(module: &PydanticModule, class_name: &str) -> SameFileResolution {
    let Some(start) = module.top_level_class(class_name) else {
        return SameFileResolution::NotPydantic;
    };
    let mut confirmed_pydantic = false;
    let mut needs_external = false;
    let mut field_defaults: HashMap<String, bool> = HashMap::new();
    let mut visited: HashSet<u32> = HashSet::new();
    let mut stack: Vec<(&PydanticClassInfo, usize)> = vec![(start, 0)];

    while let Some((cls, depth)) = stack.pop() {
        if depth > MAX_BASE_DEPTH || !visited.insert(cls.class_line) {
            continue;
        }
        if cls.has_custom_init {
            return SameFileResolution::NotPydantic;
        }
        record_class_fields(cls, &mut field_defaults);
        let mut next = Vec::new();
        for base in &cls.bases {
            if base.is_pydantic_base {
                confirmed_pydantic = true;
            } else if let Some(local) = module.class_by_name(&base.name) {
                next.push(local);
            } else {
                needs_external = true;
            }
        }
        for local in next.into_iter().rev() {
            stack.push((local, depth + 1));
        }
    }

    if needs_external {
        // An external base could define `__init__`, inherit from `BaseModel`, or declare fields.
        return SameFileResolution::NeedsExternalBase;
    }
    if !confirmed_pydantic {
        return SameFileResolution::NotPydantic;
    }
    let defaults: HashSet<String> =
        field_defaults.into_iter().filter_map(|(name, has_default)| has_default.then_some(name)).collect();
    if defaults.is_empty() { SameFileResolution::NotPydantic } else { SameFileResolution::Pydantic(defaults) }
}

// ------------------------------------------------------------------ diagnostic message parsing & rewriting

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum FilterAction {
    Drop,
    Rewrite(String),
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct MissingArgs {
    params: Vec<String>,
    template: &'static MessageTemplate,
    quote_open: &'static str,
    quote_close: &'static str,
    separator: &'static str,
}

#[derive(Debug, PartialEq, Eq)]
struct MessageTemplate {
    singular_prefix: &'static str,
    singular_suffix: &'static str,
    plural_prefix: &'static str,
    plural_suffix: &'static str,
}

/// Pyright / basedpyright `Diagnostic.paramMissing` and `Diagnostic.paramsMissing` templates
/// across English and localized UI languages OpenIDEA sends via `initialize.locale`.
const TEMPLATES: &[MessageTemplate] = &[
    // en
    MessageTemplate {
        singular_prefix: "Argument missing for parameter ",
        singular_suffix: "",
        plural_prefix: "Arguments missing for parameters ",
        plural_suffix: "",
    },
    // zh-CN (variants across pyright / basedpyright releases)
    MessageTemplate {
        singular_prefix: "缺少参数 ",
        singular_suffix: " 的实参",
        plural_prefix: "缺少参数 ",
        plural_suffix: " 的实参",
    },
    MessageTemplate {
        singular_prefix: "缺少参数",
        singular_suffix: "的实参",
        plural_prefix: "缺少参数",
        plural_suffix: "的实参",
    },
    MessageTemplate {
        singular_prefix: "缺少形参 ",
        singular_suffix: " 的参数",
        plural_prefix: "缺少形参 ",
        plural_suffix: " 的参数",
    },
    MessageTemplate {
        singular_prefix: "缺少形参",
        singular_suffix: "的参数",
        plural_prefix: "缺少形参",
        plural_suffix: "的参数",
    },
    // zh-TW
    MessageTemplate {
        singular_prefix: "缺少參數 ",
        singular_suffix: " 的引數",
        plural_prefix: "缺少參數 ",
        plural_suffix: " 的引數",
    },
    MessageTemplate {
        singular_prefix: "缺少參數",
        singular_suffix: "的引數",
        plural_prefix: "缺少參數",
        plural_suffix: "的引數",
    },
    // ja
    MessageTemplate {
        singular_prefix: "パラメーター ",
        singular_suffix: " の引数がありません",
        plural_prefix: "パラメーター ",
        plural_suffix: " の引数がありません",
    },
    // ko
    MessageTemplate {
        singular_prefix: "매개 변수 ",
        singular_suffix: "에 대한 인수가 누락되었습니다.",
        plural_prefix: "매개 변수 ",
        plural_suffix: "에 대한 인수가 누락되었습니다.",
    },
    // de
    MessageTemplate {
        singular_prefix: "Fehlendes Argument für Parameter ",
        singular_suffix: "",
        plural_prefix: "Fehlende Argumente für die Parameter ",
        plural_suffix: "",
    },
    // fr
    MessageTemplate {
        singular_prefix: "Argument manquant pour le paramètre ",
        singular_suffix: "",
        plural_prefix: "Arguments manquants pour les paramètres ",
        plural_suffix: "",
    },
    // es
    MessageTemplate {
        singular_prefix: "Falta el argumento para el parámetro ",
        singular_suffix: "",
        plural_prefix: "Faltan argumentos para los parámetros ",
        plural_suffix: "",
    },
    // ru
    MessageTemplate {
        singular_prefix: "Отсутствует аргумент для параметра ",
        singular_suffix: "",
        plural_prefix: "Отсутствуют аргументы для параметров ",
        plural_suffix: "",
    },
    // pt-BR
    MessageTemplate {
        singular_prefix: "Argumento ausente para o parâmetro ",
        singular_suffix: "",
        plural_prefix: "Argumentos ausentes para os parâmetros ",
        plural_suffix: "",
    },
    // it
    MessageTemplate {
        singular_prefix: "Argomento mancante per il parametro ",
        singular_suffix: "",
        plural_prefix: "Argomenti mancanti per i parametri ",
        plural_suffix: "",
    },
    // pl
    MessageTemplate {
        singular_prefix: "Brak argumentu dla parametru ",
        singular_suffix: "",
        plural_prefix: "Brak argumentów dla parametrów ",
        plural_suffix: "",
    },
    // tr
    MessageTemplate {
        singular_prefix: "",
        singular_suffix: " parametresi için bağımsız değişken eksik",
        plural_prefix: "",
        plural_suffix: " parametreleri için bağımsız değişkenler eksik",
    },
];

const QUOTE_PAIRS: &[(&str, &str)] = &[("\"", "\""), ("“", "”"), ("「", "」"), ("« ", " »"), ("«", "»"), ("„", "”")];

fn is_call_issue_code(code: &Option<lsp::NumberOrString>) -> bool {
    matches!(
        code,
        Some(lsp::NumberOrString::String(s)) if matches!(s.as_str(), "reportCallIssue" | "reportGeneralTypeIssues")
    )
}

fn parse_missing_args(diagnostic: &lsp::Diagnostic) -> Option<MissingArgs> {
    if !is_call_issue_code(&diagnostic.code) {
        return None;
    }
    let msg = diagnostic.message.trim();
    if msg.contains('\n') {
        return None;
    }
    for template in TEMPLATES {
        if let Some(body) =
            msg.strip_prefix(template.plural_prefix).and_then(|s| s.strip_suffix(template.plural_suffix))
            && let Some((params, open, close, sep)) = parse_quoted_list(body)
        {
            return Some(MissingArgs { params, template, quote_open: open, quote_close: close, separator: sep });
        }
        if (template.singular_prefix != template.plural_prefix || template.singular_suffix != template.plural_suffix)
            && let Some(body) =
                msg.strip_prefix(template.singular_prefix).and_then(|s| s.strip_suffix(template.singular_suffix))
            && let Some((params, open, close, sep)) = parse_quoted_list(body)
            && params.len() == 1
        {
            return Some(MissingArgs { params, template, quote_open: open, quote_close: close, separator: sep });
        }
    }
    None
}

/// Parses `"a"` or `"a", "b", "c"` (or CJK/localized quoted equivalents) into parameter names.
fn parse_quoted_list(body: &str) -> Option<(Vec<String>, &'static str, &'static str, &'static str)> {
    let body = body.trim();
    for &(open, close) in QUOTE_PAIRS {
        if !body.starts_with(open) || !body.ends_with(close) {
            continue;
        }
        for sep in [", ", "、", "，", "， "] {
            let mut params = Vec::new();
            let mut ok = true;
            for part in body.split(sep) {
                let part = part.trim();
                let Some(inner) = part.strip_prefix(open).and_then(|s| s.strip_suffix(close)) else {
                    ok = false;
                    break;
                };
                if !is_valid_param_name(inner) {
                    ok = false;
                    break;
                }
                params.push(inner.to_owned());
            }
            if ok && !params.is_empty() {
                return Some((params, open, close, sep));
            }
        }
    }
    None
}

fn is_valid_param_name(s: &str) -> bool {
    let mut chars = s.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    if !(first == '_' || first.is_alphabetic()) {
        return false;
    }
    chars.all(|c| c == '_' || c.is_alphanumeric())
}

fn filter_action(missing: &MissingArgs, positional_defaults: &HashSet<String>) -> Option<FilterAction> {
    let remaining: Vec<&str> =
        missing.params.iter().map(String::as_str).filter(|p| !positional_defaults.contains(*p)).collect();
    if remaining.len() == missing.params.len() {
        return None;
    }
    if remaining.is_empty() {
        return Some(FilterAction::Drop);
    }
    let formatted: String = remaining
        .iter()
        .map(|p| format!("{}{}{}", missing.quote_open, p, missing.quote_close))
        .collect::<Vec<_>>()
        .join(missing.separator);
    let msg = if remaining.len() == 1 {
        format!("{}{formatted}{}", missing.template.singular_prefix, missing.template.singular_suffix)
    } else {
        format!("{}{formatted}{}", missing.template.plural_prefix, missing.template.plural_suffix)
    };
    Some(FilterAction::Rewrite(msg))
}

fn apply_actions(diagnostics: &mut Vec<lsp::Diagnostic>, actions: &HashMap<usize, FilterAction>) {
    if actions.is_empty() {
        return;
    }
    let mut idx = 0usize;
    diagnostics.retain_mut(|diag| {
        let cur = idx;
        idx += 1;
        match actions.get(&cur) {
            Some(FilterAction::Drop) => false,
            Some(FilterAction::Rewrite(msg)) => {
                diag.message = msg.clone();
                true
            }
            None => true,
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::uri::path_to_uri;

    fn call_diag(doc: &DocText, needle: &str, message: &str, enc: Encoding) -> lsp::Diagnostic {
        let start_byte = doc.as_str().find(needle).expect("needle in doc");
        let end_byte = start_byte + needle.len();
        let pos_of = |byte: usize| {
            let before = &doc.as_str()[..byte];
            let line = before.bytes().filter(|&b| b == b'\n').count() as u32;
            let line_start = before.rfind('\n').map_or(0, |i| i + 1);
            let col = units(&doc.as_str()[line_start..byte], enc) as u32;
            lsp::Position::new(line, col)
        };
        lsp::Diagnostic {
            range: lsp::Range::new(pos_of(start_byte), pos_of(end_byte)),
            severity: Some(lsp::DiagnosticSeverity::ERROR),
            code: Some(lsp::NumberOrString::String("reportCallIssue".into())),
            source: Some("basedpyright".into()),
            message: message.to_owned(),
            ..Default::default()
        }
    }

    #[test]
    fn parses_and_rewrites_english_and_localized_missing_argument_messages() {
        let d_multi = lsp::Diagnostic {
            code: Some(lsp::NumberOrString::String("reportCallIssue".into())),
            message: r#"Arguments missing for parameters "success", "output", "title""#.into(),
            ..Default::default()
        };
        let parsed = parse_missing_args(&d_multi).unwrap();
        assert_eq!(parsed.params, vec!["success", "output", "title"]);
        let defaults: HashSet<String> = ["output", "title"].into_iter().map(str::to_owned).collect();
        assert_eq!(
            filter_action(&parsed, &defaults),
            Some(FilterAction::Rewrite(r#"Argument missing for parameter "success""#.into()))
        );

        let all_defaults: HashSet<String> = ["success", "output", "title"].into_iter().map(str::to_owned).collect();
        assert_eq!(filter_action(&parsed, &all_defaults), Some(FilterAction::Drop));

        // Chinese locale (both curly and ASCII quotes).
        let d_zh = lsp::Diagnostic {
            code: Some(lsp::NumberOrString::String("reportCallIssue".into())),
            message: "缺少参数“success”、“output”的实参".into(),
            ..Default::default()
        };
        let parsed_zh = parse_missing_args(&d_zh).unwrap();
        assert_eq!(parsed_zh.params, vec!["success", "output"]);
        assert_eq!(filter_action(&parsed_zh, &defaults), Some(FilterAction::Rewrite("缺少参数“success”的实参".into())));

        // Other reportCallIssue errors are never parsed as missing arguments.
        let d_other = lsp::Diagnostic {
            code: Some(lsp::NumberOrString::String("reportCallIssue".into())),
            message: r#"No parameter named "foo""#.into(),
            ..Default::default()
        };
        assert!(parse_missing_args(&d_other).is_none());
    }

    #[test]
    fn drops_same_file_pydantic_positional_defaults_and_keeps_genuinely_required_args() {
        let src = r#"from typing import Any, Optional
from pydantic import BaseModel, Field

class ToolResult(BaseModel):
    success: bool = Field(..., description="required")
    output: Any = Field(None, description="optional")
    error: Optional[str] = Field(None, description="optional")
    truncated: bool = Field(False, description="optional")

def run():
    a = ToolResult(success=False, error="bad")
    b = ToolResult(error="missing success")
    return a, b
"#;
        let doc = Arc::new(DocText::new(src));
        let path = PathBuf::from("/tmp/test_pydantic.py");
        let uri = path_to_uri(&path);
        let mut diags = vec![
            call_diag(
                &doc,
                r#"ToolResult(success=False, error="bad")"#,
                r#"Arguments missing for parameters "output", "truncated""#,
                Encoding::Utf16,
            ),
            call_diag(
                &doc,
                r#"ToolResult(error="missing success")"#,
                r#"Arguments missing for parameters "success", "output", "truncated""#,
                Encoding::Utf16,
            ),
        ];

        let pending = begin_sanitize("basedpyright", &path, &uri, Some(doc), Encoding::Utf16, false, &mut diags);
        assert!(pending.is_none());
        assert_eq!(diags.len(), 1);
        assert_eq!(diags[0].message, r#"Argument missing for parameter "success""#);
    }

    #[test]
    fn respects_same_file_inheritance_and_subclass_overrides() {
        let src = r#"from typing import Optional
from pydantic import BaseModel, Field

class Parent(BaseModel):
    a: Optional[str] = Field(None)
    b: Optional[str] = Field(None)

class Child(Parent):
    # Overrides `b` to be required.
    b: str = Field(...)
    c: int = Field(0)

def run():
    return Child()
"#;
        let doc = Arc::new(DocText::new(src));
        let path = PathBuf::from("/tmp/test_inherit.py");
        let uri = path_to_uri(&path);
        let mut diags =
            vec![call_diag(&doc, "Child()", r#"Arguments missing for parameters "a", "b", "c""#, Encoding::Utf16)];

        let pending = begin_sanitize("basedpyright", &path, &uri, Some(doc), Encoding::Utf16, false, &mut diags);
        assert!(pending.is_none());
        assert_eq!(diags.len(), 1);
        assert_eq!(diags[0].message, r#"Argument missing for parameter "b""#);
    }

    #[test]
    fn keeps_errors_for_custom_init_and_non_pydantic_classes() {
        let src = r#"from typing import Optional
from pydantic import BaseModel, Field

class CustomInit(BaseModel):
    x: Optional[str] = Field(None)
    def __init__(self, x: str):
        super().__init__(x=x)

class Plain:
    def __init__(self, x: str):
        self.x = x

def run():
    a = CustomInit()
    b = Plain()
    return a, b
"#;
        let doc = Arc::new(DocText::new(src));
        let path = PathBuf::from("/tmp/test_custom_init.py");
        let uri = path_to_uri(&path);
        let mut diags = vec![
            call_diag(&doc, "CustomInit()", r#"Argument missing for parameter "x""#, Encoding::Utf16),
            call_diag(&doc, "Plain()", r#"Argument missing for parameter "x""#, Encoding::Utf16),
        ];

        let pending = begin_sanitize("basedpyright", &path, &uri, Some(doc), Encoding::Utf16, false, &mut diags);
        assert!(pending.is_none());
        assert_eq!(diags.len(), 2);
    }
}
