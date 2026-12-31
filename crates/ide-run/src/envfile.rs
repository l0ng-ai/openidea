//! `.env` files ("Paths to .env files" / EnvFile): `KEY=value` lines, `export`
//! prefixes, `#` comments, single- and double-quoted values (escapes in double
//! quotes) and `${VAR}` references to earlier variables or the base environment;
//! `${VAR:-default}` gives the default when the variable is unset or empty.

use std::collections::BTreeMap;

/// Give a Windows launch one PATH key regardless of how each source spells it.
pub(crate) fn path_key(key: &str) -> &str {
    if cfg!(windows) && key.eq_ignore_ascii_case("PATH") { "PATH" } else { key }
}

/// The characters a backslash escapes in double quotes; before any other one it is part of the value,
/// as in `"^\d+$"` and `"C:\Users"`.
const ESCAPED: &str = "ntr\\\"'$`\n";
/// The default of a `${VAR:-default}` reference can also escape braces, so `\}` doesn't close it.
const ESCAPED_IN_DEFAULT: &str = "ntr\\\"'$`\n{}";

/// Parses `text`; `lookup` resolves `${VAR}` / `$VAR` not defined earlier in the file.
pub fn parse(text: &str, lookup: &dyn Fn(&str) -> Option<String>) -> Vec<(String, String)> {
    parse_with_keys(text, lookup, |key| key)
}

fn parse_with_keys(
    text: &str,
    lookup: &dyn Fn(&str) -> Option<String>,
    normalize: fn(&str) -> &str,
) -> Vec<(String, String)> {
    let mut out: Vec<(String, String)> = Vec::new();
    let mut lines = text.lines();
    while let Some(raw) = lines.next() {
        let line = raw.trim_start_matches('\u{feff}').trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let line = line.strip_prefix("export ").map(str::trim_start).unwrap_or(line);
        let Some((key, after)) = line.split_once('=') else { continue };
        let key = normalize(key.trim());
        if key.is_empty() || key.contains(char::is_whitespace) {
            continue;
        }
        let rest = after.trim_start();
        let value = if let Some(body) = rest.strip_prefix('\'') {
            quoted(body, '\'', &mut lines).unwrap_or_else(|| rest.to_owned())
        } else if let Some(body) = rest.strip_prefix('"') {
            let v = quoted(body, '"', &mut lines).unwrap_or_else(|| rest.to_owned());
            expand(&v, ESCAPED, &out, lookup, normalize)
        } else {
            // A `#` after white space starts a comment, also when there is no value before it.
            let comment = after.match_indices('#').find(|(i, _)| after[..*i].ends_with(char::is_whitespace));
            let v = comment.map_or(after, |(i, _)| &after[..i]);
            expand(v.trim(), "", &out, lookup, normalize)
        };
        out.retain(|(k, _)| k != key);
        out.push((key.to_owned(), value));
    }
    out
}

/// The body of a quoted value up to the closing `quote`, which may be on a later line.
/// Without one, `lines` stays where it was.
fn quoted(first: &str, quote: char, lines: &mut std::str::Lines<'_>) -> Option<String> {
    let mut text = first.to_owned();
    let mut rest = lines.clone();
    loop {
        let mut escaped = false;
        for (i, c) in text.char_indices() {
            if quote == '"' && c == '\\' && !escaped {
                escaped = true;
                continue;
            }
            if c == quote && !escaped {
                *lines = rest;
                return Some(text[..i].to_owned());
            }
            escaped = false;
        }
        text.push('\n');
        text.push_str(rest.next()?);
    }
}

/// Resolves references in `value` and decodes a backslash before one of `escapes`, so `\$` stays a literal `$`.
fn expand(
    value: &str,
    escapes: &str,
    earlier: &[(String, String)],
    lookup: &dyn Fn(&str) -> Option<String>,
    normalize: fn(&str) -> &str,
) -> String {
    let resolve = |name: &str| {
        let name = normalize(name);
        earlier
            .iter()
            .rev()
            .find(|(k, _)| k == name)
            .map(|(_, v)| v.clone())
            .or_else(|| lookup(name))
            .unwrap_or_default()
    };
    let mut out = String::with_capacity(value.len());
    let bytes = value.as_bytes();
    let mut i = 0;
    while i < value.len() {
        if bytes[i] == b'\\'
            && let Some(c) = value[i + 1..].chars().next()
            && escapes.contains(c)
        {
            out.push(match c {
                'n' => '\n',
                't' => '\t',
                'r' => '\r',
                other => other,
            });
            i += 1 + c.len_utf8();
            continue;
        }
        if bytes[i] == b'$' {
            if bytes.get(i + 1) == Some(&b'{')
                && let Some((name, default, len)) = braced(&value[i + 2..], !escapes.is_empty())
            {
                let mut resolved = resolve(name);
                if resolved.is_empty()
                    && let Some(default) = default
                {
                    let escapes = if escapes.is_empty() { "" } else { ESCAPED_IN_DEFAULT };
                    resolved = expand(default, escapes, earlier, lookup, normalize);
                }
                out.push_str(&resolved);
                i += 2 + len;
                continue;
            }
            let name_len = value[i + 1..].bytes().take_while(|b| b.is_ascii_alphanumeric() || *b == b'_').count();
            // No variable name starts with a digit: the `$1` of `pa$123` is text.
            if name_len > 0 && !bytes[i + 1].is_ascii_digit() {
                out.push_str(&resolve(&value[i + 1..i + 1 + name_len]));
                i += name_len + 1;
                continue;
            }
        }
        let c = value[i..].chars().next().unwrap_or_default();
        out.push(c);
        i += c.len_utf8();
    }
    out
}

/// Reads `NAME}` or `NAME:-default}` after a `${`: the name, the default and the length with the
/// closing brace. References in the default have braces of their own.
fn braced(text: &str, escapes: bool) -> Option<(&str, Option<&str>, usize)> {
    let end = text.find('}')?;
    let Some((name, _)) = text[..end].split_once(":-") else {
        return Some((&text[..end], None, end + 1));
    };
    let start = name.len() + 2;
    let bytes = text.as_bytes();
    let mut depth = 0;
    let mut i = start;
    while i < bytes.len() {
        match bytes[i] {
            b'\\' if escapes => i += 1,
            b'$' if bytes.get(i + 1) == Some(&b'{') => {
                depth += 1;
                i += 1;
            }
            b'}' if depth == 0 => return Some((name, Some(&text[start..i]), i + 1)),
            b'}' => depth -= 1,
            _ => {}
        }
        i += 1;
    }
    None
}

/// Variables of every file in order (later files win); unreadable files are an error.
pub fn load(
    paths: &[std::path::PathBuf],
    base: &BTreeMap<String, String>,
) -> std::io::Result<BTreeMap<String, String>> {
    load_with_keys(paths, base, |key| key)
}

pub(crate) fn load_for_launch(
    paths: &[std::path::PathBuf],
    base: &BTreeMap<String, String>,
) -> std::io::Result<BTreeMap<String, String>> {
    load_with_keys(paths, base, path_key)
}

fn load_with_keys(
    paths: &[std::path::PathBuf],
    base: &BTreeMap<String, String>,
    normalize: fn(&str) -> &str,
) -> std::io::Result<BTreeMap<String, String>> {
    let mut vars: BTreeMap<String, String> = BTreeMap::new();
    let base_path =
        base.get("PATH").or_else(|| base.iter().find_map(|(key, value)| (normalize(key) == "PATH").then_some(value)));
    for path in paths {
        let text = std::fs::read_to_string(path)
            .map_err(|e| std::io::Error::new(e.kind(), format!("{}: {e}", path.display())))?;
        let lookup =
            |name: &str| vars.get(name).or_else(|| if name == "PATH" { base_path } else { base.get(name) }).cloned();
        let parsed = parse_with_keys(&text, &lookup, normalize);
        vars.extend(parsed);
    }
    Ok(vars)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn none(_: &str) -> Option<String> {
        None
    }

    #[test]
    fn parses_common_forms() {
        let text = "# comment\nA=1\nexport B = two words # trailing\nC='lit $A'\nD=\"x\\ny $A ${B}\"\nE=\"multi\nline\"\n\nbad line\nF=\n";
        let v = parse(text, &none);
        let get = |k: &str| v.iter().find(|(n, _)| n == k).map(|(_, v)| v.as_str());
        assert_eq!(get("A"), Some("1"));
        assert_eq!(get("B"), Some("two words"));
        assert_eq!(get("C"), Some("lit $A"));
        assert_eq!(get("D"), Some("x\ny 1 two words"));
        assert_eq!(get("E"), Some("multi\nline"));
        assert_eq!(get("F"), Some(""));
        assert_eq!(v.len(), 6);
    }

    #[test]
    fn a_comment_after_white_space_is_not_part_of_the_value() {
        let text = concat!(
            "EMPTY= # optional\n",
            "SPACED =  # optional\n",
            "TAB=8080\t# port\n",
            "TWO=a # b # c\n",
            "COLOR=#fff\n",
            "ANCHOR=/docs#top\n",
        );
        let v = parse(text, &none);
        let v: Vec<_> = v.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect();
        let expected =
            [("EMPTY", ""), ("SPACED", ""), ("TAB", "8080"), ("TWO", "a"), ("COLOR", "#fff"), ("ANCHOR", "/docs#top")];
        assert_eq!(v, expected);
    }

    #[test]
    fn references_fall_back_to_base() {
        let v = parse("P=$HOME/bin:${MISSING}x", &|n| (n == "HOME").then(|| "/h".to_owned()));
        assert_eq!(v, [("P".to_owned(), "/h/bin:x".to_owned())]);
    }

    #[test]
    fn escaped_dollar_in_double_quotes_is_literal() {
        let text = concat!(
            "ss=no\n",
            "PASS=\"p\\$ss\"\n",
            "BRACES=\"\\${ss} $\\{ss}\"\n",
            "BACKSLASH=\"\\\\$ss\"\n",
            "NAME_END=\"$ss\\nx $ss\\_y\"\n",
            "COPY=\"${PASS}\"\n",
            "UNQUOTED=C:\\new\\$ss\n",
            "UNICODE=\"\\é$ss\"\n",
            "SINGLE='p\\$ss'\n",
        );
        let v = parse(text, &none);
        let get = |k: &str| v.iter().find(|(n, _)| n == k).map(|(_, v)| v.as_str());
        assert_eq!(get("PASS"), Some("p$ss"));
        assert_eq!(get("BRACES"), Some("${ss} $\\{ss}"));
        assert_eq!(get("BACKSLASH"), Some("\\no"));
        assert_eq!(get("NAME_END"), Some("no\nx no\\_y"));
        assert_eq!(get("COPY"), Some("p$ss"));
        assert_eq!(get("UNQUOTED"), Some("C:\\new\\no"));
        assert_eq!(get("UNICODE"), Some("\\éno"));
        assert_eq!(get("SINGLE"), Some("p\\$ss"));
    }

    #[test]
    fn a_backslash_that_escapes_nothing_is_kept() {
        let text = concat!(
            "RE=\"^\\d+\\.\\w{2}\\}$\"\n",
            "WIN=\"C:\\Users\\dev\"\n",
            "KNOWN=\"a\\tb\\\\d \\\"q\\\" it\\'s \\`c\\`\"\n",
            "END=\"C:\\Users\\\\\"\n",
            "DEFAULT=\"${DIR:-C:\\Users\\}}\\}\"\n",
            "JSON=\"${DIR:-\\{\\\"a\\\":1\\}}\"\n",
            "NESTED=\"${DIR:-${OTHER:-\\d\\}}}\"\n",
        );
        let v = parse(text, &none);
        let get = |k: &str| v.iter().find(|(n, _)| n == k).map(|(_, v)| v.as_str());
        assert_eq!(get("RE"), Some(r"^\d+\.\w{2}\}$"));
        assert_eq!(get("WIN"), Some(r"C:\Users\dev"));
        assert_eq!(get("KNOWN"), Some("a\tb\\d \"q\" it's `c`"));
        assert_eq!(get("END"), Some(r"C:\Users\"));
        assert_eq!(get("DEFAULT"), Some(r"C:\Users}\}"));
        assert_eq!(get("JSON"), Some(r#"{"a":1}"#));
        assert_eq!(get("NESTED"), Some(r"\d}"));
    }

    #[test]
    fn a_dollar_before_a_digit_is_text() {
        let text = "PW=abc$123\nQUOTED=\"$5 $a1 $_b\"\nBRACED=${1}x\nEND=a$\n";
        let vars = [("a1", "x"), ("_b", "y"), ("123", "no"), ("1", "one")];
        let v = parse(text, &|n| vars.iter().find(|(k, _)| *k == n).map(|(_, v)| (*v).to_owned()));
        let v: Vec<_> = v.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect();
        assert_eq!(v, [("PW", "abc$123"), ("QUOTED", "$5 x y"), ("BRACED", "onex"), ("END", "a$")]);
    }

    #[test]
    fn default_values_replace_unset_or_empty_variables() {
        let text = concat!(
            "SET=8080\n",
            "EMPTY=\n",
            "UNSET_PORT=${PORT:-3000}\n",
            "EMPTY_PORT=${EMPTY:-3000}\n",
            "SET_PORT=${SET:-3000}\n",
            "FROM_BASE=${HOME:-/root}\n",
            "NO_DEFAULT=[${PORT:-}]\n",
            "URL=\"http://${HOST:-localhost}:${SET:-1}/a\"\n",
            "NESTED=${PORT:-${OTHER:-${SET}}}/x\n",
            "SKIPPED=${SET:-${OTHER:-1}}/x\n",
            "NAME=${PORT:-$SET}\n",
            "ESCAPED=\"${PORT:-a\\}\\$SET\\n}b\"\n",
            "BACKSLASH=${DIR:-C:\\}\n",
            "DASHES=${PORT:-a:-b}\n",
            "UNICODE=${PORT:-é}ü\n",
            "SINGLE='${PORT:-3000}'\n",
            "QUOTED=${PORT:-\"3000\"}\n",
        );
        let v = parse(text, &|n| (n == "HOME").then(|| "/h".to_owned()));
        let get = |k: &str| v.iter().find(|(n, _)| n == k).map(|(_, v)| v.as_str());
        assert_eq!(get("UNSET_PORT"), Some("3000"));
        assert_eq!(get("EMPTY_PORT"), Some("3000"));
        assert_eq!(get("SET_PORT"), Some("8080"));
        assert_eq!(get("FROM_BASE"), Some("/h"));
        assert_eq!(get("NO_DEFAULT"), Some("[]"));
        assert_eq!(get("URL"), Some("http://localhost:8080/a"));
        assert_eq!(get("NESTED"), Some("8080/x"));
        assert_eq!(get("SKIPPED"), Some("8080/x"));
        assert_eq!(get("NAME"), Some("8080"));
        assert_eq!(get("ESCAPED"), Some("a}$SET\nb"));
        assert_eq!(get("BACKSLASH"), Some("C:\\"));
        assert_eq!(get("DASHES"), Some("a:-b"));
        assert_eq!(get("UNICODE"), Some("éü"));
        assert_eq!(get("SINGLE"), Some("${PORT:-3000}"));
        assert_eq!(get("QUOTED"), Some("\"3000\""));
    }

    #[test]
    fn an_unclosed_quote_keeps_the_variables_below() {
        let cases = [
            ("A=\"x $BASE\nB=2\n\n# comment\nC=3\n", vec![("A", "\"x b"), ("B", "2"), ("C", "3")]),
            ("A='x $BASE\nB=\"2\"\n", vec![("A", "'x $BASE"), ("B", "2")]),
            ("A=\"C:\\\\dir\\\"\nB=2\n", vec![("A", "\"C:\\dir\""), ("B", "2")]),
            ("A=\"1\n2\"\nB='3\n4'\nC=\"5\nD=6\n", vec![("A", "1\n2"), ("B", "3\n4"), ("C", "\"5"), ("D", "6")]),
            ("A=1\nB=\"", vec![("A", "1"), ("B", "\"")]),
        ];
        for (text, expected) in cases {
            let v = parse(text, &|n| (n == "BASE").then(|| "b".to_owned()));
            let v: Vec<_> = v.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect();
            assert_eq!(v, expected, "{text:?}");
        }
    }

    #[test]
    fn dashes_in_names_and_unclosed_references_are_kept() {
        let v = parse("my-var=1\nA=${my-var}\nB=${my-other}x\nC=${A\nD=${A:-x\nE=${A:-${B}\n", &none);
        let get = |k: &str| v.iter().find(|(n, _)| n == k).map(|(_, v)| v.as_str());
        assert_eq!(get("A"), Some("1"));
        assert_eq!(get("B"), Some("x"));
        assert_eq!(get("C"), Some("${A"));
        assert_eq!(get("D"), Some("${A:-x"));
        assert_eq!(get("E"), Some("${A:-x"));
    }
}
