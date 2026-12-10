//! Shared YAML-style `---` frontmatter parser used by agent skills and memory files.

pub(crate) fn unquote(value: &str) -> &str {
    for q in ['"', '\''] {
        if let Some(inner) = value.strip_prefix(q).and_then(|v| v.strip_suffix(q)) {
            return inner;
        }
    }
    value
}

pub(crate) struct Frontmatter {
    pub(crate) fields: Vec<(String, String)>,
    lists: Vec<(String, Vec<String>)>,
    pub(crate) body: usize,
}

impl Frontmatter {
    pub(crate) fn parse(text: &str) -> Self {
        let stripped = text.strip_prefix('\u{feff}').unwrap_or(text);
        let bom_len = text.len() - stripped.len();
        let mut lines = stripped.split_inclusive('\n');
        let mut offset = bom_len;
        let mut fields: Vec<(String, String)> = Vec::new();
        let mut lists: Vec<(String, Vec<String>)> = Vec::new();
        match lines.next() {
            Some(first) if first.trim_end() == "---" => offset += first.len(),
            _ => return Self { fields, lists, body: bom_len },
        }
        for line in lines {
            offset += line.len();
            let line = line.trim_end();
            if line == "---" {
                return Self { fields, lists, body: offset };
            }
            let unindented_list_item = (line == "-" || line.starts_with("- ") || line.starts_with("-\t"))
                && fields.last().is_some_and(|(_, v)| v.is_empty());
            if line.starts_with([' ', '\t']) || unindented_list_item {
                let trimmed = line.trim();
                if let Some(rest) = trimmed.strip_prefix('-')
                    && (rest.is_empty() || rest.starts_with([' ', '\t']))
                    && let Some((key, _)) = fields.last()
                {
                    let item = unquote(rest.trim());
                    if !item.is_empty() {
                        if let Some((_, existing)) = lists.iter_mut().find(|(k, _)| k == key) {
                            existing.push(item.to_owned());
                        } else {
                            lists.push((key.clone(), vec![item.to_owned()]));
                        }
                    }
                    if unindented_list_item {
                        continue;
                    }
                }
                if let Some((_, value)) = fields.last_mut() {
                    if !value.is_empty() {
                        value.push(' ');
                    }
                    value.push_str(trimmed);
                }
                continue;
            }
            if let Some((key, value)) = line.split_once(':') {
                let value = value.trim();
                let value = if matches!(value, ">" | "|" | ">-" | "|-") { "" } else { unquote(value) };
                fields.push((key.trim().to_owned(), value.to_owned()));
            }
        }
        // No closing fence: not frontmatter.
        Self { fields: Vec::new(), lists: Vec::new(), body: bom_len }
    }

    pub(crate) fn get(&self, key: &str) -> Option<&str> {
        self.fields.iter().find(|(k, _)| k.eq_ignore_ascii_case(key)).map(|(_, v)| v.as_str())
    }

    pub(crate) fn list(&self, key: &str) -> Option<&[String]> {
        self.lists.iter().find(|(k, _)| k.eq_ignore_ascii_case(key)).map(|(_, v)| v.as_slice())
    }

    pub(crate) fn body_text<'a>(&self, text: &'a str) -> &'a str {
        text.get(self.body..).unwrap_or_default()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bom_frontmatter_slices_body_after_closing_fence() {
        let text = "\u{feff}---\r\nname: 'quoted'\r\n---\r\nbody line\r\n";
        let fm = Frontmatter::parse(text);
        assert_eq!(fm.get("name"), Some("quoted"));
        assert_eq!(fm.body_text(text), "body line\r\n");
    }

    #[test]
    fn unclosed_or_missing_fence_falls_back_to_full_body_past_bom() {
        let plain = "\u{feff}hello\n";
        assert_eq!(Frontmatter::parse(plain).body_text(plain), "hello\n");
        let unclosed = "---\nname: x\nunterminated\n";
        assert_eq!(Frontmatter::parse(unclosed).get("name"), None);
        assert_eq!(Frontmatter::parse(unclosed).body_text(unclosed), unclosed);
    }
}
