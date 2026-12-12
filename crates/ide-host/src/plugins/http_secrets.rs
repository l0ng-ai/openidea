//! Keeps values substituted into a plugin request out of reflected responses.
use super::api::MAX_RESPONSE;
use aho_corasick::{AhoCorasick, MatchKind};
use ide_plugin::HostError;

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

pub(super) struct ResponseSecrets {
    matcher: AhoCorasick,
    placeholders: Vec<String>,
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
            for pattern in [percent_encode_form_value(&value), escaped[1..escaped.len() - 1].to_owned(), value] {
                patterns.push(pattern);
                placeholders.push(placeholder.clone());
            }
        }
        if patterns.is_empty() {
            return Ok(None);
        }
        let matcher = AhoCorasick::builder()
            .match_kind(MatchKind::LeftmostLongest)
            .build(&patterns)
            .map_err(|_| HostError::Invalid("could not protect the request's secret values".into()))?;
        Ok(Some(Self { matcher, placeholders }))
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
            self.redact_prefix(value.as_bytes(), true, &mut bytes)?;
            *value = String::from_utf8_lossy(&bytes).into_owned();
        }
        Ok(())
    }

    /// Leave enough unconsumed input for a match spanning two response chunks.
    /// Replace each match once, using the longest when two values overlap.
    pub fn redact_prefix(&self, bytes: &[u8], done: bool, out: &mut Vec<u8>) -> Result<usize, HostError> {
        let limit = if done { bytes.len() } else { bytes.len().saturating_sub(self.matcher.max_pattern_len() - 1) };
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
        let echoes = ResponseSecrets::new(vec![("{{secret:key}}".into(), r#"token+"/"#.into())]).unwrap().unwrap();
        let mut headers = vec![("x-echo".into(), "token%2B%22%2F".into())];
        echoes.redact_headers(&mut headers).unwrap();
        assert_eq!(headers[0].1, "{{secret:key}}");

        let mut pending = b"prefix token+".to_vec();
        let mut result = Vec::new();
        let count = echoes.redact_prefix(&pending, false, &mut result).unwrap();
        pending.drain(..count);
        pending.extend_from_slice(br#""/ and token+\"/"#);
        echoes.redact_prefix(&pending, true, &mut result).unwrap();
        assert_eq!(result, b"prefix {{secret:key}} and {{secret:key}}");
    }
}
