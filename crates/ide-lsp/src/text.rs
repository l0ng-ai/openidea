//! The manager's own copy of each open document, and position-encoding conversion.
//!
//! Lines split on `\n` only (documents are normalised to `\n` upstream); a `\r`
//! before the `\n` is treated as part of the line terminator.

use ide_core::{Pos, Range};

/// Position encoding negotiated with a server (LSP 3.17 `positionEncoding`).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Encoding {
    Utf8,
    #[default]
    Utf16,
    Utf32,
}

impl Encoding {
    pub fn parse(s: Option<&str>) -> Self {
        match s {
            Some("utf-8") => Self::Utf8,
            Some("utf-32") => Self::Utf32,
            _ => Self::Utf16,
        }
    }

    fn unit_len(self, c: char) -> usize {
        match self {
            Self::Utf8 => c.len_utf8(),
            Self::Utf16 => c.len_utf16(),
            Self::Utf32 => 1,
        }
    }
}

#[derive(Clone, Debug, Default)]
pub struct DocText {
    text: String,
    /// Byte offset of the start of each line; always non-empty.
    lines: Vec<usize>,
}

impl DocText {
    pub fn new(text: &str) -> Self {
        let mut doc = Self { text: text.to_owned(), lines: Vec::new() };
        doc.reindex_from(0);
        doc
    }

    pub fn as_str(&self) -> &str {
        &self.text
    }

    pub fn line_count(&self) -> usize {
        self.lines.len()
    }

    /// Recomputes line starts for every line at or after `line`.
    fn reindex_from(&mut self, line: usize) {
        let line = line.min(self.lines.len());
        self.lines.truncate(line);
        let start = match self.lines.last() {
            Some(_) => self.lines[line - 1],
            None => {
                self.lines.push(0);
                0
            }
        };
        let bytes = self.text.as_bytes();
        // Whole suffix. `apply` does not use this; it scans only the inserted span.
        note_scanned(bytes.len() - start);
        self.lines.extend(memchr::memchr_iter(b'\n', &bytes[start..]).map(|i| start + i + 1));
    }

    /// Text of `line` without its terminator; empty for out-of-range lines.
    pub fn line(&self, line: usize) -> &str {
        let Some(&start) = self.lines.get(line) else { return "" };
        let end = self.lines.get(line + 1).map_or(self.text.len(), |&e| e - 1);
        let s = &self.text[start..end];
        s.strip_suffix('\r').unwrap_or(s)
    }

    /// Byte offset of a UTF-16 position, clamped to the document.
    pub fn byte_offset(&self, pos: Pos) -> usize {
        let line = pos.line as usize;
        if line >= self.lines.len() {
            return self.text.len();
        }
        self.lines[line] + col_to_byte(self.line(line), pos.col as usize, Encoding::Utf16)
    }

    /// Applies one LSP-style change (UTF-16 range in the current text).
    /// Fails when the range starts past the end of the document.
    pub fn apply(&mut self, range: Range, text: &str) -> Result<(), ()> {
        if range.start.line as usize >= self.lines.len() || range.end < range.start {
            return Err(());
        }
        let start = self.byte_offset(range.start);
        let end = self.byte_offset(range.end).max(start);
        let removed = end - start;
        self.text.replace_range(start..end, text);
        self.reindex_edit(start, removed, text.len());
        Ok(())
    }

    /// Line starts after replacing `removed` bytes at `start` with `inserted_len` bytes.
    /// Newlines are scanned only in that inserted span; later line starts shift by the byte delta.
    fn reindex_edit(&mut self, start: usize, removed: usize, inserted_len: usize) {
        let end = start + removed;
        let keep = self.lines.partition_point(|&off| off <= start);
        let shift_from = self.lines.partition_point(|&off| off <= end);
        let span = start..start + inserted_len;
        note_scanned(span.len());
        let added: Vec<usize> =
            memchr::memchr_iter(b'\n', &self.text.as_bytes()[span]).map(|i| start + i + 1).collect();
        let mut lines = Vec::with_capacity(keep + added.len() + self.lines.len() - shift_from);
        lines.extend_from_slice(&self.lines[..keep]);
        lines.extend_from_slice(&added);
        lines.extend(self.lines[shift_from..].iter().map(|&off| off - removed + inserted_len));
        self.lines = lines;
    }

    pub fn set(&mut self, text: &str) {
        *self = Self::new(text);
    }

    /// Converts an IDE (UTF-16) position into the server's encoding.
    pub fn ide_to_lsp(&self, enc: Encoding, pos: Pos) -> lsp_types::Position {
        if enc == Encoding::Utf16 {
            return lsp_types::Position::new(pos.line, pos.col);
        }
        let line = self.line(pos.line as usize);
        let byte = col_to_byte(line, pos.col as usize, Encoding::Utf16);
        lsp_types::Position::new(pos.line, units(&line[..byte], enc) as u32)
    }

    /// Converts a server position into IDE (UTF-16) coordinates.
    pub fn lsp_to_ide(&self, enc: Encoding, pos: lsp_types::Position) -> Pos {
        if enc == Encoding::Utf16 {
            return Pos::new(pos.line, pos.character);
        }
        convert_line_col(self.line(pos.line as usize), pos, enc)
    }

    /// The identifier-like word touching `pos`, for rename fallbacks.
    pub fn word_range_at(&self, pos: Pos) -> Option<Range> {
        let line = self.line(pos.line as usize);
        let byte = col_to_byte(line, pos.col as usize, Encoding::Utf16);
        let is_word = |c: char| c.is_alphanumeric() || c == '_' || c == '$';
        let start = line[..byte].char_indices().rev().take_while(|&(_, c)| is_word(c)).last().map_or(byte, |(i, _)| i);
        let end = line[byte..].char_indices().find(|&(_, c)| !is_word(c)).map_or(line.len(), |(i, _)| byte + i);
        if start == end {
            return None;
        }
        let col = |b: usize| units(&line[..b], Encoding::Utf16) as u32;
        Some(Range::new(Pos::new(pos.line, col(start)), Pos::new(pos.line, col(end))))
    }
}

/// Converts a server column on `line` (given in `enc`) to UTF-16.
pub fn convert_line_col(line: &str, pos: lsp_types::Position, enc: Encoding) -> Pos {
    let byte = col_to_byte(line, pos.character as usize, enc);
    Pos::new(pos.line, units(&line[..byte], Encoding::Utf16) as u32)
}

/// Byte index of column `col` (in `enc` units) within `line`, clamped and
/// snapped to a char boundary.
pub fn col_to_byte(line: &str, col: usize, enc: Encoding) -> usize {
    let mut acc = 0;
    for (i, c) in line.char_indices() {
        if acc >= col {
            return i;
        }
        acc += enc.unit_len(c);
        if acc > col {
            // Inside a multi-unit char: snap to its start.
            return i;
        }
    }
    line.len()
}

/// Length of `s` in `enc` code units.
pub fn units(s: &str, enc: Encoding) -> usize {
    match enc {
        Encoding::Utf8 => s.len(),
        Encoding::Utf16 => s.chars().map(char::len_utf16).sum(),
        Encoding::Utf32 => s.chars().count(),
    }
}

/// Converts a range of `[start, end)` in `enc` units within `s` to UTF-16 units.
pub fn convert_offsets(s: &str, start: usize, end: usize, enc: Encoding) -> (u32, u32) {
    if enc == Encoding::Utf16 {
        return (start as u32, end as u32);
    }
    let b0 = col_to_byte(s, start, enc);
    let b1 = col_to_byte(s, end, enc).max(b0);
    (units(&s[..b0], Encoding::Utf16) as u32, units(&s[..b1], Encoding::Utf16) as u32)
}

// Bytes walked by newline scans. Tests use this to prove `apply` does not rescan the tail.
#[cfg(test)]
thread_local! {
    static BYTES_SCANNED: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

fn note_scanned(bytes: usize) {
    #[cfg(test)]
    BYTES_SCANNED.with(|n| n.set(n.get() + bytes));
    #[cfg(not(test))]
    let _ = bytes;
}

#[cfg(test)]
mod tests {
    use super::*;

    fn r(l0: u32, c0: u32, l1: u32, c1: u32) -> Range {
        Range::new(Pos::new(l0, c0), Pos::new(l1, c1))
    }

    #[test]
    fn lines_and_offsets() {
        let d = DocText::new("ab\r\ncd\n\né😀x");
        assert_eq!(d.line_count(), 4);
        assert_eq!(d.line(0), "ab");
        assert_eq!(d.line(1), "cd");
        assert_eq!(d.line(2), "");
        assert_eq!(d.line(3), "é😀x");
        assert_eq!(d.line(9), "");
        assert_eq!(d.byte_offset(Pos::new(3, 3)), "ab\r\ncd\n\né😀".len());
        assert_eq!(d.byte_offset(Pos::new(3, 2)), "ab\r\ncd\n\né".len(), "inside surrogate pair snaps back");
        assert_eq!(d.byte_offset(Pos::new(0, 99)), 2);
        assert_eq!(d.byte_offset(Pos::new(99, 0)), d.as_str().len());
    }

    #[test]
    fn apply_sequential_changes() {
        let mut d = DocText::new("fn main() {\n}\n");
        d.apply(r(0, 11, 0, 11), "\n    let x = 1;").unwrap();
        assert_eq!(d.as_str(), "fn main() {\n    let x = 1;\n}\n");
        d.apply(r(1, 8, 1, 9), "yy").unwrap();
        assert_eq!(d.as_str(), "fn main() {\n    let yy = 1;\n}\n");
        d.apply(r(0, 0, 2, 0), "").unwrap();
        assert_eq!(d.as_str(), "}\n");
        assert_eq!(d.line_count(), 2);
        d.apply(r(1, 0, 1, 0), "end").unwrap();
        assert_eq!(d.as_str(), "}\nend");
        assert!(d.apply(r(5, 0, 5, 0), "x").is_err());
    }

    #[test]
    fn encoding_conversion() {
        let d = DocText::new("é😀x");
        let p = Pos::new(0, 3); // after the emoji in UTF-16
        assert_eq!(d.ide_to_lsp(Encoding::Utf8, p), lsp_types::Position::new(0, 6));
        assert_eq!(d.ide_to_lsp(Encoding::Utf32, p), lsp_types::Position::new(0, 2));
        assert_eq!(d.lsp_to_ide(Encoding::Utf8, lsp_types::Position::new(0, 6)), p);
        assert_eq!(d.lsp_to_ide(Encoding::Utf32, lsp_types::Position::new(0, 2)), p);
        assert_eq!(d.lsp_to_ide(Encoding::Utf16, lsp_types::Position::new(0, 3)), p);
        assert_eq!(convert_offsets("😀ab", 4, 6, Encoding::Utf8), (2, 4));
        assert_eq!(convert_offsets("😀ab", 1, 3, Encoding::Utf32), (2, 4));
    }

    #[test]
    fn word_at() {
        let d = DocText::new("let foo_bar = 1;");
        assert_eq!(d.word_range_at(Pos::new(0, 6)), Some(r(0, 4, 0, 11)));
        assert_eq!(d.word_range_at(Pos::new(0, 11)), Some(r(0, 4, 0, 11)));
        assert_eq!(d.word_range_at(Pos::new(0, 12)), None);
    }

    /// Line starts a full tail rescan would produce for `text`.
    fn line_starts(text: &str) -> Vec<usize> {
        let mut lines = vec![0];
        let bytes = text.as_bytes();
        let mut i = 0;
        while let Some(off) = bytes[i..].iter().position(|&b| b == b'\n') {
            i += off + 1;
            lines.push(i);
        }
        lines
    }

    fn assert_full_index(doc: &DocText) {
        assert_eq!(doc.lines, line_starts(doc.as_str()));
    }

    #[test]
    fn apply_line_index_matches_full_rescan() {
        let mut doc = DocText::new("alpha\nbeta\ngamma");
        doc.apply(r(0, 2, 0, 2), "ZZ").unwrap();
        assert_eq!(doc.as_str(), "alZZpha\nbeta\ngamma");
        assert_full_index(&doc);
        doc.apply(r(1, 2, 1, 2), "\nX").unwrap();
        assert_eq!(doc.as_str(), "alZZpha\nbe\nXta\ngamma");
        assert_full_index(&doc);

        doc.apply(r(0, 1, 0, 4), "").unwrap();
        assert_eq!(doc.as_str(), "apha\nbe\nXta\ngamma");
        assert_full_index(&doc);
        doc.apply(r(0, 1, 2, 1), "").unwrap();
        assert_eq!(doc.as_str(), "ata\ngamma");
        assert_full_index(&doc);

        let mut doc = DocText::new("ab\r\ncd\r\nef");
        doc.apply(r(0, 1, 0, 1), "\r\n").unwrap();
        assert_eq!(doc.as_str(), "a\r\nb\r\ncd\r\nef");
        assert_eq!(doc.line(0), "a");
        assert_eq!(doc.line(1), "b");
        assert_eq!(doc.line(2), "cd");
        assert_eq!(doc.line(3), "ef");
        assert_full_index(&doc);
        doc.apply(r(1, 0, 2, 1), "").unwrap();
        assert_eq!(doc.as_str(), "a\r\nd\r\nef");
        assert_eq!(doc.line(0), "a");
        assert_eq!(doc.line(1), "d");
        assert_eq!(doc.line(2), "ef");
        assert_full_index(&doc);

        let mut doc = DocText::new("one\r\ntwo\nthree\n");
        doc.apply(r(0, 1, 2, 2), "X\nY\nZ").unwrap();
        assert_eq!(doc.as_str(), "oX\nY\nZree\n");
        assert_eq!(doc.line(0), "oX");
        assert_eq!(doc.line(1), "Y");
        assert_eq!(doc.line(2), "Zree");
        assert_eq!(doc.line(3), "");
        assert_full_index(&doc);

        // 😀 and 🌟 are outside the BMP: two UTF-16 units, four UTF-8 bytes.
        let mut doc = DocText::new("é😀x\nnext\n");
        doc.apply(r(0, 1, 0, 3), "🌟").unwrap();
        assert_eq!(doc.as_str(), "é🌟x\nnext\n");
        assert_eq!(doc.byte_offset(Pos::new(1, 2)), "é🌟x\nne".len());
        assert_full_index(&doc);
        doc.apply(r(0, 1, 1, 2), "A\nB").unwrap();
        assert_eq!(doc.as_str(), "éA\nBxt\n");
        assert_eq!(doc.line(0), "éA");
        assert_eq!(doc.line(1), "Bxt");
        assert_full_index(&doc);
    }

    #[test]
    fn apply_small_insert_does_not_scan_the_tail() {
        let tail = "x".repeat(50_000);
        let original = format!("hello\n{tail}\n");
        let mut doc = DocText::new(&original);
        assert_eq!(BYTES_SCANNED.with(std::cell::Cell::get), original.len(), "indexing a new document scans it once");
        BYTES_SCANNED.with(|n| n.set(0));
        let edit_at = doc.byte_offset(Pos::new(0, 1));
        let tail_bytes = original.len() - edit_at;
        doc.apply(r(0, 1, 0, 1), "Z").unwrap();
        let scanned = BYTES_SCANNED.with(std::cell::Cell::get);
        assert_eq!(
            scanned, 1,
            "inserted one byte at column 1 but scanned {scanned}; tail after the edit is {tail_bytes} bytes"
        );
        assert!(scanned < tail_bytes);
        assert_eq!(doc.as_str(), format!("hZello\n{tail}\n"));
        assert_eq!(doc.line(1), tail);
        assert_full_index(&doc);

        BYTES_SCANNED.with(|n| n.set(0));
        doc.apply(r(0, 0, 0, 1), "").unwrap();
        let deleted = BYTES_SCANNED.with(std::cell::Cell::get);
        assert_eq!(deleted, 0, "deleting one byte scanned {deleted}; the tail was not inserted");
        assert!(deleted < tail_bytes);
        assert_full_index(&doc);

        let replacement = "A\nB";
        BYTES_SCANNED.with(|n| n.set(0));
        doc.apply(r(0, 0, 1, 0), replacement).unwrap();
        let replaced = BYTES_SCANNED.with(std::cell::Cell::get);
        assert_eq!(replaced, replacement.len(), "multiline replacement scanned {replaced}; tail is {tail_bytes}");
        assert!(replaced < tail_bytes);
        assert_full_index(&doc);
    }
}
