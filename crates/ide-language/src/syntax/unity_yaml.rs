//! Unity YAML (`unity-yaml`): built-in highlighting and Structure outline.
//!
//! Unity serializes scenes and assets as YAML documents introduced by
//! `--- !u!<classID> &<fileID>` markers. Those `!u!` tags make the generic YAML
//! server reject the files, so the language is highlighting-only: the editor's
//! YAML mode colours ordinary YAML while this parser adds Unity's headers,
//! document markers, IDs and GUIDs, and the Structure view lists each document
//! with its class ID and named objects.

use super::highlight::SyntaxHighlightKind;
use super::lines::LineIndex;
use ide_core::{OutlineItem, SymbolKind};

struct Line<'a> {
    start: usize,
    text: &'a str,
}

fn lines(text: &str) -> Vec<Line<'_>> {
    let mut at = 0;
    text.split_inclusive('\n')
        .map(|raw| {
            let start = at;
            at += raw.len();
            let text = raw.strip_suffix('\n').unwrap_or(raw);
            let text = text.strip_suffix('\r').unwrap_or(text);
            Line { start, text }
        })
        .collect()
}

struct DocMarker {
    marker_start: usize,
    marker_end: usize,
    class_id_start: usize,
    class_id_end: usize,
    /// `&` position, then digits start and end.
    file_id: Option<(usize, usize, usize)>,
    stripped: Option<(usize, usize)>,
}

/// Parses a Unity document marker `--- !u!<classID> &<fileID>[ stripped]`.
fn document_marker(line: &str) -> Option<DocMarker> {
    let lead = line.len() - line.trim_start().len();
    let after_dashes = line[lead..].strip_prefix("---")?;
    let ws = after_dashes.len() - after_dashes.trim_start().len();
    let after_tag = after_dashes[ws..].strip_prefix("!u!")?;
    let class_len = after_tag.bytes().take_while(u8::is_ascii_digit).count();
    if class_len == 0 {
        return None;
    }
    let marker_start = lead;
    let marker_end = lead + 3 + ws + 3;
    let class_id_start = marker_end;
    let class_id_end = class_id_start + class_len;
    let bytes = line.as_bytes();
    let mut cursor = class_id_end;
    while cursor < bytes.len() && bytes[cursor].is_ascii_whitespace() {
        cursor += 1;
    }
    let mut file_id = None;
    if cursor < bytes.len() && bytes[cursor] == b'&' {
        let amp = cursor;
        cursor += 1;
        let digits = cursor;
        while cursor < bytes.len() && bytes[cursor].is_ascii_digit() {
            cursor += 1;
        }
        if cursor > digits {
            file_id = Some((amp, digits, cursor));
        }
    }
    while cursor < bytes.len() && bytes[cursor].is_ascii_whitespace() {
        cursor += 1;
    }
    let stripped = if line[cursor..].starts_with("stripped")
        && bytes.get(cursor + "stripped".len()).is_none_or(|b| !(b.is_ascii_alphanumeric() || *b == b'_'))
    {
        Some((cursor, cursor + "stripped".len()))
    } else {
        None
    };
    Some(DocMarker { marker_start, marker_end, class_id_start, class_id_end, file_id, stripped })
}

struct Token {
    start: usize,
    end: usize,
    kind: SyntaxHighlightKind,
}

fn push_token(out: &mut Vec<Token>, line: &Line, start: usize, end: usize, kind: SyntaxHighlightKind) {
    if start < end {
        out.push(Token { start: line.start + start, end: line.start + end, kind });
    }
}

fn word_boundary(bytes: &[u8], at: usize) -> bool {
    bytes.get(at).is_none_or(|b| !(b.is_ascii_alphanumeric() || *b == b'_'))
}

fn push_header(line: &Line, out: &mut Vec<Token>) {
    let trimmed = line.text.trim_start();
    let lead = line.text.len() - trimmed.len();
    if let Some(rest) = trimmed.strip_prefix("%YAML")
        && (rest.is_empty() || rest.starts_with(char::is_whitespace))
    {
        push_token(out, line, lead, lead + "%YAML".len(), SyntaxHighlightKind::Keyword);
        let after = rest.trim_start();
        let version = after.split_whitespace().next().unwrap_or_default();
        if !version.is_empty()
            && version.bytes().all(|b| b.is_ascii_digit() || b == b'.')
            && version.bytes().any(|b| b.is_ascii_digit())
        {
            let start = line.text.len() - after.len();
            push_token(out, line, start, start + version.len(), SyntaxHighlightKind::Number);
        }
        return;
    }
    if let Some(rest) = trimmed.strip_prefix("%TAG")
        && (rest.is_empty() || rest.starts_with(char::is_whitespace))
    {
        push_token(out, line, lead, lead + "%TAG".len(), SyntaxHighlightKind::Keyword);
        let after = rest.trim_start();
        if let Some(handle) = after.split_whitespace().next()
            && !handle.is_empty()
        {
            let start = line.text.len() - after.len();
            push_token(out, line, start, start + handle.len(), SyntaxHighlightKind::Tag);
            let rest = after[handle.len()..].trim_start();
            if let Some(uri) = rest.split_whitespace().next()
                && !uri.is_empty()
            {
                let start = line.text.len() - rest.len();
                push_token(out, line, start, start + uri.len(), SyntaxHighlightKind::StringSpecial);
            }
        }
    }
}

fn skip_quoted(s: &str, start: usize) -> usize {
    let bytes = s.as_bytes();
    let quote = bytes[start];
    let mut i = start + 1;
    while i < bytes.len() {
        if quote == b'"' && bytes[i] == b'\\' {
            if let Some(ch) = s.get(i + 1..).and_then(|r| r.chars().next()) {
                i += 1 + ch.len_utf8();
            } else {
                return s.len();
            }
            continue;
        }
        if bytes[i] == quote {
            if quote == b'\'' && bytes.get(i + 1) == Some(&b'\'') {
                i += 2;
                continue;
            }
            return i + 1;
        }
        let ch = s[i..].chars().next().unwrap_or('\0');
        i += ch.len_utf8();
    }
    s.len()
}

fn number_span(line: &str, start: usize) -> Option<(usize, usize)> {
    let bytes = line.as_bytes();
    if start >= bytes.len() {
        return None;
    }
    let mut i = start;
    if bytes[i] == b'-' {
        if bytes.get(i + 1).is_some_and(u8::is_ascii_digit) {
            i += 1;
        } else {
            return None;
        }
    }
    let digits = i;
    while i < bytes.len() && bytes[i].is_ascii_digit() {
        i += 1;
    }
    if i == digits || !word_boundary(bytes, i) {
        return None;
    }
    Some((start, i))
}

fn guid_span(line: &str, start: usize) -> Option<(usize, usize)> {
    let bytes = line.as_bytes();
    let end = start.checked_add(32)?;
    if end > bytes.len() || !bytes[start..end].iter().all(|b| b.is_ascii_hexdigit()) || !word_boundary(bytes, end) {
        return None;
    }
    Some((start, end))
}

fn field_value(line: &str, start: usize, key: &str) -> Option<(usize, usize, SyntaxHighlightKind)> {
    match key {
        "fileID" => number_span(line, start).map(|(s, e)| (s, e, SyntaxHighlightKind::Number)),
        "guid" | "GUID" => guid_span(line, start).map(|(s, e)| (s, e, SyntaxHighlightKind::Constant)),
        _ => None,
    }
}

fn collect_fields(line: &Line, out: &mut Vec<Token>) {
    let bytes = line.text.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        let b = bytes[i];
        if b == b'#' {
            break;
        }
        if b == b'"' || b == b'\'' {
            i = skip_quoted(line.text, i);
            continue;
        }
        if b.is_ascii_alphabetic() || b == b'_' {
            let start = i;
            i += 1;
            while i < bytes.len() && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_') {
                i += 1;
            }
            let word = &line.text[start..i];
            let mut colon = i;
            while colon < bytes.len() && matches!(bytes[colon], b' ' | b'\t') {
                colon += 1;
            }
            if colon < bytes.len() && bytes[colon] == b':' && matches!(word, "fileID" | "guid" | "GUID") {
                push_token(out, line, start, i, SyntaxHighlightKind::Property);
                let mut value = colon + 1;
                while value < bytes.len() && matches!(bytes[value], b' ' | b'\t') {
                    value += 1;
                }
                if let Some((vs, ve, kind)) = field_value(line.text, value, word) {
                    push_token(out, line, vs, ve, kind);
                    i = ve;
                } else {
                    i = colon + 1;
                }
            }
            continue;
        }
        let ch = line.text[i..].chars().next().unwrap_or('\0');
        i += ch.len_utf8();
    }
}

fn collect_highlights(line: &Line, out: &mut Vec<Token>) {
    let trimmed = line.text.trim_start();
    if trimmed.starts_with('%') {
        push_header(line, out);
        return;
    }
    if let Some(marker) = document_marker(line.text) {
        push_token(out, line, marker.marker_start, marker.marker_end, SyntaxHighlightKind::Keyword);
        push_token(out, line, marker.class_id_start, marker.class_id_end, SyntaxHighlightKind::Number);
        if let Some((amp, start, end)) = marker.file_id {
            push_token(out, line, amp, amp + 1, SyntaxHighlightKind::Punctuation);
            push_token(out, line, start, end, SyntaxHighlightKind::Number);
        }
        if let Some((start, end)) = marker.stripped {
            push_token(out, line, start, end, SyntaxHighlightKind::Keyword);
        }
        return;
    }
    collect_fields(line, out);
}

/// `[from, to, kind]` UTF-16 triples for `text`; see [`super::SyntaxHighlights::data`].
pub(crate) fn highlights(text: &str) -> Vec<u32> {
    let mut tokens = Vec::new();
    for line in lines(text) {
        collect_highlights(&line, &mut tokens);
    }
    tokens.sort_by_key(|t| (t.start, t.end));
    let lines = LineIndex::new(text);
    let mut data = Vec::with_capacity(tokens.len() * 3);
    let mut covered = 0;
    for token in tokens {
        if token.start < covered || token.end <= token.start {
            continue;
        }
        covered = token.end;
        let kind =
            SyntaxHighlightKind::ALL.iter().position(|k| *k == token.kind).expect("highlight kind is in ALL") as u32;
        data.extend([lines.utf16_at(token.start) as u32, lines.utf16_at(token.end) as u32, kind]);
    }
    data
}

fn document_type(lines: &[Line<'_>], from: usize, to: usize) -> Option<(String, (usize, usize))> {
    for line in lines.get(from..=to)? {
        if line.text.trim().is_empty() || line.text.starts_with([' ', '\t']) {
            continue;
        }
        let content = line.text.trim_end();
        if content.starts_with(['#', '%', '-']) {
            continue;
        }
        let Some(colon) = content.find(':') else { continue };
        let raw_key = &content[..colon];
        let key = raw_key.trim();
        if key.is_empty() {
            continue;
        }
        let start = line.start + raw_key.find(key).unwrap_or(0);
        return Some((key.to_owned(), (start, start + key.len())));
    }
    None
}

fn named_objects(lines: &[Line<'_>], from: usize, to: usize, index: &LineIndex) -> Vec<OutlineItem> {
    let mut out = Vec::new();
    let Some(slice) = lines.get(from..=to) else { return out };
    for line in slice {
        let content = line.text.trim_end();
        let trimmed = content.trim_start();
        let indent = content.len() - trimmed.len();
        let Some(rest) = trimmed.strip_prefix("m_Name") else { continue };
        if rest.starts_with(|c: char| c.is_ascii_alphanumeric() || c == '_') {
            continue;
        }
        let after = rest.trim_start();
        let Some(value_rest) = after.strip_prefix(':') else { continue };
        let leading = value_rest.len() - value_rest.trim_start().len();
        let value = value_rest.trim();
        if value.is_empty() || value.starts_with('#') {
            continue;
        }
        let value_start = content.len() - value_rest.len() + leading;
        let value_end = value_start + value.len();
        let (name, sel_start, sel_end) = if value.len() >= 2
            && ((value.starts_with('"') && value.ends_with('"')) || (value.starts_with('\'') && value.ends_with('\'')))
        {
            (&value[1..value.len() - 1], value_start + 1, value_end - 1)
        } else {
            (value, value_start, value_end)
        };
        if name.is_empty() {
            continue;
        }
        out.push(OutlineItem {
            name: name.to_owned(),
            detail: None,
            kind: SymbolKind::Variable,
            range: index.range(line.start + indent, line.start + content.len()),
            selection_range: index.range(line.start + sel_start, line.start + sel_end),
            children: Vec::new(),
            visibility: None,
            implements: None,
            self_type: None,
            flavor: None,
        });
    }
    out
}

/// Structure outline: one item per `--- !u!` document (named by its root type,
/// with class/file IDs in the detail) and a child per named object (`m_Name`).
pub(crate) fn outline(text: &str) -> Vec<OutlineItem> {
    let lines = lines(text);
    let index = LineIndex::new(text);
    let starts: Vec<usize> =
        lines.iter().enumerate().filter_map(|(i, line)| document_marker(line.text).map(|_| i)).collect();
    let mut items = Vec::new();
    for (n, &start_idx) in starts.iter().enumerate() {
        let next = starts.get(n + 1).copied().unwrap_or(lines.len());
        let mut end_idx = next.saturating_sub(1);
        while end_idx > start_idx && lines[end_idx].text.trim().is_empty() {
            end_idx -= 1;
        }
        let marker_line = &lines[start_idx];
        let marker = document_marker(marker_line.text).expect("document start");
        let class_id = &marker_line.text[marker.class_id_start..marker.class_id_end];
        let detail = match marker.file_id {
            Some((_, start, end)) => format!("!u!{class_id} &{}", &marker_line.text[start..end]),
            None => format!("!u!{class_id}"),
        };
        let fallback_sel = (marker_line.start + marker.class_id_start, marker_line.start + marker.class_id_end);
        let (name, selection) =
            document_type(&lines, start_idx + 1, end_idx).unwrap_or_else(|| (format!("!u!{class_id}"), fallback_sel));
        let start = marker_line.start + marker.marker_start;
        let end = lines[end_idx].start + lines[end_idx].text.trim_end().len();
        items.push(OutlineItem {
            name,
            detail: Some(detail),
            kind: SymbolKind::Class,
            range: index.range(start, end.max(start)),
            selection_range: index.range(selection.0, selection.1),
            children: named_objects(&lines, start_idx + 1, end_idx, &index),
            visibility: None,
            implements: None,
            self_type: None,
            flavor: None,
        });
    }
    items
}
