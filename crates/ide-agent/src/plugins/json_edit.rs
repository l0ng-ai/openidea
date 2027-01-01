//! Format-preserving JSONC text editor and atomic writer for native harness plugin configs.

use std::path::Path;

use ide_core::{IdeError, IdeResult};
use serde_json::Value;

use super::parse_jsonc;

pub(super) fn set_json_object_value_member(
    text: &mut String,
    parent_key: &str,
    key: &str,
    value: &str,
) -> Result<(), String> {
    let root = json_object_info(text, 0)?;
    if let Some(parent) = root.member(parent_key) {
        let parent_open = skip_json_trivia(text, parent.start);
        if text.as_bytes().get(parent_open) != Some(&b'{') {
            return Err(format!("{parent_key} is not an object"));
        }
        let object = json_object_info(text, parent_open)?;
        if let Some(member) = object.member(key) {
            text.replace_range(member.start..member.end, value);
        } else {
            insert_json_object_member(text, &object, key, value);
        }
        return Ok(());
    }

    let nested = format!("{{\n  {}: {}\n}}", json_string(key), indent_continuation_lines(value, "  ", "\n"));
    insert_json_object_member(text, &root, parent_key, &nested);
    Ok(())
}

pub(super) fn set_json_top_level_value(path: &Path, key: &str, value: &Value) -> IdeResult<()> {
    let mut text = match std::fs::read_to_string(path) {
        Ok(text) => text,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => "{}\n".to_owned(),
        Err(e) => return Err(e.into()),
    };
    let serialized = serde_json::to_string_pretty(value).map_err(|e| IdeError::invalid(e.to_string()))?;
    let root = json_object_info(&text, 0).map_err(|e| IdeError::invalid(format!("Invalid {}: {e}", path.display())))?;
    if let Some(member) = root.member(key) {
        text.replace_range(member.start..member.end, &serialized);
    } else {
        insert_json_object_member(&mut text, &root, key, &serialized);
    }
    parse_jsonc(&text).map_err(|e| IdeError::invalid(format!("Invalid {} after update: {e}", path.display())))?;
    write_native_text(path, &text)
}

#[derive(Clone, Debug)]
pub(super) struct JsonMember {
    pub(super) name: String,
    pub(super) start: usize,
    pub(super) end: usize,
}

#[derive(Clone, Debug)]
pub(super) struct JsonObject {
    pub(super) close: usize,
    pub(super) members: Vec<JsonMember>,
}

impl JsonObject {
    pub(super) fn member(&self, name: &str) -> Option<&JsonMember> {
        self.members.iter().find(|member| member.name == name)
    }
}

pub(super) fn json_object_info(text: &str, from: usize) -> Result<JsonObject, String> {
    let open = skip_json_trivia(text, from);
    if text.as_bytes().get(open) != Some(&b'{') {
        return Err("expected a JSON object".to_owned());
    }
    let bytes = text.as_bytes();
    let mut i = skip_json_trivia(text, open + 1);
    let mut members = Vec::new();
    loop {
        if bytes.get(i) == Some(&b'}') {
            return Ok(JsonObject { close: i, members });
        }
        if bytes.get(i) == Some(&b',') {
            i = skip_json_trivia(text, i + 1);
            continue;
        }
        if bytes.get(i) != Some(&b'"') {
            return Err(format!("expected an object member at byte {i}"));
        }
        let key_end = scan_json_string(text, i)?;
        let name: String = serde_json::from_str(&text[i..key_end]).map_err(|e| e.to_string())?;
        i = skip_json_trivia(text, key_end);
        if bytes.get(i) != Some(&b':') {
            return Err(format!("expected `:` after object member {name:?}"));
        }
        let start = skip_json_trivia(text, i + 1);
        let end = scan_json_value(text, start)?;
        members.push(JsonMember { name, start, end });
        i = skip_json_trivia(text, end);
        if bytes.get(i) == Some(&b',') {
            i = skip_json_trivia(text, i + 1);
        } else if bytes.get(i) != Some(&b'}') {
            return Err(format!("expected `,` or `}}` after object member at byte {i}"));
        }
    }
}

pub(super) fn insert_json_object_member(text: &mut String, object: &JsonObject, key: &str, value: &str) {
    let close = object.close;
    let newline = if text.contains("\r\n") { "\r\n" } else { "\n" };
    let line_start = text[..close].rfind('\n').map_or(0, |index| index + 1);
    let line_indent: String = text[line_start..].chars().take_while(|c| *c == ' ' || *c == '\t').collect();
    let child_indent = format!("{line_indent}  ");
    let value = indent_continuation_lines(value, &child_indent, newline);
    let member = format!("{}: {value}", json_string(key));
    let Some(last) = object.members.last() else {
        // An empty object (a new file's `{}` included) opens onto its own lines.
        let before_close = text[..close].trim_end_matches([' ', '\t']).len();
        text.replace_range(before_close..close, "");
        let close = before_close;
        let opening = if text[..close].ends_with(['\n', '\r']) { "" } else { newline };
        text.insert_str(close, &format!("{opening}{child_indent}{member}{newline}{line_indent}"));
        return;
    };
    let multiline = text[object.members[0].start..close].contains('\n');
    let separator = if multiline { format!("{newline}{child_indent}") } else { " ".to_owned() };
    insert_json_item_after(text, last.end, &separator, &member);
}

/// Inserts `item` after the last item of an object or array, which ends at `last_end`. Comments
/// on the last item's line stay with it, and any later ones stay before the closing bracket.
pub(super) fn insert_json_item_after(text: &mut String, last_end: usize, separator: &str, item: &str) {
    let after = skip_json_trivia(text, last_end);
    if text.as_bytes().get(after) == Some(&b',') {
        text.insert_str(line_comments_end(text, after + 1), &format!("{separator}{item}"));
    } else if separator.contains('\n') {
        text.insert(last_end, ',');
        text.insert_str(line_comments_end(text, last_end + 1), &format!("{separator}{item}"));
    } else {
        text.insert_str(line_comments_end(text, last_end), &format!(",{separator}{item}"));
    }
}

/// End of the comments that follow byte `at` on its line, or `at` when there are none.
fn line_comments_end(text: &str, at: usize) -> usize {
    let mut end = at;
    loop {
        let next = end + text[end..].len() - text[end..].trim_start_matches([' ', '\t']).len();
        let rest = &text[next..];
        if rest.starts_with("//") {
            return next + rest.lines().next().unwrap_or_default().len();
        }
        let Some(length) = rest.strip_prefix("/*").and_then(|body| body.find("*/")) else { return end };
        end = next + length + 4;
    }
}

/// Leading whitespace of the line containing byte `at`.
pub(super) fn line_indent_at(text: &str, at: usize) -> String {
    let line_start = text[..at].rfind('\n').map_or(0, |i| i + 1);
    text[line_start..].chars().take_while(|c| *c == ' ' || *c == '\t').collect()
}

/// Indents every line of a multi-line JSON value after the first by `indent`.
pub(super) fn indent_continuation_lines(value: &str, indent: &str, newline: &str) -> String {
    let mut lines = value.lines();
    let mut out = lines.next().unwrap_or_default().to_owned();
    for line in lines {
        out.push_str(newline);
        out.push_str(indent);
        out.push_str(line);
    }
    out
}

pub(super) fn json_string(value: &str) -> String {
    serde_json::to_string(value).unwrap_or_else(|_| format!("\"{value}\""))
}

pub(super) fn skip_json_trivia(text: &str, mut i: usize) -> usize {
    let bytes = text.as_bytes();
    if i == 0 && bytes.starts_with(&[0xef, 0xbb, 0xbf]) {
        i += 3;
    }
    loop {
        while bytes.get(i).is_some_and(u8::is_ascii_whitespace) {
            i += 1;
        }
        if bytes.get(i) == Some(&b'/') && bytes.get(i + 1) == Some(&b'/') {
            i += 2;
            while bytes.get(i).is_some_and(|ch| *ch != b'\n') {
                i += 1;
            }
        } else if bytes.get(i) == Some(&b'/') && bytes.get(i + 1) == Some(&b'*') {
            i += 2;
            while i < bytes.len() && !(bytes.get(i) == Some(&b'*') && bytes.get(i + 1) == Some(&b'/')) {
                i += 1;
            }
            i = (i + 2).min(bytes.len());
        } else {
            return i;
        }
    }
}

pub(super) fn scan_json_string(text: &str, start: usize) -> Result<usize, String> {
    let bytes = text.as_bytes();
    let mut i = start + 1;
    while i < bytes.len() {
        match bytes[i] {
            b'\\' => i = (i + 2).min(bytes.len()),
            b'"' => return Ok(i + 1),
            _ => i += 1,
        }
    }
    Err("unterminated JSON string".to_owned())
}

pub(super) fn scan_json_value(text: &str, start: usize) -> Result<usize, String> {
    let bytes = text.as_bytes();
    match bytes.get(start) {
        Some(b'"') => scan_json_string(text, start),
        Some(b'{') | Some(b'[') => {
            let mut stack = vec![bytes[start]];
            let mut i = start + 1;
            while i < bytes.len() {
                match bytes[i] {
                    b'"' => i = scan_json_string(text, i)?,
                    b'/' if bytes.get(i + 1) == Some(&b'/') => {
                        i = skip_json_trivia(text, i);
                    }
                    b'/' if bytes.get(i + 1) == Some(&b'*') => {
                        i = skip_json_trivia(text, i);
                    }
                    b'{' | b'[' => {
                        stack.push(bytes[i]);
                        i += 1;
                    }
                    b'}' | b']' => {
                        let expected = if bytes[i] == b'}' { b'{' } else { b'[' };
                        if stack.pop() != Some(expected) {
                            return Err("mismatched JSON container".to_owned());
                        }
                        i += 1;
                        if stack.is_empty() {
                            return Ok(i);
                        }
                    }
                    _ => i += 1,
                }
            }
            Err("unterminated JSON container".to_owned())
        }
        Some(_) => {
            let mut i = start;
            while bytes.get(i).is_some_and(|ch| !matches!(ch, b' ' | b'\t' | b'\r' | b'\n' | b',' | b'}' | b']' | b'/'))
            {
                i += 1;
            }
            if i == start { Err(format!("invalid JSON value at byte {start}")) } else { Ok(i) }
        }
        None => Err("missing JSON value".to_owned()),
    }
}

pub(super) fn write_native_text(path: &Path, text: &str) -> IdeResult<()> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    static NEXT_TMP: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let nonce =
        std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or_default();
    let seq = NEXT_TMP.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let file_name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let tmp = path.with_file_name(format!(".{file_name}.tmp-{}-{nonce}-{seq}", std::process::id()));
    if let Err(error) = std::fs::write(&tmp, text) {
        let _ = std::fs::remove_file(&tmp);
        return Err(error.into());
    }
    std::fs::rename(&tmp, path).inspect_err(|_| {
        let _ = std::fs::remove_file(&tmp);
    })?;
    Ok(())
}

/// Spans of the `installedPlugins` array's elements, or `None` when the file has no such array.
pub(super) fn installed_plugin_items(text: &str) -> Result<Option<Vec<(usize, usize)>>, String> {
    let root = json_object_info(text, 0)?;
    let Some(member) = root.member("installedPlugins") else { return Ok(None) };
    json_array_items(text, member.start).map(|(_, items)| Some(items))
}

/// The closing bracket and element spans of the JSON array starting at `from`.
pub(super) fn json_array_items(text: &str, from: usize) -> Result<(usize, Vec<(usize, usize)>), String> {
    let open = skip_json_trivia(text, from);
    if text.as_bytes().get(open) != Some(&b'[') {
        return Err("expected a JSON array".to_owned());
    }
    let bytes = text.as_bytes();
    let mut i = skip_json_trivia(text, open + 1);
    let mut items = Vec::new();
    loop {
        match bytes.get(i) {
            Some(b']') => return Ok((i, items)),
            Some(b',') => i = skip_json_trivia(text, i + 1),
            Some(_) => {
                let end = scan_json_value(text, i)?;
                items.push((i, end));
                i = skip_json_trivia(text, end);
                if !matches!(bytes.get(i), Some(b',') | Some(b']')) {
                    return Err(format!("expected `,` or `]` after array element at byte {i}"));
                }
            }
            None => return Err("unterminated JSON array".to_owned()),
        }
    }
}
