use super::{MapperInterface, Named, Param, Positions, ident, skip_comment, skip_string};

#[derive(Clone, Copy)]
struct Token<'a> {
    text: &'a str,
    start: usize,
}

impl<'a> Token<'a> {
    fn name(self) -> &'a str {
        self.text.trim_matches('`')
    }

    fn is_name(self) -> bool {
        self.text.starts_with('`') || self.text.starts_with(|c: char| c.is_alphabetic() || c == '_')
    }

    fn named(self, positions: &mut Positions<'_>) -> Named {
        let start = self.start + usize::from(self.text.starts_with('`'));
        let name = self.name();
        Named { name: name.to_owned(), range: positions.range(start, start + name.len()) }
    }
}

fn skip_block_comment(text: &str) -> usize {
    let mut rest = &text[2..];
    let mut depth = 1;
    while let Some(at) = rest.find(['/', '*']) {
        rest = &rest[at..];
        if let Some(next) = rest.strip_prefix("/*") {
            depth += 1;
            rest = next;
        } else if let Some(next) = rest.strip_prefix("*/") {
            depth -= 1;
            rest = next;
            if depth == 0 {
                return text.len() - rest.len();
            }
        } else {
            rest = &rest[1..];
        }
    }
    text.len()
}

fn tokens(text: &str) -> Vec<Token<'_>> {
    let bytes = text.as_bytes();
    let mut out = Vec::new();
    let mut at = 0;
    while at < text.len() {
        let rest = &text[at..];
        let c = rest.chars().next().unwrap();
        let end = if c.is_whitespace() {
            at += c.len_utf8();
            continue;
        } else if rest.starts_with("//") {
            at = skip_comment(bytes, at);
            continue;
        } else if rest.starts_with("/*") {
            at += skip_block_comment(rest);
            continue;
        } else if let Some(raw) = rest.strip_prefix("\"\"\"") {
            raw.find("\"\"\"").map_or(text.len(), |end| at + end + 6)
        } else if matches!(c, '"' | '\'') {
            skip_string(bytes, at)
        } else if let Some(quoted) = rest.strip_prefix('`') {
            quoted.find('`').map_or(at + 1, |end| at + end + 2)
        } else if ident(c) {
            rest.find(|c| !ident(c)).map_or(text.len(), |end| at + end)
        } else {
            at + c.len_utf8()
        };
        out.push(Token { text: &text[at..end], start: at });
        at = end;
    }
    out
}

fn package(tokens: &[Token<'_>]) -> String {
    let Some(start) = tokens.iter().position(|t| t.text == "package") else { return String::new() };
    let mut parts = Vec::new();
    let mut names = tokens[start + 1..].iter();
    while let Some(name) = names.next().filter(|t| t.is_name()) {
        parts.push(name.name());
        if names.next().map(|t| t.text) != Some(".") {
            break;
        }
    }
    parts.join(".")
}

fn method_name<'a>(tokens: &[Token<'a>]) -> Option<(Token<'a>, usize)> {
    let mut generics = 0usize;
    for (i, t) in tokens.iter().enumerate() {
        match t.text {
            "<" => generics += 1,
            ">" => generics = generics.saturating_sub(1),
            "(" if generics == 0 => {
                let name = *tokens.get(i.checked_sub(1)?)?;
                return name.is_name().then_some((name, i));
            }
            "fun" | "val" | "var" | "interface" | "class" | "object" | "{" | "}" | ";" | "=" => break,
            _ => {}
        }
    }
    None
}

fn parameters(tokens: &[Token<'_>], positions: &mut Positions<'_>) -> Vec<Param> {
    let mut params = Vec::new();
    let mut nested = 0usize;
    let mut generics = 0usize;
    let mut first = 0;
    let mut name = None;
    for (i, t) in tokens.iter().enumerate() {
        match t.text {
            "(" | "[" | "{" => nested += 1,
            ")" if nested == 0 => {
                params.extend(name);
                break;
            }
            ")" | "]" | "}" => nested = nested.saturating_sub(1),
            "<" if nested == 0 => generics += 1,
            ">" if nested == 0 => generics = generics.saturating_sub(1),
            "," if nested == 0 && generics == 0 => {
                params.extend(name.take());
                first = i + 1;
            }
            ":" if nested == 0 && generics == 0 && name.is_none() && i > first => {
                let candidate = tokens[i - 1];
                if !candidate.is_name() || (i >= 2 && tokens[i - 2].text == "@") {
                    continue;
                }
                let explicit = tokens[first..i].windows(3).find_map(|args| match args {
                    [param, open, value] if param.text == "Param" && open.text == "(" => {
                        Some((*value, value.text.strip_prefix('"')?.strip_suffix('"')?))
                    }
                    _ => None,
                });
                let Named { name: label, range } = if let Some((token, label)) = explicit {
                    let start = token.start + 1;
                    Named { name: label.to_owned(), range: positions.range(start, start + label.len()) }
                } else {
                    candidate.named(positions)
                };
                name = Some(Param { name: label, range });
            }
            _ => {}
        }
    }
    params
}

/// Read named interfaces and their direct members. Kotlin's `fun` introduces
/// a declaration even when there are no semicolons or explicit return types.
pub(super) fn parse(text: &str) -> Vec<MapperInterface> {
    if !text.contains("interface") {
        return Vec::new();
    }
    let tokens = tokens(text);
    let package = package(&tokens);
    let mut positions = Positions::new(text);
    let mut output: Vec<MapperInterface> = Vec::new();
    let mut pending = false;
    let mut inside_interface = false;
    let mut braces = 0usize;
    let mut parens = 0usize;
    for (i, t) in tokens.iter().enumerate() {
        match t.text {
            "(" => parens += 1,
            ")" => parens = parens.saturating_sub(1),
            "{" if parens == 0 => {
                if braces == 0 {
                    inside_interface = std::mem::take(&mut pending);
                }
                braces += 1;
            }
            "}" if parens == 0 => {
                braces = braces.saturating_sub(1);
                if braces == 0 {
                    inside_interface = false;
                }
            }
            "interface" if braces == 0 && parens == 0 => {
                if let Some(name) = tokens.get(i + 1).filter(|t| t.is_name()) {
                    let decl = name.named(&mut positions);
                    let name = if package.is_empty() { decl.name.clone() } else { format!("{package}.{}", decl.name) };
                    output.push(MapperInterface { name: Some(name), decl: Some(decl), ..MapperInterface::default() });
                    pending = true;
                }
            }
            "fun" if braces == 1 && parens == 0 && inside_interface => {
                if let Some((name, parens)) = method_name(&tokens[i + 1..]) {
                    let method = name.named(&mut positions);
                    let params = parameters(&tokens[i + parens + 2..], &mut positions);
                    output.last_mut().unwrap().methods.push((method, params));
                }
            }
            "class" | "object" | "fun" | "val" | "var" | "typealias" | ";" if braces == 0 && parens == 0 => {
                pending = false;
            }
            _ => {}
        }
    }
    output
}
