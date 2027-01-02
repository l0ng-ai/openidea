//! The body of a prepared request: text and the bytes of included files, in order.

use std::sync::Arc;

/// A text `< file` or `<@ file` larger than this is shortened in the UI and in history.
pub(crate) const TEXT_FILE_PREVIEW_OVER: usize = 1024 * 1024;
/// How much of such a file the preview keeps, cut on a character boundary.
pub(crate) const TEXT_FILE_PREVIEW_BYTES: usize = 64 * 1024;
const SHORTENED: &str = "… shortened";

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum BodyChunk {
    Text(String),
    /// Bytes that are not text, included as `< path` (as written, relative to the request file).
    Binary {
        path: String,
        bytes: Arc<[u8]>,
    },
    /// UTF-8 file larger than [`TEXT_FILE_PREVIEW_OVER`]. Full text is sent; the UI and history
    /// see [`RequestBody::preview`].
    LargeText {
        /// The `< path` or `<@ path` line that included it.
        line: String,
        text: String,
    },
}

/// Serialized as [`RequestBody::preview`]: the UI and the history never hold a binary file's bytes
/// or a large text file in full, so a body read back from either is for display only.
#[derive(Debug, Clone, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(from = "String", into = "String")]
pub struct RequestBody {
    chunks: Vec<BodyChunk>,
}

impl RequestBody {
    pub(crate) fn push_text(&mut self, text: &str) {
        if let Some(BodyChunk::Text(last)) = self.chunks.last_mut() {
            last.push_str(text);
        } else if !text.is_empty() {
            self.chunks.push(BodyChunk::Text(text.to_owned()));
        }
    }

    /// Adds the content of the file included as `< path`.
    pub(crate) fn push_file(&mut self, path: &str, bytes: Vec<u8>) {
        match std::str::from_utf8(&bytes) {
            Ok(text) if !text.contains('\0') && bytes.len() > TEXT_FILE_PREVIEW_OVER => {
                self.chunks.push(BodyChunk::LargeText { line: format!("< {path}"), text: text.to_owned() });
            }
            Ok(text) if !text.contains('\0') => self.push_text(text),
            _ => self.chunks.push(BodyChunk::Binary { path: path.to_owned(), bytes: bytes.into() }),
        }
    }

    /// Adds the content of the file included as `<@ path`, with its variables substituted.
    pub(crate) fn push_template(&mut self, path: &str, text: String) {
        if text.len() > TEXT_FILE_PREVIEW_OVER {
            self.chunks.push(BodyChunk::LargeText { line: format!("<@ {path}"), text });
        } else {
            self.push_text(&text);
        }
    }

    pub(crate) fn chunks(&self) -> &[BodyChunk] {
        &self.chunks
    }

    /// The bytes to send.
    pub fn to_bytes(&self) -> Vec<u8> {
        let mut out = Vec::new();
        for chunk in &self.chunks {
            match chunk {
                BodyChunk::Text(text) | BodyChunk::LargeText { text, .. } => out.extend_from_slice(text.as_bytes()),
                BodyChunk::Binary { bytes, .. } => out.extend_from_slice(bytes),
            }
        }
        out
    }

    /// The body as text, with the `< path` line of each binary file in place of its bytes.
    /// Large text files stay in full: cURL, gRPC and pre-request previews use this.
    pub fn display(&self) -> String {
        let mut out = String::new();
        for chunk in &self.chunks {
            match chunk {
                BodyChunk::Text(text) | BodyChunk::LargeText { text, .. } => out.push_str(text),
                BodyChunk::Binary { path, .. } => {
                    out.push_str("< ");
                    out.push_str(path);
                }
            }
        }
        out
    }

    /// What the UI and history store: binary files as `< path`, and a text file over 1 MiB as
    /// its `< path` or `<@ path` line plus its first 64 KiB and a shortened note.
    pub(crate) fn preview(&self) -> String {
        let mut out = String::new();
        for chunk in &self.chunks {
            match chunk {
                BodyChunk::Text(text) => out.push_str(text),
                BodyChunk::Binary { path, .. } => {
                    out.push_str("< ");
                    out.push_str(path);
                }
                BodyChunk::LargeText { line, text } => {
                    out.push_str(line);
                    out.push('\n');
                    out.push_str(char_prefix(text, TEXT_FILE_PREVIEW_BYTES));
                    if !out.ends_with('\n') {
                        out.push('\n');
                    }
                    out.push_str(SHORTENED);
                }
            }
        }
        out
    }
}

/// The longest prefix of `text` that is at most `max` bytes and ends on a character boundary.
fn char_prefix(text: &str, max: usize) -> &str {
    &text[..text.floor_char_boundary(max.min(text.len()))]
}

impl From<String> for RequestBody {
    fn from(text: String) -> Self {
        Self { chunks: vec![BodyChunk::Text(text)] }
    }
}

impl From<&str> for RequestBody {
    fn from(text: &str) -> Self {
        text.to_owned().into()
    }
}

impl From<RequestBody> for String {
    fn from(body: RequestBody) -> Self {
        body.preview()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_large_text_file_preview_stops_on_a_character_boundary() {
        let mut text = "a".repeat(TEXT_FILE_PREVIEW_BYTES - 1);
        text.push('€');
        text.push_str(&"b".repeat(TEXT_FILE_PREVIEW_OVER));
        let mut body = RequestBody::default();
        body.push_file("./big.txt", text.as_bytes().to_vec());
        let preview = body.preview();
        assert!(preview.starts_with("< ./big.txt\n"), "{preview}");
        assert!(preview.ends_with(SHORTENED), "{preview}");
        assert!(!preview.contains('€'), "{preview}");
        assert!(!preview.contains('\u{FFFD}'), "{preview}");
        assert_eq!(body.to_bytes(), text.as_bytes());
        assert_eq!(body.display(), text);
        let kept = preview.trim_start_matches("< ./big.txt\n").trim_end_matches(SHORTENED).trim_end_matches('\n');
        assert_eq!(kept.len(), TEXT_FILE_PREVIEW_BYTES - 1);
        assert!(kept.chars().all(|c| c == 'a'));
    }

    #[test]
    fn a_large_template_file_preview_names_its_own_line() {
        let text = "x".repeat(TEXT_FILE_PREVIEW_OVER + 1);
        let mut body = RequestBody::default();
        body.push_template("./big.json", text.clone());
        assert!(body.preview().starts_with("<@ ./big.json\nxxx"));
        assert!(body.preview().ends_with(SHORTENED));
        assert_eq!(body.to_bytes(), text.as_bytes());
    }

    #[test]
    fn a_text_file_of_one_mebibyte_stays_in_full() {
        let text = "x".repeat(TEXT_FILE_PREVIEW_OVER);
        let mut body = RequestBody::default();
        body.push_file("./one.txt", text.as_bytes().to_vec());
        assert_eq!(body.preview(), text);
        assert_eq!(body.display(), text);
    }
}
