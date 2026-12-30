//! Sanitized diagnostic snapshots for the opt-in "Report to Author" plugin feedback flow.

use super::{PluginFailure, PluginFailureKind};
use std::path::{Path, PathBuf};

/// Maximum UTF-8 bytes kept in [`PluginFailure::summary`].
const MAX_SUMMARY_BYTES: usize = 200;
/// Maximum UTF-8 bytes kept in [`PluginFailure::detail`].
pub(super) const MAX_DETAIL_BYTES: usize = 2048;

/// Builds a sanitized, bounded [`PluginFailure`] ready to expose over IPC / remote RPC.
pub(super) fn build_failure(
    kind: PluginFailureKind,
    version: &str,
    raw: &str,
    reportable: bool,
    plugins_dir: &Path,
    workspace_roots: &[PathBuf],
) -> PluginFailure {
    let sanitized = sanitize_text(raw, plugins_dir, workspace_roots);
    let first_line = sanitized.lines().map(str::trim).find(|l| !l.is_empty()).unwrap_or("");
    let summary = truncate_end(first_line, MAX_SUMMARY_BYTES);
    let detail = truncate_keeping_head_and_tail(&sanitized, MAX_DETAIL_BYTES);
    PluginFailure { kind, version: version.to_owned(), summary, detail, reportable }
}

/// Strips ANSI escapes / control chars and redacts local paths and common credentials.
pub(super) fn sanitize_text(raw: &str, plugins_dir: &Path, workspace_roots: &[PathBuf]) -> String {
    let mut text = strip_ansi_and_controls(raw);

    let mut path_replacements: Vec<(String, &'static str)> = Vec::new();
    push_path_variants(&mut path_replacements, plugins_dir, "<PLUGINS_DIR>");
    for root in workspace_roots {
        push_path_variants(&mut path_replacements, root, "<PROJECT>");
    }
    if let Some(home) = env_home_dir() {
        push_path_variants(&mut path_replacements, &home, "~");
    }
    // Replace longest paths first so nested plugin/project paths win over home dir.
    path_replacements.sort_by_key(|a| std::cmp::Reverse(a.0.len()));
    path_replacements.dedup_by(|a, b| a.0 == b.0);
    for (needle, replacement) in path_replacements {
        if !needle.is_empty() {
            text = text.replace(&needle, replacement);
        }
    }

    text = redact_fallback_home_paths(&text);
    text = redact_secrets(&text);
    text.trim().to_owned()
}

fn env_home_dir() -> Option<PathBuf> {
    std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")).filter(|v| !v.is_empty()).map(PathBuf::from)
}

fn push_path_variants(out: &mut Vec<(String, &'static str)>, path: &Path, replacement: &'static str) {
    let raw = path.to_string_lossy();
    let trimmed = raw.trim_end_matches(['/', '\\']);
    if trimmed.len() <= 1 {
        return;
    }
    out.push((trimmed.to_owned(), replacement));
    if trimmed.contains('\\') {
        out.push((trimmed.replace('\\', "/"), replacement));
    }
    if let Ok(canonical) = ide_core::canonicalize(path) {
        let canon = canonical.to_string_lossy();
        let canon = canon.trim_end_matches(['/', '\\']);
        if canon.len() > 1 && canon != trimmed {
            out.push((canon.to_owned(), replacement));
            if canon.contains('\\') {
                out.push((canon.replace('\\', "/"), replacement));
            }
        }
    }
}

fn strip_ansi_and_controls(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut chars = input.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\x1b' {
            match chars.peek().copied() {
                Some('[') => {
                    chars.next();
                    for ch in chars.by_ref() {
                        if ('@'..='~').contains(&ch) {
                            break;
                        }
                    }
                }
                Some(']') => {
                    chars.next();
                    while let Some(ch) = chars.next() {
                        if ch == '\x07' || (ch == '\x1b' && chars.peek() == Some(&'\\')) {
                            if ch == '\x1b' {
                                chars.next();
                            }
                            break;
                        }
                    }
                }
                _ => {}
            }
            continue;
        }
        if c == '\r' {
            if chars.peek() == Some(&'\n') {
                chars.next();
            }
            out.push('\n');
            continue;
        }
        if c == '\n' || c == '\t' || !c.is_control() {
            out.push(c);
        }
    }
    out
}

/// Redacts `/Users/<name>`, `/home/<name>`, and `<drive>:\Users\<name>` when they
/// don't match the current process's `HOME` (e.g., build paths or remote logs).
fn redact_fallback_home_paths(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let bytes = input.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if let Some(skip) = match_home_prefix(input, i) {
            out.push('~');
            i += skip;
            continue;
        }
        let ch = input[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn match_home_prefix(s: &str, start: usize) -> Option<usize> {
    let rest = &s[start..];
    // Must begin at start of string or after a non-identifier boundary.
    if start > 0 {
        let prev = s[..start].chars().next_back()?;
        if prev.is_alphanumeric() || prev == '_' {
            return None;
        }
    }
    let prefix_len = if rest.starts_with("/Users/") {
        "/Users/".len()
    } else if rest.starts_with("/home/") {
        "/home/".len()
    } else if rest.len() >= 10
        && rest.as_bytes()[0].is_ascii_alphabetic()
        && rest.as_bytes()[1] == b':'
        && (rest[2..].starts_with("\\Users\\") || rest[2..].starts_with("/Users/"))
    {
        9
    } else {
        return None;
    };
    let after = &rest[prefix_len..];
    let user_len = after
        .bytes()
        .take_while(|b| !matches!(b, b'/' | b'\\' | b' ' | b'\t' | b'\n' | b'"' | b'\'' | b':' | b')' | b']' | b','))
        .count();
    if user_len == 0 {
        return None;
    }
    Some(prefix_len + user_len)
}

fn redact_secrets(input: &str) -> String {
    let mut lines: Vec<String> = Vec::new();
    for line in input.split('\n') {
        let line = redact_auth_header(line);
        let line = redact_url_credentials(&line);
        let line = redact_bearer_and_tokens(&line);
        lines.push(line);
    }
    lines.join("\n")
}

fn redact_auth_header(line: &str) -> String {
    let lower = line.to_ascii_lowercase();
    for header in ["authorization:", "proxy-authorization:", "x-api-key:"] {
        if let Some(pos) = lower.find(header) {
            let mut out = line[..pos + header.len()].to_owned();
            out.push_str(" <REDACTED>");
            return out;
        }
    }
    line.to_owned()
}

fn redact_url_credentials(line: &str) -> String {
    let mut out = String::with_capacity(line.len());
    let mut rest = line;
    while let Some(idx) = rest.find("://") {
        out.push_str(&rest[..idx + 3]);
        rest = &rest[idx + 3..];
        let end = rest.find(|c: char| c.is_whitespace() || matches!(c, '"' | '\'' | ')' | ']')).unwrap_or(rest.len());
        let authority_end = rest[..end].find('/').unwrap_or(end);
        let authority = &rest[..authority_end];
        if let Some(at) = authority.rfind('@') {
            out.push_str("<REDACTED>@");
            out.push_str(&rest[at + 1..authority_end]);
            rest = &rest[authority_end..];
        }
    }
    out.push_str(rest);
    out
}

fn redact_bearer_and_tokens(line: &str) -> String {
    let mut out = String::with_capacity(line.len());
    let bytes = line.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        let rest = &line[i..];
        let at_word_start = i == 0 || !line[..i].chars().next_back().is_some_and(|c| c.is_alphanumeric() || c == '_');
        if at_word_start {
            // `Bearer <token>` (case-insensitive)
            if rest.len() > 7 && rest.as_bytes()[..7].eq_ignore_ascii_case(b"bearer ") {
                let after = &rest[7..];
                let ws = after.bytes().take_while(|b| *b == b' ').count();
                let tok_len = after[ws..].bytes().take_while(|b| is_token_byte(*b)).count();
                if tok_len >= 8 {
                    out.push_str(&rest[..7 + ws]);
                    out.push_str("<REDACTED>");
                    i += 7 + ws + tok_len;
                    continue;
                }
            }
            // Known API / GitHub token prefixes
            if let Some(prefix) =
                ["github_pat_", "ghp_", "gho_", "ghu_", "ghs_", "ghr_", "sk-"].iter().find(|p| rest.starts_with(**p))
            {
                let tok_len = rest.bytes().take_while(|b| is_token_byte(*b)).count();
                if tok_len >= prefix.len() + 10 {
                    out.push_str("<REDACTED>");
                    i += tok_len;
                    continue;
                }
            }
        }
        let ch = rest.chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn is_token_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'+' | b'/' | b'=')
}

fn truncate_end(s: &str, max_bytes: usize) -> String {
    if s.len() <= max_bytes {
        return s.to_owned();
    }
    const ELLIPSIS: &str = "…";
    let mut end = max_bytes.saturating_sub(ELLIPSIS.len());
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}{ELLIPSIS}", &s[..end])
}

/// Keeps the first line (the trap/error heading) and the tail (most recent stderr lines)
/// when `s` exceeds `max_bytes`.
fn truncate_keeping_head_and_tail(s: &str, max_bytes: usize) -> String {
    if s.len() <= max_bytes {
        return s.to_owned();
    }
    const MARKER: &str = "\n… (truncated)\n";
    let head = s.lines().next().unwrap_or("");
    let head_budget = (max_bytes / 4).min(256);
    let head = truncate_end(head, head_budget);
    let tail_budget = max_bytes.saturating_sub(head.len() + MARKER.len());
    if tail_budget < 64 {
        return truncate_end(s, max_bytes);
    }
    let mut start = s.len().saturating_sub(tail_budget);
    while start < s.len() && !s.is_char_boundary(start) {
        start += 1;
    }
    if let Some(nl) = s[start..].find('\n')
        && nl + 1 < s.len() - start
    {
        start += nl + 1;
    }
    format!("{head}{MARKER}{}", &s[start..])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redacts_paths_tokens_urls_and_ansi_codes() {
        let plugins_dir = Path::new("/Users/alice/Library/Application Support/OpenIDEA/plugins");
        let project = Path::new("/Users/alice/code/secret-app");
        let raw = "\x1b[31mcrashed (panic / unreachable)\x1b[0m\r\n\
            loading /Users/alice/Library/Application Support/OpenIDEA/plugins/acme.foo/plugin.wasm\n\
            workspace /Users/alice/code/secret-app/src/main.rs\n\
            other /home/bob/work/file.txt and C:\\Users\\carol\\proj\n\
            Authorization: Bearer secret_token_1234567890\n\
            token ghp_1234567890abcdef1234567890\n\
            url https://alice:s3cr3t@api.example.com/v1/items\n";
        let failure =
            build_failure(PluginFailureKind::Crash, "1.2.3", raw, true, plugins_dir, &[project.to_path_buf()]);
        assert_eq!(failure.summary, "crashed (panic / unreachable)");
        assert_eq!(failure.version, "1.2.3");
        assert!(failure.reportable);
        assert!(failure.detail.contains("<PLUGINS_DIR>/acme.foo/plugin.wasm"), "{}", failure.detail);
        assert!(failure.detail.contains("<PROJECT>/src/main.rs"), "{}", failure.detail);
        assert!(failure.detail.contains("~/work/file.txt"), "{}", failure.detail);
        assert!(failure.detail.contains("~\\proj"), "{}", failure.detail);
        assert!(!failure.detail.contains("alice"), "{}", failure.detail);
        assert!(!failure.detail.contains("bob"), "{}", failure.detail);
        assert!(!failure.detail.contains("carol"), "{}", failure.detail);
        assert!(!failure.detail.contains("secret_token"), "{}", failure.detail);
        assert!(!failure.detail.contains("ghp_1234567890"), "{}", failure.detail);
        assert!(!failure.detail.contains("s3cr3t"), "{}", failure.detail);
        assert!(failure.detail.contains("<REDACTED>@api.example.com/v1/items"), "{}", failure.detail);
        assert!(!failure.detail.contains('\x1b'), "{}", failure.detail);
    }

    #[test]
    fn truncates_oversized_detail_preserving_heading_and_tail_on_utf8_boundaries() {
        let mut raw = String::from("crashed (panic / unreachable)\n");
        for i in 0..200 {
            raw.push_str(&format!("line {i}: 日志内容信息用于测试截断逻辑\n"));
        }
        raw.push_str("panicked at src/lib.rs:99:5: boom");
        let failure = build_failure(PluginFailureKind::Crash, "0.1.0", &raw, true, Path::new("/tmp/p"), &[]);
        assert!(failure.detail.len() <= MAX_DETAIL_BYTES, "len={}", failure.detail.len());
        assert!(failure.detail.starts_with("crashed (panic / unreachable)\n… (truncated)\n"), "{}", failure.detail);
        assert!(failure.detail.ends_with("panicked at src/lib.rs:99:5: boom"), "{}", failure.detail);
    }
}
