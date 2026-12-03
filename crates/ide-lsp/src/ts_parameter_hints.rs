//! WebStorm's parameter name hints for JavaScript and TypeScript: at literal arguments and at
//! function expressions (`run(function () {}, 2)` shows `task:` and `count:`), not at variables.
//! tsserver offers only "literals" (no functions) or "all", so the servers are asked for all of
//! them and the hints at other arguments are dropped here.

/// Whether the argument starting `rest` gets a parameter name hint.
pub(crate) fn shown_at(rest: &str) -> bool {
    literal(rest) || function(rest)
}

fn ident_char(c: char) -> bool {
    c.is_alphanumeric() || c == '_' || c == '$'
}

/// `rest` starts with the keyword `word` (not a longer identifier).
fn keyword<'a>(rest: &'a str, word: &str) -> Option<&'a str> {
    rest.strip_prefix(word).filter(|after| !after.starts_with(ident_char))
}

/// tsserver's hintable literals: strings, templates, numbers (signed too), booleans, `null`, `undefined`.
fn literal(rest: &str) -> bool {
    let unsigned = rest.strip_prefix(['-', '+']).map_or(rest, str::trim_start);
    let mut chars = unsigned.chars();
    match chars.next() {
        Some('"' | '\'' | '`') => true,
        Some(c) if c.is_ascii_digit() => true,
        Some('.') => chars.next().is_some_and(|c| c.is_ascii_digit()),
        _ => ["true", "false", "null", "undefined"].iter().any(|w| keyword(rest, w).is_some()),
    }
}

/// `function` expressions and arrow functions, `async` or not.
fn function(rest: &str) -> bool {
    let rest = keyword(rest, "async").map_or(rest, str::trim_start);
    if keyword(rest, "function").is_some() {
        return true;
    }
    // `x => …`
    let ident_len = rest.find(|c: char| !ident_char(c)).unwrap_or(rest.len());
    if ident_len > 0 && !rest.starts_with(|c: char| c.is_ascii_digit()) {
        return rest[ident_len..].trim_start().starts_with("=>");
    }
    // `(a, b) => …`, `(): void => …`
    rest.starts_with('(') && arrow_after_parameters(rest)
}

/// `rest` (from `(`) is an arrow function: its parameter list, an optional return type, then `=>`.
fn arrow_after_parameters(rest: &str) -> bool {
    let mut depth = 0usize;
    let mut quote = None;
    let mut chars = rest.char_indices().peekable();
    while let Some((i, c)) = chars.next() {
        if let Some(q) = quote {
            if c == '\\' {
                chars.next();
            } else if c == q {
                quote = None;
            }
            continue;
        }
        match c {
            '"' | '\'' | '`' => quote = Some(c),
            '(' | '[' | '{' | '<' => depth += 1,
            ')' | ']' | '}' | '>' if depth > 0 => {
                // `=>` inside a type (`(f: () => void)`) is not the arrow's.
                if c == '>' && rest[..i].ends_with('=') {
                    depth += 1;
                }
                depth -= 1;
                if depth == 0 && c == ')' {
                    let after = rest[i + 1..].trim_start();
                    return after.starts_with("=>") || (after.starts_with(':') && return_type_then_arrow(&after[1..]));
                }
            }
            _ => {}
        }
    }
    false
}

/// After a return type's `:`: `=>` before the argument ends (`,` or `)` outside brackets).
fn return_type_then_arrow(rest: &str) -> bool {
    let mut depth = 0usize;
    let mut prev = ' ';
    for c in rest.chars() {
        match c {
            '(' | '[' | '{' | '<' => depth += 1,
            '>' if prev == '=' && depth == 0 => return true,
            ')' | ']' | '}' | '>' if depth > 0 => depth -= 1,
            ',' | ')' | ';' if depth == 0 => return false,
            _ => {}
        }
        prev = c;
    }
    false
}

#[cfg(test)]
mod tests {
    use super::shown_at;

    #[test]
    fn literals_and_functions_get_hints_other_arguments_do_not() {
        let shown = [
            "2)",
            "-1, 2)",
            "+ 1.5)",
            ".5)",
            "0x1f)",
            "'a')",
            "\"a\")",
            "`a${b}`)",
            "true)",
            "false)",
            "null)",
            "undefined)",
            "function () {}, 2)",
            "async function named() {})",
            "() => {})",
            "async () => 1)",
            "x => x * 2)",
            "async x => x)",
            "(a, b) => a + b)",
            "(a: number, { b }: Opts) => a)",
            "(f: () => void) => f())",
            "(): void => {})",
            "(): Promise<Map<string, number>> => load())",
            "(\n  a,\n  b,\n) => a)",
        ];
        for arg in shown {
            assert!(shown_at(arg), "{arg:?} should get a hint");
        }
        let hidden = [
            "start, withTime)",
            "withTime)",
            "trueish)",
            "nullable)",
            "functionName)",
            "asyncTask)",
            "(a))",
            "(1 + 2))",
            "(a, b), c)",
            "-x)",
            "{ a: 1 })",
            "[1, 2])",
            "new Date())",
            "foo(1))",
            "a.b)",
            "...rest)",
            ")",
            "",
        ];
        for arg in hidden {
            assert!(!shown_at(arg), "{arg:?} should not get a hint");
        }
    }
}
