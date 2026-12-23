//! `.env` files ("Paths to .env files" / EnvFile): `KEY=value` lines, `export`
//! prefixes, `#` comments, single- and double-quoted values (escapes in double
//! quotes) and `${VAR}` references to earlier variables or the base environment.

use std::collections::BTreeMap;

/// Give a Windows launch one PATH key regardless of how each source spells it.
pub(crate) fn path_key(key: &str) -> &str {
    if cfg!(windows) && key.eq_ignore_ascii_case("PATH") { "PATH" } else { key }
}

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
        let Some((key, rest)) = line.split_once('=') else { continue };
        let key = normalize(key.trim());
        if key.is_empty() || key.contains(char::is_whitespace) {
            continue;
        }
        let rest = rest.trim_start();
        let value = if let Some(body) = rest.strip_prefix('\'') {
            quoted(body, '\'', &mut lines).unwrap_or_else(|| rest.to_owned())
        } else if let Some(body) = rest.strip_prefix('"') {
            let v = quoted(body, '"', &mut lines).unwrap_or_else(|| rest.to_owned());
            expand(&v, true, &out, lookup, normalize)
        } else {
            let v = match rest.find(" #") {
                Some(i) => &rest[..i],
                None => rest,
            };
            expand(v.trim_end(), false, &out, lookup, normalize)
        };
        out.retain(|(k, _)| k != key);
        out.push((key.to_owned(), value));
    }
    out
}

/// The body of a quoted value up to the closing `quote`, which may be on a later line.
fn quoted<'a>(first: &str, quote: char, lines: &mut impl Iterator<Item = &'a str>) -> Option<String> {
    let mut text = first.to_owned();
    loop {
        let mut escaped = false;
        for (i, c) in text.char_indices() {
            if quote == '"' && c == '\\' && !escaped {
                escaped = true;
                continue;
            }
            if c == quote && !escaped {
                return Some(text[..i].to_owned());
            }
            escaped = false;
        }
        text.push('\n');
        text.push_str(lines.next()?);
    }
}

/// Resolves references in `value`; `escapes` also decodes backslash escapes, so `\$` stays a literal `$`.
fn expand(
    value: &str,
    escapes: bool,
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
        if escapes
            && bytes[i] == b'\\'
            && let Some(c) = value[i + 1..].chars().next()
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
                && let Some(end) = value[i + 2..].find('}')
            {
                out.push_str(&resolve(&value[i + 2..i + 2 + end]));
                i += end + 3;
                continue;
            }
            let name_len = value[i + 1..].bytes().take_while(|b| b.is_ascii_alphanumeric() || *b == b'_').count();
            if name_len > 0 {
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
        assert_eq!(get("BRACES"), Some("${ss} ${ss}"));
        assert_eq!(get("BACKSLASH"), Some("\\no"));
        assert_eq!(get("NAME_END"), Some("no\nx no_y"));
        assert_eq!(get("COPY"), Some("p$ss"));
        assert_eq!(get("UNQUOTED"), Some("C:\\new\\no"));
        assert_eq!(get("UNICODE"), Some("éno"));
        assert_eq!(get("SINGLE"), Some("p\\$ss"));
    }
}
