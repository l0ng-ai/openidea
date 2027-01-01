//! `android:` attributes and their values for resource XML and manifests, as the compile platform's
//! `data/res/values/attrs.xml` (and `attrs_manifest.xml`) declare them.

use std::collections::{BTreeMap, BTreeSet, HashSet};

#[derive(Debug, Default)]
pub struct Attr {
    /// `boolean`, `enum` / `flag` values come from the nested tags.
    pub boolean: bool,
    pub flags: bool,
    pub values: Vec<String>,
}

#[derive(Debug, Default)]
pub struct Attrs {
    pub attrs: BTreeMap<String, Attr>,
    /// `<declare-styleable>` name → the attributes it lists.
    pub styleables: BTreeMap<String, BTreeSet<String>>,
}

/// The value of `key="…"` within a tag's text.
fn attr_value<'a>(tag: &'a str, key: &str) -> Option<&'a str> {
    let at = tag.find(&format!(" {key}=\""))? + key.len() + 3;
    tag[at..].split('"').next()
}

impl Attrs {
    /// Adds what `text` declares.
    pub fn read(&mut self, text: &str) {
        let mut styleable: Option<String> = None;
        let mut current: Option<String> = None;
        let mut rest = text;
        while let Some(at) = rest.find('<') {
            rest = &rest[at + 1..];
            if let Some(comment) = rest.strip_prefix("!--") {
                rest = comment.split_once("-->").map_or("", |(_, after)| after);
                continue;
            }
            let Some(end) = rest.find('>') else { break };
            let tag = &rest[..end];
            rest = &rest[end + 1..];
            match tag.split_ascii_whitespace().next().unwrap_or_default() {
                "declare-styleable" if !tag.ends_with('/') => styleable = attr_value(tag, "name").map(str::to_owned),
                "/declare-styleable" => styleable = None,
                "attr" => {
                    let Some(name) = attr_value(tag, "name") else { continue };
                    // `android:name` in a styleable refers to the framework attribute itself.
                    let name = name.strip_prefix("android:").unwrap_or(name);
                    // `__removed3` and the like keep the ids of attributes a platform dropped.
                    if name.starts_with("__") {
                        continue;
                    }
                    if let Some(s) = &styleable {
                        self.styleables.entry(s.clone()).or_default().insert(name.to_owned());
                    }
                    let attr = self.attrs.entry(name.to_owned()).or_default();
                    attr.boolean |= attr_value(tag, "format").is_some_and(|f| f.split('|').any(|f| f == "boolean"));
                    current = (!tag.ends_with('/')).then(|| name.to_owned());
                }
                "/attr" => current = None,
                kind @ ("enum" | "flag") => {
                    let (Some(attr), Some(value)) = (current.as_ref(), attr_value(tag, "name")) else { continue };
                    let attr = self.attrs.entry(attr.clone()).or_default();
                    attr.flags |= kind == "flag";
                    if !attr.values.iter().any(|v| v == value) {
                        attr.values.push(value.to_owned());
                    }
                }
                _ => {}
            }
        }
    }
}

/// Where the caret is in a start tag.
#[derive(Debug, PartialEq, Eq)]
pub enum Context<'a> {
    /// Typing an attribute name: `typed` is what is before the caret of it.
    Name { tag: &'a str, parent: Option<&'a str>, typed: &'a str, present: HashSet<&'a str> },
    /// Inside the quotes of `android:<attr>`; `typed` is the value (after the last `|`).
    Value { attr: &'a str, typed: &'a str },
}

/// `before`: the document's text up to the caret.
pub fn context(before: &str) -> Option<Context<'_>> {
    // The open tags, and the start of the one the caret is inside.
    let mut open: Vec<&str> = Vec::new();
    let bytes = before.as_bytes();
    let mut i = 0;
    while let Some(at) = before[i..].find('<').map(|p| i + p) {
        if before[at..].starts_with("<!--") {
            i = at + 4 + before[at + 4..].find("-->")? + 3;
            continue;
        }
        let mut j = at + 1;
        let mut quote = None;
        while j < bytes.len() {
            match (quote, bytes[j]) {
                (None, b'"' | b'\'') => quote = Some(bytes[j]),
                (Some(q), c) if q == c => quote = None,
                (None, b'>') => break,
                _ => {}
            }
            j += 1;
        }
        if j == bytes.len() {
            return in_tag(&before[at + 1..], open.last().copied());
        }
        let tag = &before[at + 1..j];
        if tag.starts_with('/') {
            open.pop();
        } else if !tag.ends_with('/') && !tag.starts_with(['?', '!']) {
            open.extend(tag.split_ascii_whitespace().next());
        }
        i = j + 1;
    }
    None
}

fn in_tag<'a>(inside: &'a str, parent: Option<&'a str>) -> Option<Context<'a>> {
    let name_end = inside.find(|c: char| c.is_ascii_whitespace())?;
    let tag = &inside[..name_end];
    if tag.starts_with(['/', '?', '!']) {
        return None;
    }
    let mut present = HashSet::new();
    let mut rest = &inside[name_end..];
    loop {
        rest = rest.trim_start();
        let key_end = rest.find(|c: char| c.is_ascii_whitespace() || c == '=').unwrap_or(rest.len());
        let (key, after) = rest.split_at(key_end);
        let after = after.trim_start();
        let Some(after) = after.strip_prefix('=') else {
            // The last word, still being typed: nothing but the caret after it.
            return (key_end == rest.len()).then_some(Context::Name { tag, parent, typed: key, present });
        };
        let after = after.trim_start();
        let quote = after.chars().next().filter(|c| matches!(c, '"' | '\''))?;
        match after[1..].find(quote) {
            Some(end) => {
                present.insert(key);
                rest = &after[end + 2..];
            }
            None => {
                let typed = after[1..].rsplit('|').next().unwrap_or_default();
                return key.strip_prefix("android:").map(|attr| Context::Value { attr, typed });
            }
        }
    }
}

/// Whether the tag itself, `View` or its parent's layout params list `name`: those come first.
pub fn fits(attrs: &Attrs, tag: &str, parent: Option<&str>, manifest: bool, name: &str) -> bool {
    let has = |styleable: &str| attrs.styleables.get(styleable).is_some_and(|s| s.contains(name));
    let simple = |t: &str| t.rsplit('.').next().unwrap_or(t).to_owned();
    if manifest {
        let camel: String = tag
            .split('-')
            .map(|w| {
                let mut c = w.chars();
                c.next().map(|f| f.to_ascii_uppercase()).into_iter().chain(c).collect::<String>()
            })
            .collect();
        return has(&format!("AndroidManifest{}", if tag == "manifest" { "" } else { &camel }));
    }
    has(&simple(tag))
        || has("View")
        || parent.is_some_and(|p| has(&format!("{}_Layout", simple(p))) || has("ViewGroup_MarginLayout"))
}
