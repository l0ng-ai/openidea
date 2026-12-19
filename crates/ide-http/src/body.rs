//! The body of a prepared request: text and the bytes of included files, in order.

use std::sync::Arc;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum BodyChunk {
    Text(String),
    /// Bytes that are not text, included as `< path` (as written, relative to the request file).
    Binary {
        path: String,
        bytes: Arc<[u8]>,
    },
}

/// Serialized as [`RequestBody::display`]: the UI and the history never hold a binary file's bytes,
/// so a body read back from either is for display only.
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
            Ok(text) if !text.contains('\0') => self.push_text(text),
            _ => self.chunks.push(BodyChunk::Binary { path: path.to_owned(), bytes: bytes.into() }),
        }
    }

    pub(crate) fn chunks(&self) -> &[BodyChunk] {
        &self.chunks
    }

    pub(crate) fn has_binary(&self) -> bool {
        self.chunks.iter().any(|c| matches!(c, BodyChunk::Binary { .. }))
    }

    /// The bytes to send.
    pub fn to_bytes(&self) -> Vec<u8> {
        let mut out = Vec::new();
        for chunk in &self.chunks {
            match chunk {
                BodyChunk::Text(text) => out.extend_from_slice(text.as_bytes()),
                BodyChunk::Binary { bytes, .. } => out.extend_from_slice(bytes),
            }
        }
        out
    }

    /// The body as text, with the `< path` line of each binary file in place of its bytes.
    pub fn display(&self) -> String {
        let mut out = String::new();
        for chunk in &self.chunks {
            match chunk {
                BodyChunk::Text(text) => out.push_str(text),
                BodyChunk::Binary { path, .. } => {
                    out.push_str("< ");
                    out.push_str(path);
                }
            }
        }
        out
    }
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
        body.display()
    }
}
