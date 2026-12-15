//! Unity assembly definition (`.asmdef`) and assembly reference (`.asmref`) intelligence.
//!
//! Unity stores assembly definitions as JSONC. The generic JSON language server validates the
//! shape from the inline schema, but it cannot see the project's other assemblies. This module
//! scans the project's `.asmdef` files and their `.meta` GUIDs, completes project assembly names
//! and Unity platform names, and reports structural and cross-file diagnostics.

use crate::syntax::lines::LineIndex;
use ide_core::{Diagnostic, Range, Severity};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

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

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AssemblyDefinition {
    pub name: String,
    pub path: PathBuf,
    pub guid: Option<String>,
}

/// A cached snapshot of the project's assembly definitions and their GUIDs.
#[derive(Clone, Debug, Default)]
pub struct ProjectScan {
    definitions: Vec<AssemblyDefinition>,
    by_name: HashMap<String, Vec<usize>>,
    by_guid: HashMap<String, PathBuf>,
}

impl ProjectScan {
    pub fn empty() -> Self {
        Self::default()
    }

    /// Scans the Unity project containing `root` (its `Assets`, `Packages` and resolved package
    /// cache) for `.asmdef`/`.asmref` files and their adjacent `.meta` GUIDs.
    pub fn scan(root: &Path) -> Self {
        let root = dunce::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
        let mut files = Vec::new();
        let mut roots = Vec::new();
        for dir in ["Assets", "Packages", "Library/PackageCache"] {
            let path = root.join(dir);
            if path.is_dir() {
                roots.push(path);
            }
        }
        if roots.is_empty() {
            roots.push(root.clone());
        } else {
            // A few tiny test or ad-hoc projects place an assembly definition at the project root.
            if let Ok(entries) = std::fs::read_dir(&root) {
                for entry in entries.flatten() {
                    let path = entry.path();
                    if entry.file_type().is_ok_and(|t| t.is_file()) && kind_for_path(&path).is_some() {
                        files.push(path);
                    }
                }
            }
        }
        for dir in roots {
            collect_assembly_files(&dir, &mut files);
        }
        files.sort();
        files.dedup();

        let mut definitions = Vec::new();
        let mut by_guid = HashMap::new();
        for path in files {
            let Some(kind) = kind_for_path(&path) else { continue };
            let path = dunce::canonicalize(&path).unwrap_or(path);
            let guid = read_meta_guid(&path);
            if let Some(guid) = &guid {
                by_guid.insert(guid.clone(), path.clone());
            }
            if kind == AsmdefKind::Definition
                && let Some(name) = read_assembly_name(&path)
            {
                definitions.push(AssemblyDefinition { name, path, guid });
            }
        }
        definitions.sort_by(|a, b| a.path.cmp(&b.path));
        let mut by_name: HashMap<String, Vec<usize>> = HashMap::new();
        for (index, definition) in definitions.iter().enumerate() {
            by_name.entry(definition.name.clone()).or_default().push(index);
        }
        Self { definitions, by_name, by_guid }
    }

    pub fn definitions(&self) -> &[AssemblyDefinition] {
        &self.definitions
    }

    /// Every unique assembly name in the project, in a stable case-insensitive order.
    pub fn assembly_names(&self) -> Vec<&str> {
        let mut names: Vec<&str> = self.definitions.iter().map(|d| d.name.as_str()).collect();
        names.sort_by_key(|name| name.to_ascii_lowercase());
        names.dedup();
        names
    }

    pub fn is_known_name(&self, name: &str) -> bool {
        self.by_name.contains_key(name)
    }

    pub fn definition_paths(&self, name: &str) -> Vec<&Path> {
        self.by_name.get(name).into_iter().flatten().map(|&index| self.definitions[index].path.as_path()).collect()
    }

    /// The asset file whose adjacent `.meta` carries `guid`.
    pub fn guid_path(&self, guid: &str) -> Option<&Path> {
        self.by_guid.get(&guid.to_ascii_lowercase()).map(PathBuf::as_path)
    }
}

fn collect_assembly_files(dir: &Path, out: &mut Vec<PathBuf>) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    for entry in entries.flatten() {
        let Ok(file_type) = entry.file_type() else { continue };
        if file_type.is_dir() {
            if skip_dir(&entry.file_name().to_string_lossy()) {
                continue;
            }
            collect_assembly_files(&entry.path(), out);
        } else if file_type.is_file() && kind_for_path(&entry.path()).is_some() {
            out.push(entry.path());
        }
    }
}

fn skip_dir(name: &str) -> bool {
    matches!(
        name.to_ascii_lowercase().as_str(),
        ".git"
            | ".idea"
            | ".vs"
            | "build"
            | "builds"
            | "library"
            | "logs"
            | "node_modules"
            | "obj"
            | "target"
            | "temp"
            | "usersettings"
    )
}

fn read_small_text(path: &Path) -> Option<String> {
    const LIMIT: u64 = 1024 * 1024;
    let metadata = std::fs::metadata(path).ok()?;
    if metadata.len() > LIMIT {
        return None;
    }
    std::fs::read_to_string(path).ok()
}

fn read_assembly_name(path: &Path) -> Option<String> {
    let text = read_small_text(path)?;
    let value: serde_json::Value = serde_json::from_str(&ide_core::jsonc::strip(&text)).ok()?;
    let name = value.get("name")?.as_str()?.trim();
    (!name.is_empty()).then(|| name.to_owned())
}

fn read_meta_guid(path: &Path) -> Option<String> {
    let mut meta = path.as_os_str().to_os_string();
    meta.push(".meta");
    let text = read_small_text(Path::new(&meta))?;
    text.trim_start_matches('\u{feff}').lines().find_map(|line| {
        let value = line.strip_prefix("guid:")?.trim();
        is_guid(value).then(|| value.to_ascii_lowercase())
    })
}

fn is_guid(value: &str) -> bool {
    value.len() == 32 && value.bytes().all(|b| b.is_ascii_hexdigit())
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

/// Completion inside a string value of an `.asmdef` / `.asmref` document.
///
/// Returns `None` when the document is neither an assembly definition nor reference, and
/// `Some` with no entries when the cursor is not in a completable field.
pub fn completion(kind: AsmdefKind, text: &str, offset: usize, project: &ProjectScan) -> Option<AsmCompletion> {
    let offset = offset.min(text.len());
    let index = LineIndex::new(text);
    let empty = || AsmCompletion { entries: Vec::new(), range: index.range(offset, offset) };
    let lexed = lex(text);
    let inspection = inspect_tokens(text, &lexed.tokens);
    let Some((target, content_start, content_end)) = target_string(&lexed.tokens, text, offset) else {
        return Some(empty());
    };
    let Some(field) = completion_field(kind, &lexed.tokens, target, text) else {
        return Some(empty());
    };
    let prefix = text.get(content_start..offset.min(content_end).max(content_start)).unwrap_or_default();
    let prefix = prefix.to_ascii_lowercase();
    let range = index.range(content_start, content_end);
    let mut entries = Vec::new();
    match field {
        CompletionField::Reference | CompletionField::References => {
            let own_name = inspection.name.as_deref().map(str::trim);
            let taken: HashSet<&str> = if field == CompletionField::References {
                inspection
                    .arrays
                    .get("references")
                    .into_iter()
                    .flatten()
                    .filter(|(_, index)| *index != target)
                    .map(|(value, _)| value.as_str())
                    .collect()
            } else {
                HashSet::new()
            };
            for name in project.assembly_names() {
                if own_name == Some(name) || taken.contains(name) {
                    continue;
                }
                if !prefix.is_empty() && !name.to_ascii_lowercase().starts_with(&prefix) {
                    continue;
                }
                entries.push(CompletionEntry {
                    label: name.to_owned(),
                    kind: EntryKind::Assembly,
                    detail: "Assembly definition",
                    documentation: "Assembly definition in this project.",
                });
            }
        }
        CompletionField::IncludePlatforms | CompletionField::ExcludePlatforms => {
            let owner = match field {
                CompletionField::IncludePlatforms => "includePlatforms",
                _ => "excludePlatforms",
            };
            let taken: HashSet<&str> = inspection
                .arrays
                .get(owner)
                .into_iter()
                .flatten()
                .filter(|(_, index)| *index != target)
                .map(|(value, _)| value.as_str())
                .collect();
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
    entries.sort_by_key(|entry| entry.label.to_ascii_lowercase());
    Some(AsmCompletion { entries, range })
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum CompletionField {
    References,
    Reference,
    IncludePlatforms,
    ExcludePlatforms,
}

fn completion_field(kind: AsmdefKind, tokens: &[Token], target: usize, text: &str) -> Option<CompletionField> {
    let mut stack: Vec<Frame> = Vec::new();
    for token in &tokens[..target.min(tokens.len())] {
        advance(&mut stack, token, text);
    }
    let top = stack.last()?;
    if !top.is_object {
        if stack.len() != 2 || !stack[0].is_object {
            return None;
        }
        return match (kind, top.owner_key.as_deref()) {
            (AsmdefKind::Definition, Some("references")) => Some(CompletionField::References),
            (AsmdefKind::Definition, Some("includePlatforms")) => Some(CompletionField::IncludePlatforms),
            (AsmdefKind::Definition, Some("excludePlatforms")) => Some(CompletionField::ExcludePlatforms),
            _ => None,
        };
    }
    if stack.len() == 1 && top.expecting_value && top.current_key.as_deref() == Some("reference") {
        return Some(CompletionField::Reference);
    }
    None
}

#[derive(Clone, Debug, Default)]
struct Frame {
    is_object: bool,
    expecting_key: bool,
    expecting_value: bool,
    current_key: Option<String>,
    owner_key: Option<String>,
}

#[derive(Default)]
struct Inspection {
    name: Option<String>,
    arrays: HashMap<String, Vec<(String, usize)>>,
}

fn inspect_tokens(text: &str, tokens: &[Token]) -> Inspection {
    let mut inspection = Inspection::default();
    let mut stack: Vec<Frame> = Vec::new();
    for (index, token) in tokens.iter().enumerate() {
        if let TokenKind::Str { closed } = token.kind
            && let Some(value) = decode_string(text, token)
        {
            if let Some(top) = stack.last() {
                if top.is_object && top.expecting_value && stack.len() == 1 {
                    match top.current_key.as_deref() {
                        Some("name") if inspection.name.is_none() => inspection.name = Some(value.clone()),
                        Some("reference") => {}
                        _ => {}
                    }
                } else if !top.is_object
                    && stack.len() == 2
                    && stack[0].is_object
                    && let Some(owner) = top.owner_key.clone()
                    && matches!(owner.as_str(), "references" | "includePlatforms" | "excludePlatforms")
                {
                    inspection.arrays.entry(owner).or_default().push((value, index));
                }
            }
            let _ = closed;
        }
        advance(&mut stack, token, text);
    }
    inspection
}

fn advance(stack: &mut Vec<Frame>, token: &Token, text: &str) {
    match token.kind {
        TokenKind::LBrace => {
            if let Some(top) = stack.last_mut()
                && top.is_object
                && top.expecting_value
            {
                top.expecting_value = false;
            }
            stack.push(Frame {
                is_object: true,
                expecting_key: true,
                expecting_value: false,
                current_key: None,
                owner_key: None,
            });
        }
        TokenKind::LBracket => {
            let owner = stack.last_mut().and_then(|top| {
                if top.is_object && top.expecting_value {
                    top.expecting_value = false;
                    top.current_key.clone()
                } else {
                    None
                }
            });
            stack.push(Frame {
                is_object: false,
                expecting_key: false,
                expecting_value: false,
                current_key: None,
                owner_key: owner,
            });
        }
        TokenKind::RBrace | TokenKind::RBracket => {
            stack.pop();
        }
        TokenKind::Colon => {
            if let Some(top) = stack.last_mut()
                && top.is_object
            {
                top.expecting_value = true;
            }
        }
        TokenKind::Comma => {
            if let Some(top) = stack.last_mut()
                && top.is_object
            {
                top.expecting_key = true;
                top.expecting_value = false;
                top.current_key = None;
            }
        }
        TokenKind::Str { .. } => {
            let value = decode_string(text, token);
            if let Some(top) = stack.last_mut() {
                if top.is_object {
                    if top.expecting_key {
                        top.current_key = value;
                        top.expecting_key = false;
                        top.expecting_value = false;
                    } else if top.expecting_value {
                        top.expecting_value = false;
                    }
                }
            }
        }
        TokenKind::Atom => {
            if let Some(top) = stack.last_mut()
                && top.is_object
                && top.expecting_value
            {
                top.expecting_value = false;
            }
        }
        TokenKind::Bad => {}
    }
}

fn target_string(tokens: &[Token], text: &str, offset: usize) -> Option<(usize, usize, usize)> {
    for (index, token) in tokens.iter().enumerate() {
        if let TokenKind::Str { .. } = token.kind {
            let (start, end) = string_bounds(token, text);
            if offset >= token.span.start && offset <= end {
                return Some((index, start, end));
            }
        }
    }
    None
}

fn string_bounds(token: &Token, text: &str) -> (usize, usize) {
    let start = (token.span.start + 1).min(text.len());
    let end = match token.kind {
        TokenKind::Str { closed: true } => token.span.end.saturating_sub(1).min(text.len()),
        _ => token.span.end.min(text.len()),
    };
    (start.min(end), end)
}

/// Structural, reference and cross-project diagnostics for an `.asmdef` / `.asmref` document.
pub fn diagnostics(kind: AsmdefKind, path: &Path, text: &str, project: &ProjectScan) -> Vec<Diagnostic> {
    let index = LineIndex::new(text);
    let root = match parse_document(text) {
        Ok(value) => value,
        Err(failure) => {
            return vec![diagnostic(
                &index,
                failure.span,
                Severity::Error,
                format!("Invalid JSON: {}", failure.message),
            )];
        }
    };
    let root_span = root.span;
    let JsonKind::Object(members) = root.kind else {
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
    for member in &members {
        if !known.contains(&member.key.as_str()) {
            out.push(diagnostic(
                &index,
                member.key_span,
                Severity::Warning,
                format!("Unknown field \"{}\" in {}", member.key, document_name(kind)),
            ));
        }
    }
    let missing_span = Span { start: root_span.start, end: (root_span.start + 1).min(root_span.end) };
    match kind {
        AsmdefKind::Definition => {
            validate_definition(&index, &members, missing_span, path, project, &mut out);
        }
        AsmdefKind::Reference => {
            validate_reference(&index, &members, missing_span, path, project, &mut out);
        }
    }
    out
}

fn validate_definition(
    index: &LineIndex,
    members: &[JsonMember],
    missing_span: Span,
    path: &Path,
    project: &ProjectScan,
    out: &mut Vec<Diagnostic>,
) {
    let name_member = member(members, "name");
    let (own_name, name_value_span) = match name_member {
        None => {
            out.push(diagnostic(index, missing_span, Severity::Error, "Missing required field \"name\"".into()));
            (None, missing_span)
        }
        Some(member) => {
            let span = member.value.span;
            match &member.value.kind {
                JsonKind::String(name) if !name.trim().is_empty() => (Some(name.clone()), span),
                JsonKind::String(_) => {
                    out.push(diagnostic(index, span, Severity::Error, "Field \"name\" must not be empty".into()));
                    (None, span)
                }
                _ => {
                    out.push(diagnostic(index, span, Severity::Error, "Field \"name\" must be a string".into()));
                    (None, span)
                }
            }
        }
    };
    check_string(index, members, "rootNamespace", out);
    let references = check_string_array(index, members, "references", out);
    check_string_array(index, members, "includePlatforms", out);
    check_string_array(index, members, "excludePlatforms", out);
    check_string_array(index, members, "precompiledReferences", out);
    check_string_array(index, members, "defineConstraints", out);
    for field in ["allowUnsafeCode", "overrideReferences", "autoReferenced", "noEngineReferences"] {
        check_bool(index, members, field, out);
    }
    check_version_defines(index, members, out);

    let mut seen = HashSet::new();
    for (value, span) in references {
        if !seen.insert(value.clone()) {
            out.push(diagnostic(index, span, Severity::Warning, format!("Duplicate reference \"{value}\"")));
        }
        check_reference_value(index, &value, span, own_name.as_deref(), path, project, out);
    }
    if let Some(own_name) = &own_name {
        let others: Vec<&Path> =
            project.definition_paths(own_name).into_iter().filter(|other| !same_path(other, path)).collect();
        if let Some(other) = others.first() {
            out.push(diagnostic(
                index,
                name_value_span,
                Severity::Error,
                format!("Duplicate assembly name \"{own_name}\" is also defined in {}", other.display()),
            ));
        }
    }
}

fn validate_reference(
    index: &LineIndex,
    members: &[JsonMember],
    missing_span: Span,
    path: &Path,
    project: &ProjectScan,
    out: &mut Vec<Diagnostic>,
) {
    let reference = member(members, "reference");
    let (value, span) = match reference {
        None => {
            out.push(diagnostic(index, missing_span, Severity::Error, "Missing required field \"reference\"".into()));
            return;
        }
        Some(member) => (&member.value.kind, member.value.span),
    };
    match value {
        JsonKind::String(reference) if !reference.trim().is_empty() => {
            check_reference_value(index, reference, span, None, path, project, out);
        }
        JsonKind::String(_) => {
            out.push(diagnostic(index, span, Severity::Error, "Field \"reference\" must not be empty".into()));
        }
        _ => {
            out.push(diagnostic(index, span, Severity::Error, "Field \"reference\" must be a string".into()));
        }
    }
}

fn check_reference_value(
    index: &LineIndex,
    value: &str,
    span: Span,
    own_name: Option<&str>,
    path: &Path,
    project: &ProjectScan,
    out: &mut Vec<Diagnostic>,
) {
    if let Some(guid) = guid_suffix(value) {
        let guid = guid.trim();
        if !is_guid(guid) {
            out.push(diagnostic(index, span, Severity::Error, format!("Invalid GUID reference \"{value}\"")));
            return;
        }
        match project.guid_path(guid) {
            Some(target) if same_path(target, path) => {
                out.push(diagnostic(
                    index,
                    span,
                    Severity::Error,
                    format!("Self-reference: assembly references itself via \"{value}\""),
                ));
            }
            Some(_) => {}
            None => {
                out.push(diagnostic(index, span, Severity::Warning, format!("Unknown assembly reference \"{value}\"")));
            }
        }
        return;
    }
    if own_name.is_some_and(|name| name == value) {
        out.push(diagnostic(
            index,
            span,
            Severity::Error,
            format!("Self-reference: assembly \"{value}\" references itself"),
        ));
    } else if !project.is_known_name(value) && !is_builtin_assembly(value) {
        out.push(diagnostic(index, span, Severity::Warning, format!("Unknown assembly reference \"{value}\"")));
    }
}

fn guid_suffix(value: &str) -> Option<&str> {
    value.get(..5).filter(|prefix| prefix.eq_ignore_ascii_case("GUID:")).map(|_| &value[5..])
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

fn same_path(a: &Path, b: &Path) -> bool {
    if a == b {
        return true;
    }
    match (dunce::canonicalize(a), dunce::canonicalize(b)) {
        (Ok(a), Ok(b)) => a == b,
        _ => false,
    }
}

fn document_name(kind: AsmdefKind) -> &'static str {
    match kind {
        AsmdefKind::Definition => "assembly definition",
        AsmdefKind::Reference => "assembly reference",
    }
}

fn member<'a>(members: &'a [JsonMember], key: &str) -> Option<&'a JsonMember> {
    members.iter().find(|member| member.key == key)
}

fn check_string(index: &LineIndex, members: &[JsonMember], key: &str, out: &mut Vec<Diagnostic>) {
    if let Some(member) = member(members, key)
        && !matches!(member.value.kind, JsonKind::String(_))
    {
        out.push(diagnostic(index, member.value.span, Severity::Error, format!("Field \"{key}\" must be a string")));
    }
}

fn check_bool(index: &LineIndex, members: &[JsonMember], key: &str, out: &mut Vec<Diagnostic>) {
    if let Some(member) = member(members, key)
        && !matches!(member.value.kind, JsonKind::Bool)
    {
        out.push(diagnostic(index, member.value.span, Severity::Error, format!("Field \"{key}\" must be a boolean")));
    }
}

fn check_string_array(
    index: &LineIndex,
    members: &[JsonMember],
    key: &str,
    out: &mut Vec<Diagnostic>,
) -> Vec<(String, Span)> {
    let Some(member) = member(members, key) else { return Vec::new() };
    let JsonKind::Array(items) = &member.value.kind else {
        out.push(diagnostic(
            index,
            member.value.span,
            Severity::Error,
            format!("Field \"{key}\" must be an array of strings"),
        ));
        return Vec::new();
    };
    let mut values = Vec::new();
    for item in items {
        match &item.kind {
            JsonKind::String(value) => values.push((value.clone(), item.span)),
            _ => out.push(diagnostic(
                index,
                item.span,
                Severity::Error,
                format!("Field \"{key}\" entries must be strings"),
            )),
        }
    }
    values
}

fn check_version_defines(index: &LineIndex, members: &[JsonMember], out: &mut Vec<Diagnostic>) {
    let Some(member_def) = member(members, "versionDefines") else { return };
    let JsonKind::Array(items) = &member_def.value.kind else {
        out.push(diagnostic(
            index,
            member_def.value.span,
            Severity::Error,
            "Field \"versionDefines\" must be an array of objects".into(),
        ));
        return;
    };
    for item in items {
        let JsonKind::Object(fields) = &item.kind else {
            out.push(diagnostic(
                index,
                item.span,
                Severity::Error,
                "Field \"versionDefines\" entries must be objects".into(),
            ));
            continue;
        };
        for field in fields {
            if !matches!(field.key.as_str(), "name" | "expression" | "define") {
                out.push(diagnostic(
                    index,
                    field.key_span,
                    Severity::Warning,
                    format!("Unknown field \"{}\" in versionDefine", field.key),
                ));
            }
        }
        for field in ["name", "expression", "define"] {
            if let Some(field_member) = member(fields, field)
                && !matches!(field_member.value.kind, JsonKind::String(_))
            {
                out.push(diagnostic(
                    index,
                    field_member.value.span,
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

// ---------------------------------------------------------------- JSONC lexer and parser

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Span {
    start: usize,
    end: usize,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum TokenKind {
    LBrace,
    RBrace,
    LBracket,
    RBracket,
    Colon,
    Comma,
    Str { closed: bool },
    Atom,
    Bad,
}

#[derive(Clone, Copy, Debug)]
struct Token {
    kind: TokenKind,
    span: Span,
}

struct Lexed {
    tokens: Vec<Token>,
    issue: Option<ParseFailure>,
}

#[derive(Clone, Debug)]
struct ParseFailure {
    span: Span,
    message: String,
}

fn lex(text: &str) -> Lexed {
    let bytes = text.as_bytes();
    let mut tokens = Vec::new();
    let mut issue = None;
    let mut i = if text.starts_with('\u{feff}') { '\u{feff}'.len_utf8() } else { 0 };
    while i < bytes.len() {
        let b = bytes[i];
        match b {
            b' ' | b'\t' | b'\r' | b'\n' => i += 1,
            b'/' if bytes.get(i + 1) == Some(&b'/') => {
                i += 2;
                while i < bytes.len() && bytes[i] != b'\n' {
                    i += 1;
                }
            }
            b'/' if bytes.get(i + 1) == Some(&b'*') => {
                let start = i;
                i += 2;
                match find_pair(bytes, i, b'*', b'/') {
                    Some(end) => i = end + 2,
                    None => {
                        set_issue(&mut issue, Span { start, end: bytes.len() }, "Unterminated block comment");
                        i = bytes.len();
                    }
                }
            }
            b'{' => push_punct(&mut tokens, TokenKind::LBrace, &mut i, bytes),
            b'}' => push_punct(&mut tokens, TokenKind::RBrace, &mut i, bytes),
            b'[' => push_punct(&mut tokens, TokenKind::LBracket, &mut i, bytes),
            b']' => push_punct(&mut tokens, TokenKind::RBracket, &mut i, bytes),
            b':' => push_punct(&mut tokens, TokenKind::Colon, &mut i, bytes),
            b',' => push_punct(&mut tokens, TokenKind::Comma, &mut i, bytes),
            b'"' => {
                let start = i;
                i += 1;
                let mut closed = false;
                while i < bytes.len() {
                    match bytes[i] {
                        b'\\' => {
                            i += 1;
                            if i < bytes.len() && !matches!(bytes[i], b'\n' | b'\r') {
                                i += 1;
                            }
                        }
                        b'"' => {
                            i += 1;
                            closed = true;
                            break;
                        }
                        b'\n' | b'\r' => break,
                        _ => i += 1,
                    }
                }
                if !closed {
                    set_issue(&mut issue, Span { start, end: i }, "Unterminated string");
                }
                tokens.push(Token { kind: TokenKind::Str { closed }, span: Span { start, end: i } });
            }
            b'0'..=b'9' | b'-' | b'a'..=b'z' | b'A'..=b'Z' => {
                let start = i;
                while i < bytes.len()
                    && !matches!(
                        bytes[i],
                        b' ' | b'\t' | b'\r' | b'\n' | b'{' | b'}' | b'[' | b']' | b':' | b',' | b'"' | b'/'
                    )
                {
                    i += 1;
                }
                tokens.push(Token { kind: TokenKind::Atom, span: Span { start, end: i } });
            }
            _ => {
                let start = i;
                let len = text[i..].chars().next().map_or(1, char::len_utf8);
                i += len;
                set_issue(&mut issue, Span { start, end: i }, "Unexpected character");
                tokens.push(Token { kind: TokenKind::Bad, span: Span { start, end: i } });
            }
        }
    }
    Lexed { tokens, issue }
}

fn set_issue(issue: &mut Option<ParseFailure>, span: Span, message: &str) {
    if issue.is_none() {
        *issue = Some(ParseFailure { span, message: message.to_owned() });
    }
}

fn push_punct(tokens: &mut Vec<Token>, kind: TokenKind, i: &mut usize, _bytes: &[u8]) {
    let start = *i;
    *i += 1;
    tokens.push(Token { kind, span: Span { start, end: *i } });
}

fn find_pair(bytes: &[u8], from: usize, first: u8, second: u8) -> Option<usize> {
    bytes
        .get(from..)?
        .windows(2)
        .position(|window| window[0] == first && window[1] == second)
        .map(|offset| from + offset)
}

fn decode_string(text: &str, token: &Token) -> Option<String> {
    if !matches!(token.kind, TokenKind::Str { closed: true }) {
        return None;
    }
    let raw = text.get(token.span.start..token.span.end)?;
    serde_json::from_str::<String>(raw).ok()
}

#[derive(Clone, Debug)]
enum JsonKind {
    Object(Vec<JsonMember>),
    Array(Vec<JsonValue>),
    String(String),
    Bool,
    Null,
    Number,
}

#[derive(Clone, Debug)]
struct JsonValue {
    kind: JsonKind,
    span: Span,
}

#[derive(Clone, Debug)]
struct JsonMember {
    key: String,
    key_span: Span,
    value: JsonValue,
}

fn parse_document(text: &str) -> Result<JsonValue, ParseFailure> {
    let lexed = lex(text);
    if let Some(issue) = lexed.issue {
        return Err(issue);
    }
    let mut parser = Parser { tokens: &lexed.tokens, at: 0, text };
    if parser.tokens.is_empty() {
        return Err(ParseFailure { span: Span { start: 0, end: 0 }, message: "Expected a JSON value".into() });
    }
    let value = parser.value()?;
    if let Some(token) = parser.peek() {
        return Err(ParseFailure { span: token.span, message: "Unexpected content after JSON value".into() });
    }
    Ok(value)
}

struct Parser<'a> {
    tokens: &'a [Token],
    at: usize,
    text: &'a str,
}

impl Parser<'_> {
    fn peek(&self) -> Option<Token> {
        self.tokens.get(self.at).copied()
    }

    fn bump(&mut self) -> Option<Token> {
        let token = self.peek();
        if token.is_some() {
            self.at += 1;
        }
        token
    }

    fn value(&mut self) -> Result<JsonValue, ParseFailure> {
        let Some(token) = self.bump() else {
            return Err(self.eof("Expected a JSON value"));
        };
        match token.kind {
            TokenKind::LBrace => self.object(token.span),
            TokenKind::LBracket => self.array(token.span),
            TokenKind::Str { closed: true } => {
                let raw = self.text.get(token.span.start..token.span.end).unwrap_or_default();
                let value: String = serde_json::from_str(raw)
                    .map_err(|error| ParseFailure { span: token.span, message: format!("Invalid string: {error}") })?;
                Ok(JsonValue { kind: JsonKind::String(value), span: token.span })
            }
            TokenKind::Str { closed: false } => {
                Err(ParseFailure { span: token.span, message: "Unterminated string".into() })
            }
            TokenKind::Atom => {
                let raw = self.text.get(token.span.start..token.span.end).unwrap_or_default();
                let parsed: serde_json::Value = serde_json::from_str(raw)
                    .map_err(|_| ParseFailure { span: token.span, message: format!("Invalid value `{raw}`") })?;
                let kind = match parsed {
                    serde_json::Value::Bool(_) => JsonKind::Bool,
                    serde_json::Value::Null => JsonKind::Null,
                    serde_json::Value::Number(_) => JsonKind::Number,
                    _ => JsonKind::Number,
                };
                Ok(JsonValue { kind, span: token.span })
            }
            _ => Err(ParseFailure { span: token.span, message: "Expected a JSON value".into() }),
        }
    }

    fn object(&mut self, open: Span) -> Result<JsonValue, ParseFailure> {
        let mut members = Vec::new();
        if matches!(self.peek().map(|token| token.kind), Some(TokenKind::RBrace)) {
            let close = self.bump().expect("peeked token").span;
            return Ok(JsonValue { kind: JsonKind::Object(members), span: Span { start: open.start, end: close.end } });
        }
        loop {
            let Some(key_token) = self.bump() else {
                return Err(self.eof("Unterminated object"));
            };
            if !matches!(key_token.kind, TokenKind::Str { closed: true }) {
                return Err(ParseFailure { span: key_token.span, message: "Expected a field name".into() });
            }
            let raw = self.text.get(key_token.span.start..key_token.span.end).unwrap_or_default();
            let key: String = serde_json::from_str(raw)
                .map_err(|error| ParseFailure { span: key_token.span, message: format!("Invalid string: {error}") })?;
            let Some(colon) = self.bump() else {
                return Err(self.eof("Expected ':' after field name"));
            };
            if colon.kind != TokenKind::Colon {
                return Err(ParseFailure { span: colon.span, message: "Expected ':' after field name".into() });
            }
            let value = self.value()?;
            members.push(JsonMember { key, key_span: key_token.span, value });
            let Some(next) = self.bump() else {
                return Err(self.eof("Unterminated object"));
            };
            match next.kind {
                TokenKind::RBrace => {
                    return Ok(JsonValue {
                        kind: JsonKind::Object(members),
                        span: Span { start: open.start, end: next.span.end },
                    });
                }
                TokenKind::Comma => {
                    if matches!(self.peek().map(|token| token.kind), Some(TokenKind::RBrace)) {
                        let close = self.bump().expect("peeked token").span;
                        return Ok(JsonValue {
                            kind: JsonKind::Object(members),
                            span: Span { start: open.start, end: close.end },
                        });
                    }
                }
                _ => {
                    return Err(ParseFailure {
                        span: next.span,
                        message: "Expected ',' or '}' after field value".into(),
                    });
                }
            }
        }
    }

    fn array(&mut self, open: Span) -> Result<JsonValue, ParseFailure> {
        let mut items = Vec::new();
        if matches!(self.peek().map(|token| token.kind), Some(TokenKind::RBracket)) {
            let close = self.bump().expect("peeked token").span;
            return Ok(JsonValue { kind: JsonKind::Array(items), span: Span { start: open.start, end: close.end } });
        }
        loop {
            let value = self.value()?;
            items.push(value);
            let Some(next) = self.bump() else {
                return Err(self.eof("Unterminated array"));
            };
            match next.kind {
                TokenKind::RBracket => {
                    return Ok(JsonValue {
                        kind: JsonKind::Array(items),
                        span: Span { start: open.start, end: next.span.end },
                    });
                }
                TokenKind::Comma => {
                    if matches!(self.peek().map(|token| token.kind), Some(TokenKind::RBracket)) {
                        let close = self.bump().expect("peeked token").span;
                        return Ok(JsonValue {
                            kind: JsonKind::Array(items),
                            span: Span { start: open.start, end: close.end },
                        });
                    }
                }
                _ => {
                    return Err(ParseFailure {
                        span: next.span,
                        message: "Expected ',' or ']' after array item".into(),
                    });
                }
            }
        }
    }

    fn eof(&self, message: &str) -> ParseFailure {
        let end = self.text.len();
        ParseFailure { span: Span { start: end, end }, message: message.to_owned() }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write(path: &Path, text: &str) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, text).unwrap();
    }

    fn fixture() -> (tempfile::TempDir, ProjectScan) {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        write(&root.join("Assets/Scripts/Self.asmdef"), r#"{"name":"Self"}"#);
        write(
            &root.join("Assets/Scripts/Game.asmdef"),
            r#"{
                // JSONC comments and trailing commas are accepted
                "name": "Game",
                "references": ["Self", ],
                "includePlatforms": ["Editor", ],
            }"#,
        );
        write(&root.join("Assets/Scripts/Kit.asmdef"), r#"{"name":"Kit"}"#);
        let meta = format!("fileFormatVersion: 2\nguid: {}\n", "11111111111111111111111111111111");
        write(&root.join("Assets/Scripts/Game.asmdef.meta"), &meta);
        let scan = ProjectScan::scan(root);
        (temp, scan)
    }

    fn labels(completion: &AsmCompletion) -> Vec<String> {
        completion.entries.iter().map(|entry| entry.label.clone()).collect()
    }

    #[test]
    fn scans_assembly_names_and_meta_guids() {
        let (temp, scan) = fixture();
        assert_eq!(scan.assembly_names(), ["Game", "Kit", "Self"]);
        assert_eq!(scan.definition_paths("Game"), vec![temp.path().join("Assets/Scripts/Game.asmdef")]);
        assert_eq!(
            scan.guid_path("11111111111111111111111111111111"),
            Some(temp.path().join("Assets/Scripts/Game.asmdef").as_path())
        );
    }

    #[test]
    fn completes_references_without_self_or_duplicates() {
        let (_temp, scan) = fixture();
        let text = r#"{"name":"Game","references":["Self",""]}"#;
        let offset = text.find(r#"""]}"#).unwrap() + 1;
        let list = completion(AsmdefKind::Definition, text, offset, &scan).unwrap();
        assert_eq!(labels(&list), ["Kit"]);
        assert_eq!(list.range.start, ide_core::Pos::new(0, 37));
        assert_eq!(list.range.end, ide_core::Pos::new(0, 37));

        // The scalar reference in an .asmref completes project assemblies (no self name exists).
        let asmref = r#"{"reference":"Ga"}"#;
        let list = completion(AsmdefKind::Reference, asmref, asmref.len() - 3, &scan).unwrap();
        assert_eq!(labels(&list), ["Game"]);

        // Prefix filtering is case-insensitive.
        let text = r#"{"name":"Game","references":["k"]}"#;
        let offset = text.find("k").unwrap() + 1;
        let list = completion(AsmdefKind::Definition, text, offset, &scan).unwrap();
        assert_eq!(labels(&list), ["Kit"]);
    }

    #[test]
    fn completes_platforms_without_repeating_existing_values() {
        let (_temp, scan) = fixture();
        let text = r#"{"name":"Game","includePlatforms":["Editor","An"]}"#;
        let offset = text.find("An").unwrap() + 2;
        let list = completion(AsmdefKind::Definition, text, offset, &scan).unwrap();
        assert_eq!(labels(&list), ["Android"]);
        assert_eq!(list.entries[0].kind, EntryKind::Platform);

        let text = r#"{"name":"Game","excludePlatforms":[""]}"#;
        let offset = text.find(r#"[""]"#).unwrap() + 2;
        let list = completion(AsmdefKind::Definition, text, offset, &scan).unwrap();
        assert!(labels(&list).contains(&"iOS".to_string()));
        assert!(labels(&list).contains(&"WebGL".to_string()));
    }

    #[test]
    fn completes_unterminated_strings_and_jsonc_with_bom() {
        let (_temp, scan) = fixture();
        let text = "\u{feff}{\"name\":\"Game\",\"references\":[\"Ki";
        let list = completion(AsmdefKind::Definition, text, text.len(), &scan).unwrap();
        assert_eq!(labels(&list), ["Kit"]);
        let range = list.range;
        assert_eq!(range.end, ide_core::Pos::new(0, text.encode_utf16().count() as u32));
    }

    #[test]
    fn completion_context_ignores_other_fields_and_nested_values() {
        let (_temp, scan) = fixture();
        let text = r#"{"name":"Ga","references":[""]}"#;
        let offset = text.find("\"Ga\"").unwrap() + 3;
        assert!(completion(AsmdefKind::Definition, text, offset, &scan).unwrap().entries.is_empty());

        let text = r#"{"name":"Game","versionDefines":[{"name":""}]}"#;
        let offset = text.rfind("\"\"").unwrap() + 1;
        assert!(completion(AsmdefKind::Definition, text, offset, &scan).unwrap().entries.is_empty());
    }

    #[test]
    fn reports_invalid_json_and_root() {
        let (_temp, scan) = fixture();
        let path = Path::new("/p/Assets/Bad.asmdef");
        let items = diagnostics(AsmdefKind::Definition, path, "{\"name\":}", &scan);
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].severity, Severity::Error);
        assert!(items[0].message.contains("Invalid JSON"));

        let items = diagnostics(AsmdefKind::Definition, path, "[]", &scan);
        assert_eq!(items.len(), 1);
        assert!(items[0].message.contains("JSON object"));
    }

    #[test]
    fn reports_missing_name_unknown_fields_and_bad_types() {
        let (_temp, scan) = fixture();
        let path = Path::new("/p/Assets/A.asmdef");
        let items = diagnostics(AsmdefKind::Definition, path, r#"{"rootNamespace": 3, "bogus": true}"#, &scan);
        let messages: Vec<&str> = items.iter().map(|item| item.message.as_str()).collect();
        assert!(messages.iter().any(|m| m.contains("Missing required field \"name\"")), "{messages:?}");
        assert!(messages.iter().any(|m| m.contains("Unknown field \"bogus\"")), "{messages:?}");
        assert!(messages.iter().any(|m| m.contains("\"rootNamespace\" must be a string")), "{messages:?}");

        let items = diagnostics(AsmdefKind::Reference, path, r#"{"reference":"Game","extra":1}"#, &scan);
        let messages: Vec<&str> = items.iter().map(|item| item.message.as_str()).collect();
        assert!(messages.iter().any(|m| m.contains("Unknown field \"extra\"")), "{messages:?}");
        assert!(!messages.iter().any(|m| m.contains("Unknown assembly reference")), "{messages:?}");

        let items = diagnostics(AsmdefKind::Reference, path, r#"{}"#, &scan);
        assert!(items.iter().any(|item| item.message.contains("Missing required field \"reference\"")));
    }

    #[test]
    fn reports_self_unknown_and_duplicate_references() {
        let (temp, scan) = fixture();
        let path = &temp.path().join("Assets/Scripts/Self.asmdef");
        let text = r#"{
            "name": "Self",
            "references": ["Self", "Missing", "Kit", "Kit"]
        }"#;
        let items = diagnostics(AsmdefKind::Definition, path, text, &scan);
        let messages: Vec<&str> = items.iter().map(|item| item.message.as_str()).collect();
        assert!(messages.iter().any(|m| m.contains("Self-reference") && m.contains("Self")), "{messages:?}");
        assert!(messages.iter().any(|m| m.contains("Unknown assembly reference \"Missing\"")), "{messages:?}");
        assert!(messages.iter().any(|m| m.contains("Duplicate reference \"Kit\"")), "{messages:?}");

        let game = temp.path().join("Assets/Scripts/Game.asmdef");
        let text = r#"{"name":"Game","references":["GUID:11111111111111111111111111111111"]}"#;
        let items = diagnostics(AsmdefKind::Definition, &game, text, &scan);
        let messages: Vec<&str> = items.iter().map(|item| item.message.as_str()).collect();
        assert!(
            messages.iter().any(|m| m.contains("Self-reference") && m.contains("GUID:")),
            "GUID self-reference: {messages:?}"
        );

        let text = r#"{"name":"Game","references":["GUID:ffffffffffffffffffffffffffffffff"]}"#;
        let items = diagnostics(AsmdefKind::Definition, &game, text, &scan);
        assert!(items.iter().any(|item| item.message.contains("Unknown assembly reference")));
    }

    #[test]
    fn reports_duplicate_assembly_names_across_the_project() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let first = root.join("Assets/A.asmdef");
        let second = root.join("Assets/B.asmdef");
        write(&first, r#"{"name":"Shared"}"#);
        write(&second, r#"{"name":"Shared"}"#);
        let scan = ProjectScan::scan(root);
        let first_items = diagnostics(AsmdefKind::Definition, &first, r#"{"name":"Shared"}"#, &scan);
        assert!(
            first_items.iter().any(|item| item.message.contains("Duplicate assembly name \"Shared\"")),
            "{first_items:?}"
        );
        let second_items = diagnostics(AsmdefKind::Definition, &second, r#"{"name":"Shared"}"#, &scan);
        assert!(second_items.iter().any(|item| item.message.contains("Duplicate assembly name \"Shared\"")));
    }

    #[test]
    fn accepts_comments_trailing_commas_and_known_fields() {
        let (temp, scan) = fixture();
        let path = temp.path().join("Assets/Scripts/Game.asmdef");
        let text = std::fs::read_to_string(&path).unwrap();
        let items = diagnostics(AsmdefKind::Definition, &path, &text, &scan);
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
