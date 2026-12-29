//! Run points inside a file (the editor's gutter ▶ icons) and the run configuration of
//! one: a port of the frontend's `features/run/targets.ts` and `context.ts` for Rust,
//! JavaScript/TypeScript, Python, Go and PHP (PHPUnit and Pest). JVM files are not covered
//! here: the editor scans them with a parser of its own, asked through the project window.

use super::js_calls::{js_call_end, js_targets};
use ide_run::RunConfig;
use regex_lite::Regex;
use std::path::Path;
use std::sync::LazyLock;

/// Above this size files are not scanned (generated / minified files).
pub const MAX_SCAN: usize = 400_000;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Main,
    Test,
    Suite,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Target {
    /// 0-based line of the declaration.
    pub line: usize,
    pub kind: Kind,
    /// Display name (`adds_numbers`, `math > adds`).
    pub name: String,
    /// Rust module path, describe chain, Python class chain…
    pub path: Vec<String>,
    /// A Pest test or `describe` block (a PHP file can hold PHPUnit classes too).
    pub pest: bool,
}

macro_rules! re {
    ($name:ident, $re:expr) => {
        static $name: LazyLock<Regex> = LazyLock::new(|| Regex::new($re).expect("valid regex"));
    };
}

pub(super) fn indent_of(s: &str) -> usize {
    s.chars().take_while(|c| c.is_whitespace()).map(|c| if c == '\t' { 4 } else { 1 }).sum()
}

// ---------------------------------------------------------------- Rust

re!(LINE_COMMENT, r"//.*$");
re!(STRING, r#""(?:[^"\\]|\\.)*""#);
re!(CHAR, r"'(?:[^'\\]|\\.)'");

/// Strips string literals and line comments (rough) so braces inside them don't count.
fn code_only(line: &str) -> String {
    let line = LINE_COMMENT.replace(line, "");
    let line = STRING.replace_all(&line, "\"\"");
    CHAR.replace_all(&line, "''").into_owned()
}

re!(RUST_SRC, r"(?:^|/)src/(.+)\.rs$");

fn rust_module_prefix(rel: &str) -> Vec<String> {
    let Some(m) = RUST_SRC.captures(rel) else { return Vec::new() };
    let mut parts: Vec<String> = m[1].split('/').map(str::to_owned).collect();
    let last = parts.last().cloned().unwrap_or_default();
    if parts.len() == 1 && (last == "lib" || last == "main") || parts[0] == "bin" {
        return Vec::new();
    }
    if last == "mod" {
        parts.pop();
    }
    parts
}

re!(RUST_TEST_ATTR, r"^#\[(?:(?:[\w:]+::)?(?:test|rstest)|test_case(?:::\w+)?)\s*[\](]");
re!(RUST_CFG_TEST, r"^#\[cfg\(test\)\]");
re!(RUST_FN, r"^(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?fn\s+(\w+)");
// The start of an item, which no line inside an attribute's arguments looks like.
re!(
    RUST_ITEM,
    r#"^(?:pub\b|impl\b|(?:async|unsafe)\s+(?:extern|fn|unsafe)\b|(?:const|enum|extern|fn|mod|static|struct|trait|type|use)\s+[\w$":])"#
);
re!(RUST_MOD, r"^(?:pub(?:\([^)]*\))?\s+)?mod\s+(\w+)\s*\{");
re!(RUST_MAIN_FILE, r"(?:^|/)(?:src/main|src/bin/[^/]+|examples/[^/]+)\.rs$");

fn rust_targets(lines: &[&str], rel: &str) -> Vec<Target> {
    let mut out: Vec<Target> = Vec::new();
    let prefix = rust_module_prefix(rel);
    let mut mods: Vec<(String, i64)> = Vec::new();
    let mut depth: i64 = 0;
    let mut pending_test = false;
    let mut pending_cfg_test = false;
    // Unclosed `[` of an attribute that spans lines.
    let mut brackets = 0usize;
    for (i, raw) in lines.iter().enumerate() {
        let line = code_only(raw);
        let trimmed = line.trim();
        // The attribute above was never closed.
        if trimmed.starts_with("#[") || RUST_ITEM.is_match(trimmed) {
            brackets = 0;
        }
        // The line after its leading attributes.
        let mut item = trimmed;
        while brackets > 0 || item.starts_with("#[") {
            pending_test |= brackets == 0 && RUST_TEST_ATTR.is_match(item);
            pending_cfg_test |= brackets == 0 && RUST_CFG_TEST.is_match(item);
            let mut end = item.len();
            for (at, ch) in item.char_indices() {
                match ch {
                    '[' => brackets += 1,
                    ']' => brackets -= 1,
                    _ => continue,
                }
                if brackets == 0 {
                    end = at + 1;
                    break;
                }
            }
            item = item[end..].trim_start();
            if item.is_empty() {
                break;
            }
        }
        let mod_path = || prefix.iter().cloned().chain(mods.iter().map(|m| m.0.clone())).collect::<Vec<_>>();
        if let Some(f) = RUST_FN.captures(item) {
            let name = f[1].to_owned();
            if pending_test {
                let mut path = mod_path();
                path.push(name.clone());
                out.push(Target { line: i, kind: Kind::Test, name, path, pest: false });
            } else if name == "main" && depth == 0 && RUST_MAIN_FILE.is_match(rel) {
                out.push(Target { line: i, kind: Kind::Main, name, path: Vec::new(), pest: false });
            }
            pending_test = false;
            pending_cfg_test = false;
        } else if let Some(m) = RUST_MOD.captures(item) {
            let name = m[1].to_owned();
            let mut path = mod_path();
            path.push(name.clone());
            if pending_cfg_test || name == "tests" {
                out.push(Target { line: i, kind: Kind::Suite, name: name.clone(), path, pest: false });
            }
            mods.push((name, depth));
            pending_test = false;
            pending_cfg_test = false;
        } else if RUST_ITEM.is_match(item) || !item.is_empty() && item == trimmed && !item.starts_with("//") {
            pending_test = false;
            if !item.starts_with('#') {
                pending_cfg_test = false;
            }
        }
        for ch in line.chars() {
            if ch == '{' {
                depth += 1;
            } else if ch == '}' {
                depth -= 1;
                while mods.last().is_some_and(|m| m.1 >= depth) {
                    mods.pop();
                }
            }
        }
    }
    // A suite that contains no tests is noise.
    let tests: Vec<Vec<String>> = out.iter().filter(|t| t.kind == Kind::Test).map(|t| t.path.clone()).collect();
    out.retain(|t| t.kind != Kind::Suite || tests.iter().any(|p| p.len() > t.path.len() && p.starts_with(&t.path)));
    out
}

// ---------------------------------------------------------------- JavaScript / TypeScript

/// The string literal at the start of `s` (quote, then text up to the same unescaped quote).
fn js_string(s: &str) -> Option<(char, String)> {
    let mut chars = s.chars();
    let quote = chars.next().filter(|q| matches!(q, '\'' | '"' | '`'))?;
    let mut raw = String::new();
    while let Some(c) = chars.next() {
        if c == quote {
            return Some((quote, raw));
        }
        raw.push(c);
        if c == '\\' {
            raw.push(chars.next()?);
        }
    }
    None
}

re!(JS_ESCAPE, r"\\(.)");

fn escape_regexp(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for c in s.chars() {
        if ".*+?^${}()|[]\\".contains(c) {
            out.push('\\');
        }
        out.push(c);
    }
    out
}

re!(JS_PATTERN_PLACEHOLDER, r"%[sdifjo#p]|\\\$\\\{[^}]*\\\}|\\\$\w+(?:\\\.\w+)*");

/// Jest / Vitest `-t` pattern for a test's full name: the describe chain and the name, which
/// Vitest 5 joins by ` > `, the other runners by a space.
fn js_name_pattern(target: &Target) -> String {
    let pattern = target.path.iter().map(|name| escape_regexp(name)).collect::<Vec<_>>().join(" (?:> )?");
    // `test.each` placeholders (%s, $name, $user.name, ${…}) match anything.
    let pattern = JS_PATTERN_PLACEHOLDER.replace_all(&pattern, ".*");
    if target.kind == Kind::Suite { format!("^{pattern}") } else { format!("^{pattern}$") }
}

// ---------------------------------------------------------------- Python

re!(PY_COMMENT, r"^\s*#");
re!(PY_CLASS, r"^\s*class\s+(\w+)");
re!(PY_TEST_DEF, r"^\s*(?:async\s+)?def\s+(test\w*)\s*\(");
re!(PY_MAIN, r#"^if\s+__name__\s*==\s*['"]__main__['"]\s*:"#);

fn python_targets(lines: &[&str]) -> Vec<Target> {
    let mut out = Vec::new();
    let mut classes: Vec<(usize, String, bool)> = Vec::new();
    for (i, line) in lines.iter().enumerate() {
        if line.trim().is_empty() || PY_COMMENT.is_match(line) {
            continue;
        }
        let indent = indent_of(line);
        while classes.last().is_some_and(|c| c.0 >= indent) {
            classes.pop();
        }
        if let Some(c) = PY_CLASS.captures(line) {
            let test = c[1].starts_with("Test") && classes.iter().all(|c| c.2);
            classes.push((indent, c[1].to_owned(), test));
            if test {
                let path: Vec<String> = classes.iter().map(|c| c.1.clone()).collect();
                out.push(Target { line: i, kind: Kind::Suite, name: c[1].to_owned(), path, pest: false });
            }
            continue;
        }
        if let Some(d) = PY_TEST_DEF.captures(line)
            && classes.iter().all(|c| c.2)
        {
            let mut path: Vec<String> = classes.iter().map(|c| c.1.clone()).collect();
            path.push(d[1].to_owned());
            out.push(Target { line: i, kind: Kind::Test, name: path.join("."), path, pest: false });
            continue;
        }
        if indent == 0 && PY_MAIN.is_match(line) {
            out.push(Target { line: i, kind: Kind::Main, name: "main".into(), path: Vec::new(), pest: false });
        }
    }
    out
}

// ---------------------------------------------------------------- Go

re!(GO_PACKAGE_MAIN, r"^package\s+main\b");
re!(GO_TEST, r"^func\s+(Test\w*|Benchmark\w*|Example\w*|Fuzz\w*)\s*\(\s*(?:\w+\s+\*testing\.[TFB])?\s*\)?");
re!(GO_TESTING_ARG, r"\*testing\.[TFB]");
re!(GO_TESTING_TB, r"\*testing\.[TB]\b");
re!(GO_MAIN, r"^func\s+main\s*\(\s*\)");
re!(GO_ONE_LINE, r"\}\s*(?://.*)?$");
re!(GO_RUN_LITERAL, r#"\b\w+\.Run\(\s*"((?:[^"\\]|\\.)*)"\s*,"#);
re!(GO_RUN_FIELD, r"\b\w+\.Run\(\s*\w+\.(\w+)\s*,");
re!(GO_RUN_KEY, r"\b\w+\.Run\(\s*(\w+)\s*,");
re!(GO_MAP_KEY, r#"^\s*"((?:[^"\\]|\\.)*)"\s*:\s*\{"#);
re!(WHITESPACE, r"\s");

fn go_targets(lines: &[&str]) -> Vec<Target> {
    let mut out = Vec::new();
    let is_main = lines.iter().any(|l| GO_PACKAGE_MAIN.is_match(l));
    for (i, line) in lines.iter().enumerate() {
        if let Some(t) = GO_TEST.captures(line) {
            let name = t[1].to_owned();
            if name.starts_with("Example") || GO_TESTING_ARG.is_match(line) {
                out.push(Target {
                    line: i,
                    kind: Kind::Test,
                    name: name.clone(),
                    path: vec![name.clone()],
                    pest: false,
                });
                if GO_TESTING_TB.is_match(line) {
                    out.extend(go_subtests(lines, i, &name));
                }
                continue;
            }
        }
        if is_main && GO_MAIN.is_match(line) {
            out.push(Target { line: i, kind: Kind::Main, name: "main".into(), path: Vec::new(), pest: false });
        }
    }
    out
}

/// Subtests of the test function at `start`: `t.Run("name", …)`, and table entries run with
/// `t.Run(tt.name, …)` (`{name: "…", …}`) or keyed by name (`"…": {…}`).
fn go_subtests(lines: &[&str], start: usize, test: &str) -> Vec<Target> {
    if GO_ONE_LINE.is_match(lines[start]) {
        return Vec::new();
    }
    let mut end = start;
    while end + 1 < lines.len() && !lines[end].starts_with('}') {
        end += 1;
    }
    let body = &lines[start + 1..end.max(start + 1)];
    let mut out: Vec<Target> = Vec::new();
    let mut add = |offset: usize, name: &str| {
        let sub = WHITESPACE.replace_all(&JS_ESCAPE.replace_all(name, "$1"), "_").into_owned();
        if !out.iter().any(|t| t.path[1] == sub) {
            out.push(Target {
                line: start + 1 + offset,
                kind: Kind::Test,
                name: format!("{test}/{sub}"),
                path: vec![test.to_owned(), sub],
                pest: false,
            });
        }
    };
    let mut fields: Vec<String> = Vec::new();
    let mut keys: Vec<String> = Vec::new();
    for (i, l) in body.iter().enumerate() {
        if let Some(m) = GO_RUN_LITERAL.captures(l) {
            add(i, &m[1]);
        }
        if let Some(m) = GO_RUN_FIELD.captures(l) {
            fields.push(m[1].to_owned());
        }
        if let Some(m) = GO_RUN_KEY.captures(l) {
            let range = Regex::new(&format!(r"\bfor\s+{}\s*,\s*\w+\s*:=\s*range\b", &m[1])).expect("valid regex");
            if body[..i].iter().any(|b| range.is_match(b)) {
                keys.push(m[1].to_owned());
            }
        }
    }
    if !fields.is_empty() || !keys.is_empty() {
        let field_res: Vec<Regex> = fields
            .iter()
            .map(|f| Regex::new(&format!(r#"\b{f}\s*:\s*"((?:[^"\\]|\\.)*)""#)).expect("valid regex"))
            .collect();
        for (i, l) in body.iter().enumerate() {
            for re in &field_res {
                if let Some(m) = re.captures(l) {
                    add(i, &m[1]);
                }
            }
            if !keys.is_empty()
                && let Some(m) = GO_MAP_KEY.captures(l)
            {
                add(i, &m[1]);
            }
        }
    }
    out.sort_by_key(|t| t.line);
    out
}

// ---------------------------------------------------------------- PHP

re!(PHP_CLASS, r"^\s*(?:final\s+|abstract\s+|readonly\s+)*class\s+(\w+)(?:\s+extends\s+([\w\\]+))?");
re!(PHP_TEST_CLASS, r"Test$|TestCase$");
re!(PHP_ABSTRACT, r"^\s*abstract\b");
re!(PHP_TEST_ATTRIBUTE, r"#\[\s*(?:\\?PHPUnit\\Framework\\Attributes\\)?Test\s*[\],(]");
re!(PHP_TEST_ANNOTATION, r"@test\b");
re!(PHP_METHOD, r"^\s*(?:(?:final|static)\s+)*(public\s+)?(?:(?:final|static)\s+)*function\s+(\w+)\s*\(");
re!(PHP_MEMBER, r"^\s*(?:(?:final|static)\s+)*(?:public|private|protected|function|const)\b|[;{}]");

re!(PHP_STRING, r#"'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*""#);
re!(PHP_ATTRIBUTES, r"^\s*(?:#\[(?:[^\[\]]|\[(?:[^\[\]]|\[[^\]]*\])*\])*\]\s*)+");

/// PHPUnit: classes named `*Test` / extending `TestCase`, and `test*` methods or `#[Test]` / `@test` ones.
/// `source` is the text after `php_source`; `@test` is read from `lines`, as it is in a comment.
fn phpunit_targets(lines: &[&str], source: &str) -> Vec<Target> {
    let mut out = Vec::new();
    let code = PHP_STRING.replace_all(source, "\"\"");
    let mut class: Option<String> = None;
    let mut marked = false;
    let mut depth = 0;
    let mut members = 0;
    for (i, full) in code.split('\n').enumerate() {
        let line = &*PHP_ATTRIBUTES.replace(full, "");
        let outer = depth;
        for ch in line.chars() {
            match ch {
                '{' => depth += 1,
                '}' => depth -= 1,
                _ => {}
            }
        }
        if let Some(c) = PHP_CLASS.captures(line) {
            let test = PHP_TEST_CLASS.is_match(&c[1]) || c.get(2).is_some_and(|e| e.as_str().ends_with("TestCase"));
            class = (test && !PHP_ABSTRACT.is_match(line)).then(|| c[1].to_owned());
            if let Some(class) = &class {
                out.push(Target {
                    line: i,
                    kind: Kind::Suite,
                    name: class.clone(),
                    path: vec![class.clone()],
                    pest: false,
                });
            }
            marked = false;
            members = outer + 1;
            if depth == outer && line.contains('}') {
                class = None;
            }
            continue;
        }
        let Some(name) = &class else { continue };
        if PHP_TEST_ATTRIBUTE.is_match(full) || PHP_TEST_ANNOTATION.is_match(lines[i]) {
            marked = true;
        }
        let method = PHP_METHOD.captures(line);
        // A method without a modifier is public too; deeper in the body the same line is a nested function.
        if let Some(m) = &method
            && (m.get(1).is_some() || outer == members)
            && (marked || m[2].starts_with("test"))
        {
            let path = vec![name.clone(), m[2].to_owned()];
            out.push(Target { line: i, kind: Kind::Test, name: path.join("::"), path, pest: false });
        }
        if method.is_some() || PHP_MEMBER.is_match(line) {
            marked = false;
        }
        if outer >= members && depth < members {
            class = None;
        }
    }
    out
}

re!(PEST_CALL, r"^(\s*)(describe|test|it)\s*\(\s*");
re!(PEST_ARCH, r"^([ \t]*)(arch)\s*\(\s*");
re!(PHP_DYNAMIC_NAME, r"(^|[^\\])(?:\\\\)*(?:\$[a-zA-Z_{\x80-\x{10FFFF}]|\\(?:[nrtvef0-7]|[xX][\da-fA-F]|u\{))");
re!(PHP_SINGLE_QUOTED_ESCAPE, r"\\(['\\])");
re!(PHP_DOUBLE_QUOTED_ESCAPE, r#"\\(["\\$])"#);
re!(
    PHP_TOKEN,
    concat!(
        r#"'(?:\\[\s\S]|[^'\\])*'?|"(?:\\[\s\S]|[^"\\])*"?"#,
        r"|//(?:[^?\n]|\?+[^?>\n])*|#(?:(?:[^\[?\n]|\?+[^?>\n])(?:[^?\n]|\?+[^?>\n])*)?|/\*[\s\S]*?(?:\*/|\z)|\?>[\s\S]*?(?:<\?(?:[pP][hH][pP]|=)|\z)",
        r#"|<<<[ \t]*['"]?[\w\x80-\x{10FFFF}]+['"]?\r?\n"#,
    )
);
re!(PHP_LABEL, r"(?m)^[ \t]*[\w\x80-\x{10FFFF}]+");

/// Keep line numbers and single-line literals, skipping comments, document strings and inline HTML.
fn php_source(text: &str) -> String {
    let mut source = String::new();
    let mut start = 0;
    let mut cursor = 0;
    while let Some(m) = PHP_TOKEN.find_at(text, cursor) {
        let token = m.as_str();
        cursor = m.end();
        if token.starts_with(['\'', '"']) && !token.contains('\n') || text[m.start()..].starts_with("#[") {
            continue;
        }
        if let Some(header) = token.strip_prefix("<<<") {
            let label = header.trim().trim_matches(['\'', '"']);
            cursor = PHP_LABEL
                .find_iter(&text[cursor..])
                .find(|word| word.as_str().trim_start() == label)
                .map_or(text.len(), |word| cursor + word.end());
        }
        source.push_str(&text[start..m.start()]);
        source.push(' ');
        source.extend(text[m.start()..cursor].chars().filter(|&c| c == '\n'));
        start = cursor;
    }
    source.push_str(&text[start..]);
    source
}

/// Pest calls named by a string literal, nested by indentation.
fn pest_targets(source: &str) -> Vec<Target> {
    let mut out = Vec::new();
    let mut stack: Vec<(usize, String)> = Vec::new();
    let mut offset = 0;
    for (i, line) in source.split_inclusive('\n').enumerate() {
        let rest = &source[offset..];
        offset += line.len();
        let (m, input) = if let Some(m) = PEST_CALL.captures(line) {
            (m, line)
        } else if let Some(m) = PEST_ARCH.captures(rest) {
            (m, rest)
        } else {
            continue;
        };
        let args = &input[m.get(0).map_or(0, |g| g.end())..];
        let literal = args.lines().next().and_then(js_string).filter(|(quote, _)| *quote != '`');
        let Some((quote, raw)) = literal else { continue };
        if &m[2] == "arch"
            && (!args[raw.len() + 2..].trim_start().starts_with([',', ')'])
                || (quote == '"' && PHP_DYNAMIC_NAME.is_match(&raw)))
        {
            continue;
        }
        let indent = indent_of(&m[1]);
        while stack.last().is_some_and(|s| s.0 >= indent) {
            stack.pop();
        }
        let escape = if quote == '\'' { &PHP_SINGLE_QUOTED_ESCAPE } else { &PHP_DOUBLE_QUOTED_ESCAPE };
        let text = escape.replace_all(&raw, "$1").into_owned();
        let mut path: Vec<String> = stack.iter().map(|s| s.1.clone()).collect();
        if &m[2] == "describe" {
            path.push(text.clone());
            out.push(Target { line: i, kind: Kind::Suite, name: path.join(" → "), path, pest: true });
            stack.push((indent, text));
        } else {
            path.push(if &m[2] == "it" { format!("it {text}") } else { text });
            out.push(Target { line: i, kind: Kind::Test, name: path.join(" → "), path, pest: true });
        }
    }
    out
}

/// A Pest call includes its chained methods up to the terminating semicolon. A PHPUnit
/// declaration ends at its outer closing brace, which can be on a later line (PSR-12).
fn php_block_end(lines: &[&str], target: &Target) -> usize {
    let mut depth = 0;
    let mut quote = None;
    let mut comment = false;
    for (i, line) in lines.iter().enumerate().skip(target.line) {
        let mut chars = line.chars().peekable();
        while let Some(ch) = chars.next() {
            if comment {
                if ch == '*' && chars.next_if_eq(&'/').is_some() {
                    comment = false;
                }
                continue;
            }
            if let Some(delimiter) = quote {
                if ch == '\\' {
                    chars.next();
                } else if ch == delimiter {
                    quote = None;
                }
                continue;
            }
            match ch {
                '"' | '\'' | '`' => quote = Some(ch),
                '/' if chars.peek() == Some(&'/') => break,
                '#' if chars.peek() != Some(&'[') => break,
                '/' if chars.next_if_eq(&'*').is_some() => comment = true,
                '(' | '[' | '{' => depth += 1,
                ')' | ']' | '}' => {
                    depth -= 1;
                    if !target.pest && ch == '}' && depth <= 0 {
                        return i;
                    }
                }
                ';' if depth <= 0 => return i,
                _ => {}
            }
        }
    }
    lines.len().saturating_sub(1)
}

/// PHPUnit 13.4 options with required values. Keep in sync with VALUE_OPTIONS in testing/phpunit.ts.
const PHPUNIT_VALUE_OPTIONS: &[&str] = &[
    "-c",
    "-d",
    "--atleast-version",
    "--bootstrap",
    "--cache-directory",
    "--columns",
    "--configuration",
    "--coverage-clover",
    "--coverage-cobertura",
    "--coverage-crap4j",
    "--coverage-filter",
    "--coverage-html",
    "--coverage-jsonl",
    "--coverage-openclover",
    "--coverage-php",
    "--coverage-xml",
    "--covers",
    "--default-time-limit",
    "--diff-context",
    "--exclude-filter",
    "--exclude-group",
    "--exclude-testsuite",
    "--extension",
    "--filter",
    "--generate-baseline",
    "--group",
    "--include-path",
    "--list-tests-xml",
    "--log-events-text",
    "--log-events-verbose-text",
    "--log-junit",
    "--log-otr",
    "--log-teamcity",
    "--order-by",
    "--random-order-seed",
    "--repeat",
    "--requires-php-extension",
    "--retry",
    "--run-test-id",
    "--test-files-file",
    "--test-id-filter-file",
    "--test-suffix",
    "--testdox-html",
    "--testdox-text",
    "--testsuite",
    "--timeout",
    "--use-baseline",
    "--uses",
];

re!(PHPUNIT_RUNNER, r"(^|[/\\])(phpunit|pest)(\.phar|\.bat)?$");
re!(PHP_COMMAND, r"(?i)(^|[/\\])php[\d.]*(\.exe)?$");

/// Number of arguments up to and including the runner (`-d memory_limit=1G vendor/bin/phpunit`
/// under `php`); PHPUnit's own options follow. Keep in sync with runnerLength in testing/phpunit.ts.
fn phpunit_runner_len(command: &str, args: &[String]) -> usize {
    if PHPUNIT_RUNNER.is_match(command) {
        return 0;
    }
    let mut i = 0;
    // PHP's `-d` and `-c` take a value, which may be attached (`-dmemory_limit=1G`).
    if PHP_COMMAND.is_match(command) {
        while let Some(arg) = args.get(i).filter(|a| a.starts_with('-')) {
            i += if arg == "-d" || arg == "-c" { 2 } else { 1 };
        }
    }
    if args.get(i).is_some_and(|a| PHPUNIT_RUNNER.is_match(a)) { i + 1 } else { 0 }
}

/// `args` running `target` (a file) and, when given, the `--filter` pattern in place of the
/// command's own. PHPUnit stops reading options at the first path, so they all go before it.
fn phpunit_args(command: &str, args: &[String], target: String, filter: Option<String>) -> Vec<String> {
    let runner = phpunit_runner_len(command, args);
    let mut out = args[..runner].to_vec();
    let rest = &args[runner..];
    let mut i = 0;
    // Options are kept; the command's own paths give way to `target`.
    while i < rest.len() {
        let arg = &rest[i];
        if arg.starts_with('-') {
            if PHPUNIT_VALUE_OPTIONS.contains(&arg.as_str()) && i + 1 < rest.len() {
                if !(filter.is_some() && arg == "--filter") {
                    out.extend([arg.clone(), rest[i + 1].clone()]);
                }
                i += 1;
            } else if !(filter.is_some() && arg.starts_with("--filter=")) {
                out.push(arg.clone());
            }
        }
        i += 1;
    }
    if let Some(filter) = filter {
        out.extend(["--filter".to_owned(), filter]);
    }
    out.push(target);
    out
}

/// [`escape_regexp`] plus the `/` delimiting a `--filter` pattern.
fn escape_filter(s: &str) -> String {
    escape_regexp(s).replace('/', "\\/")
}

/// `--filter` pattern for a PHPUnit class (`[class]`) or method (`[class, method]`): PHPUnit
/// matches `Class::method with data set …`, and a class selects every method by its name.
fn phpunit_filter(path: &[String]) -> String {
    let part = match path {
        [class, method] => format!("{}::{}( with data set .*)?", escape_filter(class), escape_filter(method)),
        _ => format!("{}::.*", escape_filter(path.first().map_or("", String::as_str))),
    };
    format!("/({part})$/")
}

/// `--filter` pattern for a Pest test (`name` under its `describes`), or for every test of a
/// `describe` block (`describes` ending with it, no `name`).
fn pest_filter(describes: &[String], name: Option<&str>) -> String {
    let prefix: String = describes.iter().map(|d| format!("`{d}` → ")).collect();
    match name {
        Some(name) => format!("/::{}( with data set .*)?$/", escape_filter(&format!("{prefix}{name}"))),
        None => format!("/::{}/", escape_filter(&prefix)),
    }
}

// ---------------------------------------------------------------- detection

re!(JS_FILE, r"\.[cm]?[jt]sx?$");
re!(JS_TEST_FILE, r"\.(test|spec)\.[cm]?[jt]sx?$|(^|/)__tests__/");
re!(PY_TEST_FILE, r"(^|/)(test_[^/]*|[^/]*_test)\.py$|(^|/)tests?/");
re!(PHP_TEST_FILE, r"Test\.php$|(^|/)tests?/");

/// Run targets of a file (`rel`: project-relative with `/`, picks the language).
pub fn detect(text: &str, rel: &str) -> Vec<Target> {
    if text.len() > MAX_SCAN {
        return Vec::new();
    }
    let lines: Vec<&str> = text.split('\n').map(|l| l.strip_suffix('\r').unwrap_or(l)).collect();
    if rel.ends_with(".rs") {
        rust_targets(&lines, rel)
    } else if JS_FILE.is_match(rel) {
        if JS_TEST_FILE.is_match(rel) { js_targets(text) } else { Vec::new() }
    } else if rel.ends_with(".py") {
        let test_file = PY_TEST_FILE.is_match(rel);
        python_targets(&lines).into_iter().filter(|t| t.kind == Kind::Main || test_file).collect()
    } else if rel.ends_with(".go") {
        let test_file = rel.ends_with("_test.go");
        go_targets(&lines).into_iter().filter(|t| t.kind == Kind::Main || test_file).collect()
    } else if rel.ends_with(".php") && PHP_TEST_FILE.is_match(rel) {
        let source = php_source(text);
        let mut targets = phpunit_targets(&lines, &source);
        targets.extend(pest_targets(&source));
        targets.sort_by_key(|t| t.line);
        targets
    } else {
        Vec::new()
    }
}

/// The last line (0-based) of the target's declaration or call.
fn block_end(lines: &[&str], target: &Target, rel: &str) -> usize {
    if rel.ends_with(".php") {
        return php_block_end(lines, target);
    }
    let start = target.line;
    if rel.ends_with(".py") {
        let indent = indent_of(lines[start]);
        let mut end = start;
        for (i, line) in lines.iter().enumerate().skip(start + 1) {
            if line.trim().is_empty() || PY_COMMENT.is_match(line) {
                continue;
            }
            if indent_of(line) <= indent {
                break;
            }
            end = i;
        }
        return end;
    }
    let rust = rel.ends_with(".rs");
    let mut depth: i64 = 0;
    let mut opened = false;
    for (i, raw) in lines.iter().enumerate().skip(start) {
        let line = code_only(raw);
        for ch in line.chars() {
            match ch {
                '{' => {
                    depth += 1;
                    opened = true;
                }
                '}' => depth -= 1,
                // A Rust declaration without a body (`fn f();`).
                ';' if rust && !opened => return i,
                _ => {}
            }
            if opened && depth <= 0 {
                return i;
            }
        }
        // Only a Rust signature continues on the next lines; a call without a block ends here.
        if !opened && !rust {
            return i;
        }
    }
    lines.len().saturating_sub(1)
}

/// The run targets whose declaration or body contains `line` (0-based), innermost first.
pub fn enclosing(text: &str, rel: &str, line: usize) -> Vec<Target> {
    let lines: Vec<&str> = text.split('\n').map(|l| l.strip_suffix('\r').unwrap_or(l)).collect();
    let mut out = detect(text, rel);
    // Document strings can contain unmatched quotes or braces. Mask them once for all Pest bodies.
    let source = (out.iter().any(|t| t.pest) && text.contains("<<<")).then(|| php_source(text));
    let pest_lines = source.as_deref().map(|s| s.split('\n').collect::<Vec<_>>());
    out.retain(|t| {
        let body = if t.pest { pest_lines.as_deref().unwrap_or(&lines) } else { &lines };
        let call_end = || if JS_FILE.is_match(rel) { js_call_end(text, t.line) } else { None };
        t.line <= line && line <= call_end().unwrap_or_else(|| block_end(body, t, rel))
    });
    out.sort_by_key(|t| std::cmp::Reverse(t.line));
    out
}

// ---------------------------------------------------------------- configurations

/// A configuration's working directory relative to the project root, with `/` (Go: its module).
fn cwd_of(root: &Path, c: &RunConfig) -> String {
    let module = (c.kind == "go").then(|| c.extras.params.get("module").cloned()).flatten();
    let cwd = module
        .or_else(|| c.cwd.as_deref().map(|p| p.strip_prefix(root).unwrap_or(p).to_string_lossy().replace('\\', "/")));
    let cwd = cwd.unwrap_or_default();
    let cwd = cwd.strip_prefix("./").or_else(|| cwd.strip_prefix('.')).unwrap_or(&cwd);
    cwd.trim_end_matches('/').to_owned()
}

/// The directory a config covers: a Cargo workspace member's own directory (its `cargo test -p`
/// runs from the workspace root), else its working directory.
fn scope_of(root: &Path, c: &RunConfig) -> String {
    match c.extras.module.as_deref() {
        Some(module) if c.kind == "cargo" => {
            let module = module.replace('\\', "/");
            let module = module.strip_prefix("./").unwrap_or(&module);
            if module == "." { String::new() } else { module.trim_end_matches('/').to_owned() }
        }
        _ => cwd_of(root, c),
    }
}

/// Configs whose scope ([`scope_of`]) most specifically contains `rel` (ties in their original order).
fn all_closest<'a>(root: &Path, configs: &[&'a RunConfig], rel: &str) -> Vec<&'a RunConfig> {
    let score = |c: &RunConfig| -> Option<usize> {
        let cwd = scope_of(root, c);
        if cwd.is_empty() { Some(0) } else { (rel == cwd || rel.starts_with(&format!("{cwd}/"))).then_some(cwd.len()) }
    };
    let scored: Vec<(&RunConfig, usize)> = configs.iter().filter_map(|c| score(c).map(|s| (*c, s))).collect();
    let best = scored.iter().map(|s| s.1).max();
    scored.into_iter().filter(|s| Some(s.1) == best).map(|s| s.0).collect()
}

fn closest<'a>(root: &Path, configs: &[&'a RunConfig], rel: &str) -> Option<&'a RunConfig> {
    all_closest(root, configs, rel).into_iter().next()
}

fn rel_to_cwd(root: &Path, rel: &str, c: &RunConfig) -> String {
    let cwd = cwd_of(root, c);
    match rel.strip_prefix(&format!("{cwd}/")) {
        Some(inner) if !cwd.is_empty() => inner.to_owned(),
        _ => rel.to_owned(),
    }
}

fn file_name(rel: &str) -> &str {
    rel.rsplit('/').next().unwrap_or(rel)
}

fn dir_of(p: &str) -> &str {
    p.rfind('/').map_or("", |i| &p[..i])
}

fn derived(base: &RunConfig, rel: &str, args: Vec<String>) -> RunConfig {
    RunConfig {
        id: format!("context:{}:{rel}", base.id),
        name: file_name(rel).to_owned(),
        args,
        detected: true,
        ..base.clone()
    }
}

/// Kinds whose test configs can run a file of this extension.
fn test_kinds(rel: &str) -> &'static [&'static str] {
    if JS_FILE.is_match(rel) {
        &["npm", "deno", "bun"]
    } else if rel.ends_with(".py") {
        &["pytest", "unittest", "python"]
    } else if rel.ends_with(".go") {
        &["go"]
    } else if rel.ends_with(".rs") {
        &["cargo"]
    } else if rel.ends_with(".php") {
        &["phpunit"]
    } else {
        &[]
    }
}

/// The project's Python interpreter as `(command, leading args)`, from detected configs.
fn project_python(configs: &[RunConfig]) -> Option<(String, Vec<String>)> {
    if let Some(py) = configs.iter().find(|c| c.kind == "python" || c.kind == "django") {
        let prefix = if let Some(m) = py.args.iter().position(|a| a == "-m") {
            py.args[..m].to_vec()
        } else if let Some(script) = py.args.iter().position(|a| a.ends_with(".py")) {
            py.args[..script].to_vec()
        } else {
            py.args.clone()
        };
        return Some((py.command.clone(), prefix));
    }
    let pytest = configs.iter().find(|c| c.kind == "pytest")?;
    static VENV: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^(.*[/\\](?:bin|Scripts)[/\\])pytest(\.exe)?$").expect("valid regex"));
    if let Some(m) = VENV.captures(&pytest.command) {
        return Some((format!("{}python{}", &m[1], m.get(2).map_or("", |g| g.as_str())), Vec::new()));
    }
    if let Some(m) = pytest.args.iter().position(|a| a == "-m")
        && pytest.args.get(m + 1).is_some_and(|a| a == "pytest")
    {
        return Some((pytest.command.clone(), pytest.args[..m].to_vec()));
    }
    if pytest.args.first().is_some_and(|a| a == "run") && pytest.args.get(1).is_some_and(|a| a == "pytest") {
        return Some((pytest.command.clone(), vec!["run".into(), "python".into()]));
    }
    None
}

fn blank(id: String, name: &str, kind: &str, command: String, args: Vec<String>) -> RunConfig {
    RunConfig {
        id,
        name: name.to_owned(),
        kind: kind.to_owned(),
        command,
        args,
        cwd: None,
        env: Default::default(),
        detected: true,
        is_test: false,
        debug_adapter: None,
        allow_parallel: false,
        extras: Default::default(),
    }
}

/// PyCharm runs pytest for a test file even when the project declares no test setup.
fn implicit_pytest(rel: &str, configs: &[RunConfig]) -> Option<RunConfig> {
    if !rel.ends_with(".py") {
        return None;
    }
    let (command, mut args) = project_python(configs).unwrap_or_else(|| ("python3".into(), Vec::new()));
    args.extend(["-m".to_owned(), "pytest".to_owned()]);
    let mut c = blank("pytest:implicit".into(), "pytest", "pytest", command, args);
    c.is_test = true;
    c.debug_adapter = Some("debugpy".into());
    Some(c)
}

fn test_base_for(root: &Path, rel: &str, configs: &[RunConfig]) -> Option<RunConfig> {
    let kinds = test_kinds(rel);
    // Configurations produced from a test or file are results of narrowing, never bases for it.
    let candidates: Vec<&RunConfig> = configs
        .iter()
        .filter(|c| c.is_test && kinds.contains(&c.kind.as_str()) && !c.id.starts_with("context:"))
        .collect();
    closest(root, &candidates, rel).or(candidates.first().copied()).cloned().or_else(|| implicit_pytest(rel, configs))
}

/// Go test flags may come before or after package targets; binary arguments start at `-args`.
fn go_test_parts(args: &[String]) -> (Vec<String>, Vec<String>, Vec<String>) {
    const BOOLEAN_FLAGS: &[&str] = &[
        "-a",
        "-n",
        "-race",
        "-msan",
        "-asan",
        "-cover",
        "-linkshared",
        "-modcacherw",
        "-trimpath",
        "-v",
        "-work",
        "-x",
        "-json",
        "-c",
        "-i",
        "-short",
        "-failfast",
        "-benchmem",
        "-fullpath",
        "-artifacts",
        "-buildvcs",
    ];
    let (mut flags, mut targets, mut program) = (Vec::new(), Vec::new(), Vec::new());
    let mut i = 1;
    while i < args.len() {
        let arg = &args[i];
        if arg == "-args" || arg == "--" {
            program = args[i..].to_vec();
            break;
        }
        if arg.starts_with('-') {
            flags.push(arg.clone());
            if !arg.contains('=') && !BOOLEAN_FLAGS.contains(&arg.as_str()) && i + 1 < args.len() {
                i += 1;
                flags.push(args[i].clone());
            }
        } else {
            targets.push(arg.clone());
        }
        i += 1;
    }
    (flags, targets, program)
}

fn without_go_selection(flags: &[String]) -> Vec<String> {
    let mut out = Vec::new();
    let mut i = 0;
    while i < flags.len() {
        let f = flags[i].as_str();
        if matches!(f, "-run" | "-skip" | "-bench" | "-fuzz") {
            i += 2;
            continue;
        }
        if ["-run=", "-skip=", "-bench=", "-fuzz="].iter().any(|p| f.starts_with(p)) {
            i += 1;
            continue;
        }
        out.push(flags[i].clone());
        i += 1;
    }
    out
}

/// File-level test configuration for `rel` (the closest matching test config narrowed to the file).
fn test_config_for(root: &Path, rel: &str, configs: &[RunConfig]) -> Option<RunConfig> {
    let base = test_base_for(root, rel, configs)?;
    let file = rel_to_cwd(root, rel, &base);
    let with = |extra: &[String]| [base.args.clone(), extra.to_vec()].concat();
    Some(match base.kind.as_str() {
        // `npm run test -- file` works for npm, pnpm, yarn and bun.
        "npm" | "bun" if base.args.iter().any(|a| a == "--") => derived(&base, rel, with(&[file])),
        "npm" | "bun" => derived(&base, rel, with(&["--".into(), file])),
        "deno" | "pytest" | "python" => derived(&base, rel, with(&[file])),
        "phpunit" => derived(&base, rel, phpunit_args(&base.command, &base.args, file, None)),
        // `python -m unittest <file>`; a `discover` selection gives way to the file.
        "unittest" => {
            let end = base.args.iter().position(|a| a == "discover").unwrap_or(base.args.len());
            derived(&base, rel, [base.args[..end].to_vec(), vec![file]].concat())
        }
        "go" => {
            let dir = dir_of(&file);
            let target = if dir.is_empty() { ".".to_owned() } else { format!("./{dir}") };
            let (flags, _, program) = go_test_parts(&base.args);
            let args = [vec!["test".to_owned()], flags, vec![target.clone()], program].concat();
            let mut c = derived(&base, rel, args);
            c.name = format!("go test {target}");
            if c.extras.params.contains_key("goKind") {
                c.extras.params.insert("scope".into(), "directory".into());
                c.extras.params.insert("target".into(), target);
            }
            c
        }
        "cargo" => {
            static TESTS: LazyLock<Regex> =
                LazyLock::new(|| Regex::new(r"(?:^|/)tests/([^/]+)\.rs$").expect("valid regex"));
            match TESTS.captures(rel) {
                Some(m) => {
                    // Cargo's own options go before the test binary's `--`.
                    let at = base.args.iter().position(|a| a == "--").unwrap_or(base.args.len());
                    let mut args = base.args.clone();
                    args.splice(at..at, ["--test".to_owned(), m[1].to_owned()]);
                    derived(&base, rel, args)
                }
                None => base,
            }
        }
        _ => base,
    })
}

fn main_config_for(root: &Path, rel: &str, configs: &[RunConfig]) -> Option<RunConfig> {
    if rel.ends_with(".rs") {
        static BIN: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"src/bin/([^/]+)\.rs$").expect("valid regex"));
        let bin = BIN.captures(rel).map(|m| m[1].to_owned());
        let runs: Vec<&RunConfig> =
            configs.iter().filter(|c| c.kind == "cargo" && c.id.starts_with("cargo:run")).collect();
        let by_bin =
            bin.and_then(|b| runs.iter().find(|c| c.id == format!("cargo:run:{b}") || c.args.contains(&b)).copied());
        return by_bin.or_else(|| closest(root, &runs, rel)).or(runs.first().copied()).cloned();
    }
    if rel.ends_with(".go") {
        let gos: Vec<&RunConfig> = configs.iter().filter(|c| c.kind == "go").collect();
        let runs: Vec<&RunConfig> =
            gos.iter().filter(|c| c.args.first().is_some_and(|a| a == "run")).copied().collect();
        // The module containing the file (nested modules run from their own directory).
        let base = closest(root, &runs, rel)
            .or_else(|| closest(root, &gos, rel))
            .or(runs.first().copied())
            .or(gos.first().copied())?;
        let dir = rel_to_cwd(root, rel, base);
        let dir = dir_of(&dir);
        let target = if dir.is_empty() { ".".to_owned() } else { format!("./{dir}") };
        if let Some(hit) = runs.iter().find(|c| c.cwd == base.cwd && c.args.get(1) == Some(&target)) {
            return Some((*hit).clone());
        }
        let mut c = derived(base, rel, vec!["run".into(), target.clone()]);
        c.name = format!("go run {target}");
        c.is_test = false;
        return Some(c);
    }
    None
}

fn script_config_for(rel: &str, configs: &[RunConfig]) -> Option<RunConfig> {
    let id = format!("context:file:{rel}");
    let name = file_name(rel);
    let script = |command: &str, args: Vec<String>| blank(id.clone(), name, "shell", command.to_owned(), args);
    if rel.ends_with(".py") {
        // Reuse the project's interpreter (venv / uv / poetry) when detected.
        let (mut command, mut args) = project_python(configs).unwrap_or_else(|| ("python3".into(), Vec::new()));
        args.push(name.to_owned());
        // The script runs in its own folder; a venv's interpreter is relative to the project.
        let dir = dir_of(rel);
        if !dir.is_empty() && command.contains(['/', '\\']) && Path::new(&command).is_relative() {
            command = "../".repeat(dir.split('/').count()) + &command;
        }
        let mut c = blank(id, name, "python", command, args);
        c.cwd = (!dir.is_empty()).then(|| dir.into());
        c.debug_adapter = Some("debugpy".into());
        return Some(c);
    }
    static JS: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\.[cm]?js$").expect("valid regex"));
    if JS.is_match(rel) {
        return Some(script("node", vec![rel.to_owned()]));
    }
    if rel.ends_with(".ts") {
        return Some(script("npx", vec!["tsx".into(), rel.to_owned()]));
    }
    for (ext, shell) in [(".zsh", "zsh"), (".bash", "bash"), (".sh", "sh")] {
        if rel.ends_with(ext) {
            return Some(script(shell, vec![rel.to_owned()]));
        }
    }
    None
}

re!(
    TEST_FILE,
    r"\.(test|spec)\.[cm]?[jt]sx?$|(^|/)__tests__/|(^|/)(test_[^/]*\.py|[^/]*_test\.py|[^/]*_test\.go)$|Test\.php$"
);
re!(RUST_TESTS_FILE, r"(^|/)tests/[^/]+\.rs$");
re!(RUST_MAIN_ROLE, r"(^|/)src/main\.rs$|(^|/)src/bin/[^/]+\.rs$");
re!(GO_PACKAGE_MAIN_MULTILINE, r"(?m)^\s*package\s+main\b");
re!(SCRIPT_FILE, r"\.(py|sh|bash|zsh|[cm]?js|ts)$");

/// "Run Context Configuration" for the whole file: its tests, its main target or the script.
pub fn context_config(root: &Path, rel: &str, configs: &[RunConfig], content: &str) -> Option<RunConfig> {
    let name = file_name(rel);
    if TEST_FILE.is_match(rel) || (RUST_TESTS_FILE.is_match(rel) && name != "mod.rs") {
        return test_config_for(root, rel, configs);
    }
    if RUST_MAIN_ROLE.is_match(rel) || (rel.ends_with(".go") && GO_PACKAGE_MAIN_MULTILINE.is_match(content)) {
        return main_config_for(root, rel, configs).or_else(|| script_config_for(rel, configs));
    }
    if SCRIPT_FILE.is_match(name) {
        return script_config_for(rel, configs);
    }
    None
}

fn replace_last(mut args: Vec<String>, f: impl FnOnce(&str) -> String) -> Vec<String> {
    if let Some(last) = args.last_mut() {
        *last = f(last);
    }
    args
}

/// The run configuration of one target, or `None` when the project has no matching runner.
pub fn target_config(
    root: &Path,
    target: &Target,
    rel: &str,
    configs: &[RunConfig],
    content: &str,
) -> Option<RunConfig> {
    if target.kind == Kind::Main {
        return context_config(root, rel, configs, content);
    }
    let file = test_config_for(root, rel, configs)?;
    let short =
        if target.kind == Kind::Suite { target.path.last().cloned().unwrap_or_default() } else { target.name.clone() };
    let named = |args: Vec<String>| RunConfig {
        id: format!("context:target:{}:{rel}:{}", file.id, target.path.join("/")),
        name: short.clone(),
        args,
        detected: true,
        ..file.clone()
    };
    let with = |extra: Vec<String>| [file.args.clone(), extra].concat();
    match file.kind.as_str() {
        "npm" | "bun" | "deno" => Some(named(with(vec!["-t".into(), js_name_pattern(target)]))),
        "pytest" | "python" => {
            Some(named(replace_last(file.args.clone(), |f| format!("{f}::{}", target.path.join("::")))))
        }
        "phpunit" => {
            let filter = if !target.pest {
                phpunit_filter(&target.path)
            } else if target.kind == Kind::Suite {
                pest_filter(&target.path, None)
            } else {
                let (name, describes) = target.path.split_last()?;
                pest_filter(describes, Some(name))
            };
            Some(named(phpunit_args(&file.command, &file.args, rel_to_cwd(root, rel, &file), Some(filter))))
        }
        // unittest names tests by dotted module path: `tests.test_calc.TestCalc.test_add`.
        "unittest" => Some(named(replace_last(file.args.clone(), |f| {
            let module = f.strip_suffix(".py").unwrap_or(f).replace(['/', '\\'], ".");
            format!("{module}.{}", target.path.join("."))
        }))),
        "go" => {
            let pattern = format!("^{}$", target.path.iter().map(|p| escape_regexp(p)).collect::<Vec<_>>().join("$/^"));
            let benchmark = target.path.first().is_some_and(|p| p.starts_with("Benchmark"));
            let (flags, targets, program) = go_test_parts(&file.args);
            let selection: Vec<String> = if benchmark {
                vec!["-run".into(), "^$".into(), "-bench".into(), pattern.clone()]
            } else {
                vec!["-run".into(), pattern.clone()]
            };
            let flags = without_go_selection(&flags);
            let mut c = named([vec!["test".to_owned()], flags.clone(), targets, selection, program].concat());
            if c.extras.params.contains_key("goKind") {
                let mut tool_args: Vec<String> = flags;
                if benchmark {
                    tool_args.extend(["-bench".to_owned(), pattern.clone()]);
                }
                c.extras.params.insert("pattern".into(), if benchmark { "^$".into() } else { pattern });
                c.extras.params.insert(
                    "toolArgs".into(),
                    tool_args.iter().map(|a| super::process::quote(a)).collect::<Vec<_>>().join(" "),
                );
            }
            Some(c)
        }
        "cargo" => {
            let path = target.path.join("::");
            // Test-binary arguments follow the one `--` (`cargo test -- --nocapture` has it already).
            let separator: Vec<String> =
                if file.args.iter().any(|a| a == "--") { Vec::new() } else { vec!["--".into()] };
            Some(named(if target.kind == Kind::Suite {
                with([separator, vec![format!("{path}::")]].concat())
            } else {
                with([separator, vec![path, "--exact".into()]].concat())
            }))
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pick(ts: &[Target]) -> Vec<(usize, Kind, String)> {
        ts.iter().map(|t| (t.line, t.kind, t.path.join("/"))).collect()
    }

    #[test]
    fn a_python_script_runs_in_its_folder() {
        let config = |command: &str, args: &[&str]| {
            blank("app".into(), "app", "python", command.into(), args.iter().map(|a| (*a).to_owned()).collect())
        };
        let run = |rel: &str, base: RunConfig| {
            let c = script_config_for(rel, &[base]).unwrap();
            (c.command, c.args, c.cwd.map(|d| d.to_string_lossy().into_owned()))
        };
        let owned = |args: &[&str]| args.iter().map(|a| (*a).to_owned()).collect::<Vec<_>>();
        let venv = || config(".venv/bin/python", &["-m", "app"]);
        assert_eq!(
            run("jobs/daily/demo.py", venv()),
            ("../../.venv/bin/python".into(), owned(&["demo.py"]), Some("jobs/daily".into()))
        );
        assert_eq!(run("demo.py", venv()), (".venv/bin/python".into(), owned(&["demo.py"]), None));
        assert_eq!(
            run("jobs/demo.py", config("uv", &["run", "python", "-m", "app"])),
            ("uv".into(), owned(&["run", "python", "demo.py"]), Some("jobs".into()))
        );
    }

    #[test]
    fn a_django_server_gives_the_python_prefix() {
        let django = |command: &str, args: &[&str]| {
            let args = args.iter().map(|a| (*a).to_owned()).collect();
            blank("django:runserver".into(), "manage.py runserver", "django", command.into(), args)
        };
        assert_eq!(
            project_python(&[django(".venv/bin/python", &["manage.py", "runserver"])]),
            Some((".venv/bin/python".into(), Vec::new()))
        );
        assert_eq!(
            project_python(&[django("uv", &["run", "python", "manage.py", "runserver"])]),
            Some(("uv".into(), vec!["run".into(), "python".into()]))
        );
    }

    #[test]
    fn a_go_test_switch_takes_no_value() {
        let args = ["test", "-artifacts", "./orders", "-count", "1", "-args", "-x"].map(str::to_owned);
        let (flags, targets, program) = go_test_parts(&args);
        assert_eq!(flags, ["-artifacts", "-count", "1"]);
        assert_eq!(targets, ["./orders"]);
        assert_eq!(program, ["-args", "-x"]);
    }

    #[test]
    fn rust_main_tests_and_test_modules() {
        let src = [
            "fn main() {}",
            "#[cfg(test)]",
            "mod tests {",
            "    use super::*;",
            "    #[test]",
            "    fn adds() { let s = \"}\"; }",
            "    #[tokio::test]",
            "    #[ignore]",
            "    async fn async_one() {}",
            "    fn helper() {}",
            "}",
            "fn after() {}",
        ]
        .join("\n");
        assert_eq!(
            pick(&detect(&src, "src/main.rs")),
            [
                (0, Kind::Main, String::new()),
                (2, Kind::Suite, "tests".into()),
                (5, Kind::Test, "tests/adds".into()),
                (8, Kind::Test, "tests/async_one".into()),
            ]
        );
        assert_eq!(
            pick(&detect("#[test]\nfn x() {}", "crates/a/src/foo/bar.rs")),
            [(1, Kind::Test, "foo/bar/x".into())]
        );
        assert!(detect("fn main() {}", "src/lib.rs").is_empty());
    }

    #[test]
    fn rust_async_main_is_a_program() {
        for attr in ["#[tokio::main]", "#[tokio::main(flavor = \"current_thread\")]", "#[async_std::main]"] {
            let src = format!("{attr}\nasync fn main() {{}}\nfn next() {{}}");
            assert_eq!(pick(&detect(&src, "src/main.rs")), [(1, Kind::Main, String::new())], "{attr}");
            assert!(detect(&src, "src/lib.rs").is_empty(), "{attr}");
        }
        assert!(detect("#[rstest::fixture]\nfn x() {}", "src/lib.rs").is_empty());
        for attr in [
            "#[tokio::test(flavor = \"multi_thread\")]",
            "#[::core::prelude::v1::test]",
            "#[rstest]",
            "#[rstest::rstest]",
            "#[test_case(1, 2; \"adds\")]",
            "#[test_case::test_case(1)]",
        ] {
            let src = format!("{attr}\nfn x() {{}}");
            assert_eq!(pick(&detect(&src, "src/lib.rs")), [(1, Kind::Test, "x".into())], "{attr}");
        }
    }

    #[test]
    fn rust_attributes_on_the_line_of_their_item() {
        let src = [
            "#[tokio::main] async fn main() {}",
            "mod plain {",
            "    #[test] fn a() {}",
            "}",
            "#[cfg(test)] mod checks {",
            "    #[test] #[ignore] pub fn b() {}",
            "    #[rstest] #[case([1, 2])] fn c(#[case] v: [u8; 2]) {}",
            "    #[inline] fn helper() {}",
            "    #[test] /* slow */",
            "    fn d() {}",
            "    #[rstest]",
            "    #[case(\"](http://x)\")]",
            "    fn e(#[case] s: &str) {}",
            "}",
        ]
        .join("\n");
        assert_eq!(
            pick(&detect(&src, "src/main.rs")),
            [
                (0, Kind::Main, String::new()),
                (2, Kind::Test, "plain/a".into()),
                (4, Kind::Suite, "checks".into()),
                (5, Kind::Test, "checks/b".into()),
                (6, Kind::Test, "checks/c".into()),
                (9, Kind::Test, "checks/d".into()),
                (12, Kind::Test, "checks/e".into()),
            ]
        );
    }

    #[test]
    fn rust_attributes_that_span_lines() {
        let src = [
            "#[tokio::main(",
            "    flavor = \"current_thread\"",
            ")]",
            "async fn main() {}",
            "#[cfg(test)]",
            "#[allow(",
            "    dead_code,",
            ")]",
            "mod checks {",
            "    #[tokio::test(",
            "        flavor = \"multi_thread\",",
            "        worker_threads = 4",
            "    )]",
            "    async fn a() {}",
            "    #[rstest]",
            "    #[case(",
            "        // ünïcode ]",
            "        Point { x: 1 },",
            "",
            "        [[1, 2], [3, 4]],",
            "    )] #[ignore]",
            "    fn b(#[case] p: Point, #[case] v: [[u8; 2]; 2]) {}",
            "    #[test]",
            "    #[should_panic(",
            "        expected = \"no\"",
            "    )] fn c() {}",
            "    #[allow(",
            "        dead_code",
            "    )]",
            "    fn helper() {}",
            "    #[test]",
            "    const N: [u8; 2] = [",
            "        1, 2",
            "    ];",
            "    fn not_a_test() {}",
            "}",
        ]
        .join("\n");
        assert_eq!(
            pick(&detect(&src, "src/main.rs")),
            [
                (3, Kind::Main, String::new()),
                (8, Kind::Suite, "checks".into()),
                (13, Kind::Test, "checks/a".into()),
                (21, Kind::Test, "checks/b".into()),
                (25, Kind::Test, "checks/c".into()),
            ]
        );
    }

    #[test]
    fn rust_only_the_marked_function_is_a_test() {
        for src in [
            "#[test]\n#[allow(\n    dead_code\n)] const N: u8 = 1;\nfn helper() {}",
            "#[test] const N: u8 = 1;\nfn helper() {}",
            "#[tokio::test(\nstruct Foo;\nfn helper() {}",
            "m! { ($name:ident) => {\n#[test]\n#[ignore = \"see https://a.dev/1\"]\nfn $name() {}\n}}\nfn helper() {}",
        ] {
            assert!(detect(src, "src/lib.rs").is_empty(), "{src}");
        }
    }

    #[test]
    fn rust_raw_strings_in_attributes() {
        let src = "#[rstest]\n#[case(r#\"a \"b\"#, &[\"b\"])]\nfn a() {}";
        assert_eq!(pick(&detect(src, "src/lib.rs")), [(2, Kind::Test, "a".into())]);
    }

    #[test]
    fn rust_unclosed_attribute_keeps_later_tests() {
        let src = "#[allow(\nfn a() {}\n#[derive(\n#[test]\nfn b() {}\n#[path(\nmod tests {\n#[test]\nfn c() {}\n}";
        assert_eq!(
            pick(&detect(src, "src/lib.rs")),
            [(4, Kind::Test, "b".into()), (6, Kind::Suite, "tests".into()), (8, Kind::Test, "tests/c".into())]
        );
    }

    #[test]
    fn js_describe_chains() {
        let src = [
            "describe('math', () => {",
            "  it('adds', () => {});",
            "  describe(\"nested\", () => {",
            "    test.each([[1]])('n=%i', () => {});",
            "  });",
            "  test.skip(`subs`, () => {});",
            "});",
            "const item = items.find((x) => x);",
            "test('top', () => {});",
        ]
        .join("\n");
        let ts = detect(&src, "src/math.test.ts");
        assert_eq!(
            pick(&ts),
            [
                (0, Kind::Suite, "math".into()),
                (1, Kind::Test, "math/adds".into()),
                (2, Kind::Suite, "math/nested".into()),
                (3, Kind::Test, "math/nested/n=%i".into()),
                (5, Kind::Test, "math/subs".into()),
                (8, Kind::Test, "top".into()),
            ]
        );
        assert_eq!(js_name_pattern(&ts[1]), "^math (?:> )?adds$");
        assert_eq!(js_name_pattern(&ts[3]), "^math (?:> )?nested (?:> )?n=.*$");
        assert_eq!(js_name_pattern(&ts[0]), "^math");
        assert!(detect("test('x', () => {})", "src/math.ts").is_empty());
    }

    #[test]
    fn js_patterns_match_the_names_a_tables_columns_are_printed_in() {
        let pattern = |name: &str| js_name_pattern(&detect(&format!("test.each(t)('{name}', f)"), "a.test.ts")[0]);
        for (name, expected, printed) in [
            ("adds $a", "^adds .*$", "adds 1"),
            ("adds $a and $user.name.", "^adds .* and .*\\.$", "adds 1 and Ann."),
            ("costs ${a} ($b)", "^costs .* \\(.*\\)$", "costs 1 (2)"),
        ] {
            assert_eq!(pattern(name), expected);
            assert!(Regex::new(expected).unwrap().is_match(printed), "{expected}");
        }
        assert_eq!(pattern("costs $ 5"), "^costs \\$ 5$");
    }

    #[test]
    fn python_and_go() {
        let src = "class TestCalc:\n    def test_add(self):\n        pass\ndef test_top():\n    pass\nclass Helper:\n    def test_no(self):\n        pass\nif __name__ == '__main__':\n    main()\n";
        assert_eq!(
            pick(&detect(src, "tests/test_calc.py")),
            [
                (0, Kind::Suite, "TestCalc".into()),
                (1, Kind::Test, "TestCalc/test_add".into()),
                (3, Kind::Test, "test_top".into()),
                (8, Kind::Main, String::new()),
            ]
        );
        let go = "package calc\n\nfunc TestAdd(t *testing.T) {\n\tt.Run(\"zero case\", func(t *testing.T) {})\n}\n";
        assert_eq!(
            pick(&detect(go, "calc_test.go")),
            [(2, Kind::Test, "TestAdd".into()), (3, Kind::Test, "TestAdd/zero_case".into())]
        );
    }

    #[test]
    fn narrows_unittest_configs_to_files_and_dotted_tests() {
        let root = Path::new("/p");
        let mut unittest =
            blank("unittest".into(), "unittest", "unittest", "python3".into(), vec!["-m".into(), "unittest".into()]);
        unittest.is_test = true;
        let mut discover = unittest.clone();
        discover.args.extend(["discover".into(), "-s".into(), "tests".into()]);
        let src = "import unittest\n\nclass TestCalc(unittest.TestCase):\n    def test_add(self):\n        pass\n";
        let rel = "tests/test_calc.py";
        for configs in [vec![unittest], vec![discover]] {
            let c = context_config(root, rel, &configs, src).unwrap();
            assert_eq!(
                (c.kind.as_str(), c.args.as_slice()),
                ("unittest", ["-m", "unittest", rel].map(String::from).as_slice())
            );
            let ts = detect(src, rel);
            let c = target_config(root, &ts[1], rel, &configs, src).unwrap();
            assert_eq!(c.args, ["-m", "unittest", "tests.test_calc.TestCalc.test_add"]);
            let c = target_config(root, &ts[0], rel, &configs, src).unwrap();
            assert_eq!(c.args, ["-m", "unittest", "tests.test_calc.TestCalc"]);
        }
    }

    #[test]
    fn narrows_cargo_test_configs() {
        let root = Path::new("/p");
        let mut test = blank("cargo:test".into(), "test", "cargo", "cargo".into(), vec!["test".into()]);
        test.is_test = true;
        let configs = vec![test];
        let src = "#[cfg(test)]\nmod tests {\n    #[test]\n    fn adds() {}\n}\n";
        let ts = detect(src, "src/math.rs");
        let c = target_config(root, &ts[1], "src/math.rs", &configs, src).unwrap();
        assert_eq!(c.args, ["test", "--", "math::tests::adds", "--exact"]);
        let c = target_config(root, &ts[0], "src/math.rs", &configs, src).unwrap();
        assert_eq!(c.args, ["test", "--", "math::tests::"]);
    }

    #[test]
    fn a_workspace_member_runs_its_own_tests() {
        let root = Path::new("/p");
        let member = |pkg: &str, dir: &str| {
            let mut c = blank(
                format!("cargo:test:{pkg}"),
                "test",
                "cargo",
                "cargo".into(),
                vec!["test".into(), "-p".into(), pkg.into()],
            );
            c.is_test = true;
            c.extras.module = Some(dir.into());
            c
        };
        let mut workspace = blank("cargo:test".into(), "test", "cargo", "cargo".into(), vec!["test".into()]);
        workspace.is_test = true;
        let configs = vec![member("ide-agent", "crates/ide-agent"), member("ide-mcp", "crates/ide-mcp"), workspace];
        let src = "#[cfg(test)]\nmod tests {\n    #[test]\n    fn adds() {}\n}\n";
        let rel = "crates/ide-mcp/src/stdio.rs";
        let ts = detect(src, rel);
        let c = target_config(root, &ts[1], rel, &configs, src).unwrap();
        assert_eq!(c.args, ["test", "-p", "ide-mcp", "--", "stdio::tests::adds", "--exact"]);
        let c = target_config(root, &ts[1], "src/lib.rs", &configs, src).unwrap();
        assert!(!c.args.iter().any(|a| a == "-p"), "outside every member: the workspace's tests, {:?}", c.args);
    }

    #[test]
    fn cargo_test_args_get_one_separator() {
        let root = Path::new("/p");
        let mut test =
            blank("cargo:test".into(), "test", "cargo", "cargo".into(), vec!["test".into(), "--".into(), "-q".into()]);
        test.is_test = true;
        let configs = vec![test];
        let src = "#[test]\nfn adds() {}\n";
        let ts = detect(src, "tests/math.rs");
        let c = target_config(root, &ts[0], "tests/math.rs", &configs, src).unwrap();
        assert_eq!(c.args, ["test", "--test", "math", "--", "-q", "adds", "--exact"]);
    }

    #[test]
    fn a_line_in_a_body_picks_the_enclosing_target() {
        let names = |src: &str, rel: &str, line: usize| -> Vec<String> {
            enclosing(src, rel, line).iter().map(|t| t.path.join("/")).collect()
        };
        let rust = [
            "#[cfg(test)]",
            "mod tests {",
            "    #[test]",
            "    fn adds(",
            "        x: u8,",
            "    ) {",
            "        let s = \"}\";",
            "        assert!(true);",
            "    }",
            "",
            "    fn helper() {}",
            "}",
        ]
        .join("\n");
        assert_eq!(names(&rust, "src/math.rs", 7), ["math/tests/adds", "math/tests"]);
        assert_eq!(names(&rust, "src/math.rs", 4), ["math/tests/adds", "math/tests"]);
        assert_eq!(names(&rust, "src/math.rs", 10), ["math/tests"]);

        let js = "describe('math', () => {\n  it('adds', () => {\n    expect(1).toBe(1);\n  });\n  it('one', fn);\n  const x = 1;\n});\n";
        assert_eq!(names(js, "src/math.test.ts", 2), ["math/adds", "math"]);
        assert_eq!(names(js, "src/math.test.ts", 5), ["math"]);

        let py = "class TestCalc:\n    def test_add(self):\n        x = 1\n\n        assert x\n    def helper(self):\n        pass\n";
        assert_eq!(names(py, "tests/test_calc.py", 4), ["TestCalc/test_add", "TestCalc"]);
        assert_eq!(names(py, "tests/test_calc.py", 6), ["TestCalc"]);

        let go = "package calc\n\nfunc TestAdd(t *testing.T) {\n\tt.Run(\"zero\", func(t *testing.T) {\n\t\tx := 0\n\t})\n\ty := 1\n}\n";
        assert_eq!(names(go, "calc_test.go", 4), ["TestAdd/zero", "TestAdd"]);
        assert_eq!(names(go, "calc_test.go", 6), ["TestAdd"]);
        assert!(names(go, "calc_test.go", 0).is_empty());
    }

    fn phpunit(command: &str, args: &[&str]) -> RunConfig {
        let mut c =
            blank("phpunit".into(), "PHPUnit", "phpunit", command.into(), args.iter().map(|a| (*a).into()).collect());
        c.is_test = true;
        c
    }

    #[test]
    fn php_unit_test_classes_and_methods() {
        let src = [
            "<?php",
            "namespace App\\Tests;",
            "use PHPUnit\\Framework\\TestCase;",
            "final class CalcTest extends TestCase",
            "{",
            "    public function testAdd(): void {}",
            "    #[Test]",
            "    public function subtracts(): void {}",
            "    /** @test */",
            "    public function multiplies(): void {}",
            "    public function helper(): void {}",
            "    private function testHidden(): void {}",
            "}",
            "class Helper {}",
            "    public function testNotInTestClass() {}",
        ]
        .join("\n");
        let rel = "tests/CalcTest.php";
        let ts = detect(&src, rel);
        assert_eq!(
            pick(&ts),
            [
                (3, Kind::Suite, "CalcTest".into()),
                (5, Kind::Test, "CalcTest/testAdd".into()),
                (7, Kind::Test, "CalcTest/subtracts".into()),
                (9, Kind::Test, "CalcTest/multiplies".into()),
            ]
        );
        assert_eq!(ts[1].name, "CalcTest::testAdd");
        assert!(detect(&src, "src/Calc.php").is_empty());

        let root = Path::new("/p");
        let configs = vec![phpunit("vendor/bin/phpunit", &[])];
        let c = target_config(root, &ts[1], rel, &configs, &src).unwrap();
        assert_eq!(c.args, ["--filter", "/(CalcTest::testAdd( with data set .*)?)$/", rel]);
        assert_eq!(c.command, "vendor/bin/phpunit");
        let c = target_config(root, &ts[0], rel, &configs, &src).unwrap();
        assert_eq!(c.args, ["--filter", "/(CalcTest::.*)$/", rel]);

        let capitalized = "<?php\nfinal class CalcTest extends TestCase\n{\n    #[Test]\n    public function Subtracts(): void {}\n}\n";
        let ts = detect(capitalized, rel);
        let c = target_config(root, &ts[1], rel, &configs, capitalized).unwrap();
        assert_eq!(c.args, ["--filter", "/(CalcTest::Subtracts( with data set .*)?)$/", rel]);
    }

    #[test]
    fn phpunit_final_methods_keep_their_test_markers() {
        let src = [
            "<?php",
            "class CalcTest {",
            "    #[Test]",
            "    final public function adds() {}",
            "    public function helper() {}",
            "    /** @test */",
            "    public final function subtracts() {}",
            "    static final public function testMultiply()",
            "    {",
            "    }",
            "    #[\\PHPUnit\\Framework\\Attributes\\Test]",
            "    public static final function divides() {}",
            "    #[Test]",
            "    final protected function hidden() {}",
            "    public function other() {}",
            "    /** @test */",
            "    static private function testPrivate() {}",
            "    public function another() {}",
            "    #[Test]",
            "    final function implicit() {}",
            "    public function afterImplicit() {}",
            "    /** @test */",
            "    final const RATE = 1;",
            "    public function afterConstant() {}",
            "}",
        ]
        .join("\r\n");
        let rel = "tests/CalcTest.php";
        let targets = detect(&src, rel);
        assert_eq!(
            pick(&targets),
            [
                (1, Kind::Suite, "CalcTest".into()),
                (3, Kind::Test, "CalcTest/adds".into()),
                (6, Kind::Test, "CalcTest/subtracts".into()),
                (7, Kind::Test, "CalcTest/testMultiply".into()),
                (11, Kind::Test, "CalcTest/divides".into()),
                (19, Kind::Test, "CalcTest/implicit".into()),
            ]
        );
        let configs = [phpunit("vendor/bin/phpunit", &[])];
        let run = target_config(Path::new("/p"), &targets[1], rel, &configs, &src).unwrap();
        assert_eq!(run.args, ["--filter", "/(CalcTest::adds( with data set .*)?)$/", rel]);
    }

    #[test]
    fn phpunit_methods_without_a_modifier_or_after_an_attribute() {
        let src = [
            "<?php",
            "class CalcTest extends TestCase",
            "{",
            "    function testImplicit() { $this->assertSame('}', close()); }",
            "    static function testStatic() {}",
            "    #[Test] public function attribute() {}",
            "    #[Test] #[TestWith([1, 'a]'])] function attributes(int $a, string $b) {}",
            "    /** @test */ function documented() {}",
            "    #[Test] private function hidden() {}",
            "    function afterHidden() {}",
            "    public function testNested()",
            "    {",
            "        function testInner() {}",
            "        $source = <<<PHP",
            "class Generated {",
            "    public function testGenerated() {}",
            "PHP;",
            "        new class { function testAnonymous() {} };",
            "        new class {",
            "            function testInAnonymous() {}",
            "        };",
            "    }",
            "    /*",
            "    function testCommented() {}",
            "    */",
            "    function testLast() {}",
            "}",
            "function testTopLevel() {}",
            "final class EmptyTest extends TestCase {}",
            "function testAfterEmpty() {}",
        ]
        .join("\n");
        assert_eq!(
            pick(&detect(&src, "tests/CalcTest.php")),
            [
                (1, Kind::Suite, "CalcTest".into()),
                (3, Kind::Test, "CalcTest/testImplicit".into()),
                (4, Kind::Test, "CalcTest/testStatic".into()),
                (5, Kind::Test, "CalcTest/attribute".into()),
                (6, Kind::Test, "CalcTest/attributes".into()),
                (7, Kind::Test, "CalcTest/documented".into()),
                (10, Kind::Test, "CalcTest/testNested".into()),
                (25, Kind::Test, "CalcTest/testLast".into()),
                (28, Kind::Suite, "EmptyTest".into()),
            ]
        );
    }

    #[test]
    fn phpunit_markers_and_methods_around_generated_code_and_html() {
        let src = [
            "<?php",
            "class PageTest extends TestCase {",
            "    public function testGenerates() {",
            "        $code = <<<'PHP'",
            "    #[Test]",
            "    /** @test */",
            "    public function generated() {}",
            "PHP;",
            "    }",
            "    public function helper() {}",
            "    /*",
            "    #[Test]",
            "    public function old() {}",
            "    */",
            "    public static function provider() {}",
            "    public function testHtml() { ?>",
            "        <p>Don't panic {</p>",
            "    <?php }",
            "    public function testAfterHtml() {}",
            "    #[Test]",
            "    #[TestWith([",
            "        [1],",
            "    ])]",
            "    function rows(array $row) {}",
            "    #[TestWith([[1, 2], 3])] function testSum(array $a, int $b) {}",
            "}",
            "interface Named {",
            "    function testName();",
            "}",
        ]
        .join("\n");
        assert_eq!(
            pick(&detect(&src, "tests/PageTest.php")),
            [
                (1, Kind::Suite, "PageTest".into()),
                (2, Kind::Test, "PageTest/testGenerates".into()),
                (15, Kind::Test, "PageTest/testHtml".into()),
                (18, Kind::Test, "PageTest/testAfterHtml".into()),
                (23, Kind::Test, "PageTest/rows".into()),
                (24, Kind::Test, "PageTest/testSum".into()),
            ]
        );
    }

    #[test]
    fn phpunit_line_comments_end_at_a_closing_tag_and_classes_at_their_brace() {
        let src = [
            "<?php",
            "class PageTest extends TestCase {",
            "    public function testStyles() { // styles ?>",
            "        <style>",
            "        #id {",
            "            color: red;",
            "        }",
            "        </style>",
            "    <?PHP # end ?>",
            "    <p>Don't</p>",
            "    <?php }",
            "    // Really? Yes",
            "    public function testAfterStyles() {}",
            "}",
            "final class EmptyTest extends TestCase { use Helpers; }",
            "interface Named {",
            "    function testName();",
            "}",
        ]
        .join("\n");
        assert_eq!(
            pick(&detect(&src, "tests/PageTest.php")),
            [
                (1, Kind::Suite, "PageTest".into()),
                (2, Kind::Test, "PageTest/testStyles".into()),
                (12, Kind::Test, "PageTest/testAfterStyles".into()),
                (14, Kind::Suite, "EmptyTest".into()),
            ]
        );
    }

    #[test]
    fn pest_tests_and_describe_blocks() {
        let src = [
            "<?php",
            "",
            "test('adds numbers', function () {",
            "    expect(1 + 1)->toBe(2);",
            "});",
            "",
            "it(\"handles \\\"quoted\\\" names\", fn () => true);",
            "",
            "describe('division', function () {",
            "    it('divides', function () {",
            "        expect(4 / 2)->toBe(2);",
            "    });",
            "",
            "    describe('by zero', function () {",
            "        test('throws', fn () => true);",
            "    });",
            "});",
            "",
            "it('doubles', function (int $n) {",
            "    expect($n * 2)->toBe($n + $n);",
            "})->with([1, 2, 3]);",
            "// it('is commented out')",
        ]
        .join("\n");
        let rel = "tests/Unit/MathTest.php";
        let ts = detect(&src, rel);
        assert_eq!(
            pick(&ts),
            [
                (2, Kind::Test, "adds numbers".into()),
                (6, Kind::Test, "it handles \"quoted\" names".into()),
                (8, Kind::Suite, "division".into()),
                (9, Kind::Test, "division/it divides".into()),
                (13, Kind::Suite, "division/by zero".into()),
                (14, Kind::Test, "division/by zero/throws".into()),
                (18, Kind::Test, "it doubles".into()),
            ]
        );
        assert_eq!(ts[3].name, "division → it divides");
        assert!(detect(&src, "src/Math.php").is_empty());

        let root = Path::new("/p");
        let configs = vec![phpunit("vendor/bin/pest", &[])];
        let run = |line: usize| {
            let t = ts.iter().find(|t| t.line == line).unwrap();
            target_config(root, t, rel, &configs, &src).unwrap()
        };
        assert_eq!(run(2).args, ["--filter", "/::adds numbers( with data set .*)?$/", rel]);
        assert_eq!(run(14).args, ["--filter", "/::`division` → `by zero` → throws( with data set .*)?$/", rel]);
        assert_eq!(run(18).args[1], "/::it doubles( with data set .*)?$/");
        assert_eq!(run(18).command, "vendor/bin/pest");
        assert_eq!(run(8).args[1], "/::`division` → /");
        assert_eq!(run(13).args[1], "/::`division` → `by zero` → /");
    }

    #[test]
    fn php_unit_classes_and_pest_tests_share_a_file() {
        let src = [
            "<?php",
            "final class CalcTest extends TestCase",
            "{",
            "    public function testAdd() {}",
            "}",
            "test('x', fn () => 1);",
        ]
        .join("\n");
        assert_eq!(
            pick(&detect(&src, "tests/CalcTest.php")),
            [
                (1, Kind::Suite, "CalcTest".into()),
                (3, Kind::Test, "CalcTest/testAdd".into()),
                (5, Kind::Test, "x".into())
            ]
        );
    }

    #[test]
    fn phpunit_run_points_keep_option_values_when_replacing_paths_and_filters() {
        let root = Path::new("/p");
        let src = "<?php\nclass OrderTest extends TestCase {\n    public function testTotal() {}\n}\n";
        let rel = "tests/OrderTest.php";
        let options = [
            "vendor/bin/phpunit",
            "-d",
            "memory_limit=512M",
            "--coverage-filter",
            "src",
            "--coverage-cobertura",
            "my report.xml",
            "--coverage-html=build/html",
            "--log-junit",
            "report.xml",
        ];
        let mut args = options.to_vec();
        args.extend(["--filter", "old", "--coverage-text", "tests"]);
        let configs = [phpunit("php", &args)];
        let file = context_config(root, rel, &configs, src).unwrap();
        let mut expected = options.to_vec();
        expected.extend(["--filter", "old", "--coverage-text", rel]);
        assert_eq!(file.args, expected);
        let targets = detect(src, rel);
        let method = target_config(root, &targets[1], rel, &configs, src).unwrap();
        let mut expected = options.to_vec();
        expected.extend(["--coverage-text", "--filter", "/(OrderTest::testTotal( with data set .*)?)$/", rel]);
        assert_eq!(method.args, expected);
    }

    #[test]
    fn narrows_phpunit_configs_to_files_and_filters() {
        let root = Path::new("/p");
        let src = "<?php\nit('converts km/h to m/s', fn () => true);\n";
        let rel = "tests/SpeedTest.php";
        let ts = detect(src, rel);
        let mut composer = blank("composer:test".into(), "composer test", "composer", "composer".into(), Vec::new());
        composer.is_test = true;
        let named_config = phpunit("vendor/bin/pest", &["--configuration", "phpunit.dist.xml"]);
        let configs = vec![composer, named_config];
        let c = context_config(root, rel, &configs, src).unwrap();
        assert_eq!(c.args, ["--configuration", "phpunit.dist.xml", rel]);
        let c = target_config(root, &ts[0], rel, &configs, src).unwrap();
        assert_eq!(
            c.args,
            [
                "--configuration",
                "phpunit.dist.xml",
                "--filter",
                "/::it converts km\\/h to m\\/s( with data set .*)?$/",
                rel
            ]
        );
        // A runner under `php` keeps its place; the command's own filter and paths give way.
        let configs = vec![phpunit("php", &["vendor/bin/phpunit", "--filter", "slow", "tests"])];
        let c = target_config(root, &ts[0], rel, &configs, src).unwrap();
        assert_eq!(
            c.args,
            ["vendor/bin/phpunit", "--filter", "/::it converts km\\/h to m\\/s( with data set .*)?$/", rel]
        );
        // PHP's own options stay ahead of the runner.
        let configs = vec![phpunit("php", &["-d", "memory_limit=1G", "vendor/bin/phpunit", "tests"])];
        let c = context_config(root, rel, &configs, src).unwrap();
        assert_eq!(c.args, ["-d", "memory_limit=1G", "vendor/bin/phpunit", rel]);
        // A test directory named `phpunit` is not the runner.
        let configs = vec![phpunit("vendor/bin/phpunit", &["tests/phpunit"])];
        let c = context_config(root, rel, &configs, src).unwrap();
        assert_eq!(c.args, [rel]);
        // A wrapper takes PHPUnit's options, not PHP's.
        let configs = vec![phpunit("vendor/bin/simple-phpunit", &["-c", "ci.xml", "tests/phpunit"])];
        let c = context_config(root, rel, &configs, src).unwrap();
        assert_eq!(c.args, ["-c", "ci.xml", rel]);
        // Only `*Test.php` files run as a whole; another PHP file under `tests/` keeps its run points.
        assert!(context_config(root, "tests/Pest.php", &configs, src).is_none());
    }

    #[test]
    fn a_line_in_a_php_body_picks_the_enclosing_test() {
        let src = [
            "<?php",
            "final class CalcTest extends TestCase",
            "{",
            "    public function testAdd(): void",
            "    {",
            "        $brace = '}';",
            "        self::assertSame(2, 1 + 1);",
            "    }",
            "",
            "    public function helper(): void",
            "    {",
            "        $x = 1;",
            "    }",
            "}",
            "describe('formats {braces}', function () {",
            "    it('keeps https://example.com links', function () {",
            "        expect(1)->toBe(1);",
            "    });",
            "    it('is short', fn () => true);",
            "    $after = 1;",
            "});",
        ]
        .join("\n");
        let names = |line: usize| -> Vec<String> {
            enclosing(&src, "tests/CalcTest.php", line).iter().map(|t| t.path.join("/")).collect()
        };
        assert_eq!(names(5), ["CalcTest/testAdd", "CalcTest"]);
        assert_eq!(names(6), ["CalcTest/testAdd", "CalcTest"]);
        assert_eq!(names(11), ["CalcTest"]);
        assert_eq!(names(16), ["formats {braces}/it keeps https://example.com links", "formats {braces}"]);
        assert_eq!(names(18), ["formats {braces}/it is short", "formats {braces}"]);
        assert_eq!(names(19), ["formats {braces}"]);
    }

    #[test]
    fn a_named_pest_arch_test_runs_from_its_chain() {
        let src = [
            "<?php",
            "/*",
            "arch('disabled');",
            "*/",
            "arch()->expect(Parcel::class)->toBeFinal();",
            "arch($description);",
            "arch('objects ' . $suffix);",
            "arch(\"rules for $model\");",
            "$policy->arch('method');",
            "// arch('disabled');",
            "describe('shipping', function () {",
            "    arch",
            "    (",
            "        \"objects [final]\"",
            "    )",
            "        ->expect([Parcel::class, Tariff::class])",
            "        ->toBeFinal();",
            "});",
        ]
        .join("\r\n");
        let rel = "tests/ArchTest.php";
        assert_eq!(
            pick(&detect(&src, rel)),
            [(10, Kind::Suite, "shipping".into()), (11, Kind::Test, "shipping/objects [final]".into())]
        );
        let targets = enclosing(&src, rel, 16);
        let configs = vec![phpunit("vendor/bin/pest", &[])];
        let run = target_config(Path::new("/p"), &targets[0], rel, &configs, &src).unwrap();
        assert_eq!(run.args, ["--filter", "/::`shipping` → objects \\[final\\]( with data set .*)?$/", rel]);
        assert_eq!(enclosing(&src, rel, 17).len(), 1);
    }

    #[test]
    fn pest_arch_requires_a_literal_filter_outside_php_document_strings() {
        let src = [
            "<?php",
            "$example = <<<'EXAMPLE'",
            "    EXAMPLE_more",
            "    describe('inactive', function () {",
            "    arch('example');",
            "    EXAMPLE;",
            "arch('after nowdoc');",
            "$help = <<<\"TEXT\"",
            "Don't remove the object",
            "TEXT;",
            "arch('after heredoc');",
            "$body = <<<RULE",
            "    \"",
            "    arch('sample');",
            "    RULE;",
            "arch('visible');",
            r#"arch("a\tb");"#,
            r#"arch("hex\x20escape");"#,
            r#"arch("unicode\u{20}escape");"#,
            r#"arch("keeps \"quotes\", \$ and \\t");"#,
            r#"arch('a\tb');"#,
        ]
        .join("\r\n");
        assert_eq!(
            pick(&detect(&src, "tests/ArchTest.php")),
            [
                (6, Kind::Test, "after nowdoc".into()),
                (10, Kind::Test, "after heredoc".into()),
                (15, Kind::Test, "visible".into()),
                (19, Kind::Test, r#"keeps "quotes", $ and \t"#.into()),
                (20, Kind::Test, r"a\tb".into()),
            ]
        );
    }

    #[test]
    fn a_pest_arch_body_ends_after_a_heredoc_with_unmatched_quotes() {
        let src = [
            "<?php",
            "arch('rules', function () {",
            "    $help = <<<TEXT",
            "    Don't close the block here: });",
            "    TEXT;",
            "    expect(Parcel::class)->toBeFinal();",
            "})->group('shipping');",
            "$after = 1;",
        ]
        .join("\r\n");
        let rel = "tests/ArchTest.php";
        assert_eq!(enclosing(&src, rel, 6)[0].name, "rules");
        assert!(enclosing(&src, rel, 7).is_empty());
    }

    #[test]
    fn a_pest_test_runs_on_over_its_chained_calls() {
        let src = [
            "<?php",
            "it('rates a parcel', function (int $grams, int $cents) {",
            "    expect(rate($grams))->toBe($cents);",
            "})",
            "    ->with([",
            "        [1000, 430],",
            "        [4800, 1250],",
            "    ]);",
            "",
            "describe('customs', function () {",
            "    it('clears a small purchase', fn () => true);",
            "})",
            "    ->with(['eu', 'us'])",
            "    ->skip();",
            "it('weighs a parcel', function (int $grams) {",
            "    expect($grams)->toBeGreaterThan(0);",
            "})->with('weights');",
            "$after = 1;",
        ]
        .join("\n");
        let names = |line: usize| -> Vec<String> {
            enclosing(&src, "tests/RateTest.php", line).iter().map(|t| t.path.join("/")).collect()
        };
        assert_eq!(names(4), ["it rates a parcel"]);
        assert_eq!(names(5), ["it rates a parcel"]);
        assert_eq!(names(7), ["it rates a parcel"]);
        assert!(names(8).is_empty());
        assert_eq!(names(12), ["customs"]);
        assert_eq!(names(13), ["customs"]);
        assert_eq!(names(16), ["it weighs a parcel"]);
        assert!(names(17).is_empty());
    }

    #[test]
    fn a_pest_chain_with_multiline_arguments_stays_inside_the_test() {
        let src = [
            "<?php",
            "it('bills each parcel', function (int $grams) {",
            "    expect($grams)->toBeGreaterThan(0);",
            "})->with(",
            "    [200, 450]",
            ");",
            "",
            "it('sorts parcels',",
            "    function () {",
            "        expect(1)->toBe(1);",
            "    }",
            ")->group('shipping');",
            "",
            "it('another test', fn () => expect(2)->toBe(2));",
        ]
        .join("\n");
        let rel = "tests/Shipping/ChainTest.php";
        for (line, name) in [(4, "it bills each parcel"), (5, "it bills each parcel"), (11, "it sorts parcels")] {
            let targets = enclosing(&src, rel, line);
            assert_eq!(targets.first().map(|t| t.name.as_str()), Some(name), "line {line}");
        }
        assert!(enclosing(&src, rel, 6).is_empty());
        assert!(enclosing(&src, rel, 12).is_empty());
    }

    #[test]
    fn pest_ignores_delimiters_in_strings_and_comments() {
        let src = [
            "<?php",
            "test('quoted );', function () {",
            "    /*",
            "    });",
            "    */",
            r#"    echo "\"});"; // });"#,
            "})->with(",
            "    # );",
            "    ['a', 'b']",
            ");",
            "$after = 1;",
        ]
        .join("\n");
        let rel = "tests/QuotedTest.php";
        let targets = enclosing(&src, rel, 8);
        assert_eq!(targets.first().map(|t| t.name.as_str()), Some("quoted );"));
        assert!(enclosing(&src, rel, 10).is_empty());
    }

    #[test]
    fn a_line_of_a_php_test_file_runs_its_test_or_the_whole_file() {
        let root = Path::new("/p");
        let src = "<?php\n\nuse PHPUnit\\Framework\\TestCase;\n\nfinal class CalcTest extends TestCase\n{\n    public function testAdd(): void\n    {\n        self::assertSame(2, 1 + 1);\n    }\n}\n";
        let rel = "tests/CalcTest.php";
        let configs = vec![phpunit("vendor/bin/phpunit", &[])];
        // As `config_from_code_location` resolves a line.
        let at = |line: usize| {
            enclosing(src, rel, line)
                .iter()
                .find_map(|t| target_config(root, t, rel, &configs, src))
                .or_else(|| context_config(root, rel, &configs, src))
                .unwrap()
        };
        assert_eq!(at(2).args, [rel]);
        assert_eq!(at(8).args, ["--filter", "/(CalcTest::testAdd( with data set .*)?)$/", rel]);
    }

    #[test]
    fn phpunit_args_replace_the_filter_and_keep_the_runner_and_options() {
        let args: Vec<String> =
            ["vendor/bin/phpunit.phar", "-c", "phpunit.dist.xml", "--filter=old", "tests"].map(String::from).to_vec();
        assert_eq!(
            phpunit_args("php", &args, "tests/CalcTest.php".into(), Some("/(CalcTest::.*)$/".into())),
            [
                "vendor/bin/phpunit.phar",
                "-c",
                "phpunit.dist.xml",
                "--filter",
                "/(CalcTest::.*)$/",
                "tests/CalcTest.php"
            ]
        );
        assert_eq!(
            phpunit_args("php", &args, "tests/CalcTest.php".into(), None),
            ["vendor/bin/phpunit.phar", "-c", "phpunit.dist.xml", "--filter=old", "tests/CalcTest.php"]
        );
    }

    #[test]
    fn a_php_test_file_with_crlf_line_ends_has_the_same_run_points() {
        let src = "<?php\nfinal class CalcTest extends TestCase\n{\n    public function testAdd() {}\n}\ndescribe('parcel', function () {\n    it('weighs', fn () => true);\n});\n";
        let lf = detect(src, "tests/CalcTest.php");
        assert_eq!(lf.len(), 4);
        assert_eq!(detect(&src.replace('\n', "\r\n"), "tests/CalcTest.php"), lf);
    }

    #[test]
    fn a_php_test_keeps_the_run_target_and_environment_of_its_configuration() {
        let root = Path::new("/p");
        let mut base = phpunit("vendor/bin/pest", &[]);
        base.extras.target = Some("compose:app".into());
        base.extras.env_files = vec!["tests/.env".into()];
        base.env.insert("APP_ENV".into(), "testing".into());
        let src = "<?php\nit('weighs a parcel', fn () => true);\n";
        let rel = "tests/ParcelTest.php";
        let c = target_config(root, &detect(src, rel)[0], rel, &[base.clone()], src).unwrap();
        assert_eq!(c.extras.target, base.extras.target);
        assert_eq!(c.extras.env_files, base.extras.env_files);
        assert_eq!(c.env, base.env);
    }
}
