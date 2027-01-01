//! Unity assembly definition (`.asmdef`) and assembly reference (`.asmref`) intelligence.
//!
//! Unity stores assembly definitions as JSONC. The generic JSON language server validates the
//! shape from the inline schema, but it cannot see the project's other assemblies. This module
//! reads the shared Unity project model (`ide-unity`) for assembly names, GUIDs and references,
//! completes project assembly names, `GUID:<guid>` references and Unity platform names, and
//! reports structural and cross-file diagnostics.

use crate::syntax::lines::LineIndex;
use ide_core::{Diagnostic, Pos, Range, Severity, jsonc};
use ide_unity::model::{UnityAssembly, UnityAssemblyRef, UnityProjectModel};
use std::collections::{BTreeMap, HashSet};
use std::path::{Component, Path};
use tree_sitter::{Node, Parser};

/// Diagnostics producer name used for built-in `.asmdef` / `.asmref` checks.
pub const SOURCE: &str = "unity-asmdef";

/// Unity platform names accepted by `includePlatforms` and `excludePlatforms`.
///
/// Kept in sync with the inline JSON schema in `languages/jsonc.toml` (covered by a test).
pub const PLATFORMS: &[&str] = &[
    "Android",
    "CloudRendering",
    "Editor",
    "EmbeddedLinux",
    "GameCoreScarlett",
    "GameCoreXboxOne",
    "iOS",
    "LinuxServer",
    "LinuxStandalone64",
    "Lumin",
    "macOSStandalone",
    "OSXUniversal",
    "PS4",
    "PS5",
    "QNX",
    "Stadia",
    "Switch",
    "tvOS",
    "VisionOS",
    "WebGL",
    "WindowsStandalone32",
    "WindowsStandalone64",
    "WindowsServer",
    "WindowsStoreApps",
    "XboxOne",
];

/// The fields Unity accepts in an `.asmdef` file.
pub const ASMDEF_FIELDS: &[&str] = &[
    "allowUnsafeCode",
    "autoReferenced",
    "defineConstraints",
    "excludePlatforms",
    "includePlatforms",
    "name",
    "noEngineReferences",
    "overrideReferences",
    "precompiledReferences",
    "references",
    "rootNamespace",
    "versionDefines",
];

/// The fields Unity accepts in an `.asmref` file.
pub const ASMREF_FIELDS: &[&str] = &["reference"];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AsmdefKind {
    Definition,
    Reference,
}

/// The assembly-definition kind of `path`, by file extension.
pub fn kind_for_path(path: &Path) -> Option<AsmdefKind> {
    let ext = path.extension()?.to_str()?.to_ascii_lowercase();
    match ext.as_str() {
        "asmdef" => Some(AsmdefKind::Definition),
        "asmref" => Some(AsmdefKind::Reference),
        _ => None,
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum EntryKind {
    Assembly,
    Platform,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CompletionEntry {
    pub label: String,
    pub kind: EntryKind,
    pub detail: &'static str,
    pub documentation: &'static str,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AsmCompletion {
    pub entries: Vec<CompletionEntry>,
    pub range: Range,
}

const COMPLETION_SENTINEL: &str = "__OPENCODE_ASMDEF_CURSOR__";

struct TargetString {
    opening: usize,
    content_start: usize,
    content_end: usize,
    closing_end: Option<usize>,
}

/// Finds the JSON string token around `offset`, including an unterminated string.
fn target_string(text: &str, offset: usize) -> Option<TargetString> {
    let offset = offset.min(text.len());
    let blanked = jsonc::blank_comments(text);
    let bytes = blanked.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] != b'"' {
            i += 1;
            continue;
        }
        let opening = i;
        let content_start = i + 1;
        let mut j = content_start;
        let mut closed = false;
        while j < bytes.len() {
            match bytes[j] {
                b'\\' => {
                    j += 1;
                    if j < bytes.len() && !matches!(bytes[j], b'\n' | b'\r') {
                        j += 1;
                    }
                }
                b'"' => {
                    closed = true;
                    break;
                }
                b'\n' | b'\r' => break,
                _ => j += 1,
            }
        }
        let content_end = j;
        let closing_end = closed.then_some(j + 1);
        if offset >= opening && offset <= content_end {
            return Some(TargetString { opening, content_start, content_end, closing_end });
        }
        if closed || j < bytes.len() {
            i = j + 1;
        } else {
            break;
        }
    }
    None
}

fn closing_delimiters(text: &str, end: usize) -> String {
    let blanked = jsonc::blank_comments(text);
    let bytes = &blanked.as_bytes()[..end.min(blanked.len())];
    let mut stack = Vec::new();
    let mut in_string = false;
    let mut escaped = false;
    for &byte in bytes {
        if in_string {
            if escaped {
                escaped = false;
            } else if byte == b'\\' {
                escaped = true;
            } else if byte == b'"' {
                in_string = false;
            }
            continue;
        }
        match byte {
            b'"' => in_string = true,
            b'{' => stack.push(b'}'),
            b'[' => stack.push(b']'),
            b'}' | b']' => {
                stack.pop();
            }
            _ => {}
        }
    }
    stack.iter().rev().map(|&byte| byte as char).collect()
}

fn repaired_document(text: &str, target: &TargetString) -> Option<serde_json::Value> {
    let mut repaired = String::with_capacity(text.len() + 64);
    repaired.push_str(&text[..target.opening]);
    repaired.push('"');
    repaired.push_str(COMPLETION_SENTINEL);
    repaired.push('"');
    if let Some(end) = target.closing_end {
        repaired.push_str(&text[end..]);
    } else if target.content_end < text.len() {
        repaired.push_str(&text[target.content_end..]);
    }
    let stripped = jsonc::strip(&repaired);
    if let Ok(value) = serde_json::from_str::<serde_json::Value>(&stripped) {
        return Some(value);
    }
    if target.closing_end.is_none() {
        let mut fallback = String::with_capacity(text.len() + 64);
        fallback.push_str(&text[..target.opening]);
        fallback.push('"');
        fallback.push_str(COMPLETION_SENTINEL);
        fallback.push('"');
        fallback.push_str(&closing_delimiters(text, target.opening));
        if let Ok(value) = serde_json::from_str::<serde_json::Value>(&jsonc::strip(&fallback)) {
            return Some(value);
        }
    }
    None
}

#[derive(Clone, Debug)]
enum PathStep {
    Key(String),
    Index,
}

fn find_sentinel_path(value: &serde_json::Value, path: &mut Vec<PathStep>) -> bool {
    match value {
        serde_json::Value::String(text) if text == COMPLETION_SENTINEL => true,
        serde_json::Value::Array(items) => {
            for item in items {
                path.push(PathStep::Index);
                if find_sentinel_path(item, path) {
                    return true;
                }
                path.pop();
            }
            false
        }
        serde_json::Value::Object(object) => {
            for (key, item) in object {
                path.push(PathStep::Key(key.clone()));
                if find_sentinel_path(item, path) {
                    return true;
                }
                path.pop();
            }
            false
        }
        _ => false,
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum CompletionField {
    References,
    Reference,
    IncludePlatforms,
    ExcludePlatforms,
}

fn completion_field(kind: AsmdefKind, path: &[PathStep]) -> Option<CompletionField> {
    match (kind, path) {
        (AsmdefKind::Definition, [PathStep::Key(key), PathStep::Index]) if key == "references" => {
            Some(CompletionField::References)
        }
        (AsmdefKind::Definition, [PathStep::Key(key), PathStep::Index]) if key == "includePlatforms" => {
            Some(CompletionField::IncludePlatforms)
        }
        (AsmdefKind::Definition, [PathStep::Key(key), PathStep::Index]) if key == "excludePlatforms" => {
            Some(CompletionField::ExcludePlatforms)
        }
        (AsmdefKind::Reference, [PathStep::Key(key)]) if key == "reference" => Some(CompletionField::Reference),
        _ => None,
    }
}

fn string_array<'a>(value: &'a serde_json::Value, key: &str) -> Vec<&'a str> {
    value
        .get(key)
        .and_then(serde_json::Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(serde_json::Value::as_str)
        .filter(|item| *item != COMPLETION_SENTINEL)
        .collect()
}

fn guid_suffix(value: &str) -> Option<&str> {
    let trimmed = value.trim();
    let prefix = trimmed.get(..5)?;
    prefix.eq_ignore_ascii_case("GUID:").then(|| trimmed[5..].trim())
}

fn is_guid(value: &str) -> bool {
    value.len() == 32 && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn is_builtin_assembly(value: &str) -> bool {
    value == "UnityEngine"
        || value.starts_with("UnityEngine.")
        || value == "UnityEditor"
        || value.starts_with("UnityEditor.")
        || value.starts_with("Assembly-CSharp")
        || value == "mscorlib"
        || value == "netstandard"
        || value == "System"
        || value.starts_with("System.")
}

/// The assembly name a raw reference resolves to through the project model, if any.
fn resolved_target_name<'a>(model: &'a UnityProjectModel, raw: &str) -> Option<&'a str> {
    if let Some(guid) = guid_suffix(raw) {
        if !is_guid(guid) {
            return None;
        }
        if let Some(assembly) = model.assembly_by_guid(guid) {
            return Some(assembly.name.as_str());
        }
        return model
            .asmref_by_guid(guid)
            .and_then(|asmref| asmref.reference.resolved.then_some(asmref.reference.assembly.as_deref()).flatten());
    }
    let name = raw.trim();
    (!name.is_empty()).then(|| model.assembly_by_name(name).map(|assembly| assembly.name.as_str())).flatten()
}

fn resolved_target_path<'a>(model: &'a UnityProjectModel, raw: &str) -> Option<&'a str> {
    if let Some(guid) = guid_suffix(raw) {
        if !is_guid(guid) {
            return None;
        }
        if let Some(assembly) = model.assembly_by_guid(guid) {
            return Some(assembly.path.as_str());
        }
        return model.asmref_by_guid(guid).map(|asmref: &UnityAssemblyRef| asmref.path.as_str());
    }
    model.assembly_by_name(raw).map(|assembly| assembly.path.as_str())
}

/// Completion inside a string value of an `.asmdef` / `.asmref` document.
///
/// Returns `None` when the cursor is not inside a completable field. Inside a field it returns
/// `Some`, with no entries when the project has nothing to offer.
pub fn completion(kind: AsmdefKind, text: &str, offset: usize, model: &UnityProjectModel) -> Option<AsmCompletion> {
    let offset = offset.min(text.len());
    let index = LineIndex::new(text);
    let target = target_string(text, offset)?;
    let data = repaired_document(text, &target)?;
    let mut path = Vec::new();
    if !find_sentinel_path(&data, &mut path) {
        return None;
    }
    let field = completion_field(kind, &path)?;
    let content_end = target.content_end;
    let prefix_end = offset.min(content_end).max(target.content_start);
    let prefix = text.get(target.content_start..prefix_end).unwrap_or_default().to_ascii_lowercase();
    let range = index.range(target.content_start, content_end);
    let mut entries = Vec::new();

    match field {
        CompletionField::Reference | CompletionField::References => {
            let own_name = (kind == AsmdefKind::Definition)
                .then(|| data.get("name").and_then(serde_json::Value::as_str).map(str::trim))
                .flatten()
                .filter(|name| !name.is_empty());
            let mut excluded: HashSet<String> = HashSet::new();
            if field == CompletionField::References {
                for raw in string_array(&data, "references") {
                    if let Some(target) = resolved_target_name(model, raw) {
                        excluded.insert(target.to_ascii_lowercase());
                    }
                    let raw = raw.trim().to_ascii_lowercase();
                    if !raw.is_empty() {
                        excluded.insert(raw);
                    }
                }
            }
            let mut assemblies: BTreeMap<String, &UnityAssembly> = BTreeMap::new();
            for assembly in &model.assemblies {
                let key = assembly.name.to_ascii_lowercase();
                if own_name.is_some_and(|own| own.eq_ignore_ascii_case(&assembly.name)) {
                    continue;
                }
                if excluded.contains(&key) {
                    continue;
                }
                assemblies.entry(key).or_insert(assembly);
            }
            let mut guid_labels = HashSet::new();
            for (key, assembly) in assemblies {
                if prefix.is_empty() || key.starts_with(&prefix) {
                    entries.push(CompletionEntry {
                        label: assembly.name.clone(),
                        kind: EntryKind::Assembly,
                        detail: "Assembly definition",
                        documentation: "Assembly definition in this project.",
                    });
                }
                if let Some(guid) = &assembly.guid {
                    let label = format!("GUID:{}", guid.to_ascii_lowercase());
                    let lower = label.to_ascii_lowercase();
                    if (prefix.is_empty() || lower.starts_with(&prefix)) && guid_labels.insert(lower) {
                        entries.push(CompletionEntry {
                            label,
                            kind: EntryKind::Assembly,
                            detail: "Assembly definition GUID",
                            documentation: "GUID reference to an assembly definition in this project.",
                        });
                    }
                }
            }
        }
        CompletionField::IncludePlatforms | CompletionField::ExcludePlatforms => {
            let owner = match field {
                CompletionField::IncludePlatforms => "includePlatforms",
                _ => "excludePlatforms",
            };
            let taken: HashSet<&str> = string_array(&data, owner).into_iter().collect();
            for platform in PLATFORMS {
                if taken.contains(platform) {
                    continue;
                }
                if !prefix.is_empty() && !platform.to_ascii_lowercase().starts_with(&prefix) {
                    continue;
                }
                entries.push(CompletionEntry {
                    label: (*platform).to_owned(),
                    kind: EntryKind::Platform,
                    detail: "Unity platform",
                    documentation: "Unity build platform name for this assembly.",
                });
            }
        }
    }
    entries.sort_by(|a, b| {
        a.label.to_ascii_lowercase().cmp(&b.label.to_ascii_lowercase()).then_with(|| a.label.cmp(&b.label))
    });
    Some(AsmCompletion { entries, range })
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Span {
    start: usize,
    end: usize,
}

fn span_of(node: Node<'_>) -> Span {
    Span { start: node.start_byte(), end: node.end_byte() }
}

fn json_tree(text: &str) -> Option<tree_sitter::Tree> {
    let mut parser = Parser::new();
    parser.set_language(&tree_sitter_json::LANGUAGE.into()).ok()?;
    parser.parse(text, None)
}

struct PairNode<'a> {
    key: String,
    key_span: Span,
    value: Node<'a>,
}

fn decode_json_string(text: &str, node: Node<'_>) -> Option<String> {
    let raw = text.get(node.byte_range())?;
    serde_json::from_str::<String>(raw).ok()
}

fn find_object(node: Node<'_>) -> Option<Node<'_>> {
    if node.kind() == "object" {
        return Some(node);
    }
    let mut cursor = node.walk();
    for child in node.named_children(&mut cursor) {
        if child.kind() == "comment" {
            continue;
        }
        if let Some(found) = find_object(child) {
            return Some(found);
        }
    }
    None
}

fn object_pairs<'a>(object: Node<'a>, text: &str) -> Vec<PairNode<'a>> {
    let mut out = Vec::new();
    let mut cursor = object.walk();
    for child in object.named_children(&mut cursor) {
        if child.kind() != "pair" {
            continue;
        }
        let Some(key_node) = child.child_by_field_name("key") else { continue };
        let Some(value) = child.child_by_field_name("value") else { continue };
        let Some(key) = decode_json_string(text, key_node) else { continue };
        out.push(PairNode { key, key_span: span_of(key_node), value });
    }
    out
}

fn member_pair<'a>(pairs: &'a [PairNode<'a>], key: &str) -> Option<&'a PairNode<'a>> {
    pairs.iter().find(|pair| pair.key == key)
}

fn array_item_nodes<'a>(value: Node<'a>) -> Vec<Node<'a>> {
    if value.kind() != "array" {
        return Vec::new();
    }
    let mut out = Vec::new();
    let mut cursor = value.walk();
    for child in value.named_children(&mut cursor) {
        if matches!(child.kind(), "comment" | "ERROR") {
            continue;
        }
        out.push(child);
    }
    out
}

fn root_span(tree: Option<&tree_sitter::Tree>) -> Span {
    let Some(tree) = tree else { return Span { start: 0, end: 0 } };
    let root = tree.root_node();
    let mut cursor = root.walk();
    root.named_children(&mut cursor)
        .find(|child| child.kind() != "comment")
        .map(span_of)
        .unwrap_or_else(|| span_of(root))
}

fn model_path(path: &Path) -> String {
    let parts: Vec<String> = path
        .components()
        .filter_map(|component| match component {
            Component::Normal(part) => Some(part.to_string_lossy().into_owned()),
            _ => None,
        })
        .collect();
    if let Some(start) = parts.iter().rposition(|part| part == "Assets" || part == "Packages") {
        return parts[start..].join("/");
    }
    path.to_string_lossy().replace('\\', "/")
}

fn same_path(a: &str, b: &str) -> bool {
    a == b || a.eq_ignore_ascii_case(b)
}

/// Structural, reference and cross-project diagnostics for an `.asmdef` / `.asmref` document.
pub fn diagnostics(kind: AsmdefKind, path: &Path, text: &str, model: &UnityProjectModel) -> Vec<Diagnostic> {
    let index = LineIndex::new(text);
    let value: serde_json::Value = match serde_json::from_str(&jsonc::strip(text)) {
        Ok(value) => value,
        Err(error) => {
            let line = error.line().saturating_sub(1) as u32;
            let col = error.column().saturating_sub(1) as u32;
            let pos = Pos::new(line, col);
            return vec![Diagnostic {
                range: Range::new(pos, pos),
                severity: Severity::Error,
                message: format!("Invalid JSON: {error}"),
                source: Some(SOURCE.into()),
                code: None,
                unnecessary: false,
                deprecated: false,
                server: Some(SOURCE.into()),
            }];
        }
    };
    let tree = json_tree(text);
    let pairs = tree
        .as_ref()
        .and_then(|tree| find_object(tree.root_node()))
        .map(|object| object_pairs(object, text))
        .unwrap_or_default();
    let root_span = root_span(tree.as_ref());
    let missing_span = Span {
        start: root_span.start,
        end: (root_span.start + 1).min(root_span.end.max(root_span.start + 1)).min(text.len()),
    };
    let serde_json::Value::Object(object) = &value else {
        return vec![diagnostic(
            &index,
            root_span,
            Severity::Error,
            format!("{} root must be a JSON object", document_name(kind)),
        )];
    };
    let mut out = Vec::new();
    let known = match kind {
        AsmdefKind::Definition => ASMDEF_FIELDS,
        AsmdefKind::Reference => ASMREF_FIELDS,
    };
    for key in object.keys() {
        if !known.contains(&key.as_str()) {
            let span = member_pair(&pairs, key).map(|pair| pair.key_span).unwrap_or(root_span);
            out.push(diagnostic(
                &index,
                span,
                Severity::Warning,
                format!("Unknown field \"{key}\" in {}", document_name(kind)),
            ));
        }
    }
    match kind {
        AsmdefKind::Definition => {
            validate_definition(&index, text, object, &pairs, missing_span, root_span, path, model, &mut out);
        }
        AsmdefKind::Reference => {
            validate_reference(&index, object, &pairs, missing_span, root_span, path, model, &mut out);
        }
    }
    out
}

#[allow(clippy::too_many_arguments)]
fn validate_definition(
    index: &LineIndex,
    text: &str,
    object: &serde_json::Map<String, serde_json::Value>,
    pairs: &[PairNode<'_>],
    missing_span: Span,
    root_span: Span,
    path: &Path,
    model: &UnityProjectModel,
    out: &mut Vec<Diagnostic>,
) {
    let own_name = match object.get("name") {
        None => {
            out.push(diagnostic(index, missing_span, Severity::Error, "Missing required field \"name\"".into()));
            None
        }
        Some(value) => {
            let span = member_pair(pairs, "name").map(|pair| span_of(pair.value)).unwrap_or(root_span);
            match value {
                serde_json::Value::String(name) if !name.trim().is_empty() => Some(name.trim().to_owned()),
                serde_json::Value::String(_) => {
                    out.push(diagnostic(index, span, Severity::Error, "Field \"name\" must not be empty".into()));
                    None
                }
                _ => {
                    out.push(diagnostic(index, span, Severity::Error, "Field \"name\" must be a string".into()));
                    None
                }
            }
        }
    };
    check_string(index, object, pairs, "rootNamespace", root_span, out);
    let references = check_string_array(index, object, pairs, "references", root_span, out);
    check_string_array(index, object, pairs, "includePlatforms", root_span, out);
    check_string_array(index, object, pairs, "excludePlatforms", root_span, out);
    check_string_array(index, object, pairs, "precompiledReferences", root_span, out);
    check_string_array(index, object, pairs, "defineConstraints", root_span, out);
    for field in ["allowUnsafeCode", "overrideReferences", "autoReferenced", "noEngineReferences"] {
        check_bool(index, object, pairs, field, root_span, out);
    }
    check_version_defines(index, text, object, pairs, root_span, out);

    let current_path = model_path(path);
    let mut seen = HashSet::new();
    for (value, span) in references {
        if !seen.insert(value.clone()) {
            out.push(diagnostic(index, span, Severity::Warning, format!("Duplicate reference \"{value}\"")));
        }
        check_reference_value(index, &value, span, own_name.as_deref(), &current_path, model, out);
    }
    if let Some(own_name) = &own_name {
        let others: Vec<&UnityAssembly> = model
            .assemblies_named(own_name)
            .into_iter()
            .filter(|assembly| !same_path(&assembly.path, &current_path))
            .collect();
        if let Some(other) = others.first() {
            let span = member_pair(pairs, "name").map(|pair| span_of(pair.value)).unwrap_or(missing_span);
            out.push(diagnostic(
                index,
                span,
                Severity::Error,
                format!("Duplicate assembly name \"{own_name}\" is also defined in {}", other.path),
            ));
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn validate_reference(
    index: &LineIndex,
    object: &serde_json::Map<String, serde_json::Value>,
    pairs: &[PairNode<'_>],
    missing_span: Span,
    root_span: Span,
    path: &Path,
    model: &UnityProjectModel,
    out: &mut Vec<Diagnostic>,
) {
    let Some(value) = object.get("reference") else {
        out.push(diagnostic(index, missing_span, Severity::Error, "Missing required field \"reference\"".into()));
        return;
    };
    let span = member_pair(pairs, "reference").map(|pair| span_of(pair.value)).unwrap_or(root_span);
    match value {
        serde_json::Value::String(reference) if !reference.trim().is_empty() => {
            let current_path = model_path(path);
            check_reference_value(index, reference, span, None, &current_path, model, out);
        }
        serde_json::Value::String(_) => {
            out.push(diagnostic(index, span, Severity::Error, "Field \"reference\" must not be empty".into()));
        }
        _ => {
            out.push(diagnostic(index, span, Severity::Error, "Field \"reference\" must be a string".into()));
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn check_reference_value(
    index: &LineIndex,
    value: &str,
    span: Span,
    own_name: Option<&str>,
    current_path: &str,
    model: &UnityProjectModel,
    out: &mut Vec<Diagnostic>,
) {
    if let Some(guid) = guid_suffix(value) {
        if !is_guid(guid) {
            out.push(diagnostic(index, span, Severity::Error, format!("Invalid GUID reference \"{value}\"")));
            return;
        }
        if let Some(target_path) = resolved_target_path(model, value) {
            if same_path(target_path, current_path) {
                out.push(diagnostic(
                    index,
                    span,
                    Severity::Error,
                    format!("Self-reference: assembly references itself via \"{value}\""),
                ));
                return;
            }
            let resolved = model.assembly_by_guid(guid).is_some()
                || model.asmref_by_guid(guid).is_some_and(|asmref| asmref.reference.resolved);
            if !resolved {
                out.push(diagnostic(index, span, Severity::Warning, format!("Unknown assembly reference \"{value}\"")));
            }
            return;
        }
        out.push(diagnostic(index, span, Severity::Warning, format!("Unknown assembly reference \"{value}\"")));
        return;
    }
    if own_name.is_some_and(|name| name.eq_ignore_ascii_case(value.trim())) {
        out.push(diagnostic(
            index,
            span,
            Severity::Error,
            format!("Self-reference: assembly \"{value}\" references itself"),
        ));
    } else if model.assembly_by_name(value).is_none() && !is_builtin_assembly(value.trim()) {
        out.push(diagnostic(index, span, Severity::Warning, format!("Unknown assembly reference \"{value}\"")));
    }
}

fn document_name(kind: AsmdefKind) -> &'static str {
    match kind {
        AsmdefKind::Definition => "assembly definition",
        AsmdefKind::Reference => "assembly reference",
    }
}

fn check_string(
    index: &LineIndex,
    object: &serde_json::Map<String, serde_json::Value>,
    pairs: &[PairNode<'_>],
    key: &str,
    root_span: Span,
    out: &mut Vec<Diagnostic>,
) {
    if let Some(value) = object.get(key)
        && !value.is_string()
    {
        let span = member_pair(pairs, key).map(|pair| span_of(pair.value)).unwrap_or(root_span);
        out.push(diagnostic(index, span, Severity::Error, format!("Field \"{key}\" must be a string")));
    }
}

fn check_bool(
    index: &LineIndex,
    object: &serde_json::Map<String, serde_json::Value>,
    pairs: &[PairNode<'_>],
    key: &str,
    root_span: Span,
    out: &mut Vec<Diagnostic>,
) {
    if let Some(value) = object.get(key)
        && !value.is_boolean()
    {
        let span = member_pair(pairs, key).map(|pair| span_of(pair.value)).unwrap_or(root_span);
        out.push(diagnostic(index, span, Severity::Error, format!("Field \"{key}\" must be a boolean")));
    }
}

fn check_string_array(
    index: &LineIndex,
    object: &serde_json::Map<String, serde_json::Value>,
    pairs: &[PairNode<'_>],
    key: &str,
    root_span: Span,
    out: &mut Vec<Diagnostic>,
) -> Vec<(String, Span)> {
    let Some(value) = object.get(key) else { return Vec::new() };
    let pair = member_pair(pairs, key);
    let fallback = pair.map(|pair| span_of(pair.value)).unwrap_or(root_span);
    let serde_json::Value::Array(items) = value else {
        out.push(diagnostic(index, fallback, Severity::Error, format!("Field \"{key}\" must be an array of strings")));
        return Vec::new();
    };
    let nodes = pair.map(|pair| array_item_nodes(pair.value)).unwrap_or_default();
    let mut values = Vec::new();
    for (i, item) in items.iter().enumerate() {
        let span = nodes.get(i).map(|node| span_of(*node)).unwrap_or(fallback);
        match item {
            serde_json::Value::String(value) => values.push((value.clone(), span)),
            _ => out.push(diagnostic(index, span, Severity::Error, format!("Field \"{key}\" entries must be strings"))),
        }
    }
    values
}

fn check_version_defines(
    index: &LineIndex,
    text: &str,
    object: &serde_json::Map<String, serde_json::Value>,
    pairs: &[PairNode<'_>],
    root_span: Span,
    out: &mut Vec<Diagnostic>,
) {
    let Some(value) = object.get("versionDefines") else { return };
    let pair = member_pair(pairs, "versionDefines");
    let fallback = pair.map(|pair| span_of(pair.value)).unwrap_or(root_span);
    let serde_json::Value::Array(items) = value else {
        out.push(diagnostic(
            index,
            fallback,
            Severity::Error,
            "Field \"versionDefines\" must be an array of objects".into(),
        ));
        return;
    };
    let nodes = pair.map(|pair| array_item_nodes(pair.value)).unwrap_or_default();
    for (i, item) in items.iter().enumerate() {
        let item_span = nodes.get(i).map(|node| span_of(*node)).unwrap_or(fallback);
        let serde_json::Value::Object(fields) = item else {
            out.push(diagnostic(
                index,
                item_span,
                Severity::Error,
                "Field \"versionDefines\" entries must be objects".into(),
            ));
            continue;
        };
        let nested = nodes
            .get(i)
            .copied()
            .filter(|node| node.kind() == "object")
            .map(|node| object_pairs(node, text))
            .unwrap_or_default();
        for key in fields.keys() {
            if !matches!(key.as_str(), "name" | "expression" | "define") {
                let span = member_pair(&nested, key).map(|pair| pair.key_span).unwrap_or(item_span);
                out.push(diagnostic(
                    index,
                    span,
                    Severity::Warning,
                    format!("Unknown field \"{key}\" in versionDefine"),
                ));
            }
        }
        for field in ["name", "expression", "define"] {
            if let Some(value) = fields.get(field)
                && !value.is_string()
            {
                let span = member_pair(&nested, field).map(|pair| span_of(pair.value)).unwrap_or(item_span);
                out.push(diagnostic(
                    index,
                    span,
                    Severity::Error,
                    format!("Field \"{field}\" in versionDefine must be a string"),
                ));
            }
        }
    }
}

fn diagnostic(index: &LineIndex, span: Span, severity: Severity, message: String) -> Diagnostic {
    Diagnostic {
        range: index.range(span.start, span.end),
        severity,
        message,
        source: Some(SOURCE.into()),
        code: None,
        unnecessary: false,
        deprecated: false,
        server: Some(SOURCE.into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ide_core::CancellationToken;
    use ide_unity::model::{UnityDiagnostic, load};

    const GAME_GUID: &str = "11111111111111111111111111111111";
    const KIT_GUID: &str = "22222222222222222222222222222222";
    const SELF_GUID: &str = "33333333333333333333333333333333";

    fn write(path: &Path, text: &str) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, text).unwrap();
    }

    fn meta(guid: &str) -> String {
        format!("fileFormatVersion: 2\nguid: {guid}\n")
    }

    fn project(root: &Path) {
        write(&root.join("ProjectSettings/ProjectVersion.txt"), "m_EditorVersion: 6000.0.1f1\n");
        std::fs::create_dir_all(root.join("Packages")).unwrap();
    }

    fn load_model(root: &Path) -> UnityProjectModel {
        load(root, &[], &CancellationToken::new()).unwrap()
    }

    fn fixture() -> (tempfile::TempDir, UnityProjectModel) {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        project(root);
        write(&root.join("Assets/Scripts/Self.asmdef"), r#"{"name":"Self"}"#);
        write(&root.join("Assets/Scripts/Self.asmdef.meta"), &meta(SELF_GUID));
        write(
            &root.join("Assets/Scripts/Game.asmdef"),
            r#"{
                // JSONC comments and trailing commas are accepted
                "name": "Game",
                "references": ["Self", ],
                "includePlatforms": ["Editor", ],
            }"#,
        );
        write(&root.join("Assets/Scripts/Game.asmdef.meta"), &meta(GAME_GUID));
        write(&root.join("Assets/Scripts/Kit.asmdef"), r#"{"name":"Kit"}"#);
        write(&root.join("Assets/Scripts/Kit.asmdef.meta"), &meta(KIT_GUID));
        let model = load_model(root);
        (temp, model)
    }

    fn labels(completion: &AsmCompletion) -> Vec<String> {
        completion.entries.iter().map(|entry| entry.label.clone()).collect()
    }

    #[test]
    fn model_exposes_assembly_names_and_meta_guids() {
        let (_temp, model) = fixture();
        assert_eq!(model.assembly_by_guid(GAME_GUID).map(|a| a.name.as_str()), Some("Game"));
        assert_eq!(model.assembly_by_guid(KIT_GUID).map(|a| a.name.as_str()), Some("Kit"));
        assert_eq!(model.assembly_by_name("kit").map(|a| a.name.as_str()), Some("Kit"));
        assert!(model.assembly_by_name("Missing").is_none());
    }

    #[test]
    fn completes_references_with_names_and_guids_without_self_or_duplicates() {
        let (_temp, model) = fixture();
        let text = r#"{"name":"Game","references":["Self",""]}"#;
        let offset = text.find(r#"""]}"#).unwrap() + 1;
        let list = completion(AsmdefKind::Definition, text, offset, &model).unwrap();
        assert_eq!(
            list.entries.iter().map(|e| e.label.as_str()).collect::<Vec<_>>(),
            [format!("GUID:{KIT_GUID}"), "Kit".into(),]
        );
        assert_eq!(list.range.start, ide_core::Pos::new(0, 37));
        assert_eq!(list.range.end, ide_core::Pos::new(0, 37));

        // An assembly referenced by GUID is not suggested again by name (or GUID).
        let text = format!(r#"{{"name":"Game","references":["GUID:{KIT_GUID}",""]}}"#);
        let offset = text.rfind(r#"""]"#).unwrap() + 1;
        let list = completion(AsmdefKind::Definition, &text, offset, &model).unwrap();
        let found = labels(&list);
        assert!(found.contains(&"Self".to_string()), "{found:?}");
        assert!(found.contains(&format!("GUID:{SELF_GUID}")), "{found:?}");
        assert!(!found.contains(&"Kit".to_string()), "{found:?}");
        assert!(!found.contains(&format!("GUID:{KIT_GUID}")), "{found:?}");
        assert!(!found.contains(&"Game".to_string()), "{found:?}");
        assert!(!found.contains(&format!("GUID:{GAME_GUID}")), "{found:?}");

        // The scalar reference in an .asmref completes project assemblies (no self name exists).
        let asmref = r#"{"reference":"Ga"}"#;
        let offset = asmref.find("Ga").unwrap() + 2;
        let list = completion(AsmdefKind::Reference, asmref, offset, &model).unwrap();
        assert_eq!(labels(&list), ["Game"]);

        // Empty prefix in an .asmref offers both names and GUID references.
        let asmref = r#"{"reference":""}"#;
        let list = completion(AsmdefKind::Reference, asmref, asmref.len() - 2, &model).unwrap();
        let found = labels(&list);
        assert!(found.contains(&"Game".to_string()), "{found:?}");
        assert!(found.contains(&format!("GUID:{GAME_GUID}")), "{found:?}");

        // Prefix filtering is case-insensitive.
        let text = r#"{"name":"Game","references":["k"]}"#;
        let offset = text.find("k").unwrap() + 1;
        let list = completion(AsmdefKind::Definition, text, offset, &model).unwrap();
        assert_eq!(labels(&list), ["Kit"]);
    }

    #[test]
    fn completes_platforms_without_repeating_existing_values() {
        let (_temp, model) = fixture();
        let text = r#"{"name":"Game","includePlatforms":["Editor","An"]}"#;
        let offset = text.find("An").unwrap() + 2;
        let list = completion(AsmdefKind::Definition, text, offset, &model).unwrap();
        assert_eq!(labels(&list), ["Android"]);
        assert_eq!(list.entries[0].kind, EntryKind::Platform);

        let text = r#"{"name":"Game","excludePlatforms":[""]}"#;
        let offset = text.find(r#"[""]"#).unwrap() + 2;
        let list = completion(AsmdefKind::Definition, text, offset, &model).unwrap();
        assert!(labels(&list).contains(&"iOS".to_string()));
        assert!(labels(&list).contains(&"WebGL".to_string()));
    }

    #[test]
    fn completes_unterminated_strings_and_jsonc_with_bom() {
        let (_temp, model) = fixture();
        let text = "\u{feff}{\"name\":\"Game\",\"references\":[\"Ki";
        let list = completion(AsmdefKind::Definition, text, text.len(), &model).unwrap();
        assert_eq!(labels(&list), ["Kit"]);
        let range = list.range;
        assert_eq!(range.end, ide_core::Pos::new(0, text.encode_utf16().count() as u32));
    }

    #[test]
    fn completion_context_ignores_other_fields_and_nested_values() {
        let (_temp, model) = fixture();
        let text = r#"{"name":"Ga","references":[""]}"#;
        let offset = text.find("\"Ga\"").unwrap() + 3;
        assert!(completion(AsmdefKind::Definition, text, offset, &model).is_none());

        let text = r#"{"name":"Game","versionDefines":[{"name":""}]}"#;
        let offset = text.rfind("\"\"").unwrap() + 1;
        assert!(completion(AsmdefKind::Definition, text, offset, &model).is_none());
    }

    #[test]
    fn reports_invalid_json_and_root() {
        let (_temp, model) = fixture();
        let path = Path::new("/p/Assets/Bad.asmdef");
        let items = diagnostics(AsmdefKind::Definition, path, "{\"name\":}", &model);
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].severity, Severity::Error);
        assert!(items[0].message.contains("Invalid JSON"));

        let items = diagnostics(AsmdefKind::Definition, path, "[]", &model);
        assert_eq!(items.len(), 1);
        assert!(items[0].message.contains("JSON object"));
    }

    #[test]
    fn reports_missing_name_unknown_fields_and_bad_types() {
        let (_temp, model) = fixture();
        let path = Path::new("/p/Assets/A.asmdef");
        let text = r#"{"rootNamespace": 3, "bogus": true, "allowUnsafeCode": "yes", "includePlatforms": "Editor", "versionDefines": [{"name": 1, "extra": "x"}]}"#;
        let items = diagnostics(AsmdefKind::Definition, path, text, &model);
        let messages: Vec<&str> = items.iter().map(|item| item.message.as_str()).collect();
        assert!(messages.iter().any(|m| m.contains("Missing required field \"name\"")), "{messages:?}");
        assert!(messages.iter().any(|m| m.contains("Unknown field \"bogus\"")), "{messages:?}");
        assert!(messages.iter().any(|m| m.contains("\"rootNamespace\" must be a string")), "{messages:?}");
        assert!(messages.iter().any(|m| m.contains("\"allowUnsafeCode\" must be a boolean")), "{messages:?}");
        assert!(
            messages.iter().any(|m| m.contains("\"includePlatforms\" must be an array of strings")),
            "{messages:?}"
        );
        assert!(messages.iter().any(|m| m.contains("Unknown field \"extra\" in versionDefine")), "{messages:?}");
        assert!(messages.iter().any(|m| m.contains("\"name\" in versionDefine must be a string")), "{messages:?}");

        let items = diagnostics(AsmdefKind::Reference, path, r#"{"reference":"Game","extra":1}"#, &model);
        let messages: Vec<&str> = items.iter().map(|item| item.message.as_str()).collect();
        assert!(messages.iter().any(|m| m.contains("Unknown field \"extra\"")), "{messages:?}");
        assert!(!messages.iter().any(|m| m.contains("Unknown assembly reference")), "{messages:?}");

        let items = diagnostics(AsmdefKind::Reference, path, r#"{}"#, &model);
        assert!(items.iter().any(|item| item.message.contains("Missing required field \"reference\"")));
    }

    #[test]
    fn reports_self_unknown_and_duplicate_references() {
        let (temp, model) = fixture();
        let path = &temp.path().join("Assets/Scripts/Self.asmdef");
        let text = r#"{
            "name": "Self",
            "references": ["Self", "Missing", "Kit", "Kit"]
        }"#;
        let items = diagnostics(AsmdefKind::Definition, path, text, &model);
        let messages: Vec<&str> = items.iter().map(|item| item.message.as_str()).collect();
        assert!(messages.iter().any(|m| m.contains("Self-reference") && m.contains("Self")), "{messages:?}");
        assert!(messages.iter().any(|m| m.contains("Unknown assembly reference \"Missing\"")), "{messages:?}");
        assert!(messages.iter().any(|m| m.contains("Duplicate reference \"Kit\"")), "{messages:?}");

        let game = temp.path().join("Assets/Scripts/Game.asmdef");
        let text = format!(r#"{{"name":"Game","references":["GUID:{GAME_GUID}"]}}"#);
        let items = diagnostics(AsmdefKind::Definition, &game, &text, &model);
        let messages: Vec<&str> = items.iter().map(|item| item.message.as_str()).collect();
        assert!(
            messages.iter().any(|m| m.contains("Self-reference") && m.contains("GUID:")),
            "GUID self-reference: {messages:?}"
        );

        let text = r#"{"name":"Game","references":["GUID:ffffffffffffffffffffffffffffffff"]}"#;
        let items = diagnostics(AsmdefKind::Definition, &game, text, &model);
        assert!(items.iter().any(|item| item.message.contains("Unknown assembly reference")));

        let text = r#"{"name":"Game","references":["GUID:nope"]}"#;
        let items = diagnostics(AsmdefKind::Definition, &game, text, &model);
        assert!(items.iter().any(|item| item.message.contains("Invalid GUID reference")));
    }

    #[test]
    fn resolves_asmref_guids_and_rejects_unresolved_chains() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        project(root);
        let core = "44444444444444444444444444444444";
        let shared = "55555555555555555555555555555555";
        let loop_guid = "66666666666666666666666666666666";
        write(&root.join("Assets/Core/Core.asmdef"), r#"{"name":"Core"}"#);
        write(&root.join("Assets/Core/Core.asmdef.meta"), &meta(core));
        write(&root.join("Assets/Shared/Shared.asmref"), &format!(r#"{{"reference":"GUID:{core}"}}"#));
        write(&root.join("Assets/Shared/Shared.asmref.meta"), &meta(shared));
        write(&root.join("Assets/Loop/Loop.asmref"), &format!(r#"{{"reference":"GUID:{loop_guid}"}}"#));
        write(&root.join("Assets/Loop/Loop.asmref.meta"), &meta(loop_guid));
        write(
            &root.join("Assets/User/User.asmdef"),
            &format!(r#"{{"name":"User","references":["GUID:{shared}","GUID:{loop_guid}"]}}"#),
        );
        let model = load_model(root);
        assert!(model.diagnostics.contains(&UnityDiagnostic::UnresolvedReference {
            path: "Assets/Loop/Loop.asmref".into(),
            reference: format!("GUID:{loop_guid}"),
        }));
        let user = root.join("Assets/User/User.asmdef");
        let text = format!(r#"{{"name":"User","references":["GUID:{shared}","GUID:{loop_guid}"]}}"#);
        let items = diagnostics(AsmdefKind::Definition, &user, &text, &model);
        let messages: Vec<&str> = items.iter().map(|item| item.message.as_str()).collect();
        let loop_reference = format!("Unknown assembly reference \"GUID:{loop_guid}\"");
        let shared_reference = format!("Unknown assembly reference \"GUID:{shared}\"");
        assert!(messages.iter().any(|m| m.contains(&loop_reference)), "{messages:?}");
        assert!(!messages.iter().any(|m| m.contains(&shared_reference)), "{messages:?}");
        assert!(!messages.iter().any(|m| m.contains("Self-reference")), "{messages:?}");
    }

    #[test]
    fn reports_duplicate_assembly_names_across_the_project() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        project(root);
        let first = root.join("Assets/A.asmdef");
        let second = root.join("Assets/B.asmdef");
        write(&first, r#"{"name":"Shared"}"#);
        write(&second, r#"{"name":"Shared"}"#);
        let model = load_model(root);
        let first_items = diagnostics(AsmdefKind::Definition, &first, r#"{"name":"Shared"}"#, &model);
        assert!(
            first_items.iter().any(|item| item.message.contains("Duplicate assembly name \"Shared\"")),
            "{first_items:?}"
        );
        let second_items = diagnostics(AsmdefKind::Definition, &second, r#"{"name":"Shared"}"#, &model);
        assert!(second_items.iter().any(|item| item.message.contains("Duplicate assembly name \"Shared\"")));
        assert!(model.diagnostics.iter().any(|d| matches!(d, UnityDiagnostic::DuplicateAssemblyName { .. })));
    }

    #[test]
    fn accepts_comments_trailing_commas_and_known_fields() {
        let (temp, model) = fixture();
        let path = temp.path().join("Assets/Scripts/Game.asmdef");
        let text = std::fs::read_to_string(&path).unwrap();
        let items = diagnostics(AsmdefKind::Definition, &path, &text, &model);
        assert!(items.is_empty(), "{items:?}");
    }

    #[test]
    fn schema_platform_enum_matches_platform_list() {
        let registry = crate::LanguageRegistry::load(None).unwrap();
        let config = registry.get(&ide_core::LanguageId::new("jsonc")).unwrap();
        let settings = config.language_servers[0].settings.as_ref().unwrap();
        let schemas = settings["json"]["schemas"].as_array().unwrap();
        for pattern in ["*.asmdef", "*.asmref"] {
            let schema = schemas.iter().find(|schema| schema["fileMatch"][0] == pattern).unwrap();
            let properties = schema["schema"]["properties"].as_object().unwrap();
            if pattern == "*.asmdef" {
                for field in ASMDEF_FIELDS {
                    let property = properties.get(*field).unwrap_or_else(|| panic!("missing schema field {field}"));
                    assert!(property["description"].as_str().is_some_and(|d| !d.is_empty()), "{field}");
                }
                for field in ["includePlatforms", "excludePlatforms"] {
                    let values: Vec<&str> = properties[field]["items"]["enum"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .map(|v| v.as_str().unwrap())
                        .collect();
                    assert_eq!(values, PLATFORMS, "{field}");
                }
            } else {
                assert!(properties["reference"]["description"].as_str().is_some_and(|d| !d.is_empty()));
            }
        }
    }
}
