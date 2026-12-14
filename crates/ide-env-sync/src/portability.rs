//! Reversible path & binary portability transforms and non-destructive Markdown path scanning.
//!
//! Design guarantees (#6657 review):
//! - Structured configs (`JSON`/`TOML`) normalize `<home>` and `<workspace>` into portable tokens
//!   (`{{OPENIDEA_HOME}}`, `{{OPENIDEA_WORKSPACE}}`) BEFORE hashing so path rewrites never cause
//!   permanent drift, and materialize the target host's paths on Push or Pull (exact inverse).
//! - Markdown / free-text files are NEVER auto-rewritten; instead, local OS-specific paths are
//!   flagged with warnings so users can inspect them.

use crate::model::{EnvSyncPathRewrite, EnvSyncPortabilityHint, EnvSyncPortabilityKind};
use regex::Regex;
use serde_json::Value as JsonValue;
use std::collections::{BTreeMap, BTreeSet};
use std::sync::OnceLock;

pub const HOME_TOKEN: &str = "{{OPENIDEA_HOME}}";
pub const WORKSPACE_TOKEN: &str = "{{OPENIDEA_WORKSPACE}}";

/// Host path context used for canonical normalization and target materialization.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct PathContext {
    pub home_dir: String,
    pub workspace_root: Option<String>,
    pub os: String,
}

impl PathContext {
    pub fn normalized_home(&self) -> String {
        trim_trailing_slash(&self.home_dir.replace('\\', "/"))
    }

    pub fn normalized_workspace(&self) -> Option<String> {
        self.workspace_root.as_deref().map(|w| trim_trailing_slash(&w.replace('\\', "/"))).filter(|w| !w.is_empty())
    }
}

fn trim_trailing_slash(path: &str) -> String {
    let trimmed = path.trim_end_matches('/');
    if trimmed.is_empty() && path.starts_with('/') { "/".to_owned() } else { trimmed.to_owned() }
}

/// Normalizes CRLF / CR line endings to LF for deterministic cross-platform hashing (e.g. WSL).
pub fn normalize_line_endings(text: &str) -> String {
    if text.contains('\r') { text.replace("\r\n", "\n").replace('\r', "\n") } else { text.to_owned() }
}

/// Normalizes `<workspace>` and `<home>` prefixes in a structured string into portable tokens.
/// Replaces the more specific workspace root before home dir when workspace lives under home.
pub fn normalize_structured_str(value: &str, ctx: &PathContext) -> String {
    let mut out = value.to_owned();
    let ws = ctx.normalized_workspace();
    let home = ctx.normalized_home();

    if let Some(ws_norm) = ws.as_deref() {
        out = replace_path_prefix(&out, ws_norm, WORKSPACE_TOKEN);
        if let Some(raw_ws) = ctx.workspace_root.as_deref()
            && raw_ws != ws_norm
        {
            out = replace_path_prefix(&out, raw_ws.trim_end_matches(['/', '\\']), WORKSPACE_TOKEN);
        }
    }
    if !home.is_empty() && home != "/" {
        out = replace_path_prefix(&out, &home, HOME_TOKEN);
        let raw_home = ctx.home_dir.trim_end_matches(['/', '\\']);
        if raw_home != home && !raw_home.is_empty() {
            out = replace_path_prefix(&out, raw_home, HOME_TOKEN);
        }
    }
    out
}

/// Materializes portable tokens into concrete target host paths and records every rewrite.
pub fn materialize_structured_str(
    normalized: &str,
    target: &PathContext,
    key_path: &str,
    binary_rewrites: &BTreeMap<String, String>,
    rewrites_out: &mut Vec<EnvSyncPathRewrite>,
) -> String {
    let mut out = normalized.to_owned();
    let target_home = target.normalized_home();
    let target_ws = target.normalized_workspace();

    if let Some(ws) = target_ws.as_deref()
        && out.contains(WORKSPACE_TOKEN)
    {
        let next = out.replace(WORKSPACE_TOKEN, ws);
        if next != out {
            rewrites_out.push(EnvSyncPathRewrite {
                key_path: key_path.to_owned(),
                from: WORKSPACE_TOKEN.to_owned(),
                to: ws.to_owned(),
            });
            out = next;
        }
    }
    if !target_home.is_empty() && out.contains(HOME_TOKEN) {
        let next = out.replace(HOME_TOKEN, &target_home);
        if next != out {
            rewrites_out.push(EnvSyncPathRewrite {
                key_path: key_path.to_owned(),
                from: HOME_TOKEN.to_owned(),
                to: target_home,
            });
            out = next;
        }
    }
    if let Some(replacement) = binary_rewrites.get(&out)
        && replacement != &out
    {
        rewrites_out.push(EnvSyncPathRewrite {
            key_path: key_path.to_owned(),
            from: out.clone(),
            to: replacement.clone(),
        });
        out = replacement.clone();
    }
    out
}

fn replace_path_prefix(input: &str, prefix: &str, token: &str) -> String {
    if prefix.is_empty() || !input.contains(prefix) {
        return input.to_owned();
    }
    let mut result = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(idx) = rest.find(prefix) {
        result.push_str(&rest[..idx]);
        let after = &rest[idx + prefix.len()..];
        let boundary = after.is_empty()
            || after.starts_with('/')
            || after.starts_with('\\')
            || after.starts_with(':')
            || after.starts_with('"')
            || after.starts_with('\'')
            || after.starts_with(char::is_whitespace);
        if boundary {
            result.push_str(token);
        } else {
            result.push_str(prefix);
        }
        rest = after;
    }
    result.push_str(rest);
    result
}

/// Recursively normalizes string values in a JSON value for canonical hashing and 3-way diffing.
pub fn normalize_json_value(value: &JsonValue, ctx: &PathContext) -> JsonValue {
    match value {
        JsonValue::String(s) => JsonValue::String(normalize_structured_str(s, ctx)),
        JsonValue::Array(arr) => JsonValue::Array(arr.iter().map(|v| normalize_json_value(v, ctx)).collect()),
        JsonValue::Object(map) => {
            let mut next = serde_json::Map::new();
            for (k, v) in map {
                next.insert(k.clone(), normalize_json_value(v, ctx));
            }
            JsonValue::Object(next)
        }
        other => other.clone(),
    }
}

/// Recursively materializes a normalized JSON value for a target host, applying any explicit binary rewrites.
pub fn materialize_json_value(
    value: &JsonValue,
    target: &PathContext,
    prefix: &str,
    binary_rewrites: &BTreeMap<String, String>,
    rewrites_out: &mut Vec<EnvSyncPathRewrite>,
) -> JsonValue {
    match value {
        JsonValue::String(s) => {
            JsonValue::String(materialize_structured_str(s, target, prefix, binary_rewrites, rewrites_out))
        }
        JsonValue::Array(arr) => JsonValue::Array(
            arr.iter()
                .enumerate()
                .map(|(i, v)| {
                    materialize_json_value(v, target, &format!("{prefix}[{i}]"), binary_rewrites, rewrites_out)
                })
                .collect(),
        ),
        JsonValue::Object(map) => {
            let mut next = serde_json::Map::new();
            for (k, v) in map {
                let child = if prefix.is_empty() { k.clone() } else { format!("{prefix}.{k}") };
                next.insert(k.clone(), materialize_json_value(v, target, &child, binary_rewrites, rewrites_out));
            }
            JsonValue::Object(next)
        }
        other => other.clone(),
    }
}

/// Inspects a structured JSON slice (from JSON or TOML) for portability hints and `stdio` binary commands.
pub fn analyze_structured_portability(
    value: &JsonValue,
    ctx: &PathContext,
) -> (Vec<EnvSyncPortabilityHint>, Vec<String>) {
    let mut hints = Vec::new();
    let mut binaries = BTreeSet::new();
    let mut seen_hints = BTreeSet::new();
    walk_structured(value, "", ctx, &mut hints, &mut binaries, &mut seen_hints);
    (hints, binaries.into_iter().collect())
}

fn walk_structured(
    value: &JsonValue,
    key: &str,
    ctx: &PathContext,
    hints: &mut Vec<EnvSyncPortabilityHint>,
    binaries: &mut BTreeSet<String>,
    seen: &mut BTreeSet<String>,
) {
    match value {
        JsonValue::String(s) => {
            let ws = ctx.normalized_workspace();
            let home = ctx.normalized_home();
            if let Some(ws_norm) = ws.as_deref()
                && s.contains(ws_norm)
                && seen.insert(format!("ws:{s}"))
            {
                hints.push(EnvSyncPortabilityHint {
                    kind: EnvSyncPortabilityKind::WorkspacePath,
                    original: s.clone(),
                    suggested: Some(replace_path_prefix(s, ws_norm, WORKSPACE_TOKEN)),
                    reversible: true,
                    remote_available: None,
                    remote_resolved_path: None,
                    message: format!("Rewrites local workspace path in `{key}` to the remote workspace root."),
                });
            } else if !home.is_empty() && home != "/" && s.contains(&home) && seen.insert(format!("home:{s}")) {
                hints.push(EnvSyncPortabilityHint {
                    kind: EnvSyncPortabilityKind::HomePath,
                    original: s.clone(),
                    suggested: Some(replace_path_prefix(s, &home, HOME_TOKEN)),
                    reversible: true,
                    remote_available: None,
                    remote_resolved_path: None,
                    message: format!("Rewrites local home path in `{key}` to the remote home directory."),
                });
            }

            if key.ends_with(".command") || key == "command" {
                let trimmed = s.trim();
                if !trimmed.is_empty() {
                    binaries.insert(trimmed.to_owned());
                    if let Some(bare) = os_specific_binary_suggestion(trimmed) {
                        binaries.insert(bare.clone());
                        if seen.insert(format!("bin:{trimmed}")) {
                            hints.push(EnvSyncPortabilityHint {
                                kind: EnvSyncPortabilityKind::StdioBinary,
                                original: trimmed.to_owned(),
                                suggested: Some(bare.clone()),
                                reversible: true,
                                remote_available: None,
                                remote_resolved_path: None,
                                message: format!(
                                    "OS-specific stdio binary `{trimmed}` may not exist on the remote host; rewrite to `{bare}` (PATH lookup)."
                                ),
                            });
                        }
                    }
                }
            }
        }
        JsonValue::Array(arr) => {
            for (i, item) in arr.iter().enumerate() {
                walk_structured(item, &format!("{key}[{i}]"), ctx, hints, binaries, seen);
            }
        }
        JsonValue::Object(map) => {
            for (k, v) in map {
                let child = if key.is_empty() { k.clone() } else { format!("{key}.{k}") };
                walk_structured(v, &child, ctx, hints, binaries, seen);
            }
        }
        _ => {}
    }
}

/// Detects OS-specific absolute executable paths (Homebrew, macOS, Windows) and suggests bare `PATH` name.
pub fn os_specific_binary_suggestion(command: &str) -> Option<String> {
    let trimmed = command.trim();
    let is_os_specific = trimmed.starts_with("/opt/homebrew/")
        || trimmed.starts_with("/usr/local/bin/")
        || trimmed.starts_with("/Users/")
        || trimmed.starts_with("/Applications/")
        || trimmed.starts_with("C:\\")
        || trimmed.starts_with("C:/")
        || trimmed.contains("\\AppData\\");
    if !is_os_specific {
        return None;
    }
    let file_name = trimmed.rsplit(['/', '\\']).next()?.trim();
    if file_name.is_empty() {
        return None;
    }
    let bare = file_name.strip_suffix(".exe").or_else(|| file_name.strip_suffix(".cmd")).unwrap_or(file_name);
    if bare.is_empty() { None } else { Some(bare.to_owned()) }
}

/// Scans Markdown / free-text instructions for hardcoded local paths and returns warning hints
/// WITHOUT modifying the text (per review: never auto-rewrite free text).
pub fn scan_markdown_path_warnings(text: &str, ctx: &PathContext) -> Vec<EnvSyncPortabilityHint> {
    static OS_PATH_RE: OnceLock<Regex> = OnceLock::new();
    let re = OS_PATH_RE.get_or_init(|| {
        Regex::new(
            r#"(?:/Users/[A-Za-z0-9._-]+(?:/[^\s`"'<>)]*)?|/opt/homebrew/[^\s`"'<>)]+|[A-Za-z]:\\Users\\[^\s`"'<>)]+)"#,
        )
        .expect("valid markdown path regex")
    });

    let mut hints = Vec::new();
    let mut seen = BTreeSet::new();
    let home = ctx.normalized_home();

    if !home.is_empty() && home != "/" && text.contains(&home) && seen.insert(home.clone()) {
        hints.push(EnvSyncPortabilityHint {
            kind: EnvSyncPortabilityKind::MarkdownHardcodedPath,
            original: home.clone(),
            suggested: None,
            reversible: false,
            remote_available: None,
            remote_resolved_path: None,
            message: format!(
                "Contains local home path `{home}`. Markdown instructions are flagged rather than auto-rewritten."
            ),
        });
    }

    for m in re.find_iter(text) {
        let found = m.as_str().trim_end_matches([',', '.', ';', ':']);
        if seen.insert(found.to_owned()) {
            hints.push(EnvSyncPortabilityHint {
                kind: EnvSyncPortabilityKind::MarkdownHardcodedPath,
                original: found.to_owned(),
                suggested: None,
                reversible: false,
                remote_available: None,
                remote_resolved_path: None,
                message: format!(
                    "Contains OS-specific path `{found}`. Review manually if this instruction targets Linux/remote hosts."
                ),
            });
        }
        if hints.len() >= 10 {
            break;
        }
    }
    hints
}

/// Enriches portability hints with remote `which` results.
pub fn attach_which_results(hints: &mut [EnvSyncPortabilityHint], which_results: &BTreeMap<String, Option<String>>) {
    for hint in hints {
        if hint.kind != EnvSyncPortabilityKind::StdioBinary {
            continue;
        }
        if let Some(orig_res) = which_results.get(&hint.original)
            && orig_res.is_some()
        {
            hint.remote_available = Some(true);
            hint.remote_resolved_path = orig_res.clone();
            continue;
        }
        if let Some(suggested) = hint.suggested.as_deref()
            && let Some(sug_res) = which_results.get(suggested)
        {
            hint.remote_available = Some(sug_res.is_some());
            hint.remote_resolved_path = sug_res.clone();
        }
    }
}

/// Probes `PATH` on the current host for a list of command names or paths (used on remote `openidea-server`).
pub fn probe_binaries(candidates: &[String]) -> BTreeMap<String, Option<String>> {
    let mut out = BTreeMap::new();
    let path_var = std::env::var_os("PATH");
    let dirs: Vec<std::path::PathBuf> =
        path_var.as_deref().map(|p| std::env::split_paths(p).collect()).unwrap_or_default();

    for candidate in candidates {
        let trimmed = candidate.trim();
        if trimmed.is_empty() {
            continue;
        }
        let resolved = if trimmed.contains('/') || trimmed.contains('\\') {
            let p = std::path::Path::new(trimmed);
            is_executable_file(p).then(|| p.to_string_lossy().into_owned())
        } else {
            dirs.iter()
                .map(|dir| dir.join(trimmed))
                .find(|p| is_executable_file(p))
                .map(|p| p.to_string_lossy().into_owned())
        };
        out.insert(trimmed.to_owned(), resolved);
    }
    out
}

fn is_executable_file(path: &std::path::Path) -> bool {
    let Ok(meta) = std::fs::metadata(path) else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}
