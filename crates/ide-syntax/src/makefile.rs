//! Valid Makefile text the tree-sitter grammar rejects: `$$(cmd | sort)` (it reads the `$(` of the
//! escaped `$` as a Make reference), shell characters in a `$(shell …)` call, `$(V:0=)`,
//! parentheses in a variable's value, and `target: export VAR = 1`.

/// `text` with that replaced by plain characters of the same UTF-16 width, so positions in it are
/// positions in `text`: escaped dollars, closed references, parentheses outside of conditions and
/// the modifiers of target-specific variables. A reference left open stays, as a real error.
pub(crate) fn plain(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while !rest.is_empty() {
        let (line, tail) = rest.split_at(logical_line_end(rest));
        rest = tail;
        if line.trim_start().starts_with('#') {
            out.push_str(line);
        } else {
            plain_line(line, &mut out);
        }
    }
    out
}

/// The end of the first line of `text`, past the lines a `\` continues it with.
fn logical_line_end(text: &str) -> usize {
    text.match_indices('\n')
        .find(|(at, _)| !text[..*at].trim_end_matches('\r').ends_with('\\'))
        .map_or(text.len(), |(at, _)| at + 1)
}

fn plain_line(line: &str, out: &mut String) {
    let recipe = line.starts_with('\t');
    let words = line.trim_start().trim_start_matches("else").trim_start();
    let condition = words.starts_with("ifeq") || words.starts_with("ifneq");
    let mut at = 0;
    if !recipe && let Some((from, to)) = target_modifier(line) {
        out.push_str(&line[..from]);
        fill(&line[from..to], ' ', out);
        at = to;
    }
    while let Some(c) = line[at..].chars().next() {
        let rest = &line[at..];
        if rest.starts_with("$$") {
            out.push_str("__");
            at += 2;
        } else if let Some(len) = reference(rest) {
            // A call on its own line (`$(info …)`) is a statement: nothing is left of it.
            let alone = !recipe && line[..at].trim().is_empty() && rest[len..].trim().is_empty();
            fill(&rest[..len], if alone { ' ' } else { '_' }, out);
            at += len;
        } else if rest.starts_with("$(") {
            out.push_str("$(");
            at += 2;
        } else {
            out.push(if matches!(c, '(' | ')') && !recipe && !condition { '_' } else { c });
            at += c.len_utf8();
        }
    }
}

/// The `export`, `override` or `private` of `target: export VAR = value`.
fn target_modifier(line: &str) -> Option<(usize, usize)> {
    let colon = line.find(':').filter(|at| !line[..*at].contains(['=', '$', '#']))?;
    let from = line.len() - line[colon + 1..].trim_start_matches([' ', '\t']).len();
    let word = ["export", "override", "private"].into_iter().find(|w| {
        line[from..].strip_prefix(w).is_some_and(|rest| rest.starts_with([' ', '\t']) && rest.contains('='))
    })?;
    Some((from, from + word.len()))
}

/// The length of the `$(…)` or `${…}` that `text` starts with; `None` when it isn't closed.
fn reference(text: &str) -> Option<usize> {
    let bytes = text.as_bytes();
    let (open, close) = match bytes {
        [b'$', b'(', ..] => (b'(', b')'),
        [b'$', b'{', ..] => (b'{', b'}'),
        _ => return None,
    };
    let mut depth = 0usize;
    for (i, &b) in bytes.iter().enumerate().skip(1) {
        if b == open {
            depth += 1;
        } else if b == close {
            depth -= 1;
            if depth == 0 {
                return Some(i + 1);
            }
        }
    }
    None
}

/// Appends `with` for every UTF-16 unit of `text`, keeping the line breaks and, unless blanking,
/// the `\` before them.
fn fill(text: &str, with: char, out: &mut String) {
    for (at, c) in text.char_indices() {
        let next = text[at + c.len_utf8()..].trim_start_matches('\r');
        if matches!(c, '\n' | '\r') || (c == '\\' && with != ' ' && next.starts_with('\n')) {
            out.push(c);
        } else {
            out.extend(std::iter::repeat_n(with, c.len_utf16()));
        }
    }
}
