//! JS/TS test calls: a port of the frontend's `features/run/jsTargets.ts`. Jest / Vitest
//! `describe` / `test` / `it` (Mocha's `specify` and Jasmine's `fdescribe` / `fit` / `xdescribe` /
//! `xit` too), and Playwright's `test.describe` and modifiers. A call may span lines: a `.each`
//! table, or a title below `test(`.
//!
//! Offsets are bytes on character boundaries.

use super::targets::{Kind, Target, indent_of};

const HEADS: [&str; 11] =
    ["describe", "fdescribe", "xdescribe", "suite", "context", "test", "it", "fit", "xit", "specify", "test.describe"];

/// Offset after the character at `at`.
fn after_char(text: &str, at: usize) -> usize {
    at + text[at..].chars().next().map_or(0, char::len_utf8)
}

fn byte(text: &str, at: usize) -> Option<u8> {
    text.as_bytes().get(at).copied()
}

/// Offset after the identifier at `at` (`at` when there is none).
fn after_word(text: &str, at: usize) -> usize {
    at + text.as_bytes()[at..].iter().take_while(|b| b.is_ascii_alphanumeric() || **b == b'_').count()
}

/// Offset after the whitespace and comments at `at`.
fn skip_trivia(text: &str, mut at: usize) -> usize {
    loop {
        let rest = &text[at..];
        let trimmed = rest.trim_start();
        at += rest.len() - trimmed.len();
        if trimmed.starts_with("//") {
            at += trimmed.find('\n').unwrap_or(trimmed.len());
        } else if let Some(end) = trimmed.strip_prefix("/*").and_then(|c| c.find("*/")) {
            at += end + 4;
        } else {
            return at;
        }
    }
}

/// Offset after the character escaped by the backslash at `at`.
fn after_escape(text: &str, at: usize) -> usize {
    after_char(text, at + 1)
}

/// Offset after the string literal opening at `open`, or None when it doesn't end on its line.
fn after_quoted(text: &str, open: usize) -> Option<usize> {
    let quote = byte(text, open)?;
    let mut i = open + 1;
    loop {
        match byte(text, i)? {
            b'\\' => i = after_escape(text, i),
            b'\n' => return None,
            b if b == quote => return Some(i + 1),
            _ => i += 1,
        }
    }
}

/// Offset after the regular expression opening at `open`, or None when it isn't one.
fn after_regex(text: &str, open: usize) -> Option<usize> {
    let mut class = false;
    let mut i = open + 1;
    loop {
        match byte(text, i)? {
            b'\n' => return None,
            b'\\' => {
                i = after_escape(text, i);
                continue;
            }
            b'[' => class = true,
            b']' => class = false,
            b'/' if !class => return Some(i + 1),
            _ => {}
        }
        i += 1;
    }
}

fn closer(open: u8) -> Option<u8> {
    match open {
        b'(' => Some(b')'),
        b'[' => Some(b']'),
        b'{' => Some(b'}'),
        _ => None,
    }
}

/// Offset after the bracket or backtick closing the one at `open`, or None when it isn't closed.
fn after_brackets(text: &str, open: usize) -> Option<usize> {
    // What closes each open bracket and template literal: a backtick on top is a template's text.
    let mut closers = Vec::new();
    // Last character that is not whitespace or a comment: tells a regular expression from a division.
    let mut previous = 0;
    let mut i = open;
    loop {
        let template = closers.last() == Some(&b'`');
        // `//` after a colon is a URL in JSX text.
        if !template && !(text[..i].ends_with(':') && text[i..].starts_with("//")) {
            i = skip_trivia(text, i);
        }
        let ch = byte(text, i)?;
        let mut next = after_char(text, i);
        match ch {
            b'\\' if template => next = after_escape(text, i),
            b'$' if template && byte(text, next) == Some(b'{') => {
                closers.push(b'}');
                previous = b'{';
                i += 2;
                continue;
            }
            b'`' if !template => closers.push(ch),
            _ if template && ch != b'`' => {}
            b'"' | b'\'' => next = after_quoted(text, i).unwrap_or(next),
            b'/' if b"([{,;=:!&|?>+".contains(&previous) || ends_with_return(&text[..i]) => {
                next = after_regex(text, i).unwrap_or(next);
            }
            b'`' | b')' | b']' | b'}' => {
                if closers.pop() != Some(ch) {
                    return None;
                }
                if closers.is_empty() {
                    return Some(next);
                }
            }
            _ => closers.extend(closer(ch)),
        }
        previous = ch;
        i = next;
    }
}

fn ends_with_return(before: &str) -> bool {
    before
        .trim_end()
        .strip_suffix("return")
        .is_some_and(|b| !b.ends_with(|c: char| c.is_ascii_alphanumeric() || c == '_'))
}

/// Offset after the type arguments opening at `open` (`each<[number, string]>`), or None.
fn after_type_arguments(text: &str, open: usize) -> Option<usize> {
    let mut depth = 0;
    let mut i = open;
    loop {
        i = skip_trivia(text, i);
        let ch = byte(text, i)?;
        match ch {
            b';' => return None,
            b'(' | b'[' | b'{' => {
                i = after_brackets(text, i)?;
                continue;
            }
            b'"' | b'\'' => {
                i = after_quoted(text, i).unwrap_or(i + 1);
                continue;
            }
            b'<' => depth += 1,
            b'>' if !text[..i].ends_with('=') => {
                depth -= 1;
                if depth == 0 {
                    return Some(i + 1);
                }
            }
            _ => {}
        }
        i = after_char(text, i);
    }
}

struct Title {
    /// Offset of the parenthesis opening the call's arguments.
    open: usize,
    offset: usize,
    end: usize,
    name: String,
}

/// The one-line string or template literal at `at`: its text, unescaped, and the offset after it.
fn literal(text: &str, at: usize) -> Option<(String, usize)> {
    if !matches!(byte(text, at)?, b'"' | b'\'' | b'`') {
        return None;
    }
    let end = after_quoted(text, at)?;
    let mut name = String::new();
    let mut chars = text[at + 1..end - 1].chars();
    while let Some(c) = chars.next() {
        name.push(if c == '\\' { chars.next().filter(|c| *c != '\n')? } else { c });
    }
    Some((name, end))
}

/// The title of the test call whose function name ends at `at`, or None when it isn't one.
fn title_of(text: &str, mut at: usize) -> Option<Title> {
    while byte(text, at) == Some(b'.') {
        let end = after_word(text, at + 1);
        let arguments = match &text[at + 1..end] {
            "only" | "skip" | "todo" | "concurrent" | "failing" | "fails" | "sequential" | "fixme" | "fail"
            | "serial" | "parallel" => false,
            "each" | "for" | "skipIf" | "runIf" | "todoIf" | "if" => true,
            _ => return None,
        };
        at = end;
        if !arguments {
            continue;
        }
        at = skip_trivia(text, at);
        if byte(text, at) == Some(b'<') {
            at = skip_trivia(text, after_type_arguments(text, at)?);
        }
        at = match byte(text, at)? {
            b'(' | b'`' => after_brackets(text, at)?,
            _ => return None,
        };
    }
    let open = skip_trivia(text, at);
    if byte(text, open) != Some(b'(') {
        return None;
    }
    let offset = skip_trivia(text, open + 1);
    let (mut name, mut end) = literal(text, offset)?;
    // `"a long " + "title"`
    loop {
        let plus = skip_trivia(text, end);
        let next = (byte(text, plus) == Some(b'+')).then(|| literal(text, skip_trivia(text, plus + 1))).flatten();
        let Some((part, part_end)) = next else { break };
        name.push_str(&part);
        end = part_end;
    }
    Some(Title { open, offset, end, name })
}

/// The test call starting the line at `start`: its indentation, function and title.
fn call_at(text: &str, start: usize) -> Option<(&str, &str, Title)> {
    let line = text[start..].split('\n').next()?;
    let indent = &line[..line.len() - line.trim_start().len()];
    let head = start + indent.len();
    let mut end = after_word(text, head);
    if text[head..].starts_with("test.describe") && after_word(text, head + 5) == head + 13 {
        end = head + 13;
    }
    let function = &text[head..end];
    if !HEADS.contains(&function) {
        return None;
    }
    Some((indent, function, title_of(text, end)?))
}

pub(super) fn js_targets(text: &str) -> Vec<Target> {
    let mut out = Vec::new();
    let mut stack: Vec<(usize, String)> = Vec::new();
    let mut start = 0;
    let mut scanned = 0;
    for (line, content) in text.split('\n').enumerate() {
        let at = start;
        start += content.len() + 1;
        // Lines of the previous call's table or title.
        if at < scanned {
            continue;
        }
        let Some((indent, function, title)) = call_at(text, at) else { continue };
        scanned = title.end;
        let indent = indent_of(indent);
        while stack.last().is_some_and(|s| s.0 >= indent) {
            stack.pop();
        }
        let mut path: Vec<String> = stack.iter().map(|s| s.1.clone()).collect();
        path.push(title.name.clone());
        let suite = function.ends_with("describe") || matches!(function, "suite" | "context");
        out.push(Target {
            line,
            kind: if suite { Kind::Suite } else { Kind::Test },
            name: path.join(" > "),
            path,
            pest: false,
        });
        if suite {
            stack.push((indent, title.name));
        }
    }
    out
}

/// The last line (0-based) of the test call at `line` when its title is on a later line, so its
/// first block may not be the test's body.
pub(super) fn js_call_end(text: &str, line: usize) -> Option<usize> {
    let start = if line == 0 { 0 } else { text.match_indices('\n').nth(line - 1)?.0 + 1 };
    let (_, _, title) = call_at(text, start)?;
    if !text[start..title.offset].contains('\n') {
        return None;
    }
    let end = after_brackets(text, title.open)?;
    Some(line + text[start..end].matches('\n').count())
}

#[cfg(test)]
mod tests {
    use super::super::targets::{detect, enclosing};
    use super::*;

    fn pick(src: &str) -> Vec<(usize, Kind, String)> {
        detect(src, "src/math.test.ts").into_iter().map(|t| (t.line, t.kind, t.path.join("/"))).collect()
    }

    #[test]
    fn cases_on_several_lines() {
        let src = [
            "describe('math', () => {", // 0
            "  it.each([",
            "    [1, 2, 3],",
            "    { a: ')', b: `]${'}'}` }, // it's (",
            "    /[/(]\\/(/,",
            "  ])(\"adds %i\", () => {});",
            "  test.each`", // 6
            "    a    | b",
            "    ${1} | ${{ b: '`' }}",
            "  `('has $a.b.c', () => {});",
            "  test.for<[number, () => string]>([", // 10
            "    [1, () => 'x'],",
            "  ])('for %s — é', () => {});",
            "});",
            "describe.each([", // 14
            "  1,",
            "])('v%i', () => {",
            "  it('inner', () => {});", // 17
            "});",
            "it('last', () => {});",
        ]
        .join("\n");
        let expected = [
            (0, Kind::Suite, "math"),
            (1, Kind::Test, "math/adds %i"),
            (6, Kind::Test, "math/has $a.b.c"),
            (10, Kind::Test, "math/for %s — é"),
            (14, Kind::Suite, "v%i"),
            (17, Kind::Test, "v%i/inner"),
            (19, Kind::Test, "last"),
        ]
        .map(|(line, kind, path)| (line, kind, path.to_owned()));
        assert_eq!(pick(&src), expected);
        assert_eq!(pick(&src.replace('\n', "\r\n")), expected);
    }

    #[test]
    fn test_calls() {
        for (src, kind) in [
            ("it.skipIf(isWindows())('t', () => {})", Kind::Test),
            ("test.runIf(a && (b || c))('t', () => {})", Kind::Test),
            ("describe.skipIf(ci).each([1])('t', () => {})", Kind::Suite),
            ("test.if(ok)('t', () => {})", Kind::Test),
            ("test.fails('t', () => {})", Kind::Test),
            ("fit('t', () => {})", Kind::Test),
            ("specify('t', () => {})", Kind::Test),
            ("xdescribe('t', () => {})", Kind::Suite),
            ("test.describe('t', () => {})", Kind::Suite),
            ("test.describe.serial('t', () => {})", Kind::Suite),
            ("it.each<number>([1])('t', () => {})", Kind::Test),
            ("it.concurrent.each(cases())('t', () => {})", Kind::Test),
            ("test(\n  't',\n  () => {},\n)", Kind::Test),
            ("test(\n  // why\n  't', () => {})", Kind::Test),
            ("test(/* why */ 't', () => {})", Kind::Test),
            ("it.each([() => { return /[(]/; }, a + /\\(/.source])('t', () => {})", Kind::Test),
            ("it.each([<p>http://x</p>])('t', () => {})", Kind::Test),
            ("it.each([<p>привет</p>, é])('t', () => {})", Kind::Test),
            ("it.each<é>([1])('t', () => {})", Kind::Test),
            ("it.each([8 / 2, '/('])('t', () => {})", Kind::Test),
        ] {
            assert_eq!(pick(src), [(0, kind, "t".to_owned())], "{src}");
        }
    }

    #[test]
    fn other_calls() {
        for src in [
            "test.skip(isWindows, 'reason')",
            "test.beforeEach('t', () => {})",
            "it.each([1, 2])(title, () => {})",
            "it.each([1, 2]\n",
            "it.each([1, 2)('t', () => {})",
            "it.each`a ${1}\n",
            "it.each<number",
            "test.skipIf('t', () => {})",
            "test.each('t')",
            "test(name, 't')",
            "testing('t')",
            "items.test('t')",
            "test.describer('t')",
            "test.",
            "test('t",
            "test('t\\",
            "test(/* é",
        ] {
            assert_eq!(pick(src), [], "{src}");
        }
        // The scan goes on after a call that is not closed yet.
        assert_eq!(pick("it.each([1, 2\nit('next', () => {});"), [(1, Kind::Test, "next".to_owned())]);
    }

    #[test]
    fn deeply_nested_templates() {
        let open = "`${".repeat(100_000);
        assert_eq!(pick(&format!("it.each([{open}")), []);
        let table = format!("{}1{}", "`${".repeat(1000), "}`".repeat(1000));
        assert_eq!(pick(&format!("it.each([{table}])('t', f)")), [(0, Kind::Test, "t".to_owned())]);
    }

    #[test]
    fn joined_titles() {
        assert_eq!(
            pick("it(\n  'a \\'long\\' ' +\n    \"title\",\n  () => {},\n);"),
            [(0, Kind::Test, "a 'long' title".to_owned())]
        );
        assert_eq!(pick("it('of ' + name, () => {});"), [(0, Kind::Test, "of ".to_owned())]);
    }

    #[test]
    fn a_line_anywhere_in_a_call_picks_its_test() {
        for call in [
            "it.each([\n  { a: 1 },\n  { a: 2 },\n])('t', ({ a }) => {\n  run(a);\n});",
            "it.each([{\n  a: 1,\n}, {\n  a: 2,\n}])('t', ({ a }) => {\n  run(a);\n  more();\n});",
            "test(\n  't',\n  { tag: '@slow' },\n  async ({ page }) => {\n    await page.goto('/');\n    é();\n  },\n);",
        ] {
            let src = format!("\n{call}\nother();");
            let last = src.split('\n').count() - 1;
            for line in 0..=last {
                let names: Vec<String> =
                    enclosing(&src, "src/math.test.ts", line).into_iter().map(|t| t.name).collect();
                let expected: &[&str] = if line == 0 || line == last { &[] } else { &["t"] };
                assert_eq!(names, expected, "line {line} of {src}");
            }
        }
    }
}
