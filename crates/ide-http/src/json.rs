//! RFC 8259 JSON request-body detection and validation.
//!
//! Used before sending a request: explicit JSON `Content-Type` bodies and
//! headerless bodies that look like JSON objects or arrays are validated
//! iteratively (bounded stack-free) with 1-based line and UTF-16 column numbers.

/// A syntax error found while validating a JSON body.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct JsonError {
    /// 1-based line number within the body text.
    pub line: usize,
    /// 1-based UTF-16 column number within that line.
    pub col: usize,
    pub message: String,
}

/// Whether `media` (already stripped of parameters, trimmed, and lowercased)
/// denotes a single-document JSON payload. Excludes streaming / newline-delimited
/// JSON (`application/x-ndjson`, `application/ndjson`, `application/stream+json`,
/// `application/json-seq`) and non-JSON types (`application/graphql`, `text/plain`,
/// `application/xml`, ...).
pub(crate) fn is_json_media_type(media: &str) -> bool {
    let media = media.split(';').next().unwrap_or_default().trim();
    if media.eq_ignore_ascii_case("application/json") || media.eq_ignore_ascii_case("text/json") {
        return true;
    }
    if media.eq_ignore_ascii_case("application/stream+json") || media.eq_ignore_ascii_case("application/x-stream+json")
    {
        return false;
    }
    if let Some((ty, sub)) = media.split_once('/') {
        let sub_bytes = sub.as_bytes();
        return !ty.is_empty()
            && sub_bytes.len() > 5
            && sub_bytes[sub_bytes.len() - 5..].eq_ignore_ascii_case(b"+json");
    }
    false
}

fn is_json_ws(b: u8) -> bool {
    matches!(b, b' ' | b'\t' | b'\n' | b'\r')
}

fn skip_ws(bytes: &[u8], mut i: usize) -> usize {
    while i < bytes.len() && is_json_ws(bytes[i]) {
        i += 1;
    }
    i
}

fn only_ws_after(bytes: &[u8], i: usize) -> bool {
    skip_ws(bytes, i) == bytes.len()
}

/// Whether a body with no `Content-Type` header unambiguously looks like a JSON
/// object or array (valid or malformed), without misclassifying GraphQL queries
/// (`{ user(id: 1) { name } }`, `{ me: viewer { login } }`), TOML/INI (`[[products]]`,
/// `[section]\nk=v`), numbered logs/checklists (`[0] INFO`, `[ ] task`, `{} is empty`),
/// or bare primitives (`42`, `true`, `hello`).
pub(crate) fn looks_like_json(text: &str) -> bool {
    let bytes = text.as_bytes();
    let i = skip_ws(bytes, 0);
    looks_like_container_at(bytes, i, true, 0)
}

fn looks_like_container_at(bytes: &[u8], start: usize, top_level: bool, depth: usize) -> bool {
    if depth >= 16 {
        return false;
    }
    let Some(&first) = bytes.get(start) else { return false };
    match first {
        b'{' => {
            let i = skip_ws(bytes, start + 1);
            let Some(&next) = bytes.get(i) else { return false };
            if next == b'}' {
                return if top_level {
                    only_ws_after(bytes, i + 1)
                } else {
                    matches!(bytes.get(skip_ws(bytes, i + 1)), None | Some(b',' | b']' | b'}'))
                };
            }
            if matches!(next, b'"' | b'\'') {
                return true;
            }
            // JS-style unquoted object key `{key: value}` (not GraphQL `{ me: viewer { login } }`
            // or `{ hero: character(id: 1) { name } }`).
            if is_ident_start(next) {
                let mut j = i + 1;
                while j < bytes.len() && is_ident_continue(bytes[j]) {
                    j += 1;
                }
                j = skip_ws(bytes, j);
                if bytes.get(j) != Some(&b':') {
                    return false;
                }
                let k = skip_ws(bytes, j + 1);
                let Some(&val) = bytes.get(k) else { return false };
                if matches!(val, b'"' | b'\'') {
                    return true;
                }
                if matches!(val, b'{' | b'[') {
                    return looks_like_container_at(bytes, k, false, depth + 1);
                }
                if let Some(after) = scan_primitive_prefix(bytes, k) {
                    return matches!(bytes.get(skip_ws(bytes, after)), None | Some(b',' | b'}'));
                }
                return false;
            }
            false
        }
        b'[' => {
            let mut open = 1usize;
            let mut i = skip_ws(bytes, start + 1);
            while bytes.get(i) == Some(&b'[') {
                open += 1;
                i = skip_ws(bytes, i + 1);
            }
            let Some(&next) = bytes.get(i) else { return false };
            if next == b']' {
                let mut closed = 0usize;
                let mut j = i;
                while closed < open && bytes.get(j) == Some(&b']') {
                    closed += 1;
                    j = skip_ws(bytes, j + 1);
                }
                if top_level && closed == open {
                    return j == bytes.len();
                }
                return j == bytes.len() || matches!(bytes[j], b',' | b']' | b'}');
            }
            if matches!(next, b'"' | b'\'') {
                return true;
            }
            if next == b'{' {
                return looks_like_container_at(bytes, i, false, depth + 1);
            }
            // JSON primitive followed by `,`, `]`, or end-of-input (excludes `[INFO] ...`,
            // `[0] INFO ...`, `[1]: url`, `[[products]]`).
            if let Some(after) = scan_primitive_prefix(bytes, i) {
                let j = skip_ws(bytes, after);
                if j == bytes.len() || bytes[j] == b',' {
                    return true;
                }
                if bytes[j] == b']' {
                    if top_level && open == 1 {
                        return only_ws_after(bytes, j + 1);
                    }
                    let mut closed = 0usize;
                    let mut k = j;
                    while closed < open && bytes.get(k) == Some(&b']') {
                        closed += 1;
                        k = skip_ws(bytes, k + 1);
                    }
                    if top_level && closed == open {
                        return k == bytes.len();
                    }
                    return k == bytes.len() || matches!(bytes[k], b',' | b']' | b'}');
                }
            }
            false
        }
        _ => false,
    }
}

fn is_value_terminator(b: u8) -> bool {
    is_json_ws(b) || matches!(b, b',' | b'}' | b']' | b':' | b'"' | b'{' | b'[')
}

fn is_ident_start(b: u8) -> bool {
    b.is_ascii_alphabetic() || b == b'_' || b == b'$'
}

fn is_ident_continue(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_' || b == b'$' || b == b'-'
}

fn scan_primitive_prefix(bytes: &[u8], start: usize) -> Option<usize> {
    let rest = &bytes[start..];
    for kw in [b"true".as_slice(), b"false".as_slice(), b"null".as_slice()] {
        if rest.starts_with(kw) && !rest.get(kw.len()).is_some_and(|b| is_ident_continue(*b)) {
            return Some(start + kw.len());
        }
    }
    scan_number_end(bytes, start).ok()
}

/// Scans an RFC 8259 JSON number starting at `start`, returning the end byte offset.
fn scan_number_end(bytes: &[u8], start: usize) -> Result<usize, usize> {
    let mut i = start;
    if bytes.get(i) == Some(&b'-') {
        i += 1;
    }
    match bytes.get(i) {
        Some(b'0') => {
            i += 1;
            if bytes.get(i).is_some_and(u8::is_ascii_digit) {
                return Err(i);
            }
        }
        Some(b'1'..=b'9') => {
            i += 1;
            while bytes.get(i).is_some_and(u8::is_ascii_digit) {
                i += 1;
            }
        }
        _ => return Err(i),
    }
    if bytes.get(i) == Some(&b'.') {
        i += 1;
        if !bytes.get(i).is_some_and(u8::is_ascii_digit) {
            return Err(i);
        }
        while bytes.get(i).is_some_and(u8::is_ascii_digit) {
            i += 1;
        }
    }
    if matches!(bytes.get(i), Some(b'e' | b'E')) {
        i += 1;
        if matches!(bytes.get(i), Some(b'+' | b'-')) {
            i += 1;
        }
        if !bytes.get(i).is_some_and(u8::is_ascii_digit) {
            return Err(i);
        }
        while bytes.get(i).is_some_and(u8::is_ascii_digit) {
            i += 1;
        }
    }
    // Reject trailing letters/dots/ident chars glued to a number (e.g., `123abc`, `1.2.3`).
    if bytes.get(i).is_some_and(|&b| !is_value_terminator(b)) {
        return Err(i);
    }
    Ok(i)
}

#[derive(Clone, Copy)]
enum Container {
    Object,
    Array,
}

#[derive(Clone, Copy)]
enum Expect {
    Value,
    ObjectKeyOrClose,
    ObjectKeyAfterComma { comma_pos: usize },
    ArrayValueOrClose,
    ArrayValueAfterComma { comma_pos: usize },
    AfterValue,
}

/// Validates `text` as a single RFC 8259 JSON value using an explicit stack.
pub(crate) fn validate(text: &str) -> Result<(), JsonError> {
    let bytes = text.as_bytes();
    let mut i = 0;
    let mut stack: Vec<Container> = Vec::new();
    let mut expect = Expect::Value;

    let skip_ws = |pos: &mut usize| {
        while *pos < bytes.len() && is_json_ws(bytes[*pos]) {
            *pos += 1;
        }
    };

    loop {
        skip_ws(&mut i);
        match expect {
            Expect::Value | Expect::ArrayValueOrClose | Expect::ArrayValueAfterComma { .. } => {
                if let Expect::ArrayValueOrClose = expect
                    && bytes.get(i) == Some(&b']')
                {
                    i += 1;
                    stack.pop();
                    expect = Expect::AfterValue;
                    continue;
                }
                if let Expect::ArrayValueAfterComma { comma_pos } = expect
                    && bytes.get(i) == Some(&b']')
                {
                    return Err(error_at(text, comma_pos, "trailing comma before ']'".to_owned()));
                }
                let Some(&b) = bytes.get(i) else {
                    let msg = match stack.last() {
                        Some(Container::Array) => "unexpected end of JSON input, expected ']'",
                        Some(Container::Object) => "unexpected end of JSON input, expected '}'",
                        None => "unexpected end of JSON input",
                    };
                    return Err(error_at(text, i, msg.to_owned()));
                };
                match b {
                    b'{' => {
                        i += 1;
                        stack.push(Container::Object);
                        expect = Expect::ObjectKeyOrClose;
                    }
                    b'[' => {
                        i += 1;
                        stack.push(Container::Array);
                        expect = Expect::ArrayValueOrClose;
                    }
                    b'"' => {
                        i = scan_string(text, i)?;
                        expect = Expect::AfterValue;
                    }
                    b'\'' => {
                        return Err(error_at(text, i, "strings in JSON must use double quotes".to_owned()));
                    }
                    b'-' | b'0'..=b'9' => match scan_number_end(bytes, i) {
                        Ok(end) => {
                            i = end;
                            expect = Expect::AfterValue;
                        }
                        Err(_) => {
                            // Never echo raw substituted body text in error messages (it may hold secrets).
                            let msg = if bad_token_has_alpha(bytes, i) {
                                "invalid JSON value (string values must be double-quoted)"
                            } else {
                                "invalid JSON number"
                            };
                            return Err(error_at(text, i, msg.to_owned()));
                        }
                    },
                    b't' | b'f' | b'n' => {
                        let kw = match b {
                            b't' => b"true".as_slice(),
                            b'f' => b"false".as_slice(),
                            _ => b"null".as_slice(),
                        };
                        if bytes[i..].starts_with(kw)
                            && !bytes.get(i + kw.len()).is_some_and(|&c| !is_value_terminator(c))
                        {
                            i += kw.len();
                            expect = Expect::AfterValue;
                        } else {
                            return Err(error_at(
                                text,
                                i,
                                "invalid JSON value (string values must be double-quoted)".to_owned(),
                            ));
                        }
                    }
                    b'}' | b']' | b',' | b':' => {
                        let ch = b as char;
                        return Err(error_at(text, i, format!("unexpected token '{ch}', expected a JSON value")));
                    }
                    _ => {
                        let msg = if is_ident_start(b) || !b.is_ascii() {
                            "invalid JSON value (string values must be double-quoted)"
                        } else {
                            "unexpected token, expected a JSON value"
                        };
                        return Err(error_at(text, i, msg.to_owned()));
                    }
                }
            }
            Expect::ObjectKeyOrClose | Expect::ObjectKeyAfterComma { .. } => {
                if let Expect::ObjectKeyOrClose = expect
                    && bytes.get(i) == Some(&b'}')
                {
                    i += 1;
                    stack.pop();
                    expect = Expect::AfterValue;
                    continue;
                }
                if let Expect::ObjectKeyAfterComma { comma_pos } = expect
                    && bytes.get(i) == Some(&b'}')
                {
                    return Err(error_at(text, comma_pos, "trailing comma before '}'".to_owned()));
                }
                let Some(&b) = bytes.get(i) else {
                    return Err(error_at(text, i, "unexpected end of JSON input, expected '}'".to_owned()));
                };
                if b == b'\'' {
                    return Err(error_at(
                        text,
                        i,
                        "expected double-quoted property name (single quotes are not valid JSON)".to_owned(),
                    ));
                }
                if b != b'"' {
                    return Err(error_at(text, i, "expected double-quoted property name".to_owned()));
                }
                i = scan_string(text, i)?;
                skip_ws(&mut i);
                if bytes.get(i) != Some(&b':') {
                    return Err(error_at(text, i, "expected ':' after property name".to_owned()));
                }
                i += 1;
                expect = Expect::Value;
            }
            Expect::AfterValue => match stack.last().copied() {
                None => {
                    if i < bytes.len() {
                        return Err(error_at(text, i, "unexpected trailing characters after JSON value".to_owned()));
                    }
                    return Ok(());
                }
                Some(Container::Object) => match bytes.get(i) {
                    Some(b',') => {
                        let comma_pos = i;
                        i += 1;
                        expect = Expect::ObjectKeyAfterComma { comma_pos };
                    }
                    Some(b'}') => {
                        i += 1;
                        stack.pop();
                        expect = Expect::AfterValue;
                    }
                    None => {
                        return Err(error_at(text, i, "unexpected end of JSON input, expected '}'".to_owned()));
                    }
                    Some(_) => {
                        return Err(error_at(text, i, "expected ',' or '}'".to_owned()));
                    }
                },
                Some(Container::Array) => match bytes.get(i) {
                    Some(b',') => {
                        let comma_pos = i;
                        i += 1;
                        expect = Expect::ArrayValueAfterComma { comma_pos };
                    }
                    Some(b']') => {
                        i += 1;
                        stack.pop();
                        expect = Expect::AfterValue;
                    }
                    None => {
                        return Err(error_at(text, i, "unexpected end of JSON input, expected ']'".to_owned()));
                    }
                    Some(_) => {
                        return Err(error_at(text, i, "expected ',' or ']'".to_owned()));
                    }
                },
            },
        }
    }
}

fn scan_string(text: &str, start: usize) -> Result<usize, JsonError> {
    let bytes = text.as_bytes();
    let mut i = start + 1;
    while i < bytes.len() {
        let b = bytes[i];
        match b {
            b'"' => return Ok(i + 1),
            b'\\' => {
                i += 1;
                let Some(&esc) = bytes.get(i) else {
                    return Err(error_at(text, start, "unterminated string literal".to_owned()));
                };
                match esc {
                    b'"' | b'\\' | b'/' | b'b' | b'f' | b'n' | b'r' | b't' => i += 1,
                    b'u' => {
                        if i + 4 >= bytes.len() || !bytes[i + 1..i + 5].iter().all(u8::is_ascii_hexdigit) {
                            return Err(error_at(
                                text,
                                i.saturating_sub(1),
                                "invalid unicode escape in string".to_owned(),
                            ));
                        }
                        i += 5;
                    }
                    _ => {
                        return Err(error_at(
                            text,
                            i.saturating_sub(1),
                            "invalid escape sequence in string".to_owned(),
                        ));
                    }
                }
            }
            0x00..=0x1F => {
                let msg = if b == b'\n' || b == b'\r' {
                    "unterminated string literal"
                } else {
                    "unescaped control character in string"
                };
                return Err(error_at(text, i, msg.to_owned()));
            }
            _ => i += 1,
        }
    }
    Err(error_at(text, start, "unterminated string literal".to_owned()))
}

fn bad_token_has_alpha(bytes: &[u8], start: usize) -> bool {
    bytes[start..]
        .iter()
        .take_while(|&&b| !is_json_ws(b) && !matches!(b, b',' | b'}' | b']' | b':' | b'{' | b'[' | b'"'))
        .any(|&b| b.is_ascii_alphabetic() && !matches!(b, b'e' | b'E'))
}

fn error_at(text: &str, byte_offset: usize, message: String) -> JsonError {
    let at = byte_offset.min(text.len());
    let mut line = 1usize;
    let mut line_start = 0usize;
    for (idx, b) in text.as_bytes()[..at].iter().enumerate() {
        if *b == b'\n' {
            line += 1;
            line_start = idx + 1;
        }
    }
    // Snap to a valid char boundary in case an error landed inside a multi-byte sequence.
    let mut end = at;
    while end > line_start && !text.is_char_boundary(end) {
        end -= 1;
    }
    let col = text[line_start..end].encode_utf16().count() + 1;
    JsonError { line, col, message }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn media_type_matches_single_document_json_only() {
        for yes in [
            "application/json",
            "application/json; charset=utf-8",
            "Application/JSON",
            "text/json",
            "application/problem+json",
            "application/vnd.api+json; charset=utf-8",
            "application/merge-patch+json",
        ] {
            assert!(is_json_media_type(yes), "expected JSON media type: {yes}");
        }
        for no in [
            "",
            "text/plain",
            "application/xml",
            "application/graphql",
            "application/x-www-form-urlencoded",
            "multipart/form-data; boundary=x",
            "application/x-ndjson",
            "application/ndjson",
            "application/stream+json",
            "application/x-stream+json",
            "application/json-seq",
            "application/jsonl",
            "application/+json",
            "/+json",
            "application/中文",
            "application/éjson",
        ] {
            assert!(!is_json_media_type(no), "unexpected JSON media type: {no}");
        }
        assert!(is_json_media_type("application/中文+json"));
    }

    #[test]
    fn looks_like_json_distinguishes_json_from_graphql_ini_and_text() {
        for yes in [
            "{}",
            "[]",
            "[[]]",
            "[[1, 2]]",
            "[0]",
            "  {\n  \"a\": 1,\n}",
            "{\"token\": abc}",
            "{'a': 1}",
            "{token: \"abc\"}",
            "{a: 1}",
            "[1, 2,]",
            "[true, false]",
            "[{\"a\": 1}]",
            "[{}]",
            "[\"a\", \"b\",]",
            "[1, 2",
        ] {
            assert!(looks_like_json(yes), "expected looks_like_json: {yes:?}");
        }
        for no in [
            "",
            "   ",
            "hello world",
            "42",
            "true",
            "\"hello\"",
            "a=1&b=2",
            "<root/>",
            "{\n  user(id: 12) { name }\n}",
            "{ user { id name } }",
            "{ hero: character(id: 1) { name } }",
            "{ me: viewer { login } }",
            "{ me: __typename }",
            "{ currentVersion: version, health: status }",
            "{placeholder}",
            "{} is empty",
            "[ ] buy milk",
            "[0] INFO started",
            "[1]: https://example.com",
            "[[products]]\nname = \"Hammer\"",
            "[[WikiLink]]",
            "[INFO] started",
            "[section]\nkey=value",
            "[2026-12-18] event",
            "query { user { id } }",
        ] {
            assert!(!looks_like_json(no), "unexpected looks_like_json: {no:?}");
        }
    }

    #[test]
    fn differential_matches_serde_json_raw_value_across_rfc8259_corpus() {
        let corpus = [
            // Valid
            "{}",
            "[]",
            "null",
            "true",
            "false",
            "0",
            "-0",
            "42",
            "-123.456e+78",
            "1e-400",
            "123456789012345678901234567890",
            r#"{"a": [1, "x\"y\\z\u0041\n", true, false, null, {}]}"#,
            "{\n  \"emoji\": \"🚀\",\n  \"ok\": true\n}",
            // Invalid
            "",
            "   ",
            "{",
            "[",
            "{}", // extra check below
            r#"{"a": 1,}"#,
            r#"[1, 2,]"#,
            r#"{"a": abc}"#,
            r#"{a: 1}"#,
            r#"{'a': 1}"#,
            r#"{"a": 'b'}"#,
            r#"{"a" 1}"#,
            r#"{"a": 1 "b": 2}"#,
            r#"{"a": "unterminated}"#,
            "{\"a\": \"line\nbreak\"}",
            "{\"a\": \"\x01\"}",
            r#"{"a": "\x41"}"#,
            r#"{"a": "\u123"}"#,
            r#"{"a": 01}"#,
            r#"{"a": 1.}"#,
            r#"{"a": .5}"#,
            r#"{"a": +1}"#,
            r#"{"a": 1e}"#,
            r#"{"a": 1e+}"#,
            r#"{"a": 1} {"b": 2}"#,
            r#"{"a": 1} trailing"#,
            r#"[1 2]"#,
            r#"[,]"#,
            r#"{,}"#,
            r#"truee"#,
            r#"{"a": 123abc}"#,
        ];
        for sample in corpus {
            let ours = validate(sample).is_ok();
            let serde = serde_json::from_str::<Box<serde_json::value::RawValue>>(sample).is_ok();
            assert_eq!(ours, serde, "mismatch vs serde_json for {sample:?}: ours={ours}, serde={serde}");
        }
    }

    #[test]
    fn handles_deeply_nested_json_without_stack_overflow() {
        let depth = 5_000;
        let deep = format!("{}{}", "[".repeat(depth), "]".repeat(depth));
        assert_eq!(validate(&deep), Ok(()));
        let broken = format!("{}1,{}", "[".repeat(depth), "]".repeat(depth));
        let err = validate(&broken).unwrap_err();
        assert!(err.message.contains("trailing comma"), "{err:?}");
    }

    #[test]
    fn reports_utf16_columns_and_omits_raw_body_values() {
        let err = validate("{\n  \"🚀\": sk-live-secret-987\n}").unwrap_err();
        // `  "🚀": ` -> 2 spaces + `"`(1) + 🚀(2 UTF-16 units) + `"`(1) + `:`(1) + ` `(1) = 8, so 1-based col 9.
        assert_eq!((err.line, err.col), (2, 9));
        assert!(err.message.contains("double-quoted"), "{err:?}");
        assert!(!err.message.contains("sk-live-secret"), "must not echo raw body values: {err:?}");

        let err = validate("{\n  \"a\": 1,\n}").unwrap_err();
        assert_eq!((err.line, err.col), (2, 9));
        assert!(err.message.contains("trailing comma"), "{err:?}");

        let err = validate("{\"a\": 1\"b\": 2}").unwrap_err();
        assert_eq!((err.line, err.col), (1, 8));
        assert!(err.message.contains("expected ',' or '}'"), "{err:?}");

        let err = validate("{\"a\": true\"b\": 2}").unwrap_err();
        assert_eq!((err.line, err.col), (1, 11));
        assert!(err.message.contains("expected ',' or '}'"), "{err:?}");
    }
}
