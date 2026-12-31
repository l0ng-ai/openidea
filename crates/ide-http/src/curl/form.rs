//! Multipart fields (`-F name=content`).

/// Also the boundary written in the request.
pub(super) const BOUNDARY: &str = "WebAppBoundary";

enum Content {
    Text(String),
    File(String),
}

pub(super) struct Field {
    name: String,
    content: Content,
    filename: Option<String>,
    content_type: Option<String>,
    headers: Vec<String>,
}

const ATTRIBUTES: [&str; 4] = ["type=", "filename=", "headers=", "encoder="];

impl Field {
    /// `--form-string name=text`: nothing in the text is special.
    pub(super) fn literal(value: &str) -> Option<Self> {
        let (name, text) = value.split_once('=')?;
        Some(Self::new(name, Content::Text(text.to_owned())))
    }

    /// `-F name=content;attribute=…`. `None` for what one part of a request file can't express:
    /// nested parts, several files, standard input, encoders and header files.
    pub(super) fn parse(value: &str) -> Option<Self> {
        let (name, content) = value.split_once('=')?;
        let content = content.trim_start();
        if content.starts_with('(') || (name.is_empty() && content.starts_with(')')) {
            return None;
        }
        let (mut field, mut rest) = if let Some(file) = content.strip_prefix(['@', '<']) {
            let (path, quoted, rest) = word(file);
            if path.is_empty() || path == "-" || (!quoted && path.contains(',')) {
                return None;
            }
            let base = path.rsplit(['/', '\\']).next().unwrap_or(&path).to_owned();
            let filename = content.starts_with('@').then_some(base);
            (Self { filename, ..Self::new(name, Content::File(path)) }, rest)
        } else {
            let (text, _, rest) = word(content);
            (Self::new(name, Content::Text(text)), rest)
        };
        while !rest.is_empty() {
            let attribute = attribute(rest);
            let value = attribute.map_or(rest, |a| &rest[a.len()..]);
            let (text, _, next) = word(value);
            rest = next;
            match attribute {
                Some("type=") => {
                    let mut mime = text;
                    // Its own parameters (`; charset=utf-8`) are not attributes of the field.
                    while !rest.is_empty() && self::attribute(rest).is_none() {
                        let (parameter, _, next) = word(rest);
                        mime.push_str("; ");
                        mime.push_str(&parameter);
                        rest = next;
                    }
                    field.content_type = Some(mime);
                }
                Some("filename=") => field.filename = Some(text),
                Some("headers=") if !text.starts_with(['@', '<']) => field.headers.push(text),
                Some(_) => return None,
                // cURL skips what it doesn't know, with a warning.
                None => {}
            }
        }
        Some(field)
    }

    fn new(name: &str, content: Content) -> Self {
        Self { name: name.to_owned(), content, filename: None, content_type: None, headers: Vec::new() }
    }

    /// The content, unless it is a file.
    pub(super) fn text(&self) -> Option<&str> {
        match &self.content {
            Content::Text(text) => Some(text),
            Content::File(_) => None,
        }
    }

    pub(super) fn write(&self, out: &mut String) {
        out.push_str(&format!("--{BOUNDARY}\nContent-Disposition: form-data; name=\"{}\"", escape(&self.name)));
        if let Some(filename) = &self.filename {
            out.push_str(&format!("; filename=\"{}\"", escape(filename)));
        }
        out.push('\n');
        if let Some(content_type) = &self.content_type {
            out.push_str(&format!("Content-Type: {content_type}\n"));
        }
        for header in &self.headers {
            out.push_str(&format!("{header}\n"));
        }
        match &self.content {
            Content::Text(text) => out.push_str(&format!("\n{text}\n")),
            Content::File(path) => out.push_str(&format!("\n< {path}\n")),
        }
    }
}

/// The attribute name `s` starts with.
fn attribute(s: &str) -> Option<&'static str> {
    ATTRIBUTES.into_iter().find(|a| s.get(..a.len()).is_some_and(|start| start.eq_ignore_ascii_case(a)))
}

/// A value up to the next `;` or in double quotes: the value, whether it was quoted, and what
/// follows the `;`.
fn word(s: &str) -> (String, bool, &str) {
    let s = s.trim_start();
    if let Some(inner) = s.strip_prefix('"') {
        let mut value = String::new();
        let mut chars = inner.char_indices();
        while let Some((i, c)) = chars.next() {
            match c {
                '"' => {
                    let rest = inner[i + 1..].split_once(';').map_or("", |(_, rest)| rest);
                    return (value, true, rest.trim_start());
                }
                '\\' if inner[i + 1..].starts_with(['\\', '"']) => value.extend(chars.next().map(|(_, c)| c)),
                c => value.push(c),
            }
        }
    }
    let (value, rest) = s.split_once(';').unwrap_or((s, ""));
    (value.trim_end().to_owned(), false, rest.trim_start())
}

fn escape(s: &str) -> String {
    s.replace('"', "%22").replace('\r', "%0D").replace('\n', "%0A")
}
