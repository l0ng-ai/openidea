//! Pre-request scripts (`< {% … %}`, `< file.js`). One QuickJS runtime per script, with the
//! same limits as a response handler. `client.log` writes a Rust buffer immediately, so a
//! timeout or out-of-memory error still includes the lines recorded before it.

use crate::budget::Budget;
use crate::cookies::{CookieJar, HttpCookie, RequestCookies};
use crate::exec::{preview_header, preview_substituted_body, preview_url};
use crate::parse::BodyPart;
use ide_core::CancellationToken;
use rquickjs::{Context, Ctx, Exception, Function, Runtime, Value, promise::PromiseState};
use std::cell::{OnceCell, RefCell};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::rc::Rc;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Instant;

use super::{HANDLER_MEMORY, HANDLER_STACK};

pub(crate) struct PreRequestInput<'a> {
    /// Sources, file scripts already read.
    pub scripts: &'a [crate::ScriptSource],
    pub method: &'a str,
    pub url: &'a str,
    pub headers: &'a [(String, String)],
    pub body: &'a [BodyPart],
    pub file_vars: &'a [(String, String)],
    pub env: &'a HashMap<String, String>,
    pub env_first: bool,
    pub globals: &'a HashMap<String, String>,
    pub dynamic: &'a Rc<RefCell<HashMap<String, String>>>,
    pub base_dir: Option<&'a Path>,
    /// `run` overrides. Visible to `tryGetSubstituted`, not to `request.environment.get`.
    pub overrides: &'a [(String, String)],
    /// Where `request.cookiesByName` reads from.
    pub cookies: Option<&'a Arc<CookieJar>>,
    pub auth: Option<&'a crate::AuthTokens>,
    pub budget: Rc<Budget>,
}

#[derive(Debug, Clone)]
pub(crate) struct PreRequestOutcome {
    pub request_vars: HashMap<String, String>,
    pub globals: HashMap<String, String>,
    pub logs: Vec<String>,
    /// Saved cookies the scripts got. A script can change the URL after reading them: the caller
    /// checks that they belong to the URL the request is sent to.
    pub cookies_read: Vec<HttpCookie>,
}

#[derive(Debug)]
pub(crate) enum PreRequestError {
    Cancelled,
    Failed(String),
}

struct Live {
    request_vars: HashMap<String, String>,
    globals: HashMap<String, String>,
    logs: Vec<String>,
    cookies_read: Vec<HttpCookie>,
    budget: Rc<Budget>,
}

/// What a native function asks of the running script's runtime.
#[derive(Default)]
struct Flags {
    exited: AtomicBool,
    full: AtomicBool,
}

impl Live {
    /// Accounts for replacing `freed` bytes with `added`. `false`: drop the write, the script
    /// has exited or is over its memory limit.
    fn charge(&mut self, flags: &Flags, added: usize, freed: usize) -> bool {
        if flags.exited.load(Ordering::Relaxed) {
            return false;
        }
        self.budget.release(freed);
        if !self.budget.charge(added) {
            flags.full.store(true, Ordering::Relaxed);
        }
        !flags.full.load(Ordering::Relaxed)
    }
}

fn entry_size(entry: Option<(&String, &String)>) -> usize {
    entry.map_or(0, |(k, v)| k.len() + v.len() + size_of::<(String, String)>())
}

struct Snap {
    live: Rc<RefCell<Live>>,
    file_vars: Vec<(String, String)>,
    env: Rc<HashMap<String, String>>,
    env_first: bool,
    overrides: Vec<(String, String)>,
    dynamic: Rc<RefCell<HashMap<String, String>>>,
    base_dir: Option<PathBuf>,
    method: String,
    url: String,
    headers: Vec<(String, String)>,
    body: Vec<BodyPart>,
    jar: Option<Arc<CookieJar>>,
    auth: Option<crate::AuthTokens>,
    /// The jar as first read, the same for every script of the request.
    saved: OnceCell<RequestCookies>,
}

impl Snap {
    /// The saved cookies `name` that go to `url`, as JSON.
    fn cookies_by_name(&self, name: &str, url: &str) -> String {
        let found: Vec<HttpCookie> = match (&self.jar, url.parse()) {
            (Some(jar), Ok(url)) => {
                let saved = self.saved.get_or_init(|| jar.for_request());
                saved.matching(&url).into_iter().filter(|c| c.name == name).cloned().collect()
            }
            _ => Vec::new(),
        };
        let json = serde_json::Value::from_iter(found.iter().map(HttpCookie::for_script)).to_string();
        let read = &mut self.live.borrow_mut().cookies_read;
        for cookie in found {
            if !read.contains(&cookie) {
                read.push(cookie);
            }
        }
        json
    }
}

pub(crate) fn run_pre_request(input: &PreRequestInput<'_>) -> Result<PreRequestOutcome, PreRequestError> {
    let variables = input.globals.iter().chain(input.env).map(|entry| entry_size(Some(entry))).sum::<usize>();
    let pairs = input
        .file_vars
        .iter()
        .chain(input.headers)
        .chain(input.overrides)
        .map(|(k, v)| entry_size(Some((k, v))))
        .sum::<usize>();
    let body = input
        .body
        .iter()
        .map(|part| match part {
            BodyPart::Text(t) | BodyPart::File(t) | BodyPart::Template(t) => t.len() + size_of::<BodyPart>(),
        })
        .sum::<usize>();
    if !input.budget.charge(variables + pairs + body + input.url.len()) {
        return Err(if input.budget.cancel.is_cancelled() {
            PreRequestError::Cancelled
        } else {
            fail("out of memory (64 MB native work limit)", &[])
        });
    }
    let snap = Rc::new(Snap {
        live: Rc::new(RefCell::new(Live {
            request_vars: HashMap::new(),
            globals: input.globals.clone(),
            logs: Vec::new(),
            cookies_read: Vec::new(),
            budget: Rc::clone(&input.budget),
        })),
        file_vars: input.file_vars.to_vec(),
        env: Rc::new(input.env.clone()),
        env_first: input.env_first,
        overrides: input.overrides.to_vec(),
        dynamic: Rc::clone(input.dynamic),
        base_dir: input.base_dir.map(Path::to_path_buf),
        method: input.method.to_owned(),
        url: input.url.to_owned(),
        headers: input.headers.to_vec(),
        body: input.body.to_vec(),
        jar: input.cookies.cloned(),
        auth: input.auth.cloned(),
        saved: OnceCell::new(),
    });
    for source in input.scripts {
        if input.budget.cancel.is_cancelled() {
            return Err(PreRequestError::Cancelled);
        }
        let deadline = Instant::now() + source.remaining;
        input.budget.deadline.set(Some(deadline));
        eval_script(&source.text, &snap, &input.budget.cancel, deadline)?;
        input.budget.deadline.set(None);
    }
    let mut live = snap.live.borrow_mut();
    Ok(PreRequestOutcome {
        request_vars: std::mem::take(&mut live.request_vars),
        globals: std::mem::take(&mut live.globals),
        logs: std::mem::take(&mut live.logs),
        cookies_read: std::mem::take(&mut live.cookies_read),
    })
}

/// Runs the pre-request scripts of the first request in `text`.
#[cfg(test)]
pub(crate) fn run_http_pre_request(
    text: &str,
    env: &HashMap<String, String>,
    globals: &HashMap<String, String>,
    env_first: bool,
    base_dir: Option<&Path>,
    cancel: &CancellationToken,
) -> Result<PreRequestOutcome, PreRequestError> {
    let parsed = crate::parse::parse(text).map_err(|error| PreRequestError::Failed(error.message))?;
    let raw = parsed
        .entries
        .iter()
        .find_map(|entry| match entry {
            crate::parse::Entry::Request(request) => Some(request),
            crate::parse::Entry::Run(_) => None,
        })
        .ok_or_else(|| PreRequestError::Failed("pre-request script: no request".into()))?;
    let dynamic = Rc::new(RefCell::new(HashMap::new()));
    let scripts: Vec<_> = raw
        .pre_scripts
        .iter()
        .map(|script| match script {
            crate::parse::Script::Inline(source) => {
                crate::ScriptSource { text: source.clone(), remaining: super::HANDLER_BUDGET }
            }
            crate::parse::Script::File(path) => panic!("inline scripts only, got {path}"),
        })
        .collect();
    run_pre_request(&PreRequestInput {
        scripts: &scripts,
        method: &raw.block.method,
        url: &raw.block.url,
        headers: &raw.headers,
        body: &raw.body,
        file_vars: &parsed.variables,
        env,
        env_first,
        globals,
        dynamic: &dynamic,
        base_dir,
        overrides: &[],
        cookies: None,
        auth: None,
        budget: Rc::new(Budget::new(cancel)),
    })
}

fn eval_script(
    source: &str,
    snap: &Rc<Snap>,
    cancel: &CancellationToken,
    deadline: Instant,
) -> Result<(), PreRequestError> {
    let runtime = Runtime::new().map_err(|e| fail(&e.to_string(), &[]))?;
    runtime.set_memory_limit(HANDLER_MEMORY);
    runtime.set_max_stack_size(HANDLER_STACK);

    let flags = Arc::new(Flags::default());
    let interrupted = {
        let flags = flags.clone();
        let cancel = cancel.clone();
        move || {
            cancel.is_cancelled()
                || Instant::now() >= deadline
                || flags.exited.load(Ordering::Relaxed)
                || flags.full.load(Ordering::Relaxed)
        }
    };
    runtime.set_interrupt_handler(Some(Box::new(interrupted.clone())));
    // A later job may attach a catch handler to an earlier rejection.
    type Rejections<'js> = RefCell<HashMap<Value<'js>, Value<'js>>>;
    runtime.set_host_promise_rejection_tracker(Some(Box::new(|ctx, promise, reason, handled| {
        let Some(rejections) = ctx.userdata::<Rejections>() else { return };
        if handled {
            rejections.borrow_mut().remove(&promise);
        } else {
            rejections.borrow_mut().insert(promise, reason);
        }
    })));
    let context = Context::full(&runtime).map_err(|e| fail(&e.to_string(), &[]))?;

    context.with(|ctx| {
        bind_natives(&ctx, snap, &flags)?;
        let program = program_js(snap, source);
        ctx.store_userdata(Rejections::default()).unwrap();
        let evaled = ctx.eval::<Value, _>(program.as_str());
        // A failed job stops the drain; the ones after it still run.
        while evaled.is_ok() && !interrupted() && ctx.drain_jobs().is_err() {}
        let rejections = ctx.remove_userdata::<Rejections>().unwrap().unwrap();
        // Checked again here: the interrupt handler does not run inside a native call.
        if cancel.is_cancelled() {
            return Err(PreRequestError::Cancelled);
        }
        let logs = || snap.live.borrow().logs.clone();
        if Instant::now() >= deadline {
            return Err(fail("timed out after 500 ms", &logs()));
        }
        if flags.full.load(Ordering::Relaxed) {
            return Err(fail("out of memory (64 MB native work limit)", &logs()));
        }
        if flags.exited.load(Ordering::Relaxed) {
            return Ok(());
        }
        let error = match evaled {
            Err(error) => error,
            Ok(value) => {
                if let Some(reason) = rejections.into_inner().into_values().next() {
                    ctx.throw(reason)
                } else if value.as_promise().is_some_and(|p| p.state() == PromiseState::Pending) {
                    return Err(fail("promise is still pending", &logs()));
                } else {
                    return Ok(());
                }
            }
        };
        let (syntax, oom, text) = describe(&ctx, error);
        let logs = logs();
        if oom {
            return Err(fail("out of memory (64 MB JavaScript heap limit)", &logs));
        }
        if syntax && source_has_await(source) {
            return Err(fail(&format!("await is not supported in pre-request scripts ({text})"), &logs));
        }
        Err(fail(&text, &logs))
    })
}

fn fail(message: &str, logs: &[String]) -> PreRequestError {
    let mut text = format!("pre-request script: {message}");
    if !logs.is_empty() {
        text.push_str("\nclient.log output:");
    }
    for line in logs {
        text.push('\n');
        text.push_str(line);
    }
    PreRequestError::Failed(text)
}

fn describe(ctx: &Ctx<'_>, error: rquickjs::Error) -> (bool, bool, String) {
    if matches!(error, rquickjs::Error::Allocation) {
        return (false, true, "out of memory".into());
    }
    if !matches!(error, rquickjs::Error::Exception) {
        let text = one_line(&error.to_string());
        let oom =
            text.to_ascii_lowercase().contains("out of memory") || text.to_ascii_lowercase().contains("allocation");
        return (false, oom, text);
    }
    let caught = ctx.catch();
    let Some(exception) = caught.as_exception() else {
        return (false, false, "exception".into());
    };
    let name = exception.as_object().get::<_, String>("name").unwrap_or_default();
    let message = exception.message().unwrap_or_default();
    let text = one_line(&if name.is_empty() {
        message
    } else if message.is_empty() {
        name.clone()
    } else {
        format!("{name}: {message}")
    });
    let lower = text.to_ascii_lowercase();
    let oom = lower.contains("out of memory") || lower.contains("allocation");
    (name == "SyntaxError", oom, text)
}

fn one_line(text: &str) -> String {
    text.replace(['\r', '\n'], " ")
}

fn bind<'js>(ctx: &Ctx<'js>, name: &str, func: Function<'js>) -> Result<(), PreRequestError> {
    ctx.globals().set(name, func).map_err(|e| fail(&e.to_string(), &[]))
}

fn native<'js, P, F>(ctx: &Ctx<'js>, name: &str, f: F) -> Result<(), PreRequestError>
where
    F: rquickjs::function::IntoJsFunc<'js, P> + 'static,
{
    let func = Function::new(ctx.clone(), f).map_err(|e| fail(&e.to_string(), &[]))?;
    bind(ctx, name, func)
}

fn bind_natives(ctx: &Ctx<'_>, snap: &Rc<Snap>, flags: &Arc<Flags>) -> Result<(), PreRequestError> {
    let (live, f) = (Rc::clone(&snap.live), flags.clone());
    native(ctx, "__log", move |text: String| {
        let mut live = live.borrow_mut();
        if live.charge(&f, text.len() + size_of::<String>(), 0) {
            live.logs.push(text);
        }
    })?;
    let f = flags.clone();
    native(ctx, "__exit", move || f.exited.store(true, Ordering::Relaxed))?;
    let (live, f) = (Rc::clone(&snap.live), flags.clone());
    native(ctx, "__setVar", move |name: String, value: String| {
        let mut live = live.borrow_mut();
        let freed = entry_size(live.request_vars.get_key_value(&name));
        if live.charge(&f, name.len() + value.len() + size_of::<(String, String)>(), freed) {
            live.request_vars.insert(name, value);
        }
    })?;
    let live = Rc::clone(&snap.live);
    native(ctx, "__getVar", move |name: String| -> Option<String> { live.borrow().request_vars.get(&name).cloned() })?;
    let (live, f) = (Rc::clone(&snap.live), flags.clone());
    native(ctx, "__clearVar", move |name: String| {
        let mut live = live.borrow_mut();
        let freed = entry_size(live.request_vars.get_key_value(&name));
        if live.charge(&f, 0, freed) {
            live.request_vars.remove(&name);
        }
    })?;
    let (live, f) = (Rc::clone(&snap.live), flags.clone());
    native(ctx, "__clearAllVars", move || {
        let mut live = live.borrow_mut();
        let freed = live.request_vars.iter().map(|entry| entry_size(Some(entry))).sum();
        if live.charge(&f, 0, freed) {
            live.request_vars.clear();
        }
    })?;
    let live = Rc::clone(&snap.live);
    native(ctx, "__varCount", move || -> i32 { live.borrow().request_vars.len() as i32 })?;
    let (live, f) = (Rc::clone(&snap.live), flags.clone());
    native(ctx, "__gSet", move |name: String, value: String| {
        let mut live = live.borrow_mut();
        let freed = entry_size(live.globals.get_key_value(&name));
        if live.charge(&f, name.len() + value.len() + size_of::<(String, String)>(), freed) {
            live.globals.insert(name, value);
        }
    })?;
    let live = Rc::clone(&snap.live);
    native(ctx, "__gGet", move |name: String| -> Option<String> { live.borrow().globals.get(&name).cloned() })?;
    let (live, f) = (Rc::clone(&snap.live), flags.clone());
    native(ctx, "__gClear", move |name: String| {
        let mut live = live.borrow_mut();
        let freed = entry_size(live.globals.get_key_value(&name));
        if live.charge(&f, 0, freed) {
            live.globals.remove(&name);
        }
    })?;
    let (live, f) = (Rc::clone(&snap.live), flags.clone());
    native(ctx, "__gClearAll", move || {
        let mut live = live.borrow_mut();
        let freed = live.globals.iter().map(|entry| entry_size(Some(entry))).sum();
        if live.charge(&f, 0, freed) {
            live.globals.clear();
        }
    })?;
    let live = Rc::clone(&snap.live);
    native(ctx, "__gCount", move || -> i32 { live.borrow().globals.len() as i32 })?;
    let env = snap.env.clone();
    native(ctx, "__envGet", move |name: String| -> Option<String> { env.get(&name).cloned() })?;
    native(ctx, "__osEnv", |name: String| crate::env::os_variable(&name))?;
    let (snap_body, f) = (Rc::clone(snap), flags.clone());
    native(ctx, "__subBody", move |ctx: Ctx| -> rquickjs::Result<String> {
        with_resolver(&ctx, &snap_body, &f, |resolver| {
            preview_substituted_body(&snap_body.body, &snap_body.headers, resolver, snap_body.base_dir.as_deref())
        })?
        .map_err(|e| Exception::throw_message(&ctx, &e))
    })?;
    let (snap_header, f) = (Rc::clone(snap), flags.clone());
    native(ctx, "__subHeader", move |ctx: Ctx, name: String, raw: String| -> rquickjs::Result<String> {
        with_resolver(&ctx, &snap_header, &f, |resolver| preview_header(&name, &raw, resolver))
    })?;
    let (snap_url, f) = (Rc::clone(snap), flags.clone());
    native(ctx, "__subUrl", move |ctx: Ctx| -> rquickjs::Result<String> {
        with_resolver(&ctx, &snap_url, &f, |resolver| preview_url(&snap_url.url, &snap_url.headers, resolver))
    })?;
    let (snap_cookies, f) = (Rc::clone(snap), flags.clone());
    native(ctx, "__cookiesByName", move |ctx: Ctx, name: String| -> rquickjs::Result<String> {
        let url = with_resolver(&ctx, &snap_cookies, &f, |resolver| {
            preview_url(&snap_cookies.url, &snap_cookies.headers, resolver)
        })?;
        Ok(snap_cookies.cookies_by_name(&name, &url))
    })?;
    let budget = Rc::clone(&snap.live.borrow().budget);
    let f = flags.clone();
    native(ctx, "__cryptoDigest", move |ctx: Ctx, spec: String| -> rquickjs::Result<String> {
        let result = budget.temporary(|| {
            if !budget.charge(spec.len()) {
                return Err("out of memory".to_owned());
            }
            crate::crypto::digest_json(&spec, &budget)
        });
        if !budget.active() {
            f.full.store(true, Ordering::Relaxed);
        }
        result.map_err(|e| Exception::throw_message(&ctx, &e))
    })?;
    Ok(())
}

/// Substitution happens outside QuickJS, so its memory limit is enforced here.
fn with_resolver<T>(
    ctx: &Ctx<'_>,
    snap: &Snap,
    flags: &Flags,
    f: impl FnOnce(&crate::env::Resolver<'_>) -> T,
) -> rquickjs::Result<T> {
    let live = snap.live.borrow();
    let resolver = crate::env::Resolver {
        file_vars: &snap.file_vars,
        env: snap.env.clone(),
        globals: &live.globals,
        request_vars: &live.request_vars,
        env_first: snap.env_first,
        dynamic: Some(Rc::clone(&snap.dynamic)),
        overrides: &snap.overrides,
        auth: snap.auth.as_ref(),
        budget: Rc::clone(&live.budget),
    };
    let out = live.budget.temporary(|| f(&resolver));
    if !resolver.budget.active() {
        flags.full.store(true, Ordering::Relaxed);
        return Err(Exception::throw_message(ctx, "out of memory"));
    }
    Ok(out)
}

fn program_js(snap: &Snap, source: &str) -> String {
    // One substitution: request text that looks like a placeholder is not expanded again.
    let request = serde_json::json!({
        "method": snap.method,
        "url": snap.url,
        "headers": snap.headers,
        "body": raw_body(&snap.body),
    });
    let mut js = PRELUDE.replace("__JSON_REQUEST__", &request.to_string());
    js.push_str(crate::script::ENV_JS);
    js.push_str("try {\n");
    js.push_str(source);
    js.push_str("\n} catch (e) {\n  if (e !== __EXIT) throw e;\n}\n");
    js
}

fn raw_body(parts: &[BodyPart]) -> String {
    parts
        .iter()
        .map(|part| match part {
            BodyPart::Text(text) => text.clone(),
            BodyPart::File(path) => format!("< {path}"),
            BodyPart::Template(path) => format!("<@ {path}"),
        })
        .collect::<Vec<_>>()
        .join("\n")
}

const PRELUDE: &str = r#"
function __stringify(v) {
  if (v === null || v === undefined) return "";
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  try { return JSON.stringify(v); } catch (e) { return String(v); }
}
function __unsupported(name) {
  var message = name + " is not supported in pre-request scripts";
  var fn = function() { throw new Error(message); };
  if (typeof Proxy !== "function") return fn;
  return new Proxy(fn, {
    get: function(_t, prop) {
      if (prop === "then" || typeof prop === "symbol") return undefined;
      throw new Error(message);
    },
    apply: function() { throw new Error(message); }
  });
}
function __checkEncoding(encoding) {
  if (encoding == null) return;
  var name = String(encoding);
  var lower = name.toLowerCase();
  if (lower !== "utf-8" && lower !== "utf8") throw new Error(name + " is not supported");
}
function __partsBuilder(alg, isHmac) {
  return {
    alg: alg,
    isHmac: isHmac,
    parts: [],
    secret: null,
    updateWithText: function(text, encoding) {
      __checkEncoding(encoding);
      this.parts.push({ k: "text", v: __stringify(text) });
      return this;
    },
    updateWithHex: function(data) {
      this.parts.push({ k: "hex", v: String(data) });
      return this;
    },
    updateWithBase64: function(data, urlSafe) {
      this.parts.push({ k: "b64", v: String(data), u: urlSafe === true });
      return this;
    },
    digest: function() {
      var out = JSON.parse(__cryptoDigest(JSON.stringify({
        alg: this.alg, hmac: this.isHmac, parts: this.parts, secret: this.secret
      })));
      return {
        toHex: function() { return out.hex; },
        toBase64: function(urlSafe) { return urlSafe === true ? out.b64url : out.b64; }
      };
    }
  };
}
function __hmacBuilder(alg) {
  var b = __partsBuilder(alg, true);
  b.withTextSecret = function(secret, encoding) {
    __checkEncoding(encoding);
    this.secret = { k: "text", v: __stringify(secret) };
    return this;
  };
  b.withHexSecret = function(data) {
    this.secret = { k: "hex", v: String(data) };
    return this;
  };
  b.withBase64Secret = function(data, urlSafe) {
    this.secret = { k: "b64", v: String(data), u: urlSafe === true };
    return this;
  };
  return b;
}
var crypto = {
  sha1: function() { return __partsBuilder("sha1", false); },
  sha256: function() { return __partsBuilder("sha256", false); },
  sha384: function() { return __partsBuilder("sha384", false); },
  sha512: function() { return __partsBuilder("sha512", false); },
  md5: function() { return __partsBuilder("md5", false); },
  hmac: {
    sha1: function() { return __hmacBuilder("sha1"); },
    sha256: function() { return __hmacBuilder("sha256"); },
    sha384: function() { return __hmacBuilder("sha384"); },
    sha512: function() { return __hmacBuilder("sha512"); },
    md5: function() { return __hmacBuilder("md5"); },
    sha3: __unsupported("crypto.hmac.sha3")
  },
  subtle: __unsupported("crypto.subtle")
};
var __request = __JSON_REQUEST__;
function __header(name, raw) {
  return {
    name: name,
    getRawValue: function() { return raw; },
    tryGetSubstitutedValue: function() { return __subHeader(name, raw); }
  };
}
var __headers = __request.headers.map(function(h) { return __header(h[0], h[1]); });
var request = {
  method: __request.method,
  url: {
    getRaw: function() { return __request.url; },
    tryGetSubstituted: function() { return __subUrl(); }
  },
  headers: {
    all: function() { return __headers.slice(); },
    findByName: function(name) {
      var want = String(name).toLowerCase();
      for (var i = 0; i < __headers.length; i++) {
        if (__headers[i].name.toLowerCase() === want) return __headers[i];
      }
      return null;
    }
  },
  body: {
    getRaw: function() { return __request.body; },
    tryGetSubstituted: function() { return __subBody(); }
  },
  cookiesByName: function(name) { return JSON.parse(__cookiesByName(String(name))); },
  environment: {
    get: function(name) {
      var v = __envGet(String(name));
      return v == null ? null : v;
    }
  },
  variables: {
    set: function(name, value) {
      if (Array.isArray(value)) throw new Error("collections are not supported");
      __setVar(String(name), __stringify(value));
    },
    get: function(name) {
      var v = __getVar(String(name));
      return v == null ? null : v;
    },
    isEmpty: function() { return __varCount() === 0; },
    clear: function(name) { __clearVar(String(name)); },
    clearAll: function() { __clearAllVars(); }
  },
  iteration: __unsupported("request.iteration"),
  templateValue: __unsupported("request.templateValue")
};
var __EXIT = { exit: true };
var client = {
  global: {
    set: function(name, value) { __gSet(String(name), __stringify(value)); },
    get: function(name) {
      var v = __gGet(String(name));
      return v == null ? undefined : v;
    },
    clear: function(name) { __gClear(String(name)); },
    clearAll: function() { __gClearAll(); },
    isEmpty: function() { return __gCount() === 0; },
    headers: __unsupported("client.global.headers")
  },
  variables: __unsupported("client.variables"),
  test: __unsupported("client.test"),
  assert: __unsupported("client.assert"),
  log: function(text) { __log(__stringify(text)); },
  exit: function() { __exit(); throw __EXIT; }
};
var console = { log: function(text) { client.log(text); } };
function sleep() { throw new Error("sleep is not supported in pre-request scripts"); }
function setTimeout() { throw new Error("setTimeout is not supported in pre-request scripts"); }
function clearTimeout() { throw new Error("clearTimeout is not supported in pre-request scripts"); }
var jwt = __unsupported("jwt");
Object.defineProperty(globalThis, "$uuid", {
  configurable: true,
  get: function() { throw new Error("$uuid is not supported in pre-request scripts; use {{$uuid}} in the request"); }
});
Object.defineProperty(globalThis, "$random", {
  configurable: true,
  get: function() { throw new Error("$random is not supported in pre-request scripts"); }
});
"#;

/// `await` as a keyword outside strings, comments and template literals (including `${…}`).
fn source_has_await(source: &str) -> bool {
    let bytes = source.as_bytes();
    let mut i = 0;
    // No recursion: nesting depth is up to the script. One brace depth per open `${…}`.
    let mut substitutions: Vec<usize> = Vec::new();
    let mut template = false;
    while i < bytes.len() {
        let next = bytes.get(i + 1).copied();
        if template {
            match bytes[i] {
                b'\\' => i += 1,
                b'`' => template = false,
                b'$' if next == Some(b'{') => {
                    substitutions.push(0);
                    template = false;
                    i += 1;
                }
                _ => {}
            }
            i += 1;
            continue;
        }
        match bytes[i] {
            quote @ (b'\'' | b'"') => skip_quoted(bytes, &mut i, quote),
            b'/' if next == Some(b'/') => skip_line(bytes, &mut i),
            b'/' if next == Some(b'*') => skip_block(bytes, &mut i),
            c => {
                match (c, substitutions.last_mut()) {
                    (b'`', _) => template = true,
                    (b'{', Some(depth)) => *depth += 1,
                    (b'}', Some(0)) => {
                        substitutions.pop();
                        template = true;
                    }
                    (b'}', Some(depth)) => *depth -= 1,
                    (_, None) if is_await(bytes, i) => return true,
                    _ => {}
                }
                i += 1;
            }
        }
    }
    false
}

fn skip_quoted(bytes: &[u8], i: &mut usize, quote: u8) {
    *i += 1;
    while *i < bytes.len() {
        if bytes[*i] == b'\\' {
            *i += 1;
            if *i < bytes.len() {
                *i += 1;
            }
            continue;
        }
        if bytes[*i] == quote {
            *i += 1;
            return;
        }
        *i += 1;
    }
}

fn skip_line(bytes: &[u8], i: &mut usize) {
    *i += 2;
    while *i < bytes.len() && bytes[*i] != b'\n' {
        *i += 1;
    }
}

fn skip_block(bytes: &[u8], i: &mut usize) {
    *i += 2;
    while *i + 1 < bytes.len() && !(bytes[*i] == b'*' && bytes[*i + 1] == b'/') {
        *i += 1;
    }
    *i = (*i + 2).min(bytes.len());
}

fn is_await(bytes: &[u8], i: usize) -> bool {
    let word = b"await";
    if !bytes[i..].starts_with(word) {
        return false;
    }
    let before = i == 0 || !is_ident_byte(bytes[i - 1]);
    let after = i + word.len();
    before && (after >= bytes.len() || !is_ident_byte(bytes[after]))
}

fn is_ident_byte(c: u8) -> bool {
    c.is_ascii_alphanumeric() || c == b'_' || c == b'$'
}

#[test]
fn previews_and_digests_release_temporary_space() {
    let budget = Rc::new(Budget::new(&CancellationToken::new()));
    assert!(budget.charge(crate::budget::MAX_BYTES - 4096));
    let source = crate::ScriptSource {
        text: "for (let i=0; i<10; i++) crypto.sha256().updateWithText(request.body.tryGetSubstituted()).digest();"
            .into(),
        remaining: super::HANDLER_BUDGET,
    };
    run_pre_request(&PreRequestInput {
        scripts: &[source],
        method: "POST",
        url: "/",
        headers: &[],
        body: &[BodyPart::Text("a".repeat(512))],
        file_vars: &[],
        env: &HashMap::new(),
        env_first: false,
        globals: &HashMap::new(),
        dynamic: &Default::default(),
        base_dir: None,
        overrides: &[],
        cookies: None,
        auth: None,
        budget,
    })
    .unwrap();
}
