//! A pasted `curl …` command as a request.

use super::form::{BOUNDARY, Field};
use super::{options, words};
use crate::parse::is_body_text;
use base64::Engine;
use base64::engine::general_purpose::STANDARD;

/// The request a `curl …` command sends, as `.http` text; `None` when `cmd` is not a cURL
/// command, names no URL, or sends something a request file can't express (standard input, several
/// files joined into one body, body lines with a meaning of their own in the file, credentials for
/// another scheme than Basic).
pub fn from_curl(cmd: &str) -> Option<String> {
    let words = words::split(cmd)?;
    let (command, args) = words.split_first()?;
    if command != "curl" {
        return None;
    }
    let mut request = Request::default();
    for (name, value) in options::parse(args)? {
        if name == "next" {
            break;
        }
        request.apply(name, value)?;
    }
    request.into_http()
}

enum Data {
    Text(String),
    File(String),
}

#[derive(Default)]
struct Request {
    method: Option<String>,
    url: Option<String>,
    globoff: bool,
    headers: Vec<Header>,
    /// Headers cURL is told not to send (`-H 'Name:'`), in lower case.
    removed: Vec<String>,
    data: Vec<Data>,
    query: Vec<String>,
    form: Vec<Field>,
    upload: Option<String>,
    range: Option<String>,
    /// `--digest` and the like: `-u` is not sent as `Authorization: Basic`.
    other_auth: bool,
    json: bool,
    get: bool,
    head: bool,
}

struct Header {
    name: String,
    value: String,
    /// Set with `-H`, which wins over the options that set the same header.
    explicit: bool,
}

impl Request {
    fn apply(&mut self, name: &str, value: &str) -> Option<()> {
        match name {
            "request" => self.method = Some(value.to_owned()),
            "url" if self.url.is_none() => self.url = Some(value.to_owned()),
            "globoff" => self.globoff = true,
            "header" => self.header(value),
            "data" | "data-ascii" | "data-binary" => self.data.push(data(value)?),
            "data-raw" => self.data.push(Data::Text(value.to_owned())),
            "data-urlencode" => self.data.push(Data::Text(urlencode(value)?)),
            "json" => {
                // Unlike other data, several `--json` are joined without a `&`.
                match (self.data.last_mut(), data(value)?) {
                    (Some(Data::Text(last)), Data::Text(more)) => last.push_str(&more),
                    (_, more) => self.data.push(more),
                }
                self.json = true;
            }
            "url-query" => self.query.push(match value.strip_prefix('+') {
                Some(raw) => raw.to_owned(),
                None => urlencode(value)?,
            }),
            "form" => self.form.push(Field::parse(value)?),
            "form-string" => self.form.push(Field::literal(value)?),
            "upload-file" if matches!(value, "" | "-" | ".") => return None,
            "upload-file" => self.upload = Some(value.to_owned()),
            "range" => self.range = Some(value.to_owned()),
            "digest" | "ntlm" | "negotiate" | "anyauth" | "aws-sigv4" => self.other_auth = true,
            "user" => self.derive("Authorization", basic(value)),
            "oauth2-bearer" => self.derive("Authorization", format!("Bearer {value}")),
            // Without a `=` it names a file to read cookies from.
            "cookie" if value.contains('=') => {
                match self.headers.iter_mut().find(|h| !h.explicit && h.name == "Cookie") {
                    Some(cookie) => cookie.value = format!("{}; {value}", cookie.value),
                    None => self.derive("Cookie", value.to_owned()),
                }
            }
            "user-agent" => self.derive("User-Agent", value.to_owned()),
            "referer" => self.derive("Referer", value.strip_suffix(";auto").unwrap_or(value).to_owned()),
            "get" => self.get = true,
            "head" => self.head = true,
            _ => {}
        }
        Some(())
    }

    fn header(&mut self, line: &str) {
        let (name, value) = match (line.split_once(':'), line.strip_suffix(';')) {
            (Some((name, value)), _) if value.trim().is_empty() => {
                self.removed.push(name.trim().to_ascii_lowercase());
                return;
            }
            (Some((name, value)), _) => (name, value),
            (None, Some(name)) => (name, ""),
            // A file of headers.
            (None, None) => return,
        };
        self.headers.push(Header { name: name.trim().to_owned(), value: value.trim().to_owned(), explicit: true });
    }

    /// The header an option sets; the last such option wins.
    fn derive(&mut self, name: &str, value: String) {
        self.headers.retain(|h| h.explicit || h.name != name);
        if !value.is_empty() {
            self.headers.push(Header { name: name.to_owned(), value, explicit: false });
        }
    }

    fn into_http(mut self) -> Option<String> {
        let mut url = self.url.take()?;
        if self.other_auth && !self.sets("Authorization") {
            let derived = self.headers.iter().any(|h| h.name == "Authorization");
            // The HTTP Client sends `user:password@` as Basic too.
            if derived || has_credentials(&url) {
                return None;
            }
        }
        if !self.globoff {
            for bracket in ['[', ']', '{', '}'] {
                url = url.replace(&format!("\\{bracket}"), &bracket.to_string());
            }
        }
        let has_body = !self.form.is_empty() || (!self.data.is_empty() && !self.get);
        let default_method = match (self.head, &self.upload) {
            (true, _) => "HEAD",
            (_, Some(_)) => "PUT",
            _ if has_body => "POST",
            _ => "GET",
        };
        // With a body cURL sends `Content-Range` instead, which needs the size of the body.
        if let Some(mut range) = self.range.take().filter(|_| !has_body && self.upload.is_none()) {
            // `-r 100` is from byte 100 on.
            if range.starts_with(|c: char| c.is_ascii_digit()) && !range.contains('-') {
                range.push('-');
            }
            self.derive("Range", format!("bytes={range}"));
        }
        let method = self.method.take().unwrap_or_else(|| default_method.to_owned());
        if let Some(path) = &self.upload {
            url = upload_url(url, path);
        }
        let mut query = Vec::new();
        if self.get {
            for data in std::mem::take(&mut self.data) {
                match data {
                    Data::Text(text) => query.push(text),
                    Data::File(_) => return None,
                }
            }
        }
        query.append(&mut self.query);
        if !query.is_empty() {
            url = with_query(&url, &query.join("&"));
        }
        let body = self.body()?;
        let headers: Vec<&Header> = self
            .headers
            .iter()
            .filter(|h| h.explicit || !(self.sets(&h.name) || self.removed.contains(&h.name.to_ascii_lowercase())))
            .collect();
        let mut out = format!("{method} {url}\n");
        for header in headers {
            out.push_str(format!("{}: {}", header.name, header.value).trim_end());
            out.push('\n');
        }
        if let Some(body) = body {
            out.push('\n');
            out.push_str(&body);
            out.push('\n');
        }
        Some(out)
    }

    /// Whether a `-H` option sets header `name`.
    fn sets(&self, name: &str) -> bool {
        self.headers.iter().any(|h| h.explicit && h.name.eq_ignore_ascii_case(name))
    }

    /// The body text, with the headers it implies added.
    fn body(&mut self) -> Option<Option<String>> {
        if !self.form.is_empty() {
            self.headers.retain(|h| !h.name.eq_ignore_ascii_case("content-type"));
            self.derive("Content-Type", format!("multipart/form-data; boundary={BOUNDARY}"));
            let mut text = String::new();
            for field in &self.form {
                if !field.text().is_none_or(is_body_text) {
                    return None;
                }
                field.write(&mut text);
            }
            text.push_str(&format!("--{BOUNDARY}--"));
            return Some(Some(text));
        }
        if let Some(path) = &self.upload {
            return Some(Some(format!("< {path}")));
        }
        if self.data.is_empty() {
            return Some(None);
        }
        if self.json {
            self.derive("Content-Type", "application/json".to_owned());
            self.derive("Accept", "application/json".to_owned());
        } else {
            self.derive("Content-Type", "application/x-www-form-urlencoded".to_owned());
        }
        if let [Data::File(path)] = self.data.as_slice() {
            return Some(Some(format!("< {path}")));
        }
        let mut parts = Vec::new();
        for data in &self.data {
            match data {
                Data::Text(text) => parts.push(text.as_str()),
                // A file is a line of its own in a request file, so it can't be joined with `&`.
                Data::File(_) => return None,
            }
        }
        let text = parts.join("&");
        is_body_text(&text).then_some(Some(text))
    }
}

/// The value of `-d`: text, or `@file`. `None` for standard input.
fn data(value: &str) -> Option<Data> {
    match value.strip_prefix('@') {
        Some("" | "-") => None,
        Some(path) => Some(Data::File(path.to_owned())),
        None => Some(Data::Text(value.to_owned())),
    }
}

/// `content`, `=content` or `name=content`, with the content encoded; `None` for `@file` and
/// `name@file`.
fn urlencode(value: &str) -> Option<String> {
    let (name, content) = match value.split_once('=') {
        Some((name, content)) => (name, content),
        None if value.contains('@') => return None,
        None => ("", value),
    };
    let mut out = String::new();
    if !name.is_empty() {
        out.push_str(name);
        out.push('=');
    }
    for byte in content.bytes() {
        match byte {
            b'a'..=b'z' | b'A'..=b'Z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' => out.push(byte as char),
            b' ' => out.push('+'),
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    Some(out)
}

/// `Basic user password`, which is encoded when the request is sent; encoded here when it can't be
/// written as two words.
fn basic(user: &str) -> String {
    let (name, password) = user.split_once(':').unwrap_or((user, ""));
    let is_word = |s: &str| !s.is_empty() && !s.contains(char::is_whitespace);
    if is_word(name) && is_word(password) {
        format!("Basic {name} {password}")
    } else {
        format!("Basic {}", STANDARD.encode(format!("{name}:{password}")))
    }
}

/// Whether `url` has `user:password@` before the host.
fn has_credentials(url: &str) -> bool {
    let after_scheme = url.split_once("://").map_or(url, |(_, after)| after);
    after_scheme.split(['/', '?', '#']).next().is_some_and(|authority| authority.contains('@'))
}

/// An upload to a folder goes to the file of the same name in it.
fn upload_url(url: String, path: &str) -> String {
    let end = url.find(['?', '#']).unwrap_or(url.len());
    let (target, rest) = url.split_at(end);
    let after_scheme = target.split_once("://").map_or(target, |(_, after)| after);
    let slash = match after_scheme.rsplit_once('/') {
        None => "/",
        Some((_, "")) => "",
        Some(_) => return url,
    };
    let base = path.rsplit(['/', '\\']).next().unwrap_or(path);
    format!("{target}{slash}{base}{rest}")
}

fn with_query(url: &str, query: &str) -> String {
    let (target, fragment) = url.split_at(url.find('#').unwrap_or(url.len()));
    let separator = match target.split_once('?') {
        None => "?",
        Some((_, "")) => "",
        Some(_) => "&",
    };
    format!("{target}{separator}{query}{fragment}")
}
