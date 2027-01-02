//! Parser for IntelliJ-style `.http` / `.rest` request files.
//!
//! ```text
//! @host = example.com          # file variable
//! ### Get user                 # separator; the rest of the line names the request
//! # @name getUser              # explicit name
//! # @no-cookie-jar             # do not save the cookies it receives
//! # @no-redirect               # return a redirect instead of following it
//! # @timeout 600               # seconds without data from the server (or `100 ms`, `2 m`)
//! # @connection-timeout 10     # the same for connecting
//! GET https://{{host}}/users/1
//! Accept: application/json
//!
//! { "body": true }
//! < ./payload.json             # body include
//! ```
//!
//! Response handlers (`> {% … %}`, `> file.js`) run after the response. Pre-request
//! scripts (`< {% … %}`, `< file.js`) before the request line run before the request
//! is sent. Response redirects (`>> file`, `>>! file`) save the response body to a
//! file. References to previous responses (`<> file`) are recognised and skipped. A
//! `< {% … %}` block after the request line is skipped entirely: it is not a body
//! and it is not executed.
//! `import path.http` (first block only) and `run <file | #name>` are directives,
//! not request lines. Lines inside `< {% … %}` stay script text.

use ide_core::{CancellationToken, IdeError, IdeResult};
use serde::{Deserialize, Serialize};
use specta::Type;

pub const METHODS: &[&str] =
    &["GET", "POST", "PUT", "DELETE", "PATCH", "HEAD", "OPTIONS", "TRACE", "CONNECT", crate::grpc::METHOD];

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
    /// `"request"` or `"run"`.
    pub kind: String,
    /// First and last line (0-based, inclusive) of an inline-only body; absent when empty, non-contiguous, or containing `< file` includes.
    #[serde(default)]
    pub body_start_line: Option<u32>,
    #[serde(default)]
    pub body_end_line: Option<u32>,
    /// Value of the first `Content-Type` header as written (variables not substituted).
    #[serde(default)]
    pub content_type: Option<String>,
}

/// A body line: literal text, `< path` (file contents as they are) or `<@ path` (file contents
/// with variables substituted).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BodyPart {
    Text(String),
    File(String),
    Template(String),
}

/// What a body line starts with when it names a file instead of being text.
const FILE_LINES: [&str; 5] = ["< ", "<@ ", "> ", "<>", ">>"];

/// An inline `{% … %}` script, or a `file.js` path as written.
///
/// The same shape is a pre-request script (`<`) and a response handler (`>`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Script {
    Inline(String),
    File(String),
}

/// A response redirect directive (`>> path` or `>>! path`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResponseRedirect {
    /// Destination path as written (variables not yet substituted).
    pub path: String,
    /// `true` for `>>!` (overwrite if existing), `false` for `>>` (keep existing, add suffix).
    pub overwrite: bool,
}

/// A request with every part still unsubstituted.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RawRequest {
    pub block: HttpRequestBlock,
    pub headers: Vec<(String, String)>,
    pub body: Vec<BodyPart>,
    /// `< {% … %}` and `< path` above the request line, in file order.
    pub pre_scripts: Vec<Script>,
    pub handlers: Vec<Script>,
    /// `>> path` or `>>! path` response redirect, if present.
    pub response_redirect: Option<ResponseRedirect>,
    /// `# @no-cookie-jar` above the request line.
    pub no_cookie_jar: bool,
    /// `# @no-redirect` above the request line.
    pub no_redirect: bool,
    /// Values of `# @timeout` and `# @connection-timeout` above the request line, as written.
    pub timeout: Option<String>,
    pub connection_timeout: Option<String>,
}

/// `import path` as written. `line` is 0-based.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Import {
    pub path: String,
    pub line: u32,
}

/// A `run` directive. `target` is the file or `#name` without the override tail.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RunDirective {
    pub block: HttpRequestBlock,
    pub target: String,
    pub overrides: Vec<(String, String)>,
}

/// One gutter entry, in file order. The index lives on the block.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Entry {
    Request(RawRequest),
    Run(RunDirective),
}

/// Everything parsed from one file.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct HttpFile {
    /// `@name = value` file variables, in order (later wins).
    pub variables: Vec<(String, String)>,
    pub entries: Vec<Entry>,
    /// `import` lines in the first block, before the first `###`.
    pub imports: Vec<Import>,
    /// `import` lines after the first `###`. Resolving a `run` reports these.
    pub misplaced_imports: Vec<Import>,
}

impl HttpFile {
    /// Request number `n` in file order, skipping `run` entries.
    pub fn request(&self, n: usize) -> &RawRequest {
        self.entries
            .iter()
            .filter_map(|entry| match entry {
                Entry::Request(request) => Some(request),
                Entry::Run(_) => None,
            })
            .nth(n)
            .expect("request")
    }

    pub fn request_len(&self) -> usize {
        self.entries.iter().filter(|entry| matches!(entry, Entry::Request(_))).count()
    }
}

fn is_separator(line: &str) -> bool {
    line.trim_start().starts_with("###")
}

fn is_comment(line: &str) -> bool {
    let t = line.trim_start();
    t.starts_with('#') || t.starts_with("//")
}

/// A comment's text, without its `#` or `//`.
fn comment_text(line: &str) -> Option<&str> {
    let t = line.trim_start();
    t.strip_prefix('#').or_else(|| t.strip_prefix("//")).map(str::trim_start)
}

/// Whether `line` is `# @tag` / `// @tag`, a note after it allowed.
fn has_tag(line: &str, tag: &str) -> bool {
    comment_text(line).and_then(|t| t.split_whitespace().next()) == Some(tag)
}

/// The value of `# @name foo` / `// @name foo` / `# @name=foo`.
fn tag_value(line: &str, tag: &str) -> Option<String> {
    let rest = comment_text(line)?.strip_prefix(tag)?;
    let value = rest.trim_start_matches([' ', '\t', '=']).trim();
    (!value.is_empty() && (rest.starts_with([' ', '\t', '=']))).then(|| value.to_owned())
}

/// The value of `# @timeout 5 s`. Words (`# @timeout is set by the gateway`) are a plain comment.
fn timeout_tag(line: &str, tag: &str) -> Option<String> {
    tag_value(line, tag).filter(|value| !value.starts_with(char::is_alphabetic))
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

/// RFC 9110 uppercase extension method token (`PROPFIND`, `LOCK`, `MKCOL`, …).
fn is_custom_method(s: &str) -> bool {
    let mut bytes = s.bytes();
    bytes.next().is_some_and(|b| b.is_ascii_uppercase())
        && bytes.all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'-' || b == b'_')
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
    } else if is_custom_method(first) && looks_like_url(rest) {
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
type Block<'a> = (u32, Option<String>, Vec<&'a str>);
fn blocks<'a>(text: &'a str, cancel: &CancellationToken) -> IdeResult<Vec<Block<'a>>> {
    let mut out = Vec::new();
    let mut start = 0u32;
    let mut title: Option<String> = None;
    let mut cur: Vec<&str> = Vec::new();
    for (i, raw) in text.split('\n').enumerate() {
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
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
    Ok(out)
}

/// A pre-request script's first close can leave an ambiguous tail even in a later
/// block. Only that check carries over a separator, never a script or body template.
fn validate_boundaries(
    lines: &[&str],
    first: u32,
    body_start: usize,
    pre_script_closed: &mut bool,
    cancel: &CancellationToken,
) -> IdeResult<()> {
    let mut open = None;
    let mut template_open = false;
    for (i, line) in lines.iter().enumerate() {
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        let mut rest = line.trim_start();
        if open.is_none() {
            for marker in ['<', '>'] {
                if let Some(after) = inline_rest(rest, marker) {
                    open = Some(marker);
                    rest = after;
                    break;
                }
            }
        }
        if let Some(marker) = open {
            template_open = false;
            if rest.contains("%}") {
                *pre_script_closed |= marker == '<';
                open = None;
            }
        } else if *pre_script_closed {
            let literal = i >= body_start && !FILE_LINES.iter().any(|&prefix| rest.starts_with(prefix));
            let Some(pending) = scan_template(rest, literal && template_open) else {
                return Err(IdeError::invalid(format!(
                    "unexpected closing `%}}` after inline script (line {})",
                    first as usize + i + 1
                )));
            };
            template_open = literal && pending;
        }
    }
    Ok(())
}

/// Whether a literal `{%` is still open at the end of this line. An unmatched
/// script-like close is ambiguous, but a lone opener remains literal text.
fn scan_template(mut line: &str, mut pending: bool) -> Option<bool> {
    let comment = is_comment(line);
    while let Some((before, tail)) = line.split_once("%}") {
        let suffix = tail.trim_start();
        if !comment
            && !pending
            && !before.contains("{%")
            && (before.trim().is_empty() || suffix.is_empty() || suffix.starts_with("//") || suffix.starts_with("/*"))
        {
            return None;
        }
        pending = false;
        line = tail;
    }
    Some(pending || line.contains("{%"))
}

pub fn parse(text: &str) -> IdeResult<HttpFile> {
    parse_cancellable(text, &CancellationToken::new())
}

pub(crate) fn parse_cancellable(text: &str, cancel: &CancellationToken) -> IdeResult<HttpFile> {
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let mut file = HttpFile::default();
    let mut pre_script_closed = false;
    for (block_index, (start, title, lines)) in blocks(text, cancel)?.into_iter().enumerate() {
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        let mut name = title;
        let mut i = 0;
        // Preamble: comments, names, variables, blank lines, imports, runs, and
        // pre-request scripts. Lines inside `< {% … %}` are script text, not a
        // request line, `@var`, `# @name`, `import`, or `run`.
        let mut pre_scripts = Vec::new();
        let mut no_cookie_jar = false;
        let mut no_redirect = false;
        let mut timeout = None;
        let mut connection_timeout = None;
        let mut request = None;
        let mut script_line = None;
        let first_entry = file.entries.len();
        let mut start_line = start;
        while i < lines.len() {
            if cancel.is_cancelled() {
                return Err(IdeError::cancelled());
            }
            let line = lines[i];
            if is_inline_open(line, '<') {
                if script_line.is_none() {
                    script_line = Some(start + i as u32);
                }
                let source = take_pre_request(&lines, &mut i, start, false)?;
                pre_scripts.push(Script::Inline(source));
                continue;
            }
            if is_inline_open(line, '>') {
                take_inline(&lines, &mut i, '>');
                continue;
            }
            if let Some(path) = pre_file_path(line) {
                if script_line.is_none() {
                    script_line = Some(start + i as u32);
                }
                pre_scripts.push(Script::File(path));
                i += 1;
                continue;
            }
            if let Some(n) = tag_value(line, "@name") {
                name = Some(n);
            } else if has_tag(line, "@no-cookie-jar") {
                no_cookie_jar = true;
            } else if has_tag(line, "@no-redirect") {
                no_redirect = true;
            } else if let Some(value) = timeout_tag(line, "@timeout") {
                timeout = Some(value);
            } else if let Some(value) = timeout_tag(line, "@connection-timeout") {
                connection_timeout = Some(value);
            } else if let Some(v) = file_variable(line) {
                file.variables.push(v);
            } else if line.trim().is_empty() || is_comment(line) {
            } else if let Some(path) = import_directive(line) {
                let import = Import { path, line: start + i as u32 };
                if block_index == 0 {
                    file.imports.push(import);
                } else {
                    file.misplaced_imports.push(import);
                }
            } else if let Some(parsed) = run_directive(line) {
                let line_no = start + i as u32;
                let index = file.entries.len() as u32;
                file.entries.push(Entry::Run(RunDirective {
                    block: HttpRequestBlock {
                        index,
                        name: None,
                        method: "RUN".to_owned(),
                        url: parsed.written,
                        line: line_no,
                        start_line: line_no,
                        end_line: line_no,
                        kind: "run".to_owned(),
                        body_start_line: None,
                        body_end_line: None,
                        content_type: None,
                    },
                    target: parsed.target,
                    overrides: parsed.overrides,
                }));
                // Keep the request's preamble in its caret range. Runs match first on their own lines.
                if start_line == line_no {
                    start_line += 1;
                }
            } else if let Some(r) = request_line(line) {
                request = Some((i, r));
                i += 1;
                break;
            }
            i += 1;
        }
        let Some((req_idx, (method, mut url))) = request else {
            if let Some(line) = script_line {
                return Err(IdeError::invalid(format!(
                    "pre-request script has no request below it (line {})",
                    line + 1
                )));
            }
            validate_boundaries(&lines, start, lines.len(), &mut pre_script_closed, cancel)?;
            if let Some(Entry::Run(run)) = file.entries.get_mut(first_entry) {
                run.block.start_line = start;
            }
            continue;
        };
        // A long request target goes on indented lines: one starting with `/`, `?` or `&`, and any one
        // after a part ending in `?` or `&` (`…/html?`, then `firstname=John&`, as IntelliJ IDEA's "Put
        // query parameters on separate lines" writes them). Line breaks and indents are not sent.
        while i < lines.len() {
            if cancel.is_cancelled() {
                return Err(IdeError::cancelled());
            }
            let l = lines[i];
            if is_inline_open(l, '<') || is_inline_open(l, '>') {
                break;
            }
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
        let mut handlers = Vec::new();
        let mut header_redirect = None;
        while i < lines.len() {
            if cancel.is_cancelled() {
                return Err(IdeError::cancelled());
            }
            let l = lines[i];
            // A script block with no blank line before it is not a header. `< {%` is
            // skipped (it is not executed); `> {%` is a response handler.
            if is_inline_open(l, '<') {
                take_pre_request(&lines, &mut i, start, true)?;
                continue;
            }
            if is_inline_open(l, '>') {
                let source = take_inline(&lines, &mut i, '>');
                handlers.push(Script::Inline(source));
                continue;
            }
            if let Some(redirect) = response_redirect_line(l) {
                header_redirect = Some(redirect);
                i += 1;
                continue;
            }
            if l.trim().is_empty() {
                i += 1;
                break;
            }
            if block_index > 0
                && let Some(path) = import_directive(l)
            {
                file.misplaced_imports.push(Import { path, line: start + i as u32 });
            } else if !is_comment(l)
                && let Some(h) = header(l)
            {
                headers.push(h);
            }
            i += 1;
        }
        let body_start = i.min(lines.len());
        let mut body_imports = Vec::new();
        let ParsedBody { parts: body, inline_lines, handlers: more_handlers, response_redirect } =
            body_and_handlers(&lines[body_start..], start + body_start as u32, &mut body_imports, cancel)?;
        let response_redirect = response_redirect.or(header_redirect);
        if block_index > 0 {
            file.misplaced_imports.extend(
                body_imports
                    .into_iter()
                    .map(|(offset, path)| Import { path, line: start + (body_start + offset) as u32 }),
            );
        }
        validate_boundaries(&lines, start, body_start, &mut pre_script_closed, cancel)?;
        handlers.extend(more_handlers);
        // Trailing blank lines are not part of the block's visible extent.
        let mut last = lines.len();
        while last > req_idx + 1 && lines[last - 1].trim().is_empty() {
            last -= 1;
        }
        let content_type = headers.iter().find(|(k, _)| k.eq_ignore_ascii_case("content-type")).map(|(_, v)| v.clone());
        let (body_start_line, body_end_line) = match inline_lines {
            Some((s, e)) => (Some(s), Some(e)),
            None => (None, None),
        };
        let index = file.entries.len() as u32;
        file.entries.push(Entry::Request(RawRequest {
            block: HttpRequestBlock {
                index,
                name,
                method,
                url,
                line: start + req_idx as u32,
                start_line,
                end_line: start + last.saturating_sub(1) as u32,
                kind: "request".to_owned(),
                body_start_line,
                body_end_line,
                content_type,
            },
            headers,
            body,
            pre_scripts,
            handlers,
            response_redirect,
            no_cookie_jar,
            no_redirect,
            timeout,
            connection_timeout,
        }));
    }
    Ok(file)
}

/// `import path.http` / `import path.rest`: one path token, no quotes.
fn import_directive(line: &str) -> Option<String> {
    let path = line.trim().strip_prefix("import")?.strip_prefix(char::is_whitespace)?.trim();
    if path.is_empty() || path.split_whitespace().nth(1).is_some() {
        return None;
    }
    is_http_ext(path).then(|| path.to_owned())
}

struct ParsedRun {
    written: String,
    target: String,
    overrides: Vec<(String, String)>,
}

/// `run <file | #name> [(@name=value, …)]`. The last `(…)` is overrides only when
/// every comma-separated part is `@name=value`.
fn run_directive(line: &str) -> Option<ParsedRun> {
    let written = line.trim().strip_prefix("run")?.strip_prefix(char::is_whitespace)?.trim();
    if written.is_empty() {
        return None;
    }
    let (target, overrides) = split_overrides(written);
    if target.is_empty() {
        return None;
    }
    Some(ParsedRun { written: written.to_owned(), target, overrides })
}

fn split_overrides(written: &str) -> (String, Vec<(String, String)>) {
    let Some(open) = written.rfind("(@") else {
        return (written.trim().to_owned(), Vec::new());
    };
    let tail = written[open..].trim();
    if !tail.ends_with(')') {
        return (written.trim().to_owned(), Vec::new());
    }
    let inside = &tail[1..tail.len() - 1];
    let mut overrides = Vec::new();
    for part in inside.split(',') {
        let part = part.trim();
        let Some(rest) = part.strip_prefix('@') else {
            return (written.trim().to_owned(), Vec::new());
        };
        let Some((name, value)) = rest.split_once('=') else {
            return (written.trim().to_owned(), Vec::new());
        };
        let name = name.trim();
        if name.is_empty() {
            return (written.trim().to_owned(), Vec::new());
        }
        overrides.push((name.to_owned(), value.trim().to_owned()));
    }
    (written[..open].trim().to_owned(), overrides)
}

pub(crate) fn is_http_ext(path: &str) -> bool {
    std::path::Path::new(path)
        .extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case("http") || ext.eq_ignore_ascii_case("rest"))
}

/// Whether every line of `text` stays text in a request's body: none starts the next request, names
/// a file or opens a script.
pub(crate) fn is_body_text(text: &str) -> bool {
    text.lines().all(|line| {
        let t = line.trim_start();
        !(is_separator(line)
            || FILE_LINES.iter().any(|&prefix| t.starts_with(prefix))
            || is_inline_open(line, '<')
            || is_inline_open(line, '>'))
    })
}

/// `< {%` or `> {%` at the start of `line` (leading whitespace ignored).
fn is_inline_open(line: &str, marker: char) -> bool {
    inline_rest(line, marker).is_some()
}

fn inline_rest(line: &str, marker: char) -> Option<&str> {
    let rest = line.trim_start_matches(|c: char| c.is_whitespace() || c == '\u{feff}').strip_prefix(marker)?;
    rest.strip_prefix(char::is_whitespace)?.trim_start().strip_prefix("{%")
}

/// `< path` in the preamble, but not the opening of `< {%`.
fn pre_file_path(line: &str) -> Option<String> {
    let rest = line.trim_start().strip_prefix("< ")?;
    if rest.trim_start().starts_with("{%") {
        return None;
    }
    let path = rest.trim();
    (!path.is_empty()).then(|| path.to_owned())
}

/// Where the inline script opened by `marker` on `lines[from]` closes: the line and the byte
/// offset of the first `%}`, as in IntelliJ IDEA. `lines` are those of one block.
fn inline_end(lines: &[&str], from: usize, marker: char) -> Option<(usize, usize)> {
    let open = lines[from].len() - inline_rest(lines[from], marker).unwrap().len();
    lines.iter().enumerate().skip(from).find_map(|(row, line)| {
        let begin = if row == from { open } else { 0 };
        line[begin..].find("%}").map(|at| (row, begin + at))
    })
}

/// [`take_inline`] for `< {%`, which must close inside its block with nothing after the `%}`:
/// otherwise part of the script could be read, and sent, as a request. `first` is the file line
/// of `lines[0]`.
fn take_pre_request(lines: &[&str], at: &mut usize, first: u32, after_request: bool) -> IdeResult<String> {
    let line = first as usize + *at + 1;
    let Some((row, col)) = inline_end(lines, *at, '<') else {
        return Err(IdeError::invalid(format!(
            "pre-request script is not closed by `%}}` before the next ### (line {line})"
        )));
    };
    // An ambiguous close here could send the remaining JavaScript as body text.
    let before = &lines[row][..col];
    if after_request
        && (before.match_indices("//").any(|(i, _)| !before[..i].ends_with(':'))
            || before.rfind("/*") > before.rfind("*/"))
    {
        return Err(IdeError::invalid(format!(
            "unexpected closing `%}}` in a comment (line {})",
            first as usize + row + 1
        )));
    }
    if !lines[row][col + 2..].trim().is_empty() {
        return Err(IdeError::invalid(format!(
            "unexpected text after `%}}` of a pre-request script (line {})",
            first as usize + row + 1
        )));
    }
    Ok(take_inline(lines, at, '<'))
}

/// Reads the inline script that opens on `lines[*at]` with `marker` (`< {%` or `> {%`); one that
/// is not closed takes the rest of the block. Advances `at` past the closing `%}` line. Only pre-request
/// scripts preserve indentation. Response handlers historically trim each line.
fn take_inline(lines: &[&str], at: &mut usize, marker: char) -> String {
    let from = *at;
    let end = inline_end(lines, from, marker);
    let (last, col) = end.unwrap_or_else(|| (lines.len() - 1, lines[lines.len() - 1].len()));
    *at = last + 1;
    let open = lines[from].len() - inline_rest(lines[from], marker).unwrap().len();
    let mut source = String::new();
    for (row, line) in lines.iter().enumerate().take(last + 1).skip(from) {
        let begin = if row == from { open } else { 0 };
        let stop = if row == last { col } else { line.len() };
        let part = &line[begin..stop];
        source.push_str(if marker == '>' { part.trim_start() } else { part });
        if row < last {
            source.push('\n');
        }
    }
    trim_handler_source(&source)
}

struct ParsedBody {
    parts: Vec<BodyPart>,
    inline_lines: Option<(u32, u32)>,
    handlers: Vec<Script>,
    response_redirect: Option<ResponseRedirect>,
}

/// Parses `>> path` (keep existing, add numeric suffix) or `>>! path` (overwrite).
fn response_redirect_line(line: &str) -> Option<ResponseRedirect> {
    let t = line.trim_start();
    let (overwrite, rest) =
        if let Some(rest) = t.strip_prefix(">>!") { (true, rest) } else { (false, t.strip_prefix(">>")?) };
    let path = rest.strip_prefix(char::is_whitespace)?.trim();
    (!path.is_empty()).then(|| ResponseRedirect { path: path.to_owned(), overwrite })
}

/// Body parts, inline-only contiguous line range `(start, end)` (0-based, inclusive), response
/// handlers, and optional `>>` / `>>!` response redirect. `imports` receives the lines that read
/// as an `import` directive (offset into `lines`, path); they stay in the body.
fn body_and_handlers(
    lines: &[&str],
    first: u32,
    imports: &mut Vec<(usize, String)>,
    cancel: &CancellationToken,
) -> IdeResult<ParsedBody> {
    let mut out: Vec<(u32, BodyPart)> = Vec::new();
    let mut handlers = Vec::new();
    let mut response_redirect = None;
    let mut i = 0;
    while i < lines.len() {
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        let l = lines[i];
        let t = l.trim_start();
        // A pre-request block after the request line is neither the body nor a script.
        if is_inline_open(l, '<') {
            take_pre_request(lines, &mut i, first, true)?;
            continue;
        }
        if is_inline_open(l, '>') {
            let source = take_inline(lines, &mut i, '>');
            handlers.push(Script::Inline(source));
            continue;
        }
        if let Some(redirect) = response_redirect_line(l) {
            response_redirect = Some(redirect);
            i += 1;
            continue;
        }
        if t.starts_with("<>") || t.starts_with(">>") {
            i += 1;
            continue;
        }
        if let Some(path) = t.strip_prefix("> ") {
            let path = path.trim();
            if !path.is_empty() {
                handlers.push(Script::File(path.to_owned()));
            }
            i += 1;
            continue;
        }
        if let Some(path) = import_directive(l) {
            imports.push((i, path));
        }
        let line_no = first + i as u32;
        if let Some(path) = t.strip_prefix("< ") {
            out.push((line_no, BodyPart::File(path.trim().to_owned())));
        } else if let Some(path) = t.strip_prefix("<@ ") {
            out.push((line_no, BodyPart::Template(path.trim().to_owned())));
        } else {
            out.push((line_no, BodyPart::Text(l.to_owned())));
        }
        i += 1;
    }
    while matches!(out.last(), Some((_, BodyPart::Text(t))) if t.trim().is_empty()) {
        out.pop();
    }
    let leading = out.iter().take_while(|(_, part)| matches!(part, BodyPart::Text(t) if t.trim().is_empty())).count();
    out.drain(..leading);
    let inline_range = if !out.is_empty() && out.iter().all(|(_, p)| matches!(p, BodyPart::Text(_))) {
        let start = out.first().unwrap().0;
        let end = out.last().unwrap().0;
        (end - start + 1 == out.len() as u32).then_some((start, end))
    } else {
        None
    };
    let parts = out.into_iter().map(|(_, p)| p).collect();
    Ok(ParsedBody { parts, inline_lines: inline_range, handlers, response_redirect })
}

fn trim_handler_source(source: &str) -> String {
    source.trim().to_owned()
}

/// The blocks only (gutter, Run All), requests and `run` lines. Fails like [`parse`], so the
/// reason a file cannot run reaches the user.
pub fn requests(text: &str) -> IdeResult<Vec<HttpRequestBlock>> {
    Ok(parse(text)?
        .entries
        .into_iter()
        .map(|entry| match entry {
            Entry::Request(request) => request.block,
            Entry::Run(run) => run.block,
        })
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(text: &str) -> HttpFile {
        super::parse(text).unwrap()
    }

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
    fn parses_custom_http_methods_only_with_url_targets() {
        let f = parse("### Lock\nLOCK https://{{host}}/locks/1 HTTP/1.1\n\n### Propfind\nPROPFIND /files/doc\n");
        assert_eq!(f.request_len(), 2);
        assert_eq!(f.request(0).block.method, "LOCK");
        assert_eq!(f.request(0).block.url, "https://{{host}}/locks/1");
        assert_eq!(f.request(1).block.method, "PROPFIND");
        assert_eq!(f.request(1).block.url, "/files/doc");
        // Plain uppercase prose without a URL target is not mistaken for a request line.
        assert_eq!(parse("TODO finish this later\n").request_len(), 0);
    }

    #[test]
    fn parses_requests_names_and_blocks() {
        let f = parse(SAMPLE);
        assert_eq!(f.variables, vec![("host".into(), "example.com".into())]);
        assert_eq!(f.request_len(), 3);
        let a = f.request(0);
        assert_eq!(a.block.name.as_deref(), Some("Get user"));
        assert_eq!(a.block.method, "GET");
        assert_eq!(a.block.url, "https://{{host}}/users/1");
        assert_eq!(a.block.line, 3);
        assert_eq!(a.headers, vec![("Accept".into(), "application/json".into()), ("X-Trace".into(), "1".into())]);
        assert!(a.body.is_empty());

        let b = f.request(1);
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
        assert_eq!(b.handlers, vec![Script::Inline("client.log(1)".into())]);

        let c = f.request(2);
        assert_eq!(c.block.method, "GET");
        assert_eq!(c.block.name.as_deref(), Some("bare"));
        assert_eq!(c.block.url, "https://example.com/health");
        assert_eq!(c.block.start_line, 25);
        assert_eq!(c.block.end_line, 25);
    }

    #[test]
    fn ignores_blocks_without_a_request_and_crlf() {
        let f = parse("### only comments\r\n# nothing\r\n###\r\nDELETE /x\r\nA: b\r\n");
        assert_eq!(f.request_len(), 1);
        assert_eq!(f.request(0).block.method, "DELETE");
        assert_eq!(f.request(0).block.index, 0);
        assert_eq!(f.request(0).headers, vec![("A".into(), "b".into())]);
    }

    #[test]
    fn joins_a_request_target_written_on_separate_lines() {
        let url = |text: &str| parse(text).request(0).block.url.clone();
        // The two layouts of IntelliJ IDEA's documentation, "Break long requests into several lines".
        let f = parse(
            "GET https://example.com:8080/api/get/html?\n    firstname=John&\n    lastname=Doe&\n    planet=Tatooine&\n    town=Freetown\nAccept: */*\n",
        );
        assert_eq!(
            f.request(0).block.url,
            "https://example.com:8080/api/get/html?firstname=John&lastname=Doe&planet=Tatooine&town=Freetown"
        );
        assert_eq!(f.request(0).headers, vec![("Accept".into(), "*/*".into())]);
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
        assert_eq!(f.request(0).block.url, "https://example.com/api");
        assert_eq!(f.request(0).headers, vec![("Accept".into(), "*/*".into())]);
    }

    #[test]
    fn grpc_requests_name_a_server_without_a_scheme() {
        let f = parse(
            "### Greet\nGRPC localhost:9003/example.Greeter/SayHello\nAuthorization: Bearer x\n\n{\"name\": \"World\"}\n",
        );
        let r = f.request(0);
        assert_eq!(
            (r.block.method.as_str(), r.block.url.as_str()),
            ("GRPC", "localhost:9003/example.Greeter/SayHello")
        );
        assert_eq!(r.headers, vec![("Authorization".into(), "Bearer x".into())]);
        assert_eq!(r.body, vec![BodyPart::Text("{\"name\": \"World\"}".into())]);
    }

    #[test]
    fn plain_text_is_not_a_request() {
        assert!(parse("hello world\n").request_len() == 0);
        assert!(parse("GET\n").request_len() == 0);
    }

    #[test]
    fn collects_inline_and_file_response_handlers() {
        let f = parse(
            "GET https://example.com\n\n> {% client.global.set(\"a\", 1); %}\n> ./ok.js\n>> saved.json\n<> prev.json\n",
        );
        assert_eq!(
            f.request(0).handlers,
            vec![Script::Inline("client.global.set(\"a\", 1);".into()), Script::File("./ok.js".into()),]
        );
        assert_eq!(
            f.request(0).response_redirect,
            Some(ResponseRedirect { path: "saved.json".into(), overwrite: false })
        );
        assert!(f.request(0).body.is_empty());
        assert!(f.request(0).pre_scripts.is_empty());
    }

    #[test]
    fn parses_response_redirect_with_or_without_blank_line_and_overwrite() {
        let direct = parse("GET https://example.com/file.zip\n>>! ./out/file.zip\n");
        assert_eq!(
            direct.request(0).response_redirect,
            Some(ResponseRedirect { path: "./out/file.zip".into(), overwrite: true })
        );
        let after_body = parse("POST https://example.com/export\n\n{\"id\":1}\n>> ./report-{{$timestamp}}.pdf\n");
        assert_eq!(
            after_body.request(0).response_redirect,
            Some(ResponseRedirect { path: "./report-{{$timestamp}}.pdf".into(), overwrite: false })
        );
        assert_eq!(after_body.request(0).body, vec![BodyPart::Text("{\"id\":1}".into())]);
    }

    #[test]
    fn multiline_block_above_the_request_is_a_pre_script() {
        let f = parse(
            "###\n< {%\nconst a = 1;\nconst b = 2;\nconst c = 3;\nconst d = 4;\nconst e = 5;\n%}\nGET {{host}}/account\n",
        );
        assert_eq!(f.request_len(), 1);
        assert_eq!(f.request(0).block.method, "GET");
        assert_eq!(f.request(0).block.url, "{{host}}/account");
        assert_eq!(f.request(0).block.line, 8);
        assert_eq!(
            f.request(0).pre_scripts,
            vec![Script::Inline("const a = 1;\nconst b = 2;\nconst c = 3;\nconst d = 4;\nconst e = 5;".into())]
        );
        assert!(f.request(0).handlers.is_empty());
    }

    #[test]
    fn two_scripts_keep_file_order() {
        let f = parse("< sign.js\n< {%\nclient.log(1)\n%}\nGET https://example.com/a\n");
        assert_eq!(
            f.request(0).pre_scripts,
            vec![Script::File("sign.js".into()), Script::Inline("client.log(1)".into())]
        );
        assert_eq!(f.request(0).block.line, 4);
    }

    #[test]
    fn lines_inside_the_block_are_not_a_request_line_or_file_var() {
        let f = parse(
            "< {%\nGET https://evil.example/nope\n@token = stolen\n# @name sneaky\n%}\n# @name real\nGET https://example.com/yes\n",
        );
        assert_eq!(f.request_len(), 1);
        assert_eq!(f.request(0).block.method, "GET");
        assert_eq!(f.request(0).block.url, "https://example.com/yes");
        assert_eq!(f.request(0).block.name.as_deref(), Some("real"));
        assert!(f.variables.is_empty());
        let Script::Inline(source) = &f.request(0).pre_scripts[0] else { panic!("inline") };
        assert!(source.contains("GET https://evil.example/nope"));
        assert!(source.contains("@token = stolen"));
        assert!(source.contains("# @name sneaky"));
    }

    #[test]
    fn script_at_the_start_of_the_file_without_a_separator() {
        let f = parse("< scripts/sign.js\n\nPOST {{host}}/pets\n");
        assert_eq!(f.request_len(), 1);
        assert_eq!(f.request(0).block.method, "POST");
        assert_eq!(f.request(0).block.url, "{{host}}/pets");
        assert_eq!(f.request(0).block.line, 2);
        assert_eq!(f.request(0).pre_scripts, vec![Script::File("scripts/sign.js".into())]);
    }

    #[test]
    fn ignores_literal_closing_markers_in_preamble_comments() {
        let f = parse("< {% %}\nGET /a\n###\n# literal marker %}\n// another %}\nGET /b");
        assert_eq!(f.entries.len(), 2);
    }

    #[test]
    fn multiline_body_templates_after_a_pre_script_stay_literal() {
        let f = parse(
            "< {% client.log('ready'); %}\r\nPOST /echo\r\nContent-Type: text/plain\r\n\r\n\
             {% if enabled\r\n%}\r\nhello\r\n{% endif %}\r\n",
        );
        assert_eq!(f.request_len(), 1);
        let request = f.request(0);
        assert_eq!(request.pre_scripts, [Script::Inline("client.log('ready');".into())]);
        assert!(request.handlers.is_empty());
        assert_eq!(request.body, ["{% if enabled", "%}", "hello", "{% endif %}"].map(|s| BodyPart::Text(s.into())));
    }

    #[test]
    fn blank_line_and_comment_between_script_and_request_line() {
        let f = parse("< {%\nvar x = 1\n%}\n\n# note\nGET https://example.com/a\n");
        assert_eq!(f.request(0).block.url, "https://example.com/a");
        assert_eq!(f.request(0).block.line, 5);
        assert_eq!(f.request(0).pre_scripts, vec![Script::Inline("var x = 1".into())]);
    }

    #[test]
    fn import_run_and_javascript_import_inside_the_block_stay_script_text() {
        let f = parse(
            "< {%\nimport ./auth.http\nrun #login\nimport { sign } from \"sign\"\n%}\nGET https://example.com/a\n",
        );
        assert_eq!(f.request_len(), 1);
        assert_eq!(f.request(0).block.url, "https://example.com/a");
        let Script::Inline(source) = &f.request(0).pre_scripts[0] else { panic!("inline") };
        assert!(source.contains("import ./auth.http"));
        assert!(source.contains("run #login"));
        assert!(source.contains("import { sign } from \"sign\""));
        assert!(f.variables.is_empty());
    }

    #[test]
    fn block_after_the_request_line_is_not_part_of_the_body() {
        let f = parse("POST {{host}}/items\n\n< {%\none\ntwo\nthree\n%}\n{\"a\":1}\n");
        assert!(f.request(0).pre_scripts.is_empty());
        assert!(f.request(0).handlers.is_empty());
        assert_eq!(f.request(0).body, vec![BodyPart::Text("{\"a\":1}".into())]);
    }

    #[test]
    fn pre_request_block_right_after_headers_is_not_headers() {
        let f = parse("GET https://example.com/a\nAccept: */*\n< {%\nx: 1\n%}\n");
        assert_eq!(f.request(0).headers, vec![("Accept".into(), "*/*".into())]);
        assert!(f.request(0).pre_scripts.is_empty());
        assert!(f.request(0).body.is_empty());
        assert!(f.request(0).handlers.is_empty());
    }

    #[test]
    fn response_handler_right_after_headers_is_a_handler() {
        let f = parse("GET https://example.com/a\nAccept: */*\n> {%\nclient.test(\"ok\", function() {})\n%}\n");
        assert_eq!(f.request(0).headers, vec![("Accept".into(), "*/*".into())]);
        assert_eq!(f.request(0).handlers, vec![Script::Inline("client.test(\"ok\", function() {})".into())]);
        assert!(f.request(0).body.is_empty());
        assert!(f.request(0).pre_scripts.is_empty());
    }

    fn run_of(file: &HttpFile, n: usize) -> &RunDirective {
        file.entries
            .iter()
            .filter_map(|entry| match entry {
                Entry::Run(run) => Some(run),
                Entry::Request(_) => None,
            })
            .nth(n)
            .expect("run")
    }

    #[test]
    fn import_and_run_before_request() {
        let f = parse("import ./auth.http\nimport ./base.rest\n\n###\nrun #login\nGET https://example.test/orders\n");
        assert_eq!(
            f.imports.iter().map(|import| import.path.as_str()).collect::<Vec<_>>(),
            vec!["./auth.http", "./base.rest"]
        );
        assert!(f.misplaced_imports.is_empty());
        assert_eq!(f.entries.len(), 2);
        let run = run_of(&f, 0);
        assert_eq!(run.block.kind, "run");
        assert_eq!(run.block.method, "RUN");
        assert_eq!(run.block.url, "#login");
        assert_eq!(run.block.index, 0);
        assert_eq!(run.block.line, run.block.start_line);
        assert_eq!(run.block.start_line, run.block.end_line);
        assert!(run.block.name.is_none());
        let request = f.request(0);
        assert_eq!(request.block.kind, "request");
        assert_eq!(request.block.index, 1);
        assert_eq!(request.block.method, "GET");

        let hidden = parse("< {%\nimport ./hidden.http\nrun #nope\n%}\nGET https://example.test/a\n");
        assert!(hidden.imports.is_empty());
        assert!(hidden.entries.iter().all(|entry| matches!(entry, Entry::Request(_))));
        let Script::Inline(source) = &hidden.request(0).pre_scripts[0] else { panic!("inline") };
        assert!(source.contains("import ./hidden.http"));
        assert!(source.contains("run #nope"));
    }

    #[test]
    fn import_below_first_block_goes_to_misplaced_imports() {
        let f = parse("###\nimport ./auth.http\nGET https://example.test/a\n");
        assert!(f.imports.is_empty());
        assert_eq!(f.misplaced_imports.len(), 1);
        assert_eq!(f.misplaced_imports[0].path, "./auth.http");
        assert_eq!(f.misplaced_imports[0].line, 1);
        assert_eq!(f.request_len(), 1);
    }

    #[test]
    fn import_without_http_path_is_not_a_directive_and_js_import_at_file_start_yields_no_entry_or_error() {
        let f = parse("import { sign } from \"sign\"\nGET https://example.test/a\n");
        assert!(f.imports.is_empty());
        assert!(f.misplaced_imports.is_empty());
        assert_eq!(f.request_len(), 1);
        assert_eq!(f.entries.len(), 1);
        assert_eq!(f.request(0).block.url, "https://example.test/a");
    }

    #[test]
    fn consecutive_runs_without_separator() {
        let f = parse("run #login\nrun #profile\n");
        assert_eq!(f.entries.len(), 2);
        assert_eq!(f.request_len(), 0);
        assert_eq!(run_of(&f, 0).block.url, "#login");
        assert_eq!(run_of(&f, 0).block.index, 0);
        assert_eq!(run_of(&f, 1).block.url, "#profile");
        assert_eq!(run_of(&f, 1).block.index, 1);
        assert_eq!(run_of(&f, 0).block.line + 1, run_of(&f, 1).block.line);
    }

    #[test]
    fn run_and_request_in_one_block_have_own_lines_and_request_keeps_name() {
        let f = parse("### Orders\nrun #login\nGET https://example.test/orders\n");
        assert_eq!(f.entries.len(), 2);
        let run = run_of(&f, 0);
        assert_eq!(run.block.line, 1);
        assert_eq!(run.block.start_line, 1);
        assert_eq!(run.block.end_line, 1);
        assert!(run.block.name.is_none());
        let request = f.request(0);
        assert_eq!(request.block.name.as_deref(), Some("Orders"));
        assert_eq!(request.block.line, 2);
        assert_eq!(request.block.start_line, 2);
        assert!(request.block.end_line >= request.block.line);
    }

    #[test]
    fn run_after_request_line_stays_in_body() {
        let f = parse("POST https://example.test/notes\n\nrun #login\n");
        assert_eq!(f.entries.len(), 1);
        assert_eq!(f.request(0).block.kind, "request");
        assert_eq!(f.request(0).body, vec![BodyPart::Text("run #login".into())]);
    }

    #[test]
    fn run_target_name_with_spaces() {
        let f = parse("run #Get token\n");
        assert_eq!(run_of(&f, 0).target, "#Get token");
        assert_eq!(run_of(&f, 0).block.url, "#Get token");
    }

    #[test]
    fn name_directive_applies_to_request_not_run() {
        let f = parse("// @name login\nrun ./auth.http\nGET https://example.test/a\n");
        assert!(run_of(&f, 0).block.name.is_none());
        assert_eq!(f.request(0).block.name.as_deref(), Some("login"));
    }

    #[test]
    fn override_with_one_and_two_variables() {
        let f = parse("run #login (@host=x.test)\nrun #login (@host=x.test, @token=abc)\n");
        assert_eq!(run_of(&f, 0).overrides, vec![("host".into(), "x.test".into())]);
        assert_eq!(run_of(&f, 0).block.url, "#login (@host=x.test)");
        assert_eq!(run_of(&f, 0).target, "#login");
        assert_eq!(run_of(&f, 1).overrides, vec![("host".into(), "x.test".into()), ("token".into(), "abc".into())]);
    }

    #[test]
    fn parentheses_without_at_sign_are_part_of_name() {
        let f = parse("run #name (with parens)\n");
        assert_eq!(run_of(&f, 0).target, "#name (with parens)");
        assert!(run_of(&f, 0).overrides.is_empty());
        assert_eq!(run_of(&f, 0).block.url, "#name (with parens)");
    }

    #[test]
    fn file_without_import_and_run_parses_as_before() {
        let f = parse(SAMPLE);
        assert!(f.imports.is_empty());
        assert!(f.misplaced_imports.is_empty());
        assert_eq!(f.request_len(), 3);
        assert_eq!(f.entries.len(), 3);
        assert!(f.entries.iter().all(|entry| match entry {
            Entry::Request(request) => request.block.kind == "request",
            Entry::Run(_) => false,
        }));
        assert_eq!(f.request(0).block.name.as_deref(), Some("Get user"));
        assert_eq!(f.request(0).block.start_line, 2);
    }

    #[test]
    fn caret_in_run_only_preamble_stays_in_its_block() {
        let blocks = requests("GET https://example.test/\n###\n# comment\nrun #login\n").unwrap();
        assert_eq!(blocks[1].start_line, 2);
    }

    #[test]
    fn caret_in_pre_request_script_matches_its_request_with_or_without_run() {
        for directive in ["", "run #login\n"] {
            let text = format!(
                "### login\nGET https://example.test/login\n### orders\n# comment\n< {{%\nclient.log(1)\n%}}\n{directive}GET https://example.test/orders\n"
            );
            let blocks = requests(&text).unwrap();
            let at = |line| blocks.iter().find(|b| (b.start_line..=b.end_line).contains(&line));
            for line in 3..=6 {
                assert_eq!(at(line), blocks.last(), "line {line}, directive {directive:?}");
            }
            assert_eq!(at(7), Some(&blocks[1]));
        }
    }

    #[test]
    fn script_above_run_belongs_to_block_request_and_run_has_no_scripts() {
        let f = parse("< {%\nclient.log(1)\n%}\nrun #login\nGET https://example.test/orders\n");
        assert_eq!(f.entries.len(), 2);
        assert!(matches!(f.entries[0], Entry::Run(_)));
        assert_eq!(f.request(0).pre_scripts, vec![Script::Inline("client.log(1)".into())]);
    }

    #[test]
    fn script_without_a_request_line_is_an_error() {
        for text in [
            "< {% client.global.set(\"nonce\", \"signed\"); %}\n###\nGET https://example.test/orders\n",
            "< sign.js\n###\nGET https://example.test/orders\n",
            "< {%\n/* example %}\n### demo\nGET https://example.test/unintended\n*/\n%}\nGET https://example.test/a\n",
        ] {
            let err = super::parse(text).unwrap_err();
            assert!(err.message.contains("has no request below it (line 1)"), "{text}: {}", err.message);
        }
    }

    #[test]
    fn script_and_run_in_block_without_request_is_parse_error_at_script_line() {
        let err = super::parse("< {%\nclient.log(1)\n%}\nrun #login\n").unwrap_err();
        assert!(err.message.contains("pre-request script has no request below it"), "{}", err.message);
        assert!(err.message.contains("line 1"), "{}", err.message);
    }

    #[test]
    fn request_blocks_report_inline_body_line_range_and_written_content_type() {
        let text = [
            "POST https://example.test/one",
            "Content-Type: application/json; charset={{charset}}",
            "",
            "",
            "{",
            r#"  "name": "alice""#,
            "}",
            "",
            "> {%",
            r#"  client.test("ok", function() {});"#,
            "%}",
            "",
            "### Headerless JSON",
            "POST https://example.test/two",
            "",
            r#"{"id": 1}"#,
            "",
            "### File include body has no inline range",
            "POST https://example.test/file",
            "Content-Type: application/json",
            "",
            "< ./payload.json",
            "",
            "### Interleaved script inside body has no contiguous range",
            "POST https://example.test/interleaved",
            "Content-Type: application/json",
            "",
            "{",
            "> {% client.log(1); %}",
            r#"  "a": 1"#,
            "}",
            "",
            "### Multipart keeps written Content-Type",
            "POST https://example.test/upload",
            "content-type: multipart/form-data; boundary=WebAppBoundary",
            "",
            "--WebAppBoundary",
            "Content-Disposition: form-data; name=\"field\"",
            "",
            "value",
            "--WebAppBoundary--",
            "",
            "### Run directive has no body or Content-Type",
            "run #login",
        ]
        .join("\n");

        let blocks = requests(&text).unwrap();
        assert_eq!(blocks.len(), 6);

        // Request 0: inline JSON with leading/trailing blank lines trimmed and handler script excluded.
        assert_eq!(blocks[0].body_start_line, Some(4));
        assert_eq!(blocks[0].body_end_line, Some(6));
        assert_eq!(blocks[0].content_type.as_deref(), Some("application/json; charset={{charset}}"));

        // Request 1: headerless single-line JSON body.
        assert_eq!(blocks[1].body_start_line, Some(15));
        assert_eq!(blocks[1].body_end_line, Some(15));
        assert_eq!(blocks[1].content_type, None);

        // Request 2: `< file` include omits body range while keeping Content-Type.
        assert_eq!(blocks[2].body_start_line, None);
        assert_eq!(blocks[2].body_end_line, None);
        assert_eq!(blocks[2].content_type.as_deref(), Some("application/json"));

        // Request 3: script interleaved inside body omits body range.
        assert_eq!(blocks[3].body_start_line, None);
        assert_eq!(blocks[3].body_end_line, None);
        assert_eq!(blocks[3].content_type.as_deref(), Some("application/json"));

        // Request 4: multipart reports its Content-Type as written (case-insensitive header match).
        assert_eq!(blocks[4].body_start_line, Some(36));
        assert_eq!(blocks[4].body_end_line, Some(40));
        assert_eq!(blocks[4].content_type.as_deref(), Some("multipart/form-data; boundary=WebAppBoundary"));

        // Entry 5: `run` directive has no body or Content-Type.
        assert_eq!(blocks[5].kind, "run");
        assert_eq!(blocks[5].body_start_line, None);
        assert_eq!(blocks[5].body_end_line, None);
        assert_eq!(blocks[5].content_type, None);
    }
}
