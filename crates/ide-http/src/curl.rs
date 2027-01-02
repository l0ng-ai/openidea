//! cURL ⇄ `.http` request: Convert to cURL and Copy, and the conversion of a pasted
//! `curl …` command into a request.

mod form;
mod import;
mod options;
mod words;

pub use import::from_curl;

use crate::PreparedRequest;
use crate::body::BodyChunk;

/// `req` as a cURL command line, one option per line (POSIX shell quoting). Binary files of the
/// body are read by their path, relative to the request file. `--insecure` without `verify_certificate`.
pub fn to_curl(req: &PreparedRequest, verify_certificate: bool) -> String {
    if req.method == crate::grpc::METHOD {
        return to_grpcurl(req, verify_certificate);
    }
    let method = match (req.method.as_str(), &req.body) {
        // With `-X HEAD` cURL waits for the body of the response.
        ("HEAD", None) => "--head".to_owned(),
        // `--head` can't be combined with data.
        (method, _) => format!("-X {method}"),
    };
    let mut parts = vec![format!("curl {method} {}", quote(&req.url))];
    // cURL takes `[1-3]` and `{a,b}` in a URL as patterns for several URLs.
    if req.url.contains(['[', ']', '{', '}']) {
        parts.push("--globoff".to_owned());
    }
    if !verify_certificate {
        parts.push("--insecure".to_owned());
    }
    for (k, v) in &req.headers {
        // cURL reads `name:` as "do not send this header".
        let header = if v.trim_ascii().is_empty() { format!("{k};") } else { format!("{k}: {v}") };
        parts.push(format!("-H {}", quote(&header)));
    }
    if req.body.is_some() && !req.headers.iter().any(|(k, _)| k.eq_ignore_ascii_case("content-type")) {
        // Otherwise cURL sends the data as a form.
        parts.push("-H 'Content-Type:'".to_owned());
    }
    let mut input = None;
    match req.body.as_ref().map(|b| (b.chunks(), b)) {
        None => {}
        Some(([BodyChunk::Binary { path, .. }], _)) => {
            parts.push(format!("--data-binary {}", quote(&format!("@{path}"))));
        }
        Some(([] | [BodyChunk::Text(_)] | [BodyChunk::LargeText { .. }], body)) => {
            parts.push(format!("--data-raw {}", quote(&body.display())));
        }
        // cURL joins several data options with `&`, so a mixed body is piped in.
        Some((chunks, _)) => {
            input = Some(chunks.iter().map(piped).collect::<String>());
            parts.push("--data-binary @-".to_owned());
        }
    }
    let curl = parts.join(" \\\n  ");
    match input {
        Some(input) => format!("{{ {input}}} | {curl}"),
        None => curl,
    }
}

/// A gRPC request as the grpcurl command that sends it.
fn to_grpcurl(req: &PreparedRequest, verify_certificate: bool) -> String {
    let (scheme, rest) = req.url.split_once("://").unwrap_or(("grpc", &req.url));
    let (address, method) = rest.split_once('/').unwrap_or((rest, ""));
    let mut parts = vec!["grpcurl".to_owned()];
    if !matches!(scheme, "grpcs" | "https") {
        parts[0].push_str(" -plaintext");
    } else if !verify_certificate {
        parts[0].push_str(" -insecure");
    }
    for (k, v) in &req.headers {
        parts.push(format!("-H {}", quote(&format!("{k}: {v}"))));
    }
    if let Some(body) = &req.body {
        parts.push(format!("-d {}", quote(&body.display())));
    }
    parts.push(format!("{} {}", quote(address), quote(method)));
    parts.join(" \\\n  ")
}

/// The shell command writing `chunk` to stdout, with its `;`.
fn piped(chunk: &BodyChunk) -> String {
    match chunk {
        BodyChunk::Text(text) | BodyChunk::LargeText { text, .. } => format!("printf %s {}; ", quote(text)),
        BodyChunk::Binary { path, .. } => format!("cat {}; ", quote(path)),
    }
}

/// `s` in single quotes, as POSIX shells read it.
fn quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', r"'\''"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_unchecked_certificate_is_insecure_in_curl() {
        let req =
            PreparedRequest { name: None, method: "GET".into(), url: "https://h/".into(), headers: vec![], body: None };
        assert_eq!(to_curl(&req, false), "curl -X GET 'https://h/' \\\n  --insecure");
    }

    #[test]
    fn a_grpc_request_becomes_a_grpcurl_command() {
        let mut req = PreparedRequest {
            name: None,
            method: "GRPC".into(),
            url: "http://localhost:9003/example.Greeter/SayHello".into(),
            headers: vec![("Authorization".into(), "Bearer x".into())],
            body: Some("{\"name\": \"World\"}".into()),
        };
        assert_eq!(
            to_curl(&req, true),
            "grpcurl -plaintext \\\n  -H 'Authorization: Bearer x' \\\n  -d '{\"name\": \"World\"}' \\\n  'localhost:9003' 'example.Greeter/SayHello'"
        );
        req.url = "grpcs://api.example.com/example.Greeter/SayHello".into();
        req.headers.clear();
        req.body = None;
        assert_eq!(to_curl(&req, true), "grpcurl \\\n  'api.example.com' 'example.Greeter/SayHello'");
        assert_eq!(to_curl(&req, false), "grpcurl -insecure \\\n  'api.example.com' 'example.Greeter/SayHello'");
    }

    #[test]
    fn brackets_in_a_url_are_not_patterns_in_curl() {
        for url in ["https://h/?filter[id]=1", "https://h/?id={1,2}"] {
            let req =
                PreparedRequest { name: None, method: "GET".into(), url: url.into(), headers: vec![], body: None };
            let curl = to_curl(&req, true);
            assert_eq!(curl, format!("curl -X GET '{url}' \\\n  --globoff"));
            // And back.
            assert_eq!(from_curl(&curl).unwrap(), format!("GET {url}\n"));
        }
    }

    #[test]
    fn a_prepared_request_becomes_a_quoted_curl_command() {
        let req = PreparedRequest {
            name: None,
            method: "POST".into(),
            url: "https://api.example.com/users?q=a b".into(),
            headers: vec![("Content-Type".into(), "application/json".into())],
            body: Some("{\"name\": \"O'Brien\"}".into()),
        };
        assert_eq!(
            to_curl(&req, true),
            "curl -X POST 'https://api.example.com/users?q=a b' \\\n  -H 'Content-Type: application/json' \\\n  --data-raw '{\"name\": \"O'\\''Brien\"}'"
        );
        // And back.
        let http = from_curl(&to_curl(&req, true)).unwrap();
        assert_eq!(
            http,
            "POST https://api.example.com/users?q=a b\nContent-Type: application/json\n\n{\"name\": \"O'Brien\"}\n"
        );
    }

    #[test]
    fn a_browser_copied_command_becomes_a_request() {
        let cmd = r#"curl 'https://example.com/api/items' \
  -H 'accept: application/json' \
  -H "authorization: Bearer abc" \
  --data-raw '{"a":1}' \
  --compressed -k -s"#;
        assert_eq!(
            from_curl(cmd).unwrap(),
            "POST https://example.com/api/items\naccept: application/json\nauthorization: Bearer abc\nContent-Type: application/x-www-form-urlencoded\n\n{\"a\":1}\n"
        );
    }

    #[test]
    fn options_map_to_headers_query_and_multipart() {
        assert_eq!(
            from_curl("curl -G https://x.dev/s -d q=1 -d page=2 -u bob:secret -A agent --max-time 5").unwrap(),
            "GET https://x.dev/s?q=1&page=2\nAuthorization: Basic bob secret\nUser-Agent: agent\n"
        );
        assert_eq!(
            from_curl("curl -XPUT --url=https://x.dev/a --json '{}'").unwrap(),
            "PUT https://x.dev/a\nContent-Type: application/json\nAccept: application/json\n\n{}\n"
        );
        assert_eq!(
            from_curl("curl https://x.dev/up -F name=doc -F file=@/tmp/a.txt").unwrap(),
            "POST https://x.dev/up\nContent-Type: multipart/form-data; boundary=WebAppBoundary\n\n--WebAppBoundary\nContent-Disposition: form-data; name=\"name\"\n\ndoc\n--WebAppBoundary\nContent-Disposition: form-data; name=\"file\"; filename=\"a.txt\"\n\n< /tmp/a.txt\n--WebAppBoundary--\n"
        );
        // Windows `cmd` continuation.
        assert_eq!(from_curl("curl ^\n  \"https://x.dev\"").unwrap(), "GET https://x.dev\n");
    }

    #[test]
    fn other_text_is_not_a_curl_command() {
        assert_eq!(from_curl("GET https://x.dev"), None);
        assert_eq!(from_curl("curl -H 'a: b'"), None, "no URL");
        assert_eq!(from_curl("curl 'https://x.dev"), None, "unclosed quote");
    }
}
