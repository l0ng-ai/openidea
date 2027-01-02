//! Minimal plugin API 1.25 example: an EasyMotion-style jump. `jump` labels the start of
//! every word on screen with `set_inline_labels`, asks which label to go to, then moves the
//! caret there and clears the labels. A plugin cannot read single keystrokes, so the label is
//! typed into an input box (or passed as the command's argument).

use openidea_plugin::{Error, InlineLabel, Invocation, Plugin, Position, Range, host, register_plugin};

const KEYS: &str = "asdfghjklqwertyuiopzxcvbnm";
const SET: &str = "jump";

#[derive(Default)]
struct EasyMotion;

/// The UTF-16 position of every word start on lines `first..=last`.
fn word_starts(text: &str, first: u32, last: u32) -> Vec<Position> {
    let mut out = Vec::new();
    for (line, content) in text.lines().enumerate().skip(first as usize).take((last - first + 1) as usize) {
        let (mut col, mut prev_word) = (0u32, false);
        for c in content.chars() {
            let word = c.is_alphanumeric() || c == '_';
            if word && !prev_word {
                out.push(Position::new(line as u32, col));
            }
            prev_word = word;
            col += c.len_utf16() as u32;
        }
    }
    out
}

/// One key per target while they fit, else two (up to 26 x 26 targets).
fn labels(n: usize) -> Vec<String> {
    let keys: Vec<char> = KEYS.chars().collect();
    if n <= keys.len() {
        return keys[..n].iter().map(char::to_string).collect();
    }
    keys.iter().flat_map(|a| keys.iter().map(move |b| format!("{a}{b}"))).take(n).collect()
}

impl Plugin for EasyMotion {
    fn run_command(&mut self, id: &str, ctx: &Invocation, arg: Option<&str>) -> Result<Option<String>, Error> {
        if id != "jump" {
            return Err(Error::NotFound(format!("command {id}")));
        }
        let editor = ctx.editor().ok_or_else(|| Error::Invalid("no focused editor".into()))?;
        let doc = editor.document()?;
        let last_line = doc.text.lines().count().saturating_sub(1) as u32;
        let (first, last) = editor.visible_lines()?.unwrap_or((0, last_line));
        let mut targets = word_starts(&doc.text, first, last.min(last_line));
        targets.truncate(KEYS.len() * KEYS.len());
        if targets.is_empty() {
            return Ok(None);
        }
        let names = labels(targets.len());
        let items: Vec<_> = targets
            .iter()
            .zip(&names)
            .map(|(&position, text)| InlineLabel { position, text: text.clone(), colors: None })
            .collect();
        let path = editor.path();
        host::set_inline_labels(&path, SET, &items)?;
        let chosen = match arg {
            Some(label) => Ok(Some(label.to_owned())),
            None => host::input("Jump to label", None),
        };
        host::clear_decorations(SET)?;
        let Some(chosen) = chosen? else { return Ok(None) };
        // The text may have changed while the input box was open: the targets point into the old one.
        if editor.document()?.version != doc.version {
            return Err(Error::Stale);
        }
        let Some(i) = names.iter().position(|n| *n == chosen.trim().to_lowercase()) else { return Ok(None) };
        let at = targets[i];
        editor.set_selections(&[Range::new(at, at)])?;
        Ok(Some(format!("{}:{}", at.line, at.character)))
    }
}

register_plugin!(EasyMotion);

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn labels_every_word_start_in_utf16() {
        let starts = word_starts("fn main() {\n  let 😀x = a_b;\n}", 0, 2);
        let at: Vec<_> = starts.iter().map(|p| (p.line, p.character)).collect();
        assert_eq!(at, [(0, 0), (0, 3), (1, 2), (1, 8), (1, 12)]);
        assert_eq!(labels(3), ["a", "s", "d"]);
        let many = labels(30);
        assert_eq!((many[0].as_str(), many[29].as_str()), ("aa", "sf"));
    }
}
