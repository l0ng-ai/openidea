//! How a file's bytes are written. Undo puts text back through the document, which writes it
//! as the file is written now: that restores the file only while its encoding, BOM and line
//! endings are still those of the text.

use crate::worktree;
use serde::{Deserialize, Serialize};
use std::path::Path;

#[derive(Clone, Copy, PartialEq, Serialize, Deserialize)]
enum Eol {
    None,
    Lf,
    Crlf,
    Mixed,
}

#[derive(Clone, PartialEq, Serialize, Deserialize)]
pub(super) struct Format {
    encoding: String,
    bom: bool,
    eol: Eol,
    ascii: bool,
}

/// `bytes` as text with `\n` line endings, decoded by what they are themselves and not by what
/// their file holds now; `None` when some of them cannot be read.
pub(super) fn decode(bytes: &[u8]) -> Option<(String, Format)> {
    let detected = ide_vfs::detect_encoding(bytes, None);
    let (text, encoding, lossy) = detected.decode(bytes);
    if lossy {
        return None;
    }
    let crlf = text.matches("\r\n").count();
    // A lone `\r` breaks a line in the editor too.
    let lone = text.matches('\r').count() > crlf;
    let eol = match text.matches('\n').count() {
        _ if lone => Eol::Mixed,
        0 => Eol::None,
        _ if crlf == 0 => Eol::Lf,
        all if crlf == all => Eol::Crlf,
        _ => Eol::Mixed,
    };
    let bom = encoding_rs::Encoding::for_bom(bytes).is_some();
    let format = Format { encoding: encoding.name().to_owned(), bom, eol, ascii: text.is_ascii() };
    Some((text.replace("\r\n", "\n"), format))
}

impl Format {
    pub(super) fn of(path: &Path) -> Option<Self> {
        let meta = std::fs::symlink_metadata(path).ok()?;
        if !meta.is_file() || meta.len() > worktree::SAVED_MAX {
            return None;
        }
        Some(decode(&std::fs::read(path).ok()?)?.1)
    }

    /// The bytes `text`, with `\n` line breaks, had when written in this format; `None` for
    /// mixed line endings, which the text does not keep.
    pub(super) fn encode(&self, text: &str) -> Option<Vec<u8>> {
        let text = match self.eol {
            Eol::Mixed => return None,
            Eol::Crlf => text.replace('\n', "\r\n"),
            Eol::Lf | Eol::None => text.to_owned(),
        };
        ide_vfs::encode(&text, &self.encoding, self.bom).ok()
    }

    /// Whether text of this format, written the way of `now`, gives the same bytes.
    pub(super) fn restorable_in(&self, now: &Self) -> bool {
        // ASCII is the same bytes in every encoding but UTF-16.
        let wide = |f: &Self| f.encoding.starts_with("UTF-16");
        let same_encoding = self.encoding == now.encoding || self.ascii && !wide(self) && !wide(now);
        // A file without a line break gets `\n` for the ones written into it.
        let same_eol = self.eol == Eol::None || self.eol == now.eol || (self.eol, now.eol) == (Eol::Lf, Eol::None);
        // The document writes one kind of line ending: mixed ones do not come back.
        let mixed = self.eol == Eol::Mixed || now.eol == Eol::Mixed;
        same_encoding && same_eol && !mixed && self.bom == now.bom
    }
}
