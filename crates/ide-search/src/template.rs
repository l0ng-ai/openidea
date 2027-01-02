//! Replacement templates of regex queries. The editor's Replace reads the same
//! grammar (`src/platform/replacement.ts`).

use crate::query::Compiled;
use grep_matcher::{Captures, Matcher};
use grep_regex::{RegexCaptures, RegexMatcher};
use ide_core::{IdeError, IdeResult};

enum Part {
    Text(String),
    Group(usize),
    Case(Case),
}

#[derive(Clone, Copy)]
enum Case {
    /// `\u` and `\l`: the next character.
    Next(Letters),
    /// `\U` and `\L`: everything up to `\E`.
    Run(Letters),
    /// `\E`
    End,
}

#[derive(Clone, Copy)]
enum Letters {
    Upper,
    Lower,
}

pub(crate) struct Template(Vec<Part>);

impl Template {
    /// Reads `replacement`: a template for a regex query, else text inserted as written.
    pub fn new(replacement: &str, is_regex: bool, compiled: &Compiled) -> IdeResult<Self> {
        if is_regex {
            Self::parse(replacement, &compiled.matcher)
        } else {
            Ok(Self(vec![Part::Text(replacement.to_owned())]))
        }
    }

    fn parse(replacement: &str, matcher: &RegexMatcher) -> IdeResult<Self> {
        let mut parts = Vec::new();
        let mut text = String::new();
        let mut rest = replacement;
        while let Some(at) = rest.find(['$', '\\']) {
            text.push_str(&rest[..at]);
            let escape = rest.as_bytes()[at] == b'\\';
            rest = &rest[at + 1..];
            if escape {
                if let Some(case) = case_escape(rest) {
                    if !text.is_empty() {
                        parts.push(Part::Text(std::mem::take(&mut text)));
                    }
                    parts.push(Part::Case(case));
                    rest = &rest[1..];
                } else {
                    rest = unescape(rest, &mut text);
                }
                continue;
            }
            match rest.as_bytes().first() {
                Some(b'$') => {
                    text.push('$');
                    rest = &rest[1..];
                }
                // Other tools read it as the whole match; taken as text it would end up in every file.
                Some(b'&') => {
                    return Err(IdeError::invalid("Invalid replacement: use $0 for the whole match instead of $&"));
                }
                _ => match group_ref(rest, matcher)? {
                    Some((group, len)) => {
                        if !text.is_empty() {
                            parts.push(Part::Text(std::mem::take(&mut text)));
                        }
                        parts.push(Part::Group(group));
                        rest = &rest[len..];
                    }
                    None => text.push('$'),
                },
            }
        }
        text.push_str(rest);
        if !text.is_empty() {
            parts.push(Part::Text(text));
        }
        Ok(Self(parts))
    }

    /// Whether the template sets the case itself, so that Preserve Case leaves its text alone.
    pub fn changes_case(&self) -> bool {
        self.0.iter().any(|part| matches!(part, Part::Case(_)))
    }

    /// Appends the replacement for the match in `caps`; a group that took no part in it is empty.
    pub fn expand(&self, caps: &RegexCaptures, haystack: &[u8], out: &mut Vec<u8>) {
        let (mut next, mut run) = (None, None);
        for part in &self.0 {
            let bytes = match part {
                Part::Text(text) => text.as_bytes(),
                Part::Group(i) => caps.get(*i).map_or(&[][..], |m| &haystack[m]),
                Part::Case(case) => {
                    match *case {
                        Case::Next(letters) => next = Some(letters),
                        Case::Run(letters) => run = Some(letters),
                        Case::End => (next, run) = (None, None),
                    }
                    continue;
                }
            };
            if next.is_none() && run.is_none() {
                out.extend_from_slice(bytes);
                continue;
            }
            let text = String::from_utf8_lossy(bytes);
            let mut rest = text.chars();
            if let Some(first) = next.and_then(|_| rest.next()) {
                out.extend_from_slice(change_case(first.encode_utf8(&mut [0; 4]), next.take()).as_bytes());
            }
            out.extend_from_slice(change_case(rest.as_str(), run).as_bytes());
        }
    }
}

fn change_case(text: &str, letters: Option<Letters>) -> String {
    match letters {
        Some(Letters::Upper) => text.to_uppercase(),
        Some(Letters::Lower) => text.to_lowercase(),
        None => text.to_owned(),
    }
}

/// The case change that starts with the letter after a backslash.
fn case_escape(after: &str) -> Option<Case> {
    Some(match after.as_bytes().first()? {
        b'u' => Case::Next(Letters::Upper),
        b'l' => Case::Next(Letters::Lower),
        b'U' => Case::Run(Letters::Upper),
        b'L' => Case::Run(Letters::Lower),
        b'E' => Case::End,
        _ => return None,
    })
}

/// Reads what follows a backslash, returning the rest; an unknown escape keeps its backslash.
fn unescape<'a>(after: &'a str, text: &mut String) -> &'a str {
    let c = match after.as_bytes().first() {
        Some(b'n') => '\n',
        Some(b't') => '\t',
        Some(b'r') => '\r',
        Some(b'\\') => '\\',
        Some(b'$') => '$',
        _ => {
            text.push('\\');
            return after;
        }
    };
    text.push(c);
    &after[1..]
}

/// The group named after a `$` and the length of its reference; `None` when the `$` is text.
fn group_ref(after: &str, matcher: &RegexMatcher) -> IdeResult<Option<(usize, usize)>> {
    let missing = |group: &str| IdeError::invalid(format!("Invalid replacement: the pattern has no group {group}"));
    let word = |s: &str| s.bytes().take_while(|b| b.is_ascii_alphanumeric() || *b == b'_').count();
    let numbered = |n: &str| n.parse().ok().filter(|i| *i < matcher.capture_count());
    if let Some(inner) = after.strip_prefix('{') {
        let len = word(inner);
        let name = &inner[..len];
        if name.is_empty() || !inner[len..].starts_with('}') {
            return Ok(None);
        }
        let group = numbered(name).or_else(|| matcher.capture_index(name)).ok_or_else(|| missing(name))?;
        return Ok(Some((group, len + 2)));
    }
    let digits = after.bytes().take_while(u8::is_ascii_digit).count();
    if digits > 0 {
        // `$10` is group 1 and a `0` when there is no group 10, as in IDEA.
        let (group, len) = (1..=digits)
            .map_while(|len| numbered(&after[..len]).map(|group| (group, len)))
            .last()
            .ok_or_else(|| missing(&after[..1]))?;
        return Ok(Some((group, len)));
    }
    let len = word(after);
    if len == 0 {
        return Ok(None);
    }
    let name = &after[..len];
    let group = matcher.capture_index(name).ok_or_else(|| missing(name))?;
    Ok(Some((group, len)))
}
