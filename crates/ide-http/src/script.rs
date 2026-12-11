//! JetBrains-compatible response handler scripts (`> {% … %}`, `> file.js`).
//!
//! MVP surface: `client.global`, `client.test` / `assert` / `log` / `exit`, and
//! `response.status` / `body` / `headers` / `contentType`. Scripts run in
//! QuickJS with no filesystem or network host APIs beyond loading the handler
//! file itself.

use crate::exec::HttpResponse;
use crate::parse::ResponseHandler;
use serde::{Deserialize, Serialize};
use serde_json::{Value as Json, json};
use specta::Type;
use std::collections::HashMap;
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

/// Wall-clock budget of one handler, tests included.
const HANDLER_BUDGET: Duration = Duration::from_millis(500);
/// Heap and stack limits of one handler's runtime.
const HANDLER_MEMORY: usize = 64 << 20;
const HANDLER_STACK: usize = 1 << 20;

/// Outcome of one `client.test(name, fn)`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct HttpScriptTest {
    pub name: String,
    pub passed: bool,
    pub message: Option<String>,
}

/// Logs, tests and errors from the handlers of one request.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type, Default)]
#[serde(rename_all = "camelCase")]
pub struct HttpScriptResult {
    pub tests: Vec<HttpScriptTest>,
    pub logs: Vec<String>,
    pub error: Option<String>,
}

/// What handlers changed in `client.global`. Callers apply it to the live map instead of
/// replacing the map, so a request that finishes later does not undo keys a concurrent one set.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct GlobalsDelta {
    pub set: HashMap<String, String>,
    pub removed: Vec<String>,
}

impl GlobalsDelta {
    pub(crate) fn between(before: &HashMap<String, String>, after: &HashMap<String, String>) -> Self {
        let set =
            after.iter().filter(|(k, v)| before.get(*k) != Some(*v)).map(|(k, v)| (k.clone(), v.clone())).collect();
        let removed = before.keys().filter(|k| !after.contains_key(*k)).cloned().collect();
        Self { set, removed }
    }

    pub fn is_empty(&self) -> bool {
        self.set.is_empty() && self.removed.is_empty()
    }

    pub fn apply(&self, globals: &mut HashMap<String, String>) {
        for k in &self.removed {
            globals.remove(k);
        }
        globals.extend(self.set.iter().map(|(k, v)| (k.clone(), v.clone())));
    }
}

/// Runs every handler against `response`, updating `globals` in place.
pub fn run_handlers(
    handlers: &[ResponseHandler],
    response: Option<&HttpResponse>,
    globals: &mut HashMap<String, String>,
    base_dir: Option<&Path>,
) -> Option<HttpScriptResult> {
    if handlers.is_empty() {
        return None;
    }
    let mut result = HttpScriptResult::default();
    let Some(response) = response else {
        result.error = Some("no response to run handlers against".into());
        return Some(result);
    };
    for handler in handlers {
        let source = match load_handler(handler, base_dir) {
            Ok(s) => s,
            Err(e) => {
                result.error = Some(e);
                break;
            }
        };
        match eval_handler(&source, response, globals) {
            Ok(partial) => {
                result.logs.extend(partial.logs);
                result.tests.extend(partial.tests);
                if let Some(err) = partial.error {
                    result.error = Some(err);
                    break;
                }
            }
            Err(e) => {
                result.error = Some(e);
                break;
            }
        }
    }
    Some(result)
}

fn load_handler(handler: &ResponseHandler, base_dir: Option<&Path>) -> Result<String, String> {
    match handler {
        ResponseHandler::Inline(s) => Ok(s.clone()),
        ResponseHandler::File(path) => {
            let full = match base_dir {
                Some(d) if Path::new(path).is_relative() => d.join(path),
                _ => Path::new(path).to_path_buf(),
            };
            std::fs::read_to_string(&full).map_err(|e| format!("cannot read handler {}: {e}", full.display()))
        }
    }
}

fn eval_handler(
    source: &str,
    response: &HttpResponse,
    globals: &mut HashMap<String, String>,
) -> Result<HttpScriptResult, String> {
    use rquickjs::{Context, Runtime};

    let runtime = Runtime::new().map_err(|e| format!("javascript runtime: {e}"))?;
    // A handler that allocates without bound fails with an out-of-memory error instead.
    runtime.set_memory_limit(HANDLER_MEMORY);
    runtime.set_max_stack_size(HANDLER_STACK);
    // Handlers run on the request's thread: a `while (true) {}` must not hang it.
    let deadline = Instant::now() + HANDLER_BUDGET;
    let timed_out = Arc::new(AtomicBool::new(false));
    let flag = timed_out.clone();
    runtime.set_interrupt_handler(Some(Box::new(move || {
        let expired = Instant::now() >= deadline;
        if expired {
            flag.store(true, Ordering::Relaxed);
        }
        expired
    })));
    let context = Context::full(&runtime).map_err(|e| format!("javascript context: {e}"))?;

    let prelude = prelude_js(response, globals)?;
    let program = format!(
        "{prelude}\nvar __scriptError = null;\ntry {{\n{source}\n}} catch (e) {{\n  if (!__exited) __scriptError = String(e && e.message ? e.message : e);\n}}\n__finish();\n"
    );

    context.with(|ctx| {
        let timed_out_error = || "handler timed out".to_string();
        ctx.eval::<(), _>(program.as_bytes())
            .map_err(|e| if timed_out.load(Ordering::Relaxed) { timed_out_error() } else { format!("handler: {e}") })?;
        let finish: String = ctx.eval("__result").map_err(|e| format!("handler result: {e}"))?;
        let parsed: Json = serde_json::from_str(&finish).map_err(|e| format!("handler result json: {e}"))?;
        let next_globals = parsed
            .get("globals")
            .and_then(|v| v.as_object())
            .map(|o| o.iter().filter_map(|(k, v)| json_to_string(v).map(|s| (k.clone(), s))).collect::<HashMap<_, _>>())
            .unwrap_or_default();
        *globals = next_globals;
        let logs = parsed
            .get("logs")
            .and_then(|v| v.as_array())
            .into_iter()
            .flatten()
            .filter_map(|v| v.as_str().map(str::to_owned))
            .collect();
        let tests = parsed
            .get("tests")
            .and_then(|v| v.as_array())
            .into_iter()
            .flatten()
            .filter_map(|v| {
                Some(HttpScriptTest {
                    name: v.get("name")?.as_str()?.to_owned(),
                    passed: v.get("passed")?.as_bool()?,
                    message: v.get("message").and_then(|m| m.as_str()).map(str::to_owned),
                })
            })
            .collect();
        let error = parsed.get("error").and_then(|v| v.as_str()).map(str::to_owned);
        Ok(HttpScriptResult { tests, logs, error })
    })
}

fn prelude_js(response: &HttpResponse, globals: &HashMap<String, String>) -> Result<String, String> {
    let response_json = serde_json::to_string(&response_json(response)).map_err(|e| e.to_string())?;
    let globals_json = serde_json::to_string(globals).map_err(|e| e.to_string())?;
    Ok(format!(
        r#"
var __logs = [];
var __tests = [];
var __exited = false;
var __finishing = false;
var __EXIT = {{ exit: true }};
var __globals = {globals_json};
var __response = {response_json};
var __result = "";

function __stringify(v) {{
  if (v === null || v === undefined) return "";
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  try {{ return JSON.stringify(v); }} catch (e) {{ return String(v); }}
}}

var response = {{
  status: __response.status,
  statusText: __response.statusText,
  body: __response.body,
  headers: {{
    valueOf: function(name) {{
      name = String(name).toLowerCase();
      for (var i = 0; i < __response.headers.length; i++) {{
        if (__response.headers[i][0].toLowerCase() === name) return __response.headers[i][1];
      }}
      return null;
    }},
    valuesOf: function(name) {{
      name = String(name).toLowerCase();
      var out = [];
      for (var i = 0; i < __response.headers.length; i++) {{
        if (__response.headers[i][0].toLowerCase() === name) out.push(__response.headers[i][1]);
      }}
      return out;
    }}
  }},
  contentType: {{
    mimeType: __response.contentType.mimeType || "",
    charset: __response.contentType.charset || ""
  }}
}};

var client = {{
  global: {{
    set: function(name, value) {{ __globals[String(name)] = __stringify(value); }},
    get: function(name) {{
      name = String(name);
      return Object.prototype.hasOwnProperty.call(__globals, name) ? __globals[name] : undefined;
    }},
    clear: function(name) {{ delete __globals[String(name)]; }},
    clearAll: function() {{ __globals = {{}}; }},
    isEmpty: function() {{ return Object.keys(__globals).length === 0; }}
  }},
  test: function(name, fn) {{ __tests.push({{ name: String(name), fn: fn }}); }},
  assert: function(condition, message) {{
    if (!condition) throw new Error(message == null ? "assertion failed" : String(message));
  }},
  log: function(text) {{ __logs.push(__stringify(text)); }},
  // Stops the script, but not the tests it already registered: they run in __finish.
  exit: function() {{ __exited = true; if (!__finishing) throw __EXIT; }}
}};

var console = {{ log: function(text) {{ client.log(text); }} }};

function __finish() {{
  var tests = [];
  __finishing = true;
  if (!__scriptError) {{
    for (var i = 0; i < __tests.length; i++) {{
      var t = __tests[i];
      try {{
        t.fn();
        tests.push({{ name: t.name, passed: true, message: null }});
      }} catch (e) {{
        tests.push({{ name: t.name, passed: false, message: String(e && e.message ? e.message : e) }});
      }}
    }}
  }}
  __result = JSON.stringify({{ globals: __globals, logs: __logs, tests: tests, error: __scriptError }});
}}
"#
    ))
}

fn response_json(response: &HttpResponse) -> Json {
    let body = match response.body.as_deref() {
        Some(text) if is_json_response(response) => match serde_json::from_str::<Json>(text) {
            Ok(v) => v,
            Err(_) => Json::String(text.to_owned()),
        },
        Some(text) => Json::String(text.to_owned()),
        None => Json::Null,
    };
    let (mime, charset) = content_type_parts(response.content_type.as_deref());
    json!({
        "status": response.status,
        "statusText": response.status_text,
        "body": body,
        "headers": response.headers,
        "contentType": { "mimeType": mime, "charset": charset },
    })
}

fn is_json_response(response: &HttpResponse) -> bool {
    response
        .content_type
        .as_deref()
        .map(|ct| {
            let mime = ct.split(';').next().unwrap_or(ct).trim().to_ascii_lowercase();
            mime == "application/json" || mime.ends_with("+json")
        })
        .unwrap_or(false)
}

fn content_type_parts(raw: Option<&str>) -> (String, String) {
    let Some(raw) = raw else {
        return (String::new(), String::new());
    };
    let mut mime = String::new();
    let mut charset = String::new();
    for (i, part) in raw.split(';').enumerate() {
        let part = part.trim();
        if i == 0 {
            mime = part.to_owned();
            continue;
        }
        let lower = part.to_ascii_lowercase();
        if let Some(v) = lower.strip_prefix("charset=") {
            charset = v.trim().trim_matches('"').to_owned();
        }
    }
    (mime, charset)
}

fn json_to_string(v: &Json) -> Option<String> {
    match v {
        Json::Null => Some(String::new()),
        Json::Bool(b) => Some(b.to_string()),
        Json::Number(n) => Some(n.to_string()),
        Json::String(s) => Some(s.clone()),
        other => Some(other.to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::exec::HttpResponse;

    fn json_response(body: &str) -> HttpResponse {
        HttpResponse {
            status: 201,
            status_text: "Created".into(),
            version: "HTTP/1.1".into(),
            headers: vec![("Content-Type".into(), "application/json".into())],
            content_type: Some("application/json".into()),
            redirects: vec![],
            body: Some(body.into()),
            size: body.len() as f64,
            truncated: false,
            ttfb_ms: 1.0,
            total_ms: 2.0,
        }
    }

    #[test]
    fn sets_global_from_json_body() {
        let mut globals = HashMap::new();
        let response = json_response(r#"{"access_token":"tok-1"}"#);
        let result = run_handlers(
            &[ResponseHandler::Inline(
                r#"
                client.test("ok", function() {
                    client.assert(response.status === 201, "bad status");
                });
                client.global.set("access_token", response.body.access_token);
                "#
                .into(),
            )],
            Some(&response),
            &mut globals,
            None,
        )
        .unwrap();
        assert_eq!(globals.get("access_token").map(String::as_str), Some("tok-1"));
        assert!(result.error.is_none(), "{:?}", result.error);
        assert_eq!(result.tests.len(), 1);
        assert!(result.tests[0].passed);
    }

    #[test]
    fn failed_assert_marks_test_failed() {
        let mut globals = HashMap::new();
        let response = json_response("{}");
        let result = run_handlers(
            &[ResponseHandler::Inline(
                r#"client.test("status", function() { client.assert(response.status === 200, "nope"); });"#.into(),
            )],
            Some(&response),
            &mut globals,
            None,
        )
        .unwrap();
        assert!(!result.tests[0].passed);
        assert!(result.tests[0].message.as_deref().is_some_and(|m| m.contains("nope")));
    }

    #[test]
    fn runaway_handler_times_out() {
        let mut globals = HashMap::new();
        let response = json_response("{}");
        let started = std::time::Instant::now();
        let result =
            run_handlers(&[ResponseHandler::Inline("while (true) {}".into())], Some(&response), &mut globals, None)
                .unwrap();
        assert!(started.elapsed() < std::time::Duration::from_secs(5), "{:?}", started.elapsed());
        assert_eq!(result.error.as_deref(), Some("handler timed out"));
    }

    #[test]
    fn unbounded_allocation_fails_instead_of_growing() {
        let mut globals = HashMap::new();
        let response = json_response("{}");
        let result = run_handlers(
            &[ResponseHandler::Inline("var a = []; while (true) a.push(new Array(1 << 16).fill(1));".into())],
            Some(&response),
            &mut globals,
            None,
        )
        .unwrap();
        assert!(result.error.is_some());
    }

    #[test]
    fn unbounded_recursion_fails() {
        let mut globals = HashMap::new();
        let response = json_response("{}");
        let result = run_handlers(
            &[ResponseHandler::Inline("function f() { f(); } f();".into())],
            Some(&response),
            &mut globals,
            None,
        )
        .unwrap();
        assert!(result.error.is_some());
    }

    #[test]
    fn runaway_loop_in_a_test_times_out() {
        let mut globals = HashMap::new();
        let response = json_response("{}");
        let result = run_handlers(
            &[ResponseHandler::Inline(r#"client.test("spin", function() { while (true) {} });"#.into())],
            Some(&response),
            &mut globals,
            None,
        )
        .unwrap();
        assert_eq!(result.error.as_deref(), Some("handler timed out"));
    }

    #[test]
    fn exit_runs_registered_tests_and_stops_the_script() {
        let mut globals = HashMap::new();
        let response = json_response("{}");
        let result = run_handlers(
            &[ResponseHandler::Inline(
                r#"
                client.test("before", function() { client.assert(response.status === 201); });
                client.exit();
                client.test("after", function() {});
                client.global.set("late", "1");
                "#
                .into(),
            )],
            Some(&response),
            &mut globals,
            None,
        )
        .unwrap();
        assert!(result.error.is_none(), "{:?}", result.error);
        assert_eq!(result.tests.iter().map(|t| (t.name.as_str(), t.passed)).collect::<Vec<_>>(), [("before", true)]);
        assert!(!globals.contains_key("late"));
    }
}
