//! The Angular Language Server next to vtsls in TypeScript files, asked like
//! VS Code's Angular extension asks it: about positions only inside a
//! component's template and styles, since it answers nothing elsewhere and
//! answers late while it analyses the project.

use std::ops::Range;

pub(crate) const SERVER: &str = "angular-language-server";

/// Decorator fields holding templates, styles and host bindings.
const PROPERTIES: [&str; 6] = ["template", "templateUrl", "styles", "styleUrls", "styleUrl", "host"];
/// Decorators taking host bindings as string arguments.
const DECORATORS: [&str; 2] = ["HostBinding", "HostListener"];

/// Whether the Angular server is asked about the position at byte `offset` of
/// a `language` document: anywhere in a template file, in TypeScript only in
/// a string of a decorator field.
pub(crate) fn serves_position(language: &str, text: &str, offset: usize) -> bool {
    language != "typescript" || in_decorator_field(text, offset)
}

/// Whether the Angular server is asked for the inlay hints of a `language`
/// document: in TypeScript only with Angular imported.
pub(crate) fn serves_inlay_hints(language: &str, text: &str) -> bool {
    language != "typescript" || text.contains("@angular/core")
}

/// Whether tsserver's quick info is about something a template can't name: a variable, a parameter,
/// a type or an import, but no member of a class or an object.
pub(crate) fn only_in_code(quick_info: &str) -> bool {
    const KINDS: [&str; 15] = [
        "(parameter)",
        "(local ",
        "(type parameter)",
        "(alias)",
        "const ",
        "let ",
        "var ",
        "function ",
        "class ",
        "constructor ",
        "interface ",
        "type ",
        "enum ",
        "namespace ",
        "module ",
    ];
    let shown = quick_info.trim_start().trim_start_matches("```typescript").trim_start();
    KINDS.iter().any(|kind| shown.starts_with(kind))
}

/// Whether a constructor in `text` declares `name` as a parameter and a member at once.
pub(crate) fn is_parameter_property(text: &str, name: &str) -> bool {
    text.match_indices(name).any(|(at, _)| {
        let before = text[..at].trim_end();
        let modifier = before.rsplit(|c: char| !c.is_ascii_alphabetic()).next().unwrap_or("");
        before.len() < at
            && matches!(modifier, "public" | "protected" | "private" | "readonly" | "override")
            && !text[at + name.len()..].starts_with(|c: char| c.is_alphanumeric() || c == '_' || c == '$')
    })
}

/// The template of a component in a TypeScript file.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Template {
    /// Its `templateUrl`.
    File(String),
    /// The bytes of its `template` string.
    Inline(Range<usize>),
}

/// The templates of the components in `text`, a TypeScript file.
pub(crate) fn component_templates(text: &str) -> Vec<Template> {
    let mut found = Vec::new();
    if !text.contains("@Component") {
        return found;
    }
    let mut scanner = Scanner { text: text.as_bytes(), pos: 0, braces: 0, substitutions: Vec::new() };
    let (mut name, mut property) = ("", "");
    while let Some((tok, start, end)) = scanner.next() {
        let string = if tok == Tok::Str { text.get(start + 1..end - 1) } else { None };
        if let Some(value) = string {
            match property {
                "templateUrl" => found.push(Template::File(value.to_owned())),
                "template" => found.push(Template::Inline(start + 1..end - 1)),
                _ => {}
            }
        }
        property = if tok == Tok::Colon { name } else { "" };
        name = if tok == Tok::Ident { text.get(start..end).unwrap_or("") } else { string.unwrap_or("") };
    }
    found
}

/// Where the expressions of `template` name `name`: not in its text, tag and attribute names,
/// string literals or pipes.
pub(crate) fn names_in_template(template: &str, name: &str) -> Vec<usize> {
    let bytes = template.as_bytes();
    let mut found = Vec::new();
    for expression in expressions(bytes) {
        let (mut at, end, mut piped) = (expression.start, expression.end, false);
        while at < end {
            let start = at;
            at += 1;
            match bytes[start] {
                quote @ (b'\'' | b'"') => {
                    while at < end && bytes[at] != quote {
                        at += if bytes[at] == b'\\' { 2 } else { 1 };
                    }
                    at += 1;
                }
                c if is_ident(c) => {
                    while at < end && is_ident(bytes[at]) {
                        at += 1;
                    }
                    if !piped && bytes[start..at] == *name.as_bytes() {
                        found.push(start);
                    }
                }
                c if c.is_ascii_whitespace() => continue,
                b'|' => {
                    piped = bytes[start - 1] != b'|' && bytes.get(at) != Some(&b'|');
                    continue;
                }
                _ => {}
            }
            piped = false;
        }
    }
    found
}

/// The expressions of a template: `{{ … }}`, the values of `[a]`, `(a)` and `*a`, `@if (…)` and the
/// other blocks, `@let …;`. Not a parser: false positives are fine.
fn expressions(text: &[u8]) -> Vec<Range<usize>> {
    let until = |from: usize, end: &[u8]| {
        text[from..].windows(end.len()).position(|w| w == end).map_or(text.len(), |i| from + i)
    };
    let mut found = Vec::new();
    let mut at = 0;
    while at < text.len() {
        let rest = &text[at..];
        let expression = if rest.starts_with(b"<!--") {
            at = until(at, b"-->");
            continue;
        } else if rest.starts_with(b"{{") {
            at + 2..until(at + 2, b"}}")
        } else if rest.starts_with(b"@let ") {
            at + 5..until(at, b";")
        } else if rest[0] == b'@' {
            // `@else if (`: a word or two, then the parentheses.
            let open = at + 1 + rest[1..].iter().take_while(|c| c.is_ascii_lowercase() || **c == b' ').count();
            if text.get(open) != Some(&b'(') {
                at += 1;
                continue;
            }
            let mut depth = 0;
            let close = text[open..].iter().position(|c| {
                depth += i32::from(*c == b'(') - i32::from(*c == b')');
                depth == 0
            });
            open + 1..close.map_or(text.len(), |i| open + i)
        } else if rest[0] == b'=' {
            let before = text[..at].trim_ascii_end();
            let name = before.iter().rposition(|c| c.is_ascii_whitespace() || matches!(c, b'"' | b'\''));
            if !matches!(name.and_then(|i| before.get(i + 1)), Some(b'[' | b'(' | b'*')) {
                at += 1;
                continue;
            }
            let value = text.len() - rest[1..].trim_ascii_start().len();
            match text.get(value) {
                Some(quote @ (b'"' | b'\'')) => value + 1..until(value + 1, &[*quote]),
                _ => {
                    let len = text[value..].iter().position(|c| c.is_ascii_whitespace() || *c == b'>');
                    value..len.map_or(text.len(), |i| value + i)
                }
            }
        } else {
            at += 1;
            continue;
        };
        at = expression.end.max(at + 1);
        found.push(expression);
    }
    found
}

/// Whether byte `offset` is inside a string of one of [`PROPERTIES`] (`template:
/// '...'`, `styles: ['...']`) or of an argument of one of [`DECORATORS`]. A
/// port of the VS Code extension's token scan: false positives are fine, the
/// server has the last word.
fn in_decorator_field(text: &str, offset: usize) -> bool {
    let mut scanner = Scanner { text: text.as_bytes(), pos: 0, braces: 0, substitutions: Vec::new() };
    let (mut last, mut second_last, mut last_text) = (None, None, "");
    let (mut braces, mut brackets, mut parens) = (0i32, 0i32, 0i32);
    // The brace and bracket depth of the property whose value is being read.
    let mut property: Option<(i32, i32)> = None;
    // The paren depth of the decorator whose arguments are being read.
    let mut decorator: Option<i32> = None;
    while let Some((tok, start, end)) = scanner.next() {
        if start >= offset {
            break;
        }
        if last == Some(Tok::Ident) && tok == Tok::Colon && PROPERTIES.contains(&last_text) {
            property = Some((braces, brackets));
            continue;
        }
        if property == Some((braces, brackets)) && matches!(tok, Tok::Comma | Tok::Semicolon | Tok::CloseBrace) {
            property = None;
        }
        if second_last == Some(Tok::At)
            && last == Some(Tok::Ident)
            && tok == Tok::OpenParen
            && DECORATORS.contains(&last_text)
        {
            decorator = Some(parens);
        }
        if tok == Tok::CloseParen && decorator == Some(parens - 1) {
            decorator = None;
        }
        match tok {
            Tok::OpenBrace => braces += 1,
            Tok::CloseBrace => braces -= 1,
            Tok::OpenBracket => brackets += 1,
            Tok::CloseBracket => brackets -= 1,
            Tok::OpenParen => parens += 1,
            Tok::CloseParen => parens -= 1,
            _ => {}
        }
        if (property.is_some() || decorator.is_some()) && tok == Tok::Str && offset <= end {
            return true;
        }
        last_text = text.get(start..end).unwrap_or("");
        second_last = last;
        last = Some(tok);
    }
    false
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Tok {
    Ident,
    Colon,
    Comma,
    Semicolon,
    At,
    OpenBrace,
    CloseBrace,
    OpenBracket,
    CloseBracket,
    OpenParen,
    CloseParen,
    /// A string or a template literal without substitutions.
    Str,
    /// A part of a template literal with substitutions (`` `a${`` / `}b${` / `` }c` ``).
    Template,
    Other,
}

/// TypeScript tokens, enough to tell strings, names and brackets apart.
/// Like the TypeScript scanner without its parser, `/` is never a regex.
struct Scanner<'a> {
    text: &'a [u8],
    pos: usize,
    /// Open `{`, not counting those of template substitutions.
    braces: usize,
    /// The brace depth each open `${` started at, innermost last.
    substitutions: Vec<usize>,
}

impl Scanner<'_> {
    /// The next token and its byte range.
    fn next(&mut self) -> Option<(Tok, usize, usize)> {
        self.skip_trivia();
        let start = self.pos;
        let c = *self.text.get(start)?;
        self.pos += 1;
        let tok = match c {
            b'\'' | b'"' => {
                self.string(c);
                Tok::Str
            }
            b'`' => {
                if self.template() {
                    Tok::Template
                } else {
                    Tok::Str
                }
            }
            b'{' => {
                self.braces += 1;
                Tok::OpenBrace
            }
            // The end of a substitution: the template literal goes on.
            b'}' if self.substitutions.last() == Some(&self.braces) => {
                self.substitutions.pop();
                self.template();
                Tok::Template
            }
            b'}' => {
                self.braces = self.braces.saturating_sub(1);
                Tok::CloseBrace
            }
            b'[' => Tok::OpenBracket,
            b']' => Tok::CloseBracket,
            b'(' => Tok::OpenParen,
            b')' => Tok::CloseParen,
            b':' => Tok::Colon,
            b',' => Tok::Comma,
            b';' => Tok::Semicolon,
            b'@' => Tok::At,
            c if is_ident(c) => {
                while self.text.get(self.pos).is_some_and(|&c| is_ident(c)) {
                    self.pos += 1;
                }
                if c.is_ascii_digit() { Tok::Other } else { Tok::Ident }
            }
            _ => Tok::Other,
        };
        Some((tok, start, self.pos))
    }

    fn skip_trivia(&mut self) {
        loop {
            match (self.text.get(self.pos), self.text.get(self.pos + 1)) {
                (Some(c), _) if c.is_ascii_whitespace() => self.pos += 1,
                (Some(b'/'), Some(b'/')) => {
                    while self.text.get(self.pos).is_some_and(|&c| c != b'\n') {
                        self.pos += 1;
                    }
                }
                (Some(b'/'), Some(b'*')) => {
                    self.pos += 2;
                    while self.pos < self.text.len() && !self.text[self.pos..].starts_with(b"*/") {
                        self.pos += 1;
                    }
                    self.pos = (self.pos + 2).min(self.text.len());
                }
                _ => return,
            }
        }
    }

    /// The rest of a string opened by `quote`, which a line break ends too.
    fn string(&mut self, quote: u8) {
        while let Some(&c) = self.text.get(self.pos) {
            self.pos += if c == b'\\' { 2 } else { 1 };
            if c == quote || c == b'\n' {
                break;
            }
        }
        self.pos = self.pos.min(self.text.len());
    }

    /// The rest of a template literal part; `true` when a substitution opens it.
    fn template(&mut self) -> bool {
        while let Some(&c) = self.text.get(self.pos) {
            match c {
                b'\\' => self.pos += 2,
                b'`' => {
                    self.pos += 1;
                    return false;
                }
                b'$' if self.text.get(self.pos + 1) == Some(&b'{') => {
                    self.pos += 2;
                    self.substitutions.push(self.braces);
                    return true;
                }
                _ => self.pos += 1,
            }
        }
        self.pos = self.pos.min(self.text.len());
        false
    }
}

/// Identifier bytes; any non-ASCII byte belongs to one too.
fn is_ident(c: u8) -> bool {
    c.is_ascii_alphanumeric() || c == b'_' || c == b'$' || c >= 0x80
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Whether the position marked `|` in `src` is in a decorator field.
    fn at_marker(src: &str) -> bool {
        let offset = src.find('|').expect("marker");
        in_decorator_field(&src.replacen('|', "", 1), offset)
    }

    #[test]
    fn template_and_style_strings_are_decorator_fields() {
        assert!(at_marker("@Component({ selector: 'a', template: `<p>{{ |x }}</p>` })"));
        assert!(at_marker("@Component({\n  template: '<p>|</p>',\n})"));
        assert!(at_marker("@Component({ templateUrl: './a.|html' })"));
        assert!(at_marker("@Component({ styles: ['p {}', 'a { |}'] })"));
        assert!(at_marker("@Component({ host: { '(click)': 'on|Click()' } })"));
        assert!(at_marker("class A { @HostListener('click', ['$event.|target']) on() {} }"));
        // Still being typed: the string runs to the end of the line.
        assert!(at_marker("@Component({ template: '<p>|"));
    }

    #[test]
    fn code_and_other_strings_are_not() {
        assert!(!at_marker("@Component({ selector: 'app-|root', template: '' })"));
        assert!(!at_marker("@Component({ template: '' })\nclass A { t|itle = 'x'; }"));
        assert!(!at_marker("@Component({ template: '' })\nclass A { title = '|x'; }"));
        assert!(!at_marker("@Component({ template: |`<p></p>` })"));
        assert!(!at_marker("@Component({ template: '', imports: [A|] })"));
        assert!(!at_marker("class A { @HostListener('click') on() { const s = '|'; } }"));
        assert!(!at_marker("// template: '|'\nclass A {}"));
        assert!(!at_marker("/* template: '|' */"));
    }

    #[test]
    fn substitutions_dont_end_template_literals() {
        // `}` closing `${...}` is not the end of the object holding `template`.
        assert!(at_marker("const a = `${ {b: 1} }`;\n@Component({ template: '<p>|</p>' })"));
        assert!(!at_marker("@Component({ template: `<p>${x}|</p>` })"));
        assert!(at_marker("const s = `${'}'}`; @Component({ template: '<i>|</i>' })"));
        assert!(!at_marker("const s = `${`${'a'}`}`; class A { b = '|'; }"));
    }

    #[test]
    fn typescript_positions_go_to_angular_only_in_decorator_fields() {
        let src = "@Component({ template: '<p></p>' })\nclass A {}";
        assert!(serves_position("html", src, src.find("class").unwrap()));
        assert!(!serves_position("typescript", src, src.find("class").unwrap()));
        assert!(serves_position("typescript", src, src.find("</p>").unwrap()));
        assert!(serves_inlay_hints("typescript", "import { Component } from '@angular/core';"));
        assert!(!serves_inlay_hints("typescript", "export const a = 1;"));
        assert!(serves_inlay_hints("html", ""));
    }

    #[test]
    fn templates_name_members_only() {
        for info in ["(parameter) a: string", "\n```typescript\nconst a: 1\n```\n", "(local var) a: number", "class A"]
        {
            assert!(only_in_code(info), "{info}");
        }
        for info in
            ["\n```typescript\n(property) A.a: number\n```\n", "(method) A.a(): void", "(getter) A.a: number", ""]
        {
            assert!(!only_in_code(info), "{info}");
        }
    }

    #[test]
    fn parameter_properties_are_members_too() {
        assert!(is_parameter_property("constructor(private readonly api: Api) {}", "api"));
        for src in ["constructor(api: Api) {}", "constructor(private apis: Api) {}", "f(notpublic api)"] {
            assert!(!is_parameter_property(src, "api"), "{src}");
        }
    }

    #[test]
    fn component_templates_are_files_and_strings() {
        let src =
            "@Component({ templateUrl: './a.html' })\nclass A {}\n@Component({ template: `<p>`, x: 'y' })\nclass B {}";
        let inline = src.find("<p>").unwrap();
        assert_eq!(component_templates(src), [Template::File("./a.html".into()), Template::Inline(inline..inline + 3)]);
        assert_eq!(component_templates("const a = { template: 'x' };"), []);
        assert_eq!(component_templates("@Component({ 'templateUrl': 'a.html' })"), [Template::File("a.html".into())]);
    }

    #[test]
    fn names_are_found_in_template_expressions() {
        let found = |template: &str| -> usize { names_in_template(template, "a").len() };
        for template in [
            "{{ a }}",
            "{{ b.a | p }}",
            "{{ b || a }}",
            "<i [x]=\"a\">",
            "<i [x]=a>",
            "<i (click) = \"a()\">",
            "<i [x]\n= a>",
            "<i (x)='a = 1'>",
            "<i *ngIf=\"a; else b\">",
            "<i\n[(x)]=\"a\">",
            "<i x=\"{{ a }}\">",
            "@if (f(b) && a) {}",
            "@if (b) {} @else if (a) {}",
            "@let b = a;",
            "é {{ a }}",
        ] {
            assert_eq!(found(template), 1, "{template}");
        }
        for template in [
            "a <a a=\"a\"></a>",
            "{{ 'a' }}",
            "{{ 'it\\'s a' }}",
            "{{ b | a }}",
            "{{ ab + a1 }}",
            "<i [a]=\"b\">",
            "<!-- {{ a }} -->",
            "mail@a (b)",
            "{{",
            "@if (",
            "<i [x]=",
            "<i [x]=\"",
        ] {
            assert_eq!(found(template), 0, "{template}");
        }
    }
}
