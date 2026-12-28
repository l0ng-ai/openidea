//! Byte offset -> 0-based line / UTF-16 column for one text.

use ide_core::{Pos, Range};
use std::borrow::Cow;

/// Bytes between two checkpoints of `units`.
const STEP: usize = 1024;

pub(crate) struct Lines<'a> {
    pub(crate) text: Cow<'a, str>,
    starts: Vec<usize>,
    /// `units[i]`: UTF-16 units before byte `i * STEP` (rounded down to a character), so that a
    /// column on a very long line (a minified file) isn't counted from the line's start.
    units: Vec<usize>,
}

fn utf16_len(text: &str) -> usize {
    text.chars().map(char::len_utf16).sum()
}

impl<'a> Lines<'a> {
    pub(crate) fn new(text: impl Into<Cow<'a, str>>) -> Self {
        let text = text.into();
        let mut starts = vec![0];
        starts.extend(text.bytes().enumerate().filter(|&(_, b)| b == b'\n').map(|(i, _)| i + 1));
        let mut units = vec![0];
        let (mut from, mut sum) = (0, 0);
        for i in 1..=text.len() / STEP {
            let to = text.floor_char_boundary(i * STEP);
            sum += utf16_len(&text[from..to]);
            units.push(sum);
            from = to;
        }
        Self { text, starts, units }
    }

    pub(crate) fn line_of(&self, byte: usize) -> usize {
        self.starts.partition_point(|&s| s <= byte.min(self.text.len())) - 1
    }

    /// Byte offset where the line containing `byte` starts.
    pub(crate) fn line_start(&self, byte: usize) -> usize {
        self.starts[self.line_of(byte)]
    }

    /// UTF-16 units before `byte`, a character boundary.
    fn units_before(&self, byte: usize) -> usize {
        let i = byte / STEP;
        self.units[i] + utf16_len(&self.text[self.text.floor_char_boundary(i * STEP)..byte])
    }

    pub(crate) fn pos(&self, byte: usize) -> Pos {
        let byte = self.text.floor_char_boundary(byte.min(self.text.len()));
        let line = self.line_of(byte);
        let start = self.starts[line];
        // Near the line's start (ordinary code) counting directly is cheaper.
        let col = if byte - start <= STEP {
            utf16_len(&self.text[start..byte])
        } else {
            self.units_before(byte) - self.units_before(start)
        };
        Pos::new(line as u32, col as u32)
    }

    pub(crate) fn range(&self, start: usize, end: usize) -> Range {
        Range::new(self.pos(start), self.pos(end))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn utf16_columns_and_lines() {
        let l = Lines::new("ab\nx😀y\r\nz");
        assert_eq!(l.pos(0), Pos::new(0, 0));
        assert_eq!(l.pos(3), Pos::new(1, 0));
        assert_eq!(l.pos(8), Pos::new(1, 3));
        assert_eq!(l.pos(100), Pos::new(2, 1));
    }

    fn naive(text: &str, byte: usize) -> Pos {
        let before = &text[..text.floor_char_boundary(byte.min(text.len()))];
        let line = before.matches('\n').count();
        let col = before[before.rfind('\n').map_or(0, |i| i + 1)..].encode_utf16().count();
        Pos::new(line as u32, col as u32)
    }

    #[test]
    fn columns_on_long_lines_match_a_count_from_the_line_start() {
        // Characters of 1 to 4 bytes; the shifts put each of them across a checkpoint.
        let long = "abcdefg жё € 😀𝄞;".repeat(220);
        assert!(long.len() > 5 * STEP);
        let mut texts: Vec<String> =
            (0..8).map(|shift| format!("ab\r\n{}{long}\r\nx😀\r\n", "a".repeat(shift))).collect();
        texts.push(String::new());
        texts.push("a".repeat(STEP));
        texts.push(format!("{}😀", "a".repeat(STEP - 4)));
        for text in &texts {
            let lines = Lines::new(text.as_str());
            // Every byte, also inside a character and past the end.
            for byte in 0..=text.len() + 1 {
                assert_eq!(lines.pos(byte), naive(text, byte), "byte {byte}");
            }
        }
    }
}
