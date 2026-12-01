//! Rainbow Brackets: colours `()`, `[]` and `{}` by nesting depth.
//!
//! The plugin answers the editor's semantic-tokens request: each bracket gets a token
//! kind chosen by its depth, so the colour scheme paints the characters themselves (these
//! tokens win over the syntax highlighter). Brackets inside strings and comments are
//! skipped with a small per-language lexer; unmatched brackets get a distinct token.

use openidea_plugin::semantic_tokens::{Document, SemanticToken, SemanticTokens, TokenKind, TokenModifier};
use openidea_plugin::{Error, Invocation, Plugin, Position, Range, register_plugin};

const MAX_ITEMS: usize = 65_000;
const MAX_BYTES: usize = 2 * 1024 * 1024;
/// One token kind per depth, cycling. The editor only paints kinds it has a style for, and
/// only some of them differ from plain text in the default schemes: function declarations,
/// macros, properties and built-in variables. The colour scheme decides the actual colours.
const KINDS: [(TokenKind, Option<TokenModifier>); 4] = [
    (TokenKind::Function, Some(TokenModifier::Declaration)),
    (TokenKind::Macro, None),
    (TokenKind::Property, None),
    (TokenKind::Variable, Some(TokenModifier::DefaultLibrary)),
];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Bracket {
    pub line: u32,
    /// UTF-16 column.
    pub col: u32,
    /// Nesting depth, `None` when unmatched.
    pub depth: Option<usize>,
}

/// Comment and string syntax of a language family.
#[derive(Clone, Copy, Debug, Default)]
pub struct Syntax {
    line_comments: &'static [&'static str],
    block_comment: Option<(&'static str, &'static str)>,
    /// `'` starts a string (otherwise it is a char literal / lifetime à la Rust).
    single_quote_strings: bool,
    rust_chars: bool,
    backtick_strings: bool,
    triple_quotes: bool,
}

pub fn syntax_for(path: &str) -> Syntax {
    let ext = path.rsplit_once('.').map(|(_, e)| e.to_ascii_lowercase()).unwrap_or_default();
    let c_like = Syntax {
        line_comments: &["//"],
        block_comment: Some(("/*", "*/")),
        single_quote_strings: true,
        ..Default::default()
    };
    match ext.as_str() {
        "rs" => Syntax { single_quote_strings: false, rust_chars: true, ..c_like },
        "js" | "jsx" | "ts" | "tsx" | "mjs" | "cjs" | "go" | "kt" | "kts" | "scala" | "dart" | "swift" => Syntax {
            backtick_strings: true,
            triple_quotes: matches!(ext.as_str(), "kt" | "kts" | "scala" | "swift"),
            ..c_like
        },
        "py" | "pyi" => Syntax {
            line_comments: &["#"],
            block_comment: None,
            single_quote_strings: true,
            triple_quotes: true,
            ..Default::default()
        },
        "sh" | "bash" | "zsh" | "rb" | "toml" | "yaml" | "yml" | "r" | "pl" | "nim" | "cmake" => {
            Syntax { line_comments: &["#"], single_quote_strings: true, ..Default::default() }
        }
        "sql" | "lua" | "hs" => Syntax { line_comments: &["--"], single_quote_strings: true, ..Default::default() },
        "clj" | "cljs" | "edn" | "el" | "lisp" | "scm" => Syntax { line_comments: &[";"], ..Default::default() },
        "css" | "scss" | "less" => Syntax { line_comments: if ext == "css" { &[] } else { &["//"] }, ..c_like },
        "json" => Syntax { single_quote_strings: false, ..Default::default() },
        _ => c_like,
    }
}

/// Finds every bracket outside strings and comments, with its depth.
pub fn scan(text: &str, syntax: Syntax) -> Vec<Bracket> {
    let chars: Vec<char> = text.chars().collect();
    let starts = |i: usize, pat: &str| pat.chars().enumerate().all(|(k, p)| chars.get(i + k) == Some(&p));
    let mut out = Vec::new();
    let mut stack: Vec<(char, usize)> = Vec::new(); // (closing char, index in out)
    let (mut line, mut col, mut i) = (0u32, 0u32, 0usize);
    // Advance over `n` chars, keeping line/col (UTF-16) in sync.
    macro_rules! step {
        ($n:expr) => {
            for _ in 0..$n {
                if let Some(&c) = chars.get(i) {
                    if c == '\n' {
                        line += 1;
                        col = 0;
                    } else {
                        col += c.len_utf16() as u32;
                    }
                    i += 1;
                }
            }
        };
    }
    while i < chars.len() {
        let c = chars[i];
        if let Some(lc) = syntax.line_comments.iter().find(|p| starts(i, p)) {
            let _ = lc;
            while i < chars.len() && chars[i] != '\n' {
                step!(1);
            }
            continue;
        }
        if let Some((open, close)) = syntax.block_comment.filter(|(o, _)| starts(i, o)) {
            step!(open.chars().count());
            while i < chars.len() && !starts(i, close) {
                step!(1);
            }
            step!(close.chars().count());
            continue;
        }
        if syntax.triple_quotes && (starts(i, "\"\"\"") || starts(i, "'''")) {
            let q: String = std::iter::repeat_n(c, 3).collect();
            step!(3);
            while i < chars.len() && !starts(i, &q) {
                step!(if chars[i] == '\\' { 2 } else { 1 });
            }
            step!(3);
            continue;
        }
        let quote = c == '"' || (c == '\'' && syntax.single_quote_strings) || (c == '`' && syntax.backtick_strings);
        if quote {
            step!(1);
            while i < chars.len() && chars[i] != c && (c == '`' || chars[i] != '\n') {
                step!(if chars[i] == '\\' { 2 } else { 1 });
            }
            step!(1);
            continue;
        }
        if c == '\'' && syntax.rust_chars {
            // 'x' or '\n' is a char literal; 'a without a closing quote is a lifetime.
            let is_char = chars.get(i + 1) == Some(&'\\') || chars.get(i + 2) == Some(&'\'');
            if is_char {
                step!(1);
                while i < chars.len() && chars[i] != '\'' && chars[i] != '\n' {
                    step!(if chars[i] == '\\' { 2 } else { 1 });
                }
                step!(1);
            } else {
                step!(1);
            }
            continue;
        }
        match c {
            '(' | '[' | '{' => {
                let close = match c {
                    '(' => ')',
                    '[' => ']',
                    _ => '}',
                };
                out.push(Bracket { line, col, depth: Some(stack.len()) });
                stack.push((close, out.len() - 1));
            }
            ')' | ']' | '}' => {
                if stack.last().is_some_and(|(want, _)| *want == c) {
                    stack.pop();
                    out.push(Bracket { line, col, depth: Some(stack.len()) });
                } else {
                    out.push(Bracket { line, col, depth: None });
                }
            }
            _ => {}
        }
        step!(1);
    }
    for (_, idx) in stack {
        out[idx].depth = None;
    }
    out
}

fn tokens(brackets: &[Bracket]) -> Vec<SemanticToken> {
    brackets
        .iter()
        .take(MAX_ITEMS)
        .map(|b| {
            let range = Range::new(Position::new(b.line, b.col), Position::new(b.line, b.col + 1));
            match b.depth {
                Some(d) => {
                    let (kind, modifier) = KINDS[d % KINDS.len()];
                    let token = SemanticToken::new(range, kind);
                    match modifier {
                        Some(m) => token.modifier(m),
                        None => token,
                    }
                }
                None => SemanticToken::new(range, TokenKind::Regexp).modifier(TokenModifier::Deprecated),
            }
        })
        .collect()
}

#[derive(Default)]
pub struct RainbowBrackets;

impl Plugin for RainbowBrackets {
    fn run_command(&mut self, id: &str, _ctx: &Invocation, _arg: Option<&str>) -> Result<Option<String>, Error> {
        Err(Error::NotFound(format!("command {id}")))
    }
}

impl SemanticTokens for RainbowBrackets {
    fn semantic_tokens(&mut self, doc: &Document) -> Vec<SemanticToken> {
        if doc.text.len() > MAX_BYTES {
            return Vec::new();
        }
        tokens(&scan(&doc.text, syntax_for(&doc.path)))
    }
}

register_plugin!(RainbowBrackets, semantic_tokens);

#[cfg(test)]
mod tests {
    use super::*;

    fn depths(src: &str, path: &str) -> Vec<Option<usize>> {
        scan(src, syntax_for(path)).into_iter().map(|b| b.depth).collect()
    }

    #[test]
    fn nests_and_matches() {
        assert_eq!(depths("f(a[{}])", "a.rs"), [Some(0), Some(1), Some(2), Some(2), Some(1), Some(0)]);
    }

    #[test]
    fn skips_strings_and_comments() {
        let src = "a(\"(\" /* [ */ // {\n ')' )";
        assert_eq!(depths(src, "a.js"), [Some(0), Some(0)]);
    }

    #[test]
    fn rust_lifetimes_are_not_strings() {
        assert_eq!(depths("fn f<'a>(x: &'a str) { '(' }", "a.rs"), [Some(0), Some(0), Some(0), Some(0)]);
    }

    #[test]
    fn python_hash_comments_and_triple_quotes() {
        assert_eq!(depths("x = (1) # (\ny = \"\"\"[\"\"\"", "a.py"), [Some(0), Some(0)]);
    }

    #[test]
    fn unmatched_brackets() {
        assert_eq!(depths("(]", "a.c"), [None, None]);
        assert_eq!(depths("())", "a.c"), [Some(0), Some(0), None]);
    }

    #[test]
    fn utf16_columns() {
        let b = scan("😀(", syntax_for("a.rs"));
        assert_eq!((b[0].line, b[0].col), (0, 2));
    }
}
