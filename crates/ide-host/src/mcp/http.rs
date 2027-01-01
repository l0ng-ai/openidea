//! HTTP Client tools: list and run requests from project `.http` / `.rest` files.

use crate::mcp::tool::{Call, Output, Param, ParamType, Tool};
use ide_core::{IdeError, IdeResult};
use serde_json::json;
use std::path::Path;

/// Response body characters returned at most (keeps agent context bounded).
const MAX_BODY_CHARS: usize = 8_192;

pub fn tools() -> Vec<Tool> {
    vec![http_list_requests(), http_run_request()]
}

fn is_http_file(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("http") || e.eq_ignore_ascii_case("rest"))
}

async fn resolve_http_file(call: &Call, path: &str) -> IdeResult<std::path::PathBuf> {
    let path = call.resolve_inside(path)?;
    if !is_http_file(&path) {
        return Err(IdeError::invalid("path must be a .http or .rest file"));
    }
    if !path.is_file() {
        return Err(IdeError::not_found(format!("No such file: {}", call.display(&path))));
    }
    Ok(path)
}

fn http_list_requests() -> Tool {
    Tool::new(
        "http_list_requests",
        "Lists the HTTP requests in a project `.http` or `.rest` file (IntelliJ-style HTTP Client).
Returns each entry's 0-based `index`, optional `name`, `method`, URL as written (variables not substituted), `line`, and `kind` (`request` or `run`).
Use `http_run_request` with the same `path` and an `index` to send one request. A `run` entry is not sent by this tool.",
        |call| async move {
            let path = resolve_http_file(&call, &call.str("path")?).await?;
            let text = crate::ops::fs::fs_read_text(&call.host(), call.window(), path).await?;
            let requests: Vec<_> = ide_http::parse::requests(&text)?
                .into_iter()
                .map(|b| {
                    json!({
                        "index": b.index,
                        "name": b.name,
                        "method": b.method,
                        "url": b.url,
                        "line": b.line,
                        "kind": b.kind,
                    })
                })
                .collect();
            Output::json(json!({ "requests": requests }))
        },
    )
    .param(Param::required(
        "path",
        ParamType::String,
        "Project-relative path to a `.http` or `.rest` file",
    ))
    .output(json!({
        "type": "object",
        "properties": {
            "requests": {
                "type": "array",
                "items": {
                    "type": "object",
                    "properties": {
                        "index": { "type": "integer" },
                        "name": { "type": ["string", "null"] },
                        "method": { "type": "string" },
                        "url": { "type": "string" },
                        "line": { "type": "integer" },
                        "kind": { "type": "string", "enum": ["request", "run"], "description": "request or run" },
                    },
                    "required": ["index", "method", "url", "line", "kind"],
                },
            },
        },
        "required": ["requests"],
    }))
}

fn truncate_chars(text: &str, max: usize) -> (String, bool) {
    let count = text.chars().count();
    if count <= max {
        return (text.to_owned(), false);
    }
    (text.chars().take(max).collect(), true)
}

/// Drop resolved URLs from transport errors so MCP JSON does not echo env-substituted targets.
fn redact_transport_error(error: Option<String>, resolved_url: &str) -> Option<String> {
    let error = error?;
    let mut out = error.replace(resolved_url, "<url>");
    // reqwest often embeds `https://host/...` even when the primary URL string differs slightly.
    out = redact_urls(&out);
    Some(out)
}

fn redact_urls(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut rest = s;
    loop {
        // Prefer `https://` so we don't match the `http://` prefix inside it.
        let start = match (rest.find("https://"), rest.find("http://")) {
            (Some(a), Some(b)) => Some(a.min(b)),
            (Some(a), None) => Some(a),
            (None, Some(b)) => Some(b),
            (None, None) => None,
        };
        let Some(start) = start else {
            out.push_str(rest);
            break;
        };
        out.push_str(&rest[..start]);
        out.push_str("<url>");
        let after = &rest[start..];
        let end = after.find(|c: char| c.is_whitespace() || c == '\'' || c == '"' || c == ')').unwrap_or(after.len());
        rest = &after[end..];
    }
    out
}

fn http_run_request() -> Tool {
    Tool::new(
        "http_run_request",
        "Runs one request from a project `.http` or `.rest` file by 0-based `index`, using the IDE HTTP Client
(same as Run Request in the editor). Variables resolve from `http-client.env.json` / `http-client.private.env.json`
for the optional `env` name. Asks for confirmation with the resolved URL (and header names) first.
Requests with pre-request scripts always ask twice: before running the scripts and before sending the request.
Returns status, timing and a truncated response body — not request headers or body (those may hold secrets).
The `url` field in the result is as written in the file (unsubstituted); transport errors redact URLs.",
        |call| async move {
            let rel = call.str("path")?;
            let path = resolve_http_file(&call, &rel).await?;
            let index =
                call.opt_i64("index")?.ok_or_else(|| IdeError::invalid("missing or invalid argument `index`"))?;
            if index < 0 {
                return Err(IdeError::invalid("index must be >= 0"));
            }
            let index = index as u32;
            let env = call.opt_str("env")?;
            let text = crate::ops::fs::fs_read_text(&call.host(), call.window(), path.clone()).await?;
            let parsed = ide_http::parse::parse(&text)?;
            let entry = parsed.entries.get(index as usize)
                .ok_or_else(|| IdeError::not_found(format!("no request #{}", index + 1)))?;
            let ide_http::parse::Entry::Request(raw) = entry else {
                return Err(IdeError::invalid(
                    "run is not supported in the HTTP client tool; run the requests it points to one by one",
                ));
            };
            let block = &raw.block;
            let has_pre_script = !raw.pre_scripts.is_empty();

            // An include is read and sent as the request body: keep it inside the project.
            let includes = ide_http::body_files(&text, index);
            // The resolved destination is only known after running the scripts.
            if has_pre_script {
                let mut detail = format!("{} {}\nFile: {rel}\nIndex: {index}", block.method, block.url);
                if let Some(env) = &env {
                    detail.push_str(&format!("\nEnvironment: {env}"));
                }
                for script in &raw.pre_scripts {
                    let source = match script {
                        ide_http::parse::Script::Inline(_) => "{% … %}",
                        ide_http::parse::Script::File(path) => path,
                    };
                    detail.push_str(&format!("\n< {source}"));
                }
                call.confirm_always("Pre-request script", Some(detail)).await?;
            }
            let globals = call.project().http_globals.lock().clone();
            let root = call.root().to_path_buf();
            let path_prepare = path.clone();
            let env_prepare = env.clone();
            let globals_prepare = globals.clone();
            let cancel_prepare = call.cancel.clone();
            let jar = call.project().http_cookies.clone();
            let cookies_prepare = jar.clone();
            let auth = call.project().http_auth.clone();
            let configurations = {
                let (text, path, root, env, globals, cancel) =
                    (text.clone(), path.clone(), root.clone(), env.clone(), globals.clone(), call.cancel.clone());
                call.host()
                    .blocking(move || {
                        let input = ide_http::RunInput::new(&text, index, Some(&path), Some(&root), env.as_deref());
                        ide_http::auth::plan(&input, &globals, &cancel)
                    })
                    .await?
            };
            if let Some(configuration) = configurations.iter().find(|configuration| auth.needs_sign_in(configuration)) {
                return Err(IdeError::invalid(format!(
                    "auth configuration \"{}\" needs the user to sign in in the browser: ask them to run the request in the IDE first",
                    configuration.id
                )));
            }
            // Getting a token sends the client's secret: ask before that too, not only before the request.
            let sources: Vec<_> = configurations
                .iter()
                .filter(|configuration| auth.needs_request(configuration))
                .filter_map(|configuration| Some(format!("{} from {}", configuration.id, configuration.token_url()?)))
                .collect();
            if !sources.is_empty() {
                let mut detail = format!("{}\nFile: {rel}\nIndex: {index}", sources.join("\n"));
                if let Some(env) = &env {
                    detail.push_str(&format!("\nEnvironment: {env}"));
                }
                call.confirm("Get an OAuth 2.0 access token", Some(detail)).await?;
            }
            let tokens = auth.acquire(&configurations, None, &call.cancel).await.map_err(|error| {
                // The server's own words can quote what it was sent.
                if error.kind == ide_core::error::ErrorKind::Cancelled {
                    error
                } else {
                    IdeError::invalid("Could not get an access token; run the request in the IDE to see why")
                }
            })?;
            let tokens_prepare = tokens.clone();
            let (prepared, includes) = call
                .host()
                .blocking(move || {
                    let base = path_prepare.parent().unwrap_or(&root);
                    if let Some(inc) = ide_http::outside_project(&includes, base, &root) {
                        return Err(IdeError::invalid(format!("body file `{inc}` is outside the project")));
                    }
                    ide_http::prepare_run(
                        &ide_http::RunInput {
                            cookies: Some(&cookies_prepare),
                            auth: Some(&tokens_prepare),
                            ..ide_http::RunInput::new(
                                &text,
                                index,
                                Some(&path_prepare),
                                Some(&root),
                                env_prepare.as_deref(),
                            )
                        },
                        &globals_prepare,
                        &cancel_prepare,
                    )
                    .map(|prepared| (prepared, includes))
                })
                .await
                .map_err(|error| {
                    // Even later preparation errors can quote script-substituted secrets.
                    if has_pre_script && error.kind != ide_core::error::ErrorKind::Cancelled {
                        IdeError::invalid("Could not prepare the request with a pre-request script; run it in the IDE to see why")
                    } else {
                        error
                    }
                })?;
            let subject = prepared
                .request
                .name
                .clone()
                .unwrap_or_else(|| format!("{} {}", prepared.request.method, prepared.request.url));
            let headers: Vec<_> = prepared.request.headers.iter().map(|(k, _)| k.as_str()).collect();
            let mut detail =
                format!("{} {}\nFile: {rel}\nIndex: {index}", prepared.request.method, prepared.request.url);
            if let Some(env) = &env {
                detail.push_str(&format!("\nEnvironment: {env}"));
            }
            if !prepared.verify_certificate {
                detail.push_str("\nServer certificate: not verified");
            }
            if !headers.is_empty() {
                detail.push_str(&format!("\nHeaders: {}", headers.join(", ")));
            }
            let saved_cookies = {
                let (jar, url) = (jar.clone(), prepared.request.url.clone());
                call.host().blocking(move || Ok(jar.names_for(&url))).await?
            };
            if !saved_cookies.is_empty() {
                detail.push_str(&format!("\nSaved cookies: {}", saved_cookies.join(", ")));
            }
            if prepared.request.body.is_some() {
                detail.push_str("\nBody: present");
            }
            if !includes.is_empty() {
                detail.push_str(&format!("\nBody files: {}", includes.join(", ")));
            }
            if let Some(redirect) = &prepared.response_redirect {
                let mode = if redirect.overwrite { " (overwrite)" } else { "" };
                detail.push_str(&format!("\nSave response: {}{mode}", redirect.path.display()));
            }
            if has_pre_script {
                call.confirm_always(&subject, Some(detail)).await?;
            } else {
                call.confirm(&subject, Some(detail)).await?;
            }
            // A rejected request returns above and drops `pre_globals` without applying them.

            // Exactly the request the user approved: preparing it again would read the
            // environment files again, which may name another destination by now.
            let redact_url = prepared.request.url.clone();
            let (exchange, delta) =
                ide_http::execute_prepared(prepared, Some(&path), &globals, Some(jar), &call.cancel).await?;
            auth.forget_refused(&configurations, &tokens, exchange.response.as_ref());
            delta.apply(&mut call.project().http_globals.lock());
            let history = call.project().http_history.clone();
            let saved = exchange.clone();
            let _ = call.host().blocking(move || history.add(&saved)).await;

            let (body, body_truncated) = match exchange.response.as_ref().and_then(|r| r.body.as_deref()) {
                Some(b) => {
                    let (t, truncated) = truncate_chars(b, MAX_BODY_CHARS);
                    (Some(t), truncated)
                }
                None => (None, false),
            };
            let response = exchange.response.as_ref();
            Output::json(json!({
                "index": index,
                "name": block.name,
                "method": block.method,
                "url": block.url,
                "status": response.map(|r| r.status),
                "statusText": response.map(|r| r.status_text.clone()),
                "totalMs": response.map(|r| r.total_ms).or(exchange.entry.total_ms),
                "error": redact_transport_error(exchange.entry.error.clone(), &redact_url),
                "body": body,
                "bodyTruncated": body_truncated,
                "savedTo": response.and_then(|r| r.saved_to.as_ref()),
                "preScript": exchange.pre_script.as_ref().map(|pre| json!({ "logs": &pre.logs })),
            }))
        },
    )
    .write()
    .param(Param::required("path", ParamType::String, "Project-relative path to a `.http` or `.rest` file"))
    .param(Param::required("index", ParamType::Integer, "0-based request index from `http_list_requests`"))
    .param(Param::optional(
        "env",
        ParamType::String,
        "Environment name from `http-client.env.json` / `http-client.private.env.json`",
    ))
    .output(json!({
        "type": "object",
        "properties": {
            "index": { "type": "integer" },
            "name": { "type": ["string", "null"] },
            "method": { "type": "string" },
            "url": { "type": "string" },
            "status": { "type": ["integer", "null"] },
            "statusText": { "type": ["string", "null"] },
            "totalMs": { "type": ["number", "null"] },
            "error": { "type": ["string", "null"] },
            "body": { "type": ["string", "null"] },
            "bodyTruncated": { "type": "boolean" },
            "preScript": {
                "type": ["object", "null"],
                "description": "Logs from the pre-request scripts, or null when the request has none. Response-handler results are not included.",
                "properties": {
                    "logs": { "type": "array", "items": { "type": "string" } }
                },
                "required": ["logs"]
            },
        },
        "required": ["index", "method", "url", "bodyTruncated"],
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_http_and_rest_extensions() {
        assert!(is_http_file(Path::new("a.http")));
        assert!(is_http_file(Path::new("a.REST")));
        assert!(!is_http_file(Path::new("a.txt")));
    }

    #[test]
    fn body_includes_must_stay_in_the_project() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("project");
        let outside = tmp.path().join("secret.txt");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("body.json"), "{}").unwrap();
        std::fs::write(&outside, "key").unwrap();
        let inc = |s: &str| vec![s.to_owned()];
        assert_eq!(ide_http::outside_project(&inc("body.json"), &root, &root), None);
        assert!(ide_http::outside_project(&inc("../secret.txt"), &root, &root).is_some());
        assert!(ide_http::outside_project(&inc(outside.to_str().unwrap()), &root, &root).is_some());
        assert!(ide_http::outside_project(&inc("{{file}}"), &root, &root).is_some());
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&outside, root.join("link.json")).unwrap();
            assert!(ide_http::outside_project(&inc("link.json"), &root, &root).is_some());
        }
    }

    #[test]
    fn truncates_long_bodies() {
        let long = "x".repeat(MAX_BODY_CHARS + 10);
        let (t, truncated) = truncate_chars(&long, MAX_BODY_CHARS);
        assert!(truncated);
        assert_eq!(t.chars().count(), MAX_BODY_CHARS);
        assert_eq!(truncate_chars("ok", MAX_BODY_CHARS), ("ok".into(), false));
    }

    #[test]
    fn http_run_request_schema_describes_pre_script() {
        let tool = tools().into_iter().find(|tool| tool.metadata.name == "http_run_request").unwrap();
        let schema = tool.metadata.output_schema.expect("output schema");
        let pre = &schema["properties"]["preScript"];
        let text = pre.to_string();
        assert!(text.contains("logs"), "{pre}");
        assert!(pre["description"].as_str().unwrap().contains("pre-request"), "{pre}");
        assert!(schema["properties"].get("script").is_none(), "{schema}");
    }

    #[test]
    fn redacts_urls_in_transport_errors() {
        let url = "https://secret.example/v1?token=abc";
        assert_eq!(
            redact_transport_error(Some(format!("error sending request for {url}")), url).as_deref(),
            Some("error sending request for <url>")
        );
        assert_eq!(redact_urls("fail https://a.example/x and http://b/y"), "fail <url> and <url>");
    }
}
