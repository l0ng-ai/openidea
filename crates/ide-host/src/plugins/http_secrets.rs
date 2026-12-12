//! Keeps values substituted into a plugin request out of reflected responses.
use super::api::MAX_RESPONSE;
use aho_corasick::{AhoCorasick, MatchKind};
use ide_plugin::HostError;
use std::sync::OnceLock;

pub(super) fn percent_encode_form_value(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for byte in input.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            out.push(byte as char);
        } else {
            use std::fmt::Write;
            let _ = write!(&mut out, "%{byte:02X}");
        }
    }
    out
}

// Match common JSON serializer spellings. Unicode escapes of ASCII characters
// or mixed literal and escaped non-ASCII characters can pass through.
fn json_escape_non_ascii(input: &str, uppercase: bool) -> String {
    use std::fmt::Write;
    let mut output = String::with_capacity(input.len());
    for character in input.chars() {
        if character.is_ascii() {
            output.push(character);
        } else {
            for unit in character.encode_utf16(&mut [0; 2]) {
                if uppercase {
                    let _ = write!(output, "\\u{unit:04X}");
                } else {
                    let _ = write!(output, "\\u{unit:04x}");
                }
            }
        }
    }
    output
}

pub(super) struct ResponseSecrets {
    matcher: AhoCorasick,
    patterns: Vec<String>,
    placeholders: Vec<String>,
    prefix_tables: OnceLock<Vec<Vec<usize>>>,
}

impl ResponseSecrets {
    pub fn new(values: Vec<(String, String)>) -> Result<Option<Self>, HostError> {
        if values.is_empty() {
            return Ok(None);
        }
        let mut patterns = Vec::new();
        let mut placeholders = Vec::new();
        for (placeholder, value) in values {
            if value.is_empty() {
                continue;
            }
            let escaped = serde_json::Value::String(value.clone()).to_string();
            let escaped = &escaped[1..escaped.len() - 1];
            let form = url::form_urlencoded::byte_serialize(value.as_bytes()).collect();
            for pattern in [
                percent_encode_form_value(&value),
                form,
                json_escape_non_ascii(escaped, false),
                json_escape_non_ascii(escaped, true),
                escaped.to_owned(),
                value,
            ] {
                if patterns.last() != Some(&pattern) {
                    patterns.push(pattern);
                    placeholders.push(placeholder.clone());
                }
            }
        }
        if patterns.is_empty() {
            return Ok(None);
        }
        let matcher = AhoCorasick::builder()
            .match_kind(MatchKind::LeftmostLongest)
            .build(&patterns)
            .map_err(|_| HostError::Invalid("could not protect the request's secret values".into()))?;
        Ok(Some(Self { matcher, patterns, placeholders, prefix_tables: OnceLock::new() }))
    }

    pub fn contains(&self, bytes: &[u8]) -> bool {
        self.matcher.is_match(bytes)
    }

    pub fn redact_headers(&self, headers: &mut [(String, String)]) -> Result<(), HostError> {
        for (name, value) in headers {
            self.redact_string(name)?;
            self.redact_string(value)?;
        }
        Ok(())
    }

    fn redact_string(&self, value: &mut String) -> Result<(), HostError> {
        if self.contains(value.as_bytes()) {
            let mut bytes = Vec::new();
            self.redact_prefix(value.as_bytes(), 0, &mut bytes)?;
            *value = String::from_utf8_lossy(&bytes).into_owned();
        }
        Ok(())
    }

    /// Track the longest suffix of the stream that could start a future match.
    pub fn advance_prefixes(&self, prefixes: &mut Vec<usize>, bytes: &[u8]) -> usize {
        let tables = self
            .prefix_tables
            .get_or_init(|| self.patterns.iter().map(|pattern| prefix_table(pattern.as_bytes())).collect());
        prefixes.resize(self.patterns.len(), 0);
        for ((length, pattern), table) in prefixes.iter_mut().zip(&self.patterns).zip(tables) {
            let pattern = pattern.as_bytes();
            for &byte in bytes {
                *length = next_prefix(pattern, table, *length, byte);
                if *length == pattern.len() {
                    *length = table[*length - 1];
                }
            }
        }
        prefixes.iter().copied().max().unwrap_or(0)
    }

    /// A replaced match can consume bytes that would otherwise start another match.
    pub fn retain_prefixes(&self, prefixes: &mut [usize], remaining: usize) {
        if let Some(tables) = self.prefix_tables.get() {
            for (length, table) in prefixes.iter_mut().zip(tables) {
                while *length > remaining {
                    *length = table[*length - 1];
                }
            }
        }
    }

    /// Replace complete matches before the unfinished suffix, longest first at each position.
    pub fn redact_prefix(&self, bytes: &[u8], hold: usize, out: &mut Vec<u8>) -> Result<usize, HostError> {
        let limit = bytes.len() - hold;
        let mut cursor = 0;
        for hit in self.matcher.find_iter(bytes).take_while(|hit| hit.start() < limit) {
            append(out, &bytes[cursor..hit.start()])?;
            append(out, self.placeholders[hit.pattern().as_usize()].as_bytes())?;
            cursor = hit.end();
        }
        if cursor < limit {
            append(out, &bytes[cursor..limit])?;
        }
        Ok(cursor.max(limit))
    }
}

fn prefix_table(pattern: &[u8]) -> Vec<usize> {
    let mut table = vec![0];
    let mut length = 0;
    for &byte in &pattern[1..] {
        length = next_prefix(pattern, &table, length, byte);
        table.push(length);
    }
    table
}

fn next_prefix(pattern: &[u8], table: &[usize], mut length: usize, byte: u8) -> usize {
    while length > 0 && pattern[length] != byte {
        length = table[length - 1];
    }
    length + usize::from(pattern[length] == byte)
}

fn append(out: &mut Vec<u8>, bytes: &[u8]) -> Result<(), HostError> {
    if out.len() + bytes.len() > MAX_RESPONSE {
        return Err(HostError::Failed("response larger than 16 MiB after masking secrets".into()));
    }
    out.extend_from_slice(bytes);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn masks_raw_form_and_json_values_across_response_chunks() {
        let echoes = ResponseSecrets::new(vec![("{{secret:key}}".into(), r#"token +~*"/"#.into())]).unwrap().unwrap();
        let mut headers =
            vec![("x-sent".into(), "token%20%2B~%2A%22%2F".into()), ("x-form".into(), "token+%2B%7E*%22%2F".into())];
        echoes.redact_headers(&mut headers).unwrap();
        assert!(headers.iter().all(|(_, value)| value == "{{secret:key}}"));

        let mut pending = b"prefix token +".to_vec();
        let mut result = Vec::new();
        let mut prefixes = Vec::new();
        let hold = echoes.advance_prefixes(&mut prefixes, &pending);
        let count = echoes.redact_prefix(&pending, hold, &mut result).unwrap();
        assert_eq!(result, b"prefix ");
        pending.drain(..count);
        echoes.retain_prefixes(&mut prefixes, pending.len());
        pending.extend_from_slice(br#"~*"/ and token +~*\"/"#);
        echoes.redact_prefix(&pending, 0, &mut result).unwrap();
        assert_eq!(result, b"prefix {{secret:key}} and {{secret:key}}");
    }

    #[test]
    fn masks_json_serializers_that_escape_unicode() {
        let echoes = ResponseSecrets::new(vec![("{{secret:key}}".into(), "é😀".into())]).unwrap().unwrap();
        let mut result = Vec::new();
        echoes.redact_prefix(br#"["\u00e9\ud83d\ude00","\u00E9\uD83D\uDE00"]"#, 0, &mut result).unwrap();
        assert_eq!(result, br#"["{{secret:key}}","{{secret:key}}"]"#);
    }

    #[test]
    fn complete_safe_messages_do_not_wait_for_another_chunk() {
        let echoes = ResponseSecrets::new(vec![("{{secret:key}}".into(), "long-secret-key".into())]).unwrap().unwrap();
        let mut result = Vec::new();
        let mut prefixes = Vec::new();
        let message = b"data: ok\n\n";
        let hold = echoes.advance_prefixes(&mut prefixes, message);
        assert_eq!(echoes.redact_prefix(message, hold, &mut result).unwrap(), message.len());
        assert_eq!(result, message);
    }
}
