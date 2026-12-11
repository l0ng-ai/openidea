//! Parser for IntelliJ-style `.http` / `.rest` request files.
//!
//! ```text
//! @host = example.com          # file variable
//! ### Get user                 # separator; the rest of the line names the request
//! # @name getUser              # explicit name
//! GET https://{{host}}/users/1
//! Accept: application/json
//!
//! { "body": true }
//! < ./payload.json             # body include
//! ```
//!
//! Response handlers (`> {% … %}`, `> file.js`) are collected for execution after
//! the response. Response redirects (`>> file`) and references to previous
//! responses (`<> file`) are recognised and skipped. Pre-request scripts
//! (`< {% … %}`) are not supported yet.

use serde::{Deserialize, Serialize};
use specta::Type;

pub const METHODS: &[&str] = &["GET", "POST", "PUT", "DELETE", "PATCH", "HEAD", "OPTIONS", "TRACE", "CONNECT"];

/// One request of a file, as shown by the gutter and the Run All list.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct HttpRequestBlock {
    /// 0-based index among the file's requests.
    pub index: u32,
    pub name: Option<String>,
    pub method: String,
    /// URL as written (variables not substituted).
    pub url: String,
    /// 0-based line of the request line.
    pub line: u32,
    /// First and last line (0-based, inclusive) of the block, separator excluded.
    pub start_line: u32,
    pub end_line: u32,
}

/// A body line: literal text or `< path` (file contents).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BodyPart {
    Text(String),
    File(String),
}

/// A response handler: inline `> {% … %}` source, or `> file.js` path as written.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ResponseHandler {
    Inline(String),
    File(String),
}

/// A request with every part still unsubstituted.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RawRequest {
    pub block: HttpRequestBlock,
    pub headers: Vec<(String, String)>,
    pub body: Vec<BodyPart>,
    pub handlers: Vec<ResponseHandler>,
}

/// Everything parsed from one file.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct HttpFile {
    /// `@name = value` file variables, in order (later wins).
    pub variables: Vec<(String, String)>,
    pub requests: Vec<RawRequest>,
}

fn is_separator(line: &str) -> bool {
    line.trim_start().starts_with("###")
}

fn is_comment(line: &str) -> bool {
    let t = line.trim_start();
    t.starts_with('#') || t.starts_with("//")
}

/// `# @name foo` / `// @name foo` / `# @name=foo`.
fn name_tag(line: &str) -> Option<String> {
    let t = line.trim_start();
    let rest = t.strip_prefix('#').or_else(|| t.strip_prefix("//"))?.trim_start();
    let rest = rest.strip_prefix("@name")?;
    let name = rest.trim_start_matches([' ', '\t', '=']).trim();
    (!name.is_empty() && (rest.starts_with([' ', '\t', '=']))).then(|| name.to_owned())
}

/// `@name = value` (file variable).
fn file_variable(line: &str) -> Option<(String, String)> {
    let rest = line.trim_start().strip_prefix('@')?;
    let (name, value) = rest.split_once('=')?;
    let name = name.trim();
    if name.is_empty() || !name.chars().all(|c| c.is_alphanumeric() || c == '_' || c == '-' || c == '.') {
        return None;
    }
    Some((name.to_owned(), value.trim().to_owned()))
}

/// `METHOD url [HTTP/x]` or a bare URL (GET).
fn request_line(line: &str) -> Option<(String, String)> {
    let t = line.trim();
    if t.is_empty() {
        return None;
    }
    let (first, rest) = match t.split_once(char::is_whitespace) {
        Some((a, b)) => (a, b.trim()),
        None => (t, ""),
    };
    let (method, target) = if METHODS.contains(&first) {
        if rest.is_empty() {
            return None;
        }
        (first.to_owned(), rest)
    } else if looks_like_url(t) {
        ("GET".to_owned(), t)
    } else {
        return None;
    };
    Some((method, without_version(target).to_owned()))
}

/// `target` without a trailing protocol version (`… HTTP/1.1`).
fn without_version(target: &str) -> &str {
    match target.rsplit_once(char::is_whitespace) {
        Some((url, version)) if version.starts_with("HTTP/") => url.trim(),
        _ => target,
    }
}

fn looks_like_url(t: &str) -> bool {
    t.starts_with("http://") || t.starts_with("https://") || t.starts_with("{{") || t.starts_with('/')
}

fn header(line: &str) -> Option<(String, String)> {
    let (name, value) = line.split_once(':')?;
    let name = name.trim();
    if name.is_empty() || name.contains(char::is_whitespace) {
        return None;
    }
    Some((name.to_owned(), value.trim().to_owned()))
}

/// Splits `text` into blocks separated by `###` lines: `(first line, lines)`.
fn blocks(text: &str) -> Vec<(u32, Option<String>, Vec<&str>)> {
    let mut out = Vec::new();
    let mut start = 0u32;
    let mut title: Option<String> = None;
    let mut cur: Vec<&str> = Vec::new();
    for (i, raw) in text.split('\n').enumerate() {
        let line = raw.strip_suffix('\r').unwrap_or(raw);
        if is_separator(line) {
            out.push((start, title.take(), std::mem::take(&mut cur)));
            start = i as u32 + 1;
            let t = line.trim_start().trim_start_matches('#').trim();
            title = (!t.is_empty()).then(|| t.to_owned());
        } else {
            cur.push(line);
        }
    }
    out.push((start, title, cur));
    out
}

pub fn parse(text: &str) -> HttpFile {
    let mut file = HttpFile::default();
    for (start, title, lines) in blocks(text) {
        let mut name = title;
        let mut i = 0;
        // Preamble: comments, names, variables, blank lines.
        let mut request = None;
        while i < lines.len() {
            let line = lines[i];
            if let Some(n) = name_tag(line) {
                name = Some(n);
            } else if let Some(v) = file_variable(line) {
                file.variables.push(v);
            } else if line.trim().is_empty() || is_comment(line) {
            } else if let Some(r) = request_line(line) {
                request = Some((i, r));
                i += 1;
                break;
            }
            i += 1;
        }
        let Some((req_idx, (method, mut url))) = request else { continue };
        // A long request target goes on indented lines: one starting with `/`, `?` or `&`, and any one
        // after a part ending in `?` or `&` (`…/html?`, then `firstname=John&`, as IntelliJ IDEA's "Put
        // query parameters on separate lines" writes them). Line breaks and indents are not sent.
        while i < lines.len() {
            let l = lines[i];
            let t = without_version(l.trim());
            let continues = url.ends_with(['?', '&']) || t.starts_with(['?', '&', '/']);
            if l.starts_with([' ', '\t']) && !t.is_empty() && continues {
                url.push_str(t);
                i += 1;
            } else {
                break;
            }
        }
        let mut headers = Vec::new();
        while i < lines.len() {
            let l = lines[i];
            if l.trim().is_empty() {
                i += 1;
                break;
            }
            if !is_comment(l)
                && let Some(h) = header(l)
            {
                headers.push(h);
            }
            i += 1;
        }
        let (body, handlers) = body_and_handlers(&lines[i.min(lines.len())..]);
        // Trailing blank lines are not part of the block's visible extent.
        let mut last = lines.len();
        while last > req_idx + 1 && lines[last - 1].trim().is_empty() {
            last -= 1;
        }
        let index = file.requests.len() as u32;
        file.requests.push(RawRequest {
            block: HttpRequestBlock {
                index,
                name,
                method,
                url,
                line: start + req_idx as u32,
                start_line: start,
                end_line: start + last.saturating_sub(1) as u32,
            },
            headers,
            body,
            handlers,
        });
    }
    file
}

fn body_and_handlers(lines: &[&str]) -> (Vec<BodyPart>, Vec<ResponseHandler>) {
    let mut out = Vec::new();
    let mut handlers = Vec::new();
    let mut inline: Option<String> = None;
    for &l in lines {
        let t = l.trim_start();
        if let Some(buf) = inline.as_mut() {
            if let Some(end) = t.find("%}") {
                buf.push_str(&t[..end]);
                let source = inline.take().unwrap();
                handlers.push(ResponseHandler::Inline(trim_handler_source(&source)));
            } else {
                buf.push_str(t);
                buf.push('\n');
            }
            continue;
        }
        if let Some(rest) = t.strip_prefix("> {%") {
            let rest = rest.trim_start();
            if let Some(end) = rest.find("%}") {
                handlers.push(ResponseHandler::Inline(trim_handler_source(&rest[..end])));
            } else {
                let mut buf = String::new();
                if !rest.is_empty() {
                    buf.push_str(rest);
                    buf.push('\n');
                }
                inline = Some(buf);
            }
            continue;
        }
        if t.starts_with("<>") || t.starts_with(">>") {
            continue;
        }
        if let Some(path) = t.strip_prefix("> ") {
            let path = path.trim();
            if !path.is_empty() {
                handlers.push(ResponseHandler::File(path.to_owned()));
            }
            continue;
        }
        if let Some(path) = t.strip_prefix("< ") {
            // Pre-request `< {% … %}` is not supported; leave it out of the body.
            if path.trim_start().starts_with("{%") {
                continue;
            }
            out.push(BodyPart::File(path.trim().to_owned()));
        } else {
            out.push(BodyPart::Text(l.to_owned()));
        }
    }
    if let Some(buf) = inline {
        handlers.push(ResponseHandler::Inline(trim_handler_source(&buf)));
    }
    while matches!(out.last(), Some(BodyPart::Text(t)) if t.trim().is_empty()) {
        out.pop();
    }
    while matches!(out.first(), Some(BodyPart::Text(t)) if t.trim().is_empty()) {
        out.remove(0);
    }
    (out, handlers)
}

fn trim_handler_source(source: &str) -> String {
    source.trim().to_owned()
}

/// The blocks only (gutter, Run All).
pub fn requests(text: &str) -> Vec<HttpRequestBlock> {
    parse(text).requests.into_iter().map(|r| r.block).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLE: &str = r#"@host = example.com
### Get user
# a comment
GET https://{{host}}/users/1 HTTP/1.1
Accept: application/json
# not a header
X-Trace: 1

###
# @name create
POST https://{{host}}/users
    ?page=1
    &size=2
Content-Type: application/json

{
  "a": 1
}
< ./extra.json

> {%
  client.log(1)
%}

### bare
https://example.com/health
"#;

    #[test]
    fn parses_requests_names_and_blocks() {
        let f = parse(SAMPLE);
        assert_eq!(f.variables, vec![("host".into(), "example.com".into())]);
        assert_eq!(f.requests.len(), 3);
        let a = &f.requests[0];
        assert_eq!(a.block.name.as_deref(), Some("Get user"));
        assert_eq!(a.block.method, "GET");
        assert_eq!(a.block.url, "https://{{host}}/users/1");
        assert_eq!(a.block.line, 3);
        assert_eq!(a.headers, vec![("Accept".into(), "application/json".into()), ("X-Trace".into(), "1".into())]);
        assert!(a.body.is_empty());

        let b = &f.requests[1];
        assert_eq!(b.block.name.as_deref(), Some("create"));
        assert_eq!(b.block.url, "https://{{host}}/users?page=1&size=2");
        assert_eq!(b.block.line, 10);
        assert_eq!(
            b.body,
            vec![
                BodyPart::Text("{".into()),
                BodyPart::Text("  \"a\": 1".into()),
                BodyPart::Text("}".into()),
                BodyPart::File("./extra.json".into()),
            ]
        );
        assert_eq!(b.handlers, vec![ResponseHandler::Inline("client.log(1)".into())]);

        let c = &f.requests[2];
        assert_eq!(c.block.method, "GET");
        assert_eq!(c.block.name.as_deref(), Some("bare"));
        assert_eq!(c.block.url, "https://example.com/health");
        assert_eq!(c.block.start_line, 25);
        assert_eq!(c.block.end_line, 25);
    }

    #[test]
    fn ignores_blocks_without_a_request_and_crlf() {
        let f = parse("### only comments\r\n# nothing\r\n###\r\nDELETE /x\r\nA: b\r\n");
        assert_eq!(f.requests.len(), 1);
        assert_eq!(f.requests[0].block.method, "DELETE");
        assert_eq!(f.requests[0].block.index, 0);
        assert_eq!(f.requests[0].headers, vec![("A".into(), "b".into())]);
    }

    #[test]
    fn joins_a_request_target_written_on_separate_lines() {
        let url = |text: &str| parse(text).requests[0].block.url.clone();
        // The two layouts of IntelliJ IDEA's documentation, "Break long requests into several lines".
        let f = parse(
            "GET https://example.com:8080/api/get/html?\n    firstname=John&\n    lastname=Doe&\n    planet=Tatooine&\n    town=Freetown\nAccept: */*\n",
        );
        assert_eq!(
            f.requests[0].block.url,
            "https://example.com:8080/api/get/html?firstname=John&lastname=Doe&planet=Tatooine&town=Freetown"
        );
        assert_eq!(f.requests[0].headers, vec![("Accept".into(), "*/*".into())]);
        assert_eq!(
            url("GET http://example.com:8080\n    /api\n    /html\n    /get\n    ?id=123\n    &value=content\n"),
            "http://example.com:8080/api/html/get?id=123&value=content"
        );
        // A first line ending in `&`, tabs, and the protocol version after the last part.
        assert_eq!(
            url("GET https://example.com/api?a=1&\n\tb=2&\n\tc=3 HTTP/1.1\n"),
            "https://example.com/api?a=1&b=2&c=3"
        );
        // Indented lines after a target that is complete stay headers.
        let f = parse("GET https://example.com/api\n  Accept: */*\n");
        assert_eq!(f.requests[0].block.url, "https://example.com/api");
        assert_eq!(f.requests[0].headers, vec![("Accept".into(), "*/*".into())]);
    }

    #[test]
    fn plain_text_is_not_a_request() {
        assert!(parse("hello world\n").requests.is_empty());
        assert!(parse("GET\n").requests.is_empty());
    }

    #[test]
    fn collects_inline_and_file_response_handlers() {
        let f = parse(
            "GET https://example.com\n\n> {% client.global.set(\"a\", 1); %}\n> ./ok.js\n>> saved.json\n<> prev.json\n",
        );
        assert_eq!(
            f.requests[0].handlers,
            vec![
                ResponseHandler::Inline("client.global.set(\"a\", 1);".into()),
                ResponseHandler::File("./ok.js".into()),
            ]
        );
        assert!(f.requests[0].body.is_empty());
    }
}
