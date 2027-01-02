//! JetBrains-compatible response handler scripts (`> {% … %}`, `> file.js`) and
//! pre-request scripts (`< {% … %}`, `< file.js`, [`run_pre_request`]).
//!
//! Handler surface: `client.global`, `client.test` / `assert` / `log` / `exit`, and
//! `response.status` / `body` / `headers` / `contentType` / `cookies`. Scripts run in
//! QuickJS with no filesystem or network host APIs beyond loading the script
//! file itself. `crypto` exists only in pre-request scripts.

#[path = "pre_request.rs"]
mod pre_request;

pub(crate) use pre_request::{PreRequestError, PreRequestInput, run_pre_request};
#[cfg(test)]
pub(crate) use pre_request::{PreRequestOutcome, run_http_pre_request};

use crate::exec::HttpResponse;
use crate::parse::Script;
use serde::{Deserialize, Serialize};
use serde_json::{Value as Json, json};
use specta::Type;
use std::collections::HashMap;
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

/// Wall-clock budget of one handler, tests included. Unoptimized builds get four times as much:
/// on a loaded CI runner they took longer than that to reach the memory limit.
pub(crate) const HANDLER_BUDGET: Duration = Duration::from_millis(if cfg!(debug_assertions) { 2000 } else { 500 });
/// Heap and stack limits of one handler's runtime.
const HANDLER_MEMORY: usize = crate::budget::MAX_BYTES;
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

/// Logs from the pre-request scripts of one request. No tests and no error:
/// a script error prevents the request from being sent.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type, Default)]
#[serde(rename_all = "camelCase")]
pub struct HttpPreScriptResult {
    pub logs: Vec<String>,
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

/// Runs every handler against `response` to the request sent to `url`, updating `globals` in place.
pub fn run_handlers(
    handlers: &[Script],
    response: Option<&HttpResponse>,
    url: &str,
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
        match eval_handler(&source, response, url, globals) {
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

fn load_handler(handler: &Script, base_dir: Option<&Path>) -> Result<String, String> {
    match handler {
        Script::Inline(s) => Ok(s.clone()),
        Script::File(path) => {
            let full = match base_dir {
                Some(d) if Path::new(path).is_relative() => d.join(path),
                _ => Path::new(path).to_path_buf(),
            };
            std::fs::read_to_string(&full).map_err(|e| format!("cannot read handler {}: {e}", full.display()))
        }
    }
}

/// `$env.NAME`, a variable of the operating system, over the native `__osEnv`.
pub(crate) const ENV_JS: &str = r#"
var $env = new Proxy(Object.freeze({}), {
  get: function(_, name) {
    var v = typeof name === "string" ? __osEnv(name) : null;
    return v == null ? undefined : v;
  }
});
"#;

fn eval_handler(
    source: &str,
    response: &HttpResponse,
    url: &str,
    globals: &mut HashMap<String, String>,
) -> Result<HttpScriptResult, String> {
    use rquickjs::{Context, Function, Runtime};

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

    let prelude = prelude_js(response, url, globals)?;
    let program = format!(
        "{prelude}\n{ENV_JS}\nvar __scriptError = null;\ntry {{\n{source}\n}} catch (e) {{\n  if (!__exited) __scriptError = String(e && e.message ? e.message : e);\n}}\n__finish();\n"
    );

    context.with(|ctx| {
        let timed_out_error = || "handler timed out".to_string();
        Function::new(ctx.clone(), |name: String| crate::env::os_variable(&name))
            .and_then(|read| ctx.globals().set("__osEnv", read))
            .map_err(|e| format!("javascript context: {e}"))?;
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

fn prelude_js(response: &HttpResponse, url: &str, globals: &HashMap<String, String>) -> Result<String, String> {
    let response_json = serde_json::to_string(&response_json(response, url)).map_err(|e| e.to_string())?;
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
  cookies: function() {{ return __response.cookies.slice(); }},
  cookiesByName: function(name) {{
    name = String(name);
    return __response.cookies.filter(function(c) {{ return c.name === name; }});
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

fn response_json(response: &HttpResponse, url: &str) -> Json {
    let body = match response.body.as_deref() {
        Some(text) if is_json_response(response) => match serde_json::from_str::<Json>(text) {
            Ok(v) => v,
            Err(_) => Json::String(text.to_owned()),
        },
        Some(text) => Json::String(text.to_owned()),
        None => Json::Null,
    };
    let (mime, charset) = content_type_parts(response.content_type.as_deref());
    // The last hop answered, not the URL the request was sent to.
    let url = response.redirects.last().map_or(url, |hop| hop.location.as_str());
    let cookies: Vec<Json> =
        crate::cookies::set_by_response(url, &response.headers).iter().map(crate::HttpCookie::for_script).collect();
    json!({
        "status": response.status,
        "statusText": response.status_text,
        "body": body,
        "headers": response.headers,
        "cookies": cookies,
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

    const URL: &str = "https://app.example.com/login";

    #[test]
    fn handlers_read_a_variable_of_the_operating_system() {
        let script = "client.log($env.PATH); client.log(typeof $env.OPENIDEA_NO_SUCH_VARIABLE);";
        let response = json_response("{}");
        let result =
            run_handlers(&[Script::Inline(script.into())], Some(&response), URL, &mut HashMap::new(), None).unwrap();
        assert_eq!(result.error, None);
        assert_eq!(result.logs, [std::env::var("PATH").unwrap().as_str(), "undefined"]);
    }

    #[test]
    fn handlers_read_the_cookies_of_the_response() {
        let mut globals = HashMap::new();
        let mut response = json_response("{}");
        response.headers = [
            "XSRF-TOKEN=a%3D; Path=/; Secure; SameSite=Lax",
            "id=1; Domain=example.com; Path=/api; HttpOnly; Max-Age=60",
            "id=2; Path=/",
            "foreign=x; Domain=other.com",
        ]
        .map(|v| ("set-cookie".to_owned(), v.to_owned()))
        .to_vec();
        let script = r#"
            client.log(response.cookies().map(function(c) { return c.name + "=" + c.value; }).join(" "));
            var c = response.cookiesByName("XSRF-TOKEN")[0];
            client.log([c.value, c.domain, c.path, c.secure, c.httpOnly, c.expires === null].join(" "));
            var id = response.cookiesByName("id");
            client.log([id.length, id[0].domain, id[0].path, id[0].httpOnly, id[0].expires > Date.now()].join(" "));
            client.log(response.cookiesByName("xsrf-token").length);
        "#;
        let result = run_handlers(&[Script::Inline(script.into())], Some(&response), URL, &mut globals, None).unwrap();
        assert_eq!(result.error, None);
        assert_eq!(
            result.logs,
            [
                "XSRF-TOKEN=a%3D id=1 id=2",
                "a%3D app.example.com / true false true",
                "2 example.com /api true true",
                "0",
            ]
        );
    }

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
            size_at_least: false,
            truncated: false,
            saved_to: None,
            raw_body_saved: false,
            stopped: false,
            ttfb_ms: 1.0,
            total_ms: 2.0,
            grpc: None,
        }
    }

    #[test]
    fn sets_global_from_json_body() {
        let mut globals = HashMap::new();
        let response = json_response(r#"{"access_token":"tok-1"}"#);
        let result = run_handlers(
            &[Script::Inline(
                r#"
                client.test("ok", function() {
                    client.assert(response.status === 201, "bad status");
                });
                client.global.set("access_token", response.body.access_token);
                "#
                .into(),
            )],
            Some(&response),
            URL,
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
            &[Script::Inline(
                r#"client.test("status", function() { client.assert(response.status === 200, "nope"); });"#.into(),
            )],
            Some(&response),
            URL,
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
            run_handlers(&[Script::Inline("while (true) {}".into())], Some(&response), URL, &mut globals, None)
                .unwrap();
        assert!(started.elapsed() < std::time::Duration::from_secs(5), "{:?}", started.elapsed());
        assert_eq!(result.error.as_deref(), Some("handler timed out"));
    }

    #[test]
    fn unbounded_allocation_fails_instead_of_growing() {
        let mut globals = HashMap::new();
        let response = json_response("{}");
        let result = run_handlers(
            &[Script::Inline("var a = []; while (true) a.push(new Array(1 << 16).fill(1));".into())],
            Some(&response),
            URL,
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
            &[Script::Inline("function f() { f(); } f();".into())],
            Some(&response),
            URL,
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
            &[Script::Inline(r#"client.test("spin", function() { while (true) {} });"#.into())],
            Some(&response),
            URL,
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
            &[Script::Inline(
                r#"
                client.test("before", function() { client.assert(response.status === 201); });
                client.exit();
                client.test("after", function() {});
                client.global.set("late", "1");
                "#
                .into(),
            )],
            Some(&response),
            URL,
            &mut globals,
            None,
        )
        .unwrap();
        assert!(result.error.is_none(), "{:?}", result.error);
        assert_eq!(result.tests.iter().map(|t| (t.name.as_str(), t.passed)).collect::<Vec<_>>(), [("before", true)]);
        assert!(!globals.contains_key("late"));
    }

    use ide_core::CancellationToken;

    fn run_js(source: &str) -> Result<PreRequestOutcome, String> {
        let http = format!("< {{%\n{source}\n%}}\nGET https://example.com/\n");
        run_http(&http, &HashMap::new(), &HashMap::new(), false, None)
    }

    fn run_http(
        http: &str,
        env: &HashMap<String, String>,
        globals: &HashMap<String, String>,
        env_first: bool,
        base_dir: Option<&std::path::Path>,
    ) -> Result<PreRequestOutcome, String> {
        match run_http_pre_request(http, env, globals, env_first, base_dir, &CancellationToken::new()) {
            Ok(outcome) => Ok(outcome),
            Err(PreRequestError::Failed(message)) => Err(message),
            Err(PreRequestError::Cancelled) => Err("cancelled".into()),
        }
    }

    #[test]
    fn promise_rejections_fail_like_throws() {
        let expected = run_js("client.log('before'); throw new Error('x');").unwrap_err();
        for source in [
            "client.log('before'); (async () => { throw new Error('x'); })();",
            "Promise.resolve().then(() => { client.log('before'); throw new Error('x'); }); 0;",
        ] {
            assert_eq!(run_js(source).unwrap_err(), expected);
        }
    }

    #[test]
    fn promise_jobs_can_handle_rejections() {
        let out = run_js("const p = Promise.reject('x'); Promise.resolve().then(() => p.catch(e => client.log(e)));")
            .unwrap();
        assert_eq!(out.logs, ["x"]);
    }

    #[test]
    fn promise_jobs_must_finish() {
        assert!(run_js("new Promise(() => {});").unwrap_err().contains("pending"));
        assert!(
            run_js("function again() { Promise.resolve().then(again); } again();").unwrap_err().contains("timed out")
        );
    }

    #[test]
    fn request_variables_pass_to_the_next_script() {
        let http = r#"< {%
request.variables.set("a", "1");
client.global.set("g", "1");
%}
< {%
if (request.variables.get("a") !== "1") throw new Error("var");
if (client.global.get("g") !== "1") throw new Error("global");
request.variables.set("b", "2");
%}
GET https://example.com/
"#;
        let out = run_http(http, &HashMap::new(), &HashMap::new(), false, None).unwrap();
        assert_eq!(out.request_vars.get("a").map(String::as_str), Some("1"));
        assert_eq!(out.request_vars.get("b").map(String::as_str), Some("2"));
        assert_eq!(out.globals.get("g").map(String::as_str), Some("1"));
    }

    #[test]
    fn variable_get_and_environment_get_return_null_when_missing() {
        run_js(
            r#"
if (request.variables.get("missing") !== null) throw new Error("var " + request.variables.get("missing"));
if (request.environment.get("missing") !== null) throw new Error("env");
"#,
        )
        .unwrap();
    }

    #[test]
    fn is_empty_clear_and_clear_all() {
        let out = run_js(
            r#"
if (!request.variables.isEmpty()) throw new Error("start");
request.variables.set("a", "1");
request.variables.set("b", "2");
if (request.variables.isEmpty()) throw new Error("full");
request.variables.clear("a");
if (request.variables.get("a") !== null) throw new Error("a");
if (request.variables.get("b") !== "2") throw new Error("b");
request.variables.clearAll();
if (!request.variables.isEmpty()) throw new Error("all");
request.variables.set("c", "3");
"#,
        )
        .unwrap();
        assert_eq!(out.request_vars.get("c").map(String::as_str), Some("3"));
        assert!(!out.request_vars.contains_key("a"));
    }

    #[test]
    fn a_number_is_stringified() {
        let out = run_js(r#"request.variables.set("n", 5);"#).unwrap();
        assert_eq!(out.request_vars.get("n").map(String::as_str), Some("5"));
    }

    #[test]
    fn an_array_is_rejected() {
        let err = run_js(r#"request.variables.set("a", [1, 2]);"#).unwrap_err();
        assert!(err.contains("collections are not supported"), "{err}");
    }

    #[test]
    fn an_exception_includes_logs_recorded_before_it() {
        let err = run_js(r#"client.log("alpha"); client.log("beta"); throw new Error("boom");"#).unwrap_err();
        assert_eq!(err, "pre-request script: Error: boom\nclient.log output:\nalpha\nbeta");
    }

    #[test]
    fn an_exception_without_logs_only_shows_the_error() {
        let err = run_js(r#"throw new Error("boom");"#).unwrap_err();
        assert_eq!(err, "pre-request script: Error: boom");
    }

    #[test]
    fn a_timeout_includes_the_log_line() {
        let err = run_js(r#"client.log("a"); while (true) {}"#).unwrap_err();
        assert!(err.contains("timed out after 500 ms"), "{err}");
        assert!(err.lines().skip(1).any(|line| line == "a"), "{err}");
    }

    #[test]
    fn out_of_memory_includes_the_log_line() {
        let err = run_js(r#"client.log("before-oom"); var a = []; while (true) a.push(new Array(1 << 16).fill(1));"#)
            .unwrap_err();
        assert!(err.to_ascii_lowercase().contains("out of memory"), "{err}");
        assert!(err.contains("before-oom"), "{err}");
    }

    #[test]
    fn two_scripts_of_300ms_each_finish() {
        let http = r#"< {%
var start = Date.now(); while (Date.now() - start < 300) {}
request.variables.set("a", "1");
%}
< {%
var start = Date.now(); while (Date.now() - start < 300) {}
if (request.variables.get("a") !== "1") throw new Error("missing");
request.variables.set("b", "2");
%}
GET https://example.com/
"#;
        let started = std::time::Instant::now();
        let out = run_http(http, &HashMap::new(), &HashMap::new(), false, None).unwrap();
        assert!(started.elapsed() < std::time::Duration::from_secs(3), "{:?}", started.elapsed());
        assert_eq!(out.request_vars.get("b").map(String::as_str), Some("2"));
    }

    #[test]
    fn client_exit_keeps_what_was_set_before_it() {
        let http = r#"< {%
request.variables.set("kept", "1");
client.global.set("keptg", "1");
client.exit();
request.variables.set("late", "1");
client.global.set("lateg", "1");
%}
< {%
request.variables.set("second", "1");
%}
GET https://example.com/
"#;
        let out = run_http(http, &HashMap::new(), &HashMap::new(), false, None).unwrap();
        assert_eq!(out.request_vars.get("kept").map(String::as_str), Some("1"));
        assert_eq!(out.globals.get("keptg").map(String::as_str), Some("1"));
        assert!(!out.request_vars.contains_key("late"));
        assert!(!out.globals.contains_key("lateg"));
        assert_eq!(out.request_vars.get("second").map(String::as_str), Some("1"));
    }

    #[test]
    fn iso_timestamp_in_code_is_a_reference_error() {
        let err = run_js("var x = $isoTimestamp;").unwrap_err();
        assert!(err.contains("ReferenceError"), "{err}");
    }

    #[test]
    fn top_level_await_is_rejected_before_the_script_runs() {
        let err = run_js("client.log(\"before\");\nawait sleep(100);").unwrap_err();
        assert!(err.contains("await is not supported in pre-request scripts"), "{err}");
        assert!(!err.lines().skip(1).any(|line| line.contains("before")), "{err}");
    }

    #[test]
    fn await_inside_a_string_template_or_comment_is_allowed() {
        let out = run_js(
            r#"
var s = "await";
var t = `await ${1}`;
// await
/* await */
client.log(s + t);
"#,
        )
        .unwrap();
        assert_eq!(out.logs, vec!["awaitawait 1".to_owned()]);
    }

    #[test]
    fn an_async_function_with_await_is_allowed() {
        let out = run_js(
            r#"
async function f() { await 1; }
client.log("ok");
"#,
        )
        .unwrap();
        assert_eq!(out.logs, vec!["ok".to_owned()]);
    }

    #[test]
    fn try_get_substituted_sees_a_variable_set_above() {
        let http = "< {%\nrequest.variables.set(\"id\", \"42\");\nvar body = request.body.tryGetSubstituted();\nif (body !== \"id=42\") throw new Error(JSON.stringify(body));\n%}\nPOST https://example.com/x\nContent-Type: text/plain\n\nid={{id}}\n";
        run_http(http, &HashMap::new(), &HashMap::new(), false, None).unwrap();
    }

    #[test]
    fn a_header_exposes_raw_and_substituted_values() {
        let http = r#"< {%
request.variables.set("tok", "abc");
var h = request.headers.findByName("x-token");
if (!h || h.name !== "X-Token") throw new Error("name");
if (h.getRawValue() !== "{{tok}}") throw new Error(h.getRawValue());
if (h.tryGetSubstitutedValue() !== "abc") throw new Error(h.tryGetSubstitutedValue());
var all = request.headers.all();
if (all.length !== 2 || all[1].name !== "Accept" || all[1].getRawValue() !== "application/json") throw new Error("all");
%}
GET https://example.com/
X-Token: {{tok}}
Accept: application/json
"#;
        run_http(http, &HashMap::new(), &HashMap::new(), false, None).unwrap();
    }

    #[test]
    fn find_by_name_is_case_insensitive_or_null() {
        let http = r#"< {%
var h = request.headers.findByName("AcCePt");
if (!h || h.name !== "Accept" || h.getRawValue() !== "text/plain") throw new Error("found");
if (typeof h.tryGetSubstitutedValue !== "function") throw new Error("method");
if (request.headers.findByName("missing") !== null) throw new Error("null");
%}
GET https://example.com/
Accept: text/plain
"#;
        run_http(http, &HashMap::new(), &HashMap::new(), false, None).unwrap();
    }

    #[test]
    fn substituted_bodies_match_what_is_sent() {
        let form = "< {%\nvar body = request.body.tryGetSubstituted();\nif (body !== \"a=1&b=2\") throw new Error(JSON.stringify(body));\n%}\nPOST https://example.com/\nContent-Type: application/x-www-form-urlencoded\n\na = 1 &\nb = 2\n";
        run_http(form, &HashMap::new(), &HashMap::new(), false, None).unwrap();
        let multipart = "< {%\nvar body = request.body.tryGetSubstituted();\nif (body !== \"--xyz\\r\\nfield\\r\\n--xyz--\") throw new Error(JSON.stringify(body));\n%}\nPOST https://example.com/\nContent-Type: multipart/form-data; boundary=xyz\n\n--xyz\nfield\n--xyz--\n";
        run_http(multipart, &HashMap::new(), &HashMap::new(), false, None).unwrap();
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("payload.txt"), "hello {{name}}\n").unwrap();
        let file = "< {%\nvar body = request.body.tryGetSubstituted();\nif (body !== \"hello {{name}}\\n\") throw new Error(JSON.stringify(body));\n%}\nPOST https://example.com/\nContent-Type: text/plain\n\n< ./payload.txt\n";
        run_http(file, &HashMap::new(), &HashMap::new(), false, Some(dir.path())).unwrap();
        std::fs::write(dir.path().join("bin.dat"), [0xff, 0xfe, b'A']).unwrap();
        let binary = "< {%\nvar body = request.body.tryGetSubstituted();\nif (body.indexOf(\"\\uFFFD\") < 0 || body.indexOf(\"A\") < 0) throw new Error(JSON.stringify(body));\n%}\nPOST https://example.com/\nContent-Type: application/octet-stream\n\n< ./bin.dat\n";
        run_http(binary, &HashMap::new(), &HashMap::new(), false, Some(dir.path())).unwrap();
    }

    #[test]
    fn basic_authorization_is_base64() {
        let http = r#"< {%
var h = request.headers.findByName("Authorization");
if (h.tryGetSubstitutedValue() !== "Basic dXNlcjpwYXNz") throw new Error(h.tryGetSubstitutedValue());
if (h.getRawValue() !== "Basic user pass") throw new Error(h.getRawValue());
%}
GET https://example.com/
Authorization: Basic user pass
"#;
        run_http(http, &HashMap::new(), &HashMap::new(), false, None).unwrap();
    }

    #[test]
    fn environment_get_sees_the_selected_environment_and_shared_only() {
        let envs = crate::env::Environments::from_json(
            r#"{"$shared":{"shared":"s","name":"public-shared"},"dev":{"host":"public-host"}}"#,
            r#"{"$shared":{"name":"private-shared"},"dev":{"token":"secret","host":"private-host"}}"#,
        )
        .unwrap();
        let env = envs.variables(Some("dev"));
        let globals = HashMap::from([("ghost".into(), "from-global".into())]);
        let http = r#"@filevar = fromfile
< {%
if (request.environment.get("host") !== "private-host") throw new Error("host " + request.environment.get("host"));
if (request.environment.get("token") !== "secret") throw new Error("token");
if (request.environment.get("name") !== "private-shared") throw new Error("name " + request.environment.get("name"));
if (request.environment.get("shared") !== "s") throw new Error("shared");
if (request.environment.get("filevar") !== null) throw new Error("file");
if (request.environment.get("ghost") !== null) throw new Error("global");
if (request.environment.get("missing") !== null) throw new Error("missing");
var url = request.url.tryGetSubstituted();
if (url !== "https://private-host/fromfile") throw new Error(url);
request.variables.set("host", "override");
if (request.url.tryGetSubstituted() !== "https://private-host/fromfile") throw new Error("overrode");
%}
GET https://{{host}}/{{filevar}}
"#;
        run_http(http, &env, &globals, true, None).unwrap();
    }

    fn unsupported(source: &str, needle: &str) {
        let err = run_js(source).unwrap_err();
        assert!(err.contains(needle), "{err}");
        assert!(err.contains("is not supported in pre-request scripts"), "{err}");
    }

    #[test]
    fn client_test_is_not_supported() {
        unsupported(r#"client.test("x", function() {})"#, "client.test");
    }

    #[test]
    fn client_assert_is_not_supported() {
        unsupported("client.assert(true)", "client.assert");
    }

    #[test]
    fn crypto_subtle_is_not_supported() {
        unsupported("crypto.subtle.digest()", "crypto.subtle");
    }

    #[test]
    fn crypto_hmac_sha3_is_not_supported() {
        unsupported("crypto.hmac.sha3()", "crypto.hmac.sha3");
    }

    #[test]
    fn jwt_is_not_supported() {
        unsupported("jwt.sign()", "jwt");
    }

    #[test]
    fn client_global_headers_is_not_supported() {
        unsupported(r#"client.global.headers.add("A", "b")"#, "client.global.headers");
    }

    #[test]
    fn client_variables_is_not_supported() {
        unsupported(r#"client.variables.set("a", "b")"#, "client.variables");
    }

    #[test]
    fn sleep_is_not_supported() {
        unsupported("sleep(1)", "sleep");
    }

    #[test]
    fn set_timeout_is_not_supported() {
        unsupported("setTimeout(function() {}, 1)", "setTimeout");
    }

    #[test]
    fn clear_timeout_is_not_supported() {
        unsupported("clearTimeout(1)", "clearTimeout");
    }

    #[test]
    fn request_iteration_is_not_supported() {
        unsupported("request.iteration()", "request.iteration");
    }

    #[test]
    fn request_template_value_is_not_supported() {
        unsupported("request.templateValue()", "request.templateValue");
    }

    #[test]
    fn uuid_in_code_hints_at_the_placeholder() {
        let err = run_js("var x = $uuid;").unwrap_err();
        assert!(err.contains("$uuid is not supported in pre-request scripts; use {{$uuid}} in the request"), "{err}");
    }

    #[test]
    fn env_reads_a_variable_of_the_operating_system() {
        let out = run_js(
            r#"request.variables.set("path", $env.PATH);
request.variables.set("unset", typeof $env.OPENIDEA_NO_SUCH_VARIABLE);"#,
        )
        .unwrap();
        assert_eq!(out.request_vars["path"], std::env::var("PATH").unwrap());
        assert_eq!(out.request_vars["unset"], "undefined");
    }

    #[test]
    fn random_uuid_names_random() {
        let err = run_js("var x = $random.uuid;").unwrap_err();
        assert!(err.contains("$random is not supported in pre-request scripts"), "{err}");
    }
}
