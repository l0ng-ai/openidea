//! Splits a pasted command into words, as the shell it was written for does.

/// The words of the command: POSIX quoting (with bash's `$'…'`), or `cmd.exe` quoting when a caret
/// escapes a quote or continues a line. Output redirections and pipes end the command. `None` for an
/// unclosed quote, or when another command follows.
pub(super) fn split(cmd: &str) -> Option<Vec<String>> {
    let cmd = cmd.trim().replace("\r\n", "\n");
    let chars: Vec<char> = cmd.chars().collect();
    let mut words = Words::default();
    let mut i = 0;
    while let Some(&c) = chars.get(i) {
        i += 1;
        let next = chars.get(i).copied();
        match c {
            '^' if matches!(next, Some('"' | '\n')) => return split_cmd(&chars),
            '\\' | '`' if next == Some('\n') => i += 1,
            '\'' => {
                let len = chars[i..].iter().position(|&c| c == '\'')?;
                words.push_str(&chars[i..i + len]);
                i += len + 1;
            }
            '$' if next == Some('\'') => i = ansi_c(&chars, i + 1, &mut words)?,
            '$' if next == Some('"') => {}
            '"' => {
                words.in_word = true;
                loop {
                    let c = *chars.get(i)?;
                    let next = chars.get(i + 1).copied();
                    i += 1;
                    match (c, next) {
                        ('"', _) => break,
                        ('\\', Some('\n')) => i += 1,
                        ('\\', Some(escaped @ ('"' | '\\' | '$' | '`'))) => {
                            words.push(escaped);
                            i += 1;
                        }
                        _ => words.push(c),
                    }
                }
            }
            '\\' => {
                words.in_word = true;
                words.current.extend(next);
                i += 1;
            }
            c if c.is_whitespace() => words.end(),
            c => match operator(c, next, words.in_word) {
                Operator::None => words.push(c),
                Operator::Output => break,
                Operator::Separator => return chars[i..].iter().all(|c| c.is_whitespace()).then(|| words.finish()),
            },
        }
    }
    Some(words.finish())
}

#[derive(Default)]
struct Words {
    words: Vec<String>,
    current: String,
    in_word: bool,
}

impl Words {
    fn push(&mut self, c: char) {
        self.in_word = true;
        self.current.push(c);
    }

    fn push_str(&mut self, chars: &[char]) {
        self.in_word = true;
        self.current.extend(chars);
    }

    fn end(&mut self) {
        if std::mem::take(&mut self.in_word) {
            self.words.push(std::mem::take(&mut self.current));
        }
    }

    fn finish(mut self) -> Vec<String> {
        self.end();
        self.words
    }
}

enum Operator {
    None,
    /// A pipe or a redirection of the output.
    Output,
    /// `;`, `&` or `&&`.
    Separator,
}

/// The unquoted `c` as a shell operator. Inside a word `;`, `&`, `<` and `>` are kept: URLs and
/// placeholders are often pasted unquoted.
fn operator(c: char, next: Option<char>, in_word: bool) -> Operator {
    let ends_word = next.is_none_or(char::is_whitespace);
    match c {
        '|' => Operator::Output,
        '>' | '<' if !in_word => Operator::Output,
        ';' if ends_word => Operator::Separator,
        '&' if ends_word || !in_word => Operator::Separator,
        _ => Operator::None,
    }
}

/// Reads bash's `$'…'` from `i` (after its opening quote); the index after the closing one.
fn ansi_c(chars: &[char], mut i: usize, words: &mut Words) -> Option<usize> {
    // `\xHH` and octal escapes are bytes; several may make up one character.
    let mut bytes: Vec<u8> = Vec::new();
    loop {
        let c = *chars.get(i)?;
        i += 1;
        if c == '\'' {
            break;
        }
        if c != '\\' {
            push_char(&mut bytes, c);
            continue;
        }
        let escape = *chars.get(i)?;
        i += 1;
        let (radix, max_digits) = match escape {
            'x' => (16, 2),
            'u' => (16, 4),
            'U' => (16, 8),
            '0'..='7' => {
                i -= 1;
                (8, 3)
            }
            _ => {
                let c = match escape {
                    'a' => '\x07',
                    'b' => '\x08',
                    'e' | 'E' => '\x1b',
                    'f' => '\x0c',
                    'n' => '\n',
                    'r' => '\r',
                    't' => '\t',
                    'v' => '\x0b',
                    'c' => {
                        let control = *chars.get(i)?;
                        i += 1;
                        (control.to_ascii_uppercase() as u8 & 0x1f) as char
                    }
                    '\\' | '\'' | '"' | '?' => escape,
                    _ => {
                        bytes.push(b'\\');
                        escape
                    }
                };
                push_char(&mut bytes, c);
                continue;
            }
        };
        let digits: String = chars[i..].iter().take(max_digits).take_while(|c| c.is_digit(radix)).collect();
        i += digits.len();
        match u32::from_str_radix(&digits, radix) {
            Err(_) => bytes.extend([b'\\', escape as u8]),
            Ok(high @ 0xd800..=0xdbff) if escape == 'u' => {
                // Firefox escapes a character outside the BMP as two UTF-16 halves.
                let low: String = chars[i..].strip_prefix(&['\\', 'u'])?.iter().take(4).collect();
                let low = u16::from_str_radix(&low, 16).ok()?;
                push_char(&mut bytes, char::decode_utf16([high as u16, low]).next()?.ok()?);
                i += 6;
            }
            Ok(code) if matches!(escape, 'u' | 'U') => push_char(&mut bytes, char::from_u32(code)?),
            Ok(byte) => bytes.push(byte as u8),
        }
    }
    words.in_word = true;
    for chunk in bytes.utf8_chunks() {
        words.current.push_str(chunk.valid());
        // Firefox writes U+0080 to U+00FF as `\xHH`, which is not UTF-8.
        words.current.extend(chunk.invalid().iter().map(|&b| char::from(b)));
    }
    Some(i)
}

fn push_char(bytes: &mut Vec<u8>, c: char) {
    bytes.extend_from_slice(c.encode_utf8(&mut [0; 4]).as_bytes());
}

/// `cmd.exe` removes the carets that escape a character outside quotes, then the program splits
/// what is left by the rules of the Microsoft C runtime.
fn split_cmd(chars: &[char]) -> Option<Vec<String>> {
    let mut line = Vec::new();
    let mut quoted = false;
    let mut i = 0;
    while let Some(&c) = chars.get(i) {
        i += 1;
        match c {
            '"' => quoted = !quoted,
            '^' if !quoted => {
                // After a continued line the first character is taken as it is, carets included.
                if chars.get(i) == Some(&'\n') {
                    i += 1;
                }
                line.extend(chars.get(i));
                i += 1;
                continue;
            }
            _ if !quoted => {
                let in_word = line.last().is_some_and(|c: &char| !c.is_whitespace());
                match operator(c, chars.get(i).copied(), in_word) {
                    Operator::None => {}
                    Operator::Output => break,
                    Operator::Separator if chars[i..].iter().all(|c| c.is_whitespace()) => break,
                    Operator::Separator => return None,
                }
            }
            _ => {}
        }
        line.push(c);
    }
    split_crt(&line)
}

fn split_crt(chars: &[char]) -> Option<Vec<String>> {
    let mut words = Words::default();
    let mut quoted = false;
    let mut i = 0;
    while let Some(&c) = chars.get(i) {
        i += 1;
        match c {
            '\\' => {
                let run = 1 + chars[i..].iter().take_while(|&&c| c == '\\').count();
                i += run - 1;
                let before_quote = chars.get(i) == Some(&'"');
                words.push_str(&vec!['\\'; if before_quote { run / 2 } else { run }]);
                if before_quote && run % 2 == 1 {
                    words.push('"');
                    i += 1;
                }
            }
            '"' if quoted && chars.get(i) == Some(&'"') => {
                words.push('"');
                i += 1;
            }
            '"' => {
                words.in_word = true;
                quoted = !quoted;
            }
            c if c.is_whitespace() && !quoted => words.end(),
            c => words.push(c),
        }
    }
    (!quoted).then(|| words.finish())
}

#[cfg(test)]
mod tests {
    use super::split;

    #[test]
    fn posix_words() {
        let cases: &[(&str, &[&str])] = &[
            (r#"a 'b c'"d\"e\$f"\ g"#, &["a", "b cd\"e$f g"]),
            ("a \\\n  b \\\r\n  c `\n d", &["a", "b", "c", "d"]),
            ("a \"b\\\nc\"", &["a", "bc"]),
            ("a '' \"\"", &["a", "", ""]),
            (r"a $'it\'s\n\t\\ \u0021\x41\101\U1f600 \q'", &["a", "it's\n\t\\ !AA\u{1f600} \\q"]),
            (r"a $'\xc3\xa9' $'\cA'x", &["a", "é", "\u{1}x"]),
            // What Firefox escapes `Café für İpek 😀!` to.
            (r"a $'Caf\xe9 f\xfcr \u0130pek \ud83d\ude00\041'", &["a", "Café für İpek \u{1f600}!"]),
            (r#"a $"b" $c d$"#, &["a", "b", "$c", "d$"]),
            ("a http://h/?x=1&y=2;z=<id> b", &["a", "http://h/?x=1&y=2;z=<id>", "b"]),
            ("a b | jq .x", &["a", "b"]),
            ("a b > out.json", &["a", "b"]),
            ("a b;", &["a", "b"]),
        ];
        for (cmd, words) in cases {
            assert_eq!(split(cmd).as_deref().unwrap_or_default(), *words, "{cmd}");
        }
    }

    #[test]
    fn cmd_words() {
        let cases: &[(&str, &[&str])] = &[
            // What Chrome and Firefox escape a JSON body to.
            (r#"a ^"^{^"^"b^"^":^"^"c d^"^"^}^""#, &["a", r#"{"b":"c d"}"#]),
            (r#"a ^"^{^\^"b^\^":1^}^""#, &["a", r#"{"b":1}"#]),
            ("a ^\n  ^\"b^\" ^\r\n  -c", &["a", "b", "-c"]),
            ("a ^\"one^\n\ntwo^\"", &["a", "one\ntwo"]),
            (r#"a ^"x^%^41^&y^|z^" "q^r" 'b c'"#, &["a", "x%41&y|z", "q^r", "'b", "c'"]),
            (r#"a ^"c:\dir\\^" ^"\\x^""#, &["a", r"c:\dir\", r"\\x"]),
            ("a ^\"b^\" | jq", &["a", "b"]),
        ];
        for (cmd, words) in cases {
            assert_eq!(split(cmd).as_deref().unwrap_or_default(), *words, "{cmd}");
        }
    }

    #[test]
    fn unclosed_quotes_and_several_commands_are_rejected() {
        for cmd in ["a 'b", "a \"b", "a $'b", "a ^\"b", "a b ;\na c", "a b && a c", "a ^\"b^\" &\r\na c"] {
            assert_eq!(split(cmd), None, "{cmd}");
        }
    }

    #[test]
    fn half_a_surrogate_pair_is_rejected() {
        for cmd in [r"a $'\ud83d'", r"a $'\ud83dx'", r"a $'\ud83d\u0041'", r"a $'\ude00'", r"a $'\ud83d\u'"] {
            assert_eq!(split(cmd), None, "{cmd}");
        }
    }
}
