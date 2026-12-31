//! GitHub Copilot CLI driven natively over `copilot --headless --no-auto-update --stdio`
//! (`Content-Length`-framed JSON-RPC 2.0, the protocol `@github/copilot-sdk` speaks),
//! behind an in-process ACP endpoint (`Shim`), with automatic fallback to `copilot --acp`
//! whenever the headless protocol is unavailable or incompatible.
//!
//! Driving the headless SDK server unlocks:
//! - Full model catalog discovery (`models.list` + `models.listTokenPriceUnits`), exposing
//!   each model's supported reasoning efforts, tiered context windows (`200K` vs `1M`),
//!   and per-tier token pricing (`Input`, `Output`, `Cache Read`, `Cache Write`);
//! - Per-session `contextTier` (`"default"` | `"long_context"`) on `session.create`,
//!   `session.resume`, and live mid-session `session.model.switchTo`, using Copilot's own
//!   configured defaults (`user.settings.get` / CLI flags, or `"medium"` + `"default"`);
//! - Mid-turn steering (`session.send` with `mode: "immediate"`).

mod models;
mod translate;

#[cfg(test)]
mod tests;

use super::Shim;
use crate::acp::AUTH_REQUIRED;
use crate::provider::ProviderSpec;
use crate::{BACKGROUND_TASKS_UPDATE, SESSION_STATE_UPDATE};
use ide_jsonrpc::{Framing, Handler, Peer, RpcError, codes};
use models::{ALLOW_ALL, CONTEXT_TIER, EFFORT, MODE, MODEL, Mode, ModelEntry, Settings, UserDefaults};
use parking_lot::Mutex;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, OnceLock, Weak};
use std::time::{Duration, Instant, UNIX_EPOCH};
use tokio::sync::oneshot;
use translate::{EventTranslator, TurnTerminal};

const DISCOVER_TIMEOUT: Duration = if cfg!(test) { Duration::from_secs(5) } else { Duration::from_secs(30) };
const CATALOG_FRESH_FOR: Duration = Duration::from_secs(15 * 60);
const EARLY_CANCEL: Duration = Duration::from_secs(2);
const EXIT_GRACE: Duration = Duration::from_millis(100);
const TITLE_TIMEOUT: Duration = if cfg!(test) { Duration::from_secs(5) } else { Duration::from_secs(20) };
const TITLE_SYSTEM_PROMPT: &str = "Name this task for a sidebar list. Reply with only a short, specific title \
    (3 to 6 words, sentence case) in the language the user writes in. Preserve product names, technical terms, and \
    identifiers. Drop filler like \"help with\" or \"question about\". No quotes, markdown, or trailing punctuation.";

/// How a Copilot headless failure should fall back to `copilot --acp`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum AcpFallback {
    /// Never fall back (auth failure, missing binary, transient timeout/network error after
    /// the binary already proved it speaks `--headless`).
    None,
    /// Try `copilot --acp` for this single call without pinning the provider to `--acp`
    /// (e.g., startup/handshake timed out under transient load).
    Once,
    /// Confirmed `--headless` incompatibility; pin the provider to `copilot --acp` only after
    /// the `--acp` fallback itself succeeds.
    Sticky,
}

#[derive(Clone)]
struct CachedCatalog {
    entries: Arc<Vec<ModelEntry>>,
    /// `None` when seeded from persisted `models.json` (always treated as stale so `session/load`
    /// resumes immediately and refreshes asynchronously in the background).
    fetched_at: Option<Instant>,
}

impl CachedCatalog {
    fn is_fresh(&self) -> bool {
        self.fetched_at.is_some_and(|at| at.elapsed() < CATALOG_FRESH_FOR)
    }
}

/// Shared in-memory Copilot model catalog cache, owned by `AgentCatalogs` so workspaces in
/// the same app share discovered catalogs while tests remain isolated.
#[derive(Default)]
pub(crate) struct CatalogCache {
    entries: Mutex<HashMap<String, CachedCatalog>>,
}

impl CatalogCache {
    fn get(&self, key: &str) -> Option<CachedCatalog> {
        self.entries.lock().get(key).cloned()
    }

    fn store(&self, key: &str, entries: Arc<Vec<ModelEntry>>) {
        if entries.is_empty() {
            return;
        }
        self.entries.lock().insert(key.to_owned(), CachedCatalog { entries, fetched_at: Some(Instant::now()) });
    }

    pub(crate) fn evict(&self, key: &str) {
        self.entries.lock().remove(key);
    }

    /// Drops cached Copilot model catalogs (e.g. after provider or env changes).
    pub(crate) fn clear(&self) {
        self.entries.lock().clear();
    }

    /// Seeds the in-memory Copilot catalog cache from a persisted `models.json` snapshot when
    /// no in-memory entry exists yet, marked stale so `session/load` resumes immediately without
    /// blocking on `models.list` while refreshing in the background.
    pub(crate) fn seed_from_saved(&self, spec: &ProviderSpec, catalog: &crate::catalogs::CatalogData) {
        let key = catalog_cache_key(spec);
        let mut cache = self.entries.lock();
        if cache.contains_key(&key) {
            return;
        }
        let entries = models::entries_from_catalog_data(catalog);
        if !entries.is_empty() {
            cache.insert(key, CachedCatalog { entries: Arc::new(entries), fetched_at: None });
        }
    }

    #[cfg(all(test, unix))]
    pub(crate) fn has_entry(&self, key: &str) -> bool {
        self.entries.lock().contains_key(key)
    }

    #[cfg(test)]
    fn insert_stale(&self, key: String, entries: Arc<Vec<ModelEntry>>) {
        self.entries.lock().insert(key, CachedCatalog { entries, fetched_at: None });
    }
}

/// Cryptographic digest identifying a resolved Copilot CLI launch context (binary path +
/// mtime/size + args + environment) without retaining raw tokens in memory.
pub(crate) fn catalog_cache_key(spec: &ProviderSpec) -> String {
    let mut hash = blake3::Hasher::new();
    let field = |h: &mut blake3::Hasher, bytes: &[u8]| {
        h.update(&(bytes.len() as u64).to_le_bytes());
        h.update(bytes);
    };
    let hash_file_meta = |h: &mut blake3::Hasher, path: &Path| {
        if let Ok(meta) = std::fs::metadata(path)
            && meta.is_file()
        {
            let mtime =
                meta.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map(|d| d.as_nanos()).unwrap_or(0);
            field(h, &mtime.to_le_bytes());
            field(h, &meta.len().to_le_bytes());
        }
    };
    field(&mut hash, b"openidea.copilot.catalog.v2");
    let exe = spec.executable();
    let canonical = ide_core::canonicalize(exe).unwrap_or_else(|_| PathBuf::from(exe));
    field(&mut hash, canonical.as_os_str().as_encoded_bytes());
    hash_file_meta(&mut hash, &canonical);
    field(&mut hash, &(spec.args.len() as u64).to_le_bytes());
    for arg in &spec.args {
        field(&mut hash, arg.as_bytes());
        if !arg.starts_with('-') {
            let path = Path::new(arg);
            if path.is_absolute() {
                hash_file_meta(&mut hash, path);
            }
        }
    }
    let mut env: Vec<(&str, &str)> = spec.env.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect();
    env.sort_unstable();
    for (k, v) in env {
        field(&mut hash, k.as_bytes());
        field(&mut hash, v.as_bytes());
    }
    hash.finalize().to_hex().to_string()
}

pub(crate) fn is_transient_timeout_or_network_text(text: &str) -> bool {
    let lower = text.to_lowercase();
    crate::is_transient_network_text(&lower)
        || ["timed out", "timeout", "the agent did not answer"].iter().any(|k| lower.contains(k))
}

/// Classifies an RPC error from Copilot headless setup into an `AcpFallback` policy.
pub(crate) fn fallback_for_rpc_error(err: &RpcError, after_handshake: bool) -> AcpFallback {
    match err {
        RpcError::Timeout => {
            if after_handshake {
                AcpFallback::None
            } else {
                AcpFallback::Once
            }
        }
        RpcError::Server { code, message, data } => {
            let details = crate::with_details(message.clone(), data.as_ref());
            if crate::acp::auth_required(*code, message)
                || crate::is_transient_network_error(err)
                || crate::usage_limit(err).is_some()
                || crate::is_usage_limit_text(&details)
                || is_transient_timeout_or_network_text(&details)
            {
                AcpFallback::None
            } else {
                AcpFallback::Sticky
            }
        }
        RpcError::Closed => AcpFallback::Sticky,
        other => {
            if is_transient_timeout_or_network_text(&other.to_string()) {
                AcpFallback::None
            } else {
                AcpFallback::Sticky
            }
        }
    }
}

/// Copilot's configuration directory (`COPILOT_HOME`, otherwise `<home>/.copilot`); an empty value counts as
/// unset, and a leading `~` is the user's home.
pub(crate) fn config_dir(env: &[(String, String)], home: Option<&Path>) -> Option<PathBuf> {
    env.iter()
        .find(|(key, value)| key == "COPILOT_HOME" && !value.is_empty())
        .map(|(_, value)| PathBuf::from(crate::provider::expand_home(value)))
        .or_else(|| std::env::var_os("COPILOT_HOME").filter(|v| !v.is_empty()).map(PathBuf::from))
        .or_else(|| home.map(|home| home.join(".copilot")))
}

/// Pre-session discovery result for `Shared::fetch_settings`.
pub(crate) struct Discovered {
    pub commands: Vec<Value>,
    pub options: Value,
    /// `(model_id, vec_of_per_model_config_options)` for every model in the catalog.
    pub per_model: Vec<(String, Vec<Value>)>,
}

#[derive(Clone, Debug)]
pub(crate) struct DiscoverError {
    pub message: String,
    pub acp_fallback: AcpFallback,
}

pub(crate) fn connect(
    spec: &ProviderSpec,
    cwd: &Path,
    client: Arc<dyn Handler>,
    on_stderr: Box<dyn Fn(String) + Send + Sync>,
    catalog_cache: Arc<CatalogCache>,
) -> std::io::Result<Peer> {
    let launch_args = spec.args.clone();
    let cache_key = Some(catalog_cache_key(spec));
    attach_with_context(client, launch_args, cache_key, catalog_cache, |events| {
        let args = headless_args(&spec.args);
        Peer::spawn_framed(spec.executable(), &args, cwd, &spec.env, events, on_stderr, Framing::ContentLength)
    })
}

/// Ensures `--headless --no-auto-update --stdio` are passed even if an older agent file
/// listed `--acp` or omitted flags.
pub(crate) fn headless_args(raw: &[String]) -> Vec<String> {
    let mut out: Vec<String> = raw.iter().filter(|a| a.as_str() != "--acp").cloned().collect();
    if !out.iter().any(|a| a == "--headless" || a == "--server") {
        out.push("--headless".into());
    }
    if !out.iter().any(|a| a == "--no-auto-update") {
        out.push("--no-auto-update".into());
    }
    if !out.iter().any(|a| a == "--stdio") {
        out.push("--stdio".into());
    }
    out
}

/// Builds `copilot --acp` arguments from `raw`, stripping headless-only flags while
/// preserving any user-configured flags (such as `--context` or `--allow-all`).
pub(crate) fn acp_args(raw: &[String]) -> Vec<String> {
    let mut out = Vec::with_capacity(raw.len() + 1);
    out.push("--acp".into());
    for arg in raw {
        if matches!(arg.as_str(), "--acp" | "--headless" | "--server" | "--no-auto-update" | "--stdio") {
            continue;
        }
        out.push(arg.clone());
    }
    out
}

/// Converts a `Driver::Copilot` provider spec into its `Driver::Acp` (`--acp`) fallback.
pub(crate) fn acp_fallback_spec(spec: &ProviderSpec) -> ProviderSpec {
    let mut fallback = spec.clone();
    fallback.driver = crate::provider::Driver::Acp;
    fallback.args = acp_args(&spec.args);
    fallback
}

/// True when `err` indicates the executable itself is missing or non-executable (so
/// spawning `--acp` with the same command cannot succeed either).
pub(crate) fn is_missing_binary_error(err: &std::io::Error) -> bool {
    matches!(err.kind(), std::io::ErrorKind::NotFound | std::io::ErrorKind::PermissionDenied)
}

/// Discovers Copilot's full model catalog (with per-model effort levels, `200K`/`1M`
/// context tiers, and token pricing) plus slash commands and skills without opening a chat session.
pub(crate) async fn discover(
    spec: ProviderSpec,
    cwd: PathBuf,
    catalog_cache: Arc<CatalogCache>,
) -> Result<Discovered, DiscoverError> {
    discover_with_timeout(spec, cwd, catalog_cache, DISCOVER_TIMEOUT).await
}

pub(crate) async fn discover_with_timeout(
    spec: ProviderSpec,
    cwd: PathBuf,
    catalog_cache: Arc<CatalogCache>,
    timeout: Duration,
) -> Result<Discovered, DiscoverError> {
    let handshook = Arc::new(AtomicBool::new(false));
    let work_handshook = handshook.clone();
    tokio::time::timeout(timeout, async move {
        let prefer_stored = crate::provider::prefer_stored_copilot_auth();
        let has_ambient = crate::provider::has_unconfigured_copilot_ambient_token(&spec.env, &cwd);
        match discover_once(spec.clone(), cwd.clone(), prefer_stored, &work_handshook, &catalog_cache).await {
            Err(err)
                if !prefer_stored
                    && has_ambient
                    && err.acp_fallback == AcpFallback::None
                    && crate::acp::auth_required(0, &err.message) =>
            {
                work_handshook.store(false, Ordering::Release);
                let retry = discover_once(spec, cwd, true, &work_handshook, &catalog_cache).await;
                if retry.is_ok() {
                    crate::provider::mark_prefer_stored_copilot_auth();
                }
                retry
            }
            other => other,
        }
    })
    .await
    .map_err(|_| DiscoverError {
        message: "Copilot settings discovery timed out".to_owned(),
        acp_fallback: if handshook.load(Ordering::Acquire) { AcpFallback::None } else { AcpFallback::Once },
    })?
}

fn resolve_launch(spec: ProviderSpec, cwd: &Path, strip_ambient: bool) -> Result<ProviderSpec, String> {
    spec.resolve_for_launch_with_copilot_env(cwd, strip_ambient)?.prepare_node(cwd).map_err(|error| error.message)
}

async fn discover_once(
    spec: ProviderSpec,
    cwd: PathBuf,
    strip_ambient: bool,
    handshook: &AtomicBool,
    catalog_cache: &CatalogCache,
) -> Result<Discovered, DiscoverError> {
    let launch = tokio::task::spawn_blocking({
        let cwd = cwd.clone();
        move || resolve_launch(spec, &cwd, strip_ambient)
    })
    .await
    .map_err(|e| DiscoverError { message: e.to_string(), acp_fallback: AcpFallback::None })?
    .map_err(|e| DiscoverError { message: e, acp_fallback: AcpFallback::None })?;
    let cwd = ide_core::canonicalize(&cwd).unwrap_or(cwd);
    let args = headless_args(&launch.args);
    let peer = Peer::spawn_framed(
        &launch.command,
        &args,
        &cwd,
        &launch.env,
        Arc::new(ide_jsonrpc::NoopHandler),
        Box::new(|_| {}),
        Framing::ContentLength,
    )
    .map_err(|e| DiscoverError {
        message: format!("Couldn't start {} (`{}`): {e}", launch.name, launch.command),
        acp_fallback: if is_missing_binary_error(&e) { AcpFallback::None } else { AcpFallback::Sticky },
    })?;
    let _stop = crate::catalogs::KillPeer(peer.clone());
    let cache_key = catalog_cache_key(&launch);
    let user_args = launch.args.clone();
    let work = async {
        handshake(&peer).await?;
        handshook.store(true, Ordering::Release);
        let catalog = fetch_catalog(&peer).await?;
        catalog_cache.store(&cache_key, Arc::new(catalog.clone()));
        let defaults = fetch_user_defaults(&peer, &user_args).await;
        let cwd_s = cwd.to_string_lossy().into_owned();
        let cmds_res: Option<Value> = peer.request("commands.list", json!({}), None).await.ok();
        let skills_res: Option<Value> =
            peer.request("skills.discover", json!({ "projectPaths": [cwd_s] }), None).await.ok();
        let settings = Settings::new(&catalog, &defaults);
        Ok::<Discovered, ResponseError>(Discovered {
            commands: translate::available_commands(cmds_res.as_ref(), skills_res.as_ref()),
            options: models::config_options(&catalog, &settings),
            per_model: models::per_model_options(&catalog, &defaults),
        })
    };
    work.await.map_err(|e| {
        let is_auth = e.code == AUTH_REQUIRED || crate::acp::auth_required(e.code, &e.message);
        if is_auth {
            catalog_cache.evict(&cache_key);
        }
        let acp_fallback = if is_auth || e.transient || is_transient_timeout_or_network_text(&e.message) {
            AcpFallback::None
        } else {
            AcpFallback::Sticky
        };
        DiscoverError { message: e.message, acp_fallback }
    })
}

#[derive(Clone, Debug, Default)]
pub(crate) struct CliAuthStatus {
    pub authenticated: bool,
    pub login: Option<String>,
    pub auth_type: Option<String>,
    pub status_message: Option<String>,
}

/// Queries `auth.getStatus` on Copilot's headless server (ignoring any IDE-selected `gh`
/// account override so the UI can show what the "Default" account resolves to).
pub(crate) async fn probe_auth_status(mut spec: ProviderSpec, cwd: PathBuf) -> Option<CliAuthStatus> {
    spec.env.retain(|(name, _)| name != crate::provider::COPILOT_GITHUB_ACCOUNT_ENV);
    tokio::time::timeout(Duration::from_secs(8), async move {
        let prefer_stored = crate::provider::prefer_stored_copilot_auth();
        let has_ambient = crate::provider::has_unconfigured_copilot_ambient_token(&spec.env, &cwd);
        let first = probe_auth_once(spec.clone(), cwd.clone(), prefer_stored).await;
        if !prefer_stored
            && has_ambient
            && first.as_ref().is_none_or(|s| !s.authenticated)
            && let Some(retry) = probe_auth_once(spec, cwd, true).await
        {
            if retry.authenticated {
                crate::provider::mark_prefer_stored_copilot_auth();
            }
            return Some(retry);
        }
        first
    })
    .await
    .ok()
    .flatten()
}

async fn probe_auth_once(spec: ProviderSpec, cwd: PathBuf, strip_ambient: bool) -> Option<CliAuthStatus> {
    let launch = tokio::task::spawn_blocking({
        let cwd = cwd.clone();
        move || resolve_launch(spec, &cwd, strip_ambient)
    })
    .await
    .ok()?
    .ok()?;
    let cwd = ide_core::canonicalize(&cwd).unwrap_or(cwd);
    let args = headless_args(&launch.args);
    let peer = Peer::spawn_framed(
        &launch.command,
        &args,
        &cwd,
        &launch.env,
        Arc::new(ide_jsonrpc::NoopHandler),
        Box::new(|_| {}),
        Framing::ContentLength,
    )
    .ok()?;
    let res = async {
        handshake(&peer).await.ok()?;
        let auth: Value = peer.request("auth.getStatus", json!({}), None).await.ok()?;
        let authenticated = auth.get("isAuthenticated").and_then(Value::as_bool).unwrap_or(false);
        let str_field = |key: &str| {
            auth.get(key).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).map(str::to_owned)
        };
        Some(CliAuthStatus {
            authenticated,
            login: str_field("login"),
            auth_type: str_field("authType"),
            status_message: str_field("statusMessage"),
        })
    }
    .await;
    peer.kill();
    res
}

#[cfg(test)]
pub(super) fn attach(
    client: Arc<dyn Handler>,
    connect_copilot: impl FnOnce(Arc<dyn Handler>) -> std::io::Result<Peer>,
) -> std::io::Result<Peer> {
    attach_with_context(client, Vec::new(), None, Arc::default(), connect_copilot)
}

pub(super) fn attach_with_context(
    client: Arc<dyn Handler>,
    args: Vec<String>,
    cache_key: Option<String>,
    catalog_cache: Arc<CatalogCache>,
    connect_copilot: impl FnOnce(Arc<dyn Handler>) -> std::io::Result<Peer>,
) -> std::io::Result<Peer> {
    let runtime = tokio::runtime::Handle::current();
    let shim = Arc::new_cyclic(|me| CopilotShim {
        me: me.clone(),
        runtime,
        args,
        cache_key,
        catalog_cache,
        copilot: OnceLock::new(),
        client: OnceLock::new(),
        state: Mutex::new(State::default()),
        catalog: Mutex::new(None),
        catalog_fetch: tokio::sync::Mutex::new(()),
        utility_model: Mutex::new(UtilityModelState::Unknown),
        utility_model_fetch: tokio::sync::Mutex::new(()),
        config_mu: tokio::sync::Mutex::new(()),
        refresh_queue: Mutex::new(RefreshQueue::default()),
    });
    let copilot = connect_copilot(Arc::new(CopilotEvents(Arc::downgrade(&shim))))?;
    let _ = shim.copilot.set(copilot.clone());
    let pid = Arc::new(AtomicU32::new(copilot.pid().unwrap_or(0)));
    let ours = super::serve_with_pid(shim.clone(), client, pid.clone());
    let to_client = shim.client.get().cloned().expect("serve attaches the client");
    {
        let (shim, copilot, to_client, pid) = (shim.clone(), copilot.clone(), to_client.clone(), pid);
        tokio::spawn(async move {
            copilot.closed().await;
            pid.store(0, Ordering::Release);
            shim.copilot_gone();
            tokio::time::sleep(EXIT_GRACE).await;
            to_client.kill();
        });
    }
    tokio::spawn(async move {
        to_client.closed().await;
        copilot.kill();
    });
    Ok(ours)
}

async fn handshake(peer: &Peer) -> Result<Option<String>, ResponseError> {
    let params = json!({
        "supportedTaskKinds": ["agent", "client", "shell"],
        "clientInfo": {
            "editorName": "OpenIDEA",
            "editorVersion": env!("CARGO_PKG_VERSION"),
        },
    });
    match peer.request::<_, Value>("connect", params, None).await {
        Ok(res) => Ok(res.get("version").and_then(Value::as_str).map(str::to_owned)),
        Err(RpcError::Server { code, .. }) if code == codes::METHOD_NOT_FOUND => {
            let res: Value = peer.request("ping", json!({}), None).await.map_err(from_copilot)?;
            Ok(res.get("version").and_then(Value::as_str).map(str::to_owned))
        }
        Err(e) => Err(from_copilot(e)),
    }
}

async fn fetch_catalog(peer: &Peer) -> Result<Vec<ModelEntry>, ResponseError> {
    let list: Value = peer.request("models.list", json!({}), None).await.map_err(from_copilot)?;
    let units: Option<Value> = peer.request("models.listTokenPriceUnits", json!({}), None).await.ok();
    let entries = models::parse_catalog(&list, units.as_ref());
    if entries.is_empty() {
        // Unauthenticated check via `auth.getStatus` so sign-in prompts trigger cleanly;
        // otherwise treat an empty/unparseable catalog as a protocol mismatch so `--acp`
        // fallback can take over.
        match peer.request::<_, Value>("auth.getStatus", json!({}), None).await {
            Ok(auth) if auth.get("isAuthenticated").and_then(Value::as_bool) == Some(false) => {
                return Err(error(AUTH_REQUIRED, "Authentication required"));
            }
            Err(e) => {
                let err = from_copilot(e);
                if err.code == AUTH_REQUIRED {
                    return Err(err);
                }
            }
            _ => {}
        }
        return Err(error(codes::INTERNAL_ERROR, "Copilot returned an empty model catalog"));
    }
    Ok(entries)
}

async fn fetch_user_defaults(peer: &Peer, args: &[String]) -> UserDefaults {
    let res: Option<Value> = peer.request("user.settings.get", json!({}), None).await.ok();
    UserDefaults::from_rpc_and_args(res.as_ref(), args)
}

fn main_loop_state(event_type: &str) -> Option<&'static str> {
    match event_type {
        "assistant.turn_start" => Some("running"),
        "assistant.idle" | "session.idle" | "session.error" | "session.autopilot_stopped" => Some("idle"),
        _ => None,
    }
}

#[derive(Clone)]
struct CatalogSlot {
    entries: Arc<Vec<ModelEntry>>,
    stale: bool,
}

#[derive(Default)]
struct RefreshQueue {
    active: bool,
    sessions: HashSet<String>,
}

#[derive(Default)]
enum UtilityModelState {
    #[default]
    Unknown,
    Unavailable,
    Model(translate::UtilityModel),
}

struct UtilitySession {
    reply: String,
    streamed: bool,
    done: Option<oneshot::Sender<Option<String>>>,
}

struct CopilotShim {
    me: Weak<CopilotShim>,
    runtime: tokio::runtime::Handle,
    args: Vec<String>,
    cache_key: Option<String>,
    catalog_cache: Arc<CatalogCache>,
    copilot: OnceLock<Peer>,
    client: OnceLock<Peer>,
    state: Mutex<State>,
    catalog: Mutex<Option<CatalogSlot>>,
    catalog_fetch: tokio::sync::Mutex<()>,
    utility_model: Mutex<UtilityModelState>,
    utility_model_fetch: tokio::sync::Mutex<()>,
    config_mu: tokio::sync::Mutex<()>,
    refresh_queue: Mutex<RefreshQueue>,
}

#[derive(Default)]
struct State {
    sessions: HashMap<String, SessionEntry>,
    utility_sessions: HashMap<String, UtilitySession>,
    gone: bool,
}

struct SessionEntry {
    settings: Settings,
    translator: EventTranslator,
    prompt: Option<oneshot::Sender<TurnTerminal>>,
    early_cancel: Option<Instant>,
    temp_files: Vec<PathBuf>,
    /// Copilot's main agent loop is processing. It goes idle (`assistant.idle`) before the
    /// session itself goes idle (`session.idle`) while background shells or agents still run.
    main_busy: bool,
    /// `session.abort` was sent for the current turn, so a subsequent `assistant.idle` without
    /// `aborted: true` still reports `stopReason: "cancelled"`.
    cancel_requested: bool,
    /// `assistant.idle` ended a turn and its `session.idle` is still to come. One that arrives
    /// after the next prompt was sent, but before its loop started, belongs to the old turn.
    session_idle_due: bool,
    /// Counts `session.tasks.list` requests, so only the latest answer is reported.
    tasks_seq: u64,
    /// Counts explicit `session/set_config_option` commits so an async catalog refresh never
    /// overwrites a newer user setting change.
    config_seq: u64,
    /// `_meta.openidea.ephemeral`: short-lived internal sessions skip automatic naming.
    ephemeral: bool,
    /// The session already has a genuine title (generated, renamed, or persisted on disk).
    named: bool,
    /// A background utility-model title generation is currently in flight for this session.
    naming: bool,
    /// Prevents retrying naming twice within the same turn (reset at the start of each turn).
    tried_this_turn: bool,
    /// Whether `workspace.yaml` already answered whether a resumed session had a real name.
    workspace_named_known: bool,
    /// Exact prompt text sent on the first turn, used to detect raw-prompt `session.title_changed` echoes.
    first_sent_prompt: Option<String>,
    /// Exact prompt text sent on the latest turn, so late raw-prompt echoes (e.g. after an image-only turn) are also filtered.
    last_sent_prompt: Option<String>,
    /// Clean user text from the first prompt (without generated image filenames), for title summarization.
    title_prompt: Option<String>,
    /// Attached file names from the first prompt, for title summarization context.
    title_files: Vec<String>,
    /// Most recent title emitted via `session_info_update`, to avoid duplicate notifications.
    last_title: Option<String>,
}

impl SessionEntry {
    fn new(settings: Settings, ephemeral: bool, named: bool, workspace_named_known: bool) -> Self {
        Self {
            settings,
            translator: EventTranslator::default(),
            prompt: None,
            early_cancel: None,
            temp_files: Vec::new(),
            main_busy: false,
            cancel_requested: false,
            session_idle_due: false,
            tasks_seq: 0,
            config_seq: 0,
            ephemeral,
            named,
            naming: false,
            tried_this_turn: false,
            workspace_named_known,
            first_sent_prompt: None,
            last_sent_prompt: None,
            title_prompt: None,
            title_files: Vec::new(),
            last_title: None,
        }
    }
}

struct CopilotEvents(Weak<CopilotShim>);

impl Handler for CopilotEvents {
    fn on_notification(&self, method: &str, params: Value) {
        if let Some(shim) = self.0.upgrade() {
            shim.on_copilot_notification(method, &params);
        }
    }

    fn on_request(&self, method: &str, params: Value) -> Result<Value, (i64, String)> {
        let shim = self.0.upgrade().ok_or((codes::INTERNAL_ERROR, "closed".to_owned()))?;
        shim.on_copilot_request(method, &params)
    }
}

impl Shim for CopilotShim {
    fn attach(&self, client: Peer) {
        let _ = self.client.set(client);
    }
}

impl Handler for CopilotShim {
    fn on_notification(&self, method: &str, params: Value) {
        if method == "session/cancel"
            && let Some(session) = params.get("sessionId").and_then(Value::as_str)
        {
            self.cancel(session);
        }
    }

    fn on_request(&self, method: &str, params: Value) -> Result<Value, (i64, String)> {
        self.on_request_with_data(method, params).map_err(|(code, message, _)| (code, message))
    }

    fn on_request_with_data(&self, method: &str, params: Value) -> Result<Value, (i64, String, Option<Value>)> {
        let Some(me) = self.me.upgrade() else {
            return Err((codes::INTERNAL_ERROR, "closed".to_owned(), None));
        };
        self.runtime.block_on(me.handle(method, params)).map_err(|e| (e.code, e.message, e.data))
    }
}

#[derive(Debug)]
struct ResponseError {
    code: i64,
    message: String,
    data: Option<Value>,
    transient: bool,
}

fn error(code: i64, message: impl Into<String>) -> ResponseError {
    ResponseError { code, message: message.into(), data: None, transient: false }
}

/// Adds the session's staged skills to a `session.create`/`session.resume` request:
/// `skillDirectories` (the farm's `copilot` tree) and `disabledSkills` (the off and
/// slash-only ones; Copilot invokes skills with the model only, so a slash-only skill has
/// no other switch here).
fn apply_skills(params: &Value, req: &mut Value) {
    let skills = params.pointer("/_meta/openidea/skills");
    if let Some(dirs) = skills.and_then(|s| s.get("copilotSkillDirectories")).and_then(Value::as_array)
        && !dirs.is_empty()
    {
        req["skillDirectories"] = json!(dirs.iter().filter_map(Value::as_str).collect::<Vec<_>>());
    }
    if let Some(disabled) = skills.and_then(|s| s.get("copilotDisabledSkills")).and_then(Value::as_array)
        && !disabled.is_empty()
    {
        req["disabledSkills"] = json!(disabled.iter().filter_map(Value::as_str).collect::<Vec<_>>());
    }
}

fn invalid(message: impl Into<String>) -> ResponseError {
    error(codes::INVALID_PARAMS, message)
}

fn from_copilot(e: RpcError) -> ResponseError {
    let transient_net = crate::is_transient_network_error(&e) || crate::usage_limit(&e).is_some();
    match e {
        RpcError::Server { code, message, data } => {
            let protocol = matches!(
                code,
                codes::PARSE_ERROR | codes::INVALID_REQUEST | codes::METHOD_NOT_FOUND | codes::INVALID_PARAMS
            );
            let is_auth = !protocol && crate::acp::auth_required(code, &message);
            let code = if is_auth { AUTH_REQUIRED } else { code };
            let details = crate::with_details(message.clone(), data.as_ref());
            let transient = !protocol
                && !is_auth
                && (transient_net
                    || is_transient_timeout_or_network_text(&details)
                    || crate::is_usage_limit_text(&details));
            ResponseError { code, message, data, transient }
        }
        RpcError::Timeout => ResponseError {
            code: codes::INTERNAL_ERROR,
            message: RpcError::Timeout.to_string(),
            data: None,
            transient: true,
        },
        RpcError::Closed => error(codes::INTERNAL_ERROR, "GitHub Copilot exited"),
        e => {
            let message = e.to_string();
            let transient = is_transient_timeout_or_network_text(&message);
            ResponseError { code: codes::INTERNAL_ERROR, message, data: None, transient }
        }
    }
}

fn str_param<'a>(params: &'a Value, key: &str) -> Result<&'a str, ResponseError> {
    params.get(key).and_then(Value::as_str).ok_or_else(|| invalid(format!("missing {key}")))
}

impl CopilotShim {
    fn copilot(&self) -> &Peer {
        self.copilot.get().expect("attached before any message")
    }

    fn to_client(&self) -> &Peer {
        self.client.get().expect("attached before any message")
    }

    fn send_update(&self, session_id: &str, update: Value) {
        let _ = self.to_client().notify("session/update", json!({ "sessionId": session_id, "update": update }));
    }

    async fn call(&self, method: &str, params: Value) -> Result<Value, ResponseError> {
        self.copilot().request(method, params, None).await.map_err(from_copilot)
    }

    fn cached_catalog(&self) -> Option<Arc<Vec<ModelEntry>>> {
        self.catalog.lock().as_ref().map(|slot| slot.entries.clone())
    }

    fn catalog_is_stale(&self) -> bool {
        self.catalog.lock().as_ref().is_some_and(|slot| slot.stale)
    }

    fn set_local_catalog(&self, entries: Arc<Vec<ModelEntry>>, stale: bool) {
        if entries.is_empty() {
            return;
        }
        *self.catalog.lock() = Some(CatalogSlot { entries, stale });
    }

    fn store_catalog(&self, entries: Arc<Vec<ModelEntry>>, stale: bool) {
        if entries.is_empty() {
            return;
        }
        self.set_local_catalog(entries.clone(), stale);
        if !stale && let Some(key) = self.cache_key.as_deref() {
            self.catalog_cache.store(key, entries);
        }
    }

    async fn refresh_catalog(&self) -> Result<Arc<Vec<ModelEntry>>, ResponseError> {
        match fetch_catalog(self.copilot()).await {
            Ok(fetched) => {
                let entries = Arc::new(fetched);
                self.store_catalog(entries.clone(), false);
                Ok(entries)
            }
            Err(err) => {
                if err.code == AUTH_REQUIRED
                    && let Some(key) = self.cache_key.as_deref()
                {
                    self.catalog_cache.evict(key);
                }
                Err(err)
            }
        }
    }

    /// Returns a cached catalog immediately for `session/load` / `session/fork` so resuming an
    /// existing local Copilot session does not block on a remote `models.list` RPC.
    /// The returned boolean is `true` when the cached catalog is stale and should be refreshed
    /// asynchronously in the background.
    async fn models_for_resume(&self) -> Result<(Arc<Vec<ModelEntry>>, bool), ResponseError> {
        if let Some(slot) = self.catalog.lock().clone() {
            return Ok((slot.entries, slot.stale));
        }
        if let Some(key) = self.cache_key.as_deref()
            && let Some(cached) = self.catalog_cache.get(key)
        {
            let stale = !cached.is_fresh();
            self.set_local_catalog(cached.entries.clone(), stale);
            return Ok((cached.entries, stale));
        }
        let _fetch = self.catalog_fetch.lock().await;
        if let Some(slot) = self.catalog.lock().clone() {
            return Ok((slot.entries, slot.stale));
        }
        let entries = self.refresh_catalog().await?;
        Ok((entries, false))
    }

    async fn models(&self) -> Result<Arc<Vec<ModelEntry>>, ResponseError> {
        if let Some(slot) = self.catalog.lock().clone() {
            return Ok(slot.entries);
        }
        let stale_fallback = if let Some(key) = self.cache_key.as_deref() {
            match self.catalog_cache.get(key) {
                Some(cached) if cached.is_fresh() => {
                    self.set_local_catalog(cached.entries.clone(), false);
                    return Ok(cached.entries);
                }
                Some(cached) => Some(cached.entries),
                None => None,
            }
        } else {
            None
        };
        let _fetch = self.catalog_fetch.lock().await;
        if let Some(slot) = self.catalog.lock().clone() {
            return Ok(slot.entries);
        }
        match self.refresh_catalog().await {
            Ok(entries) => Ok(entries),
            Err(err) if err.transient => {
                if let Some(entries) = stale_fallback {
                    self.set_local_catalog(entries.clone(), true);
                    Ok(entries)
                } else {
                    Err(err)
                }
            }
            Err(err) => Err(err),
        }
    }

    async fn handle(self: &Arc<Self>, method: &str, params: Value) -> Result<Value, ResponseError> {
        match method {
            "initialize" => self.initialize().await,
            "session/new" => self.new_session(&params).await,
            "session/load" => self.load_session(&params).await,
            "session/fork" => self.fork_session(&params).await,
            "session/set_config_option" => self.set_config(&params).await,
            "session/prompt" => self.prompt(&params, false).await,
            "_openidea/steer" => self.prompt(&params, true).await,
            "_openidea/usage_limits" => {
                let result = self.call("account.getQuota", json!({})).await?;
                Ok(translate::quota_limits(result.get("quotaSnapshots")).unwrap_or_default())
            }
            "_openidea/account" => Ok(self.call("auth.getStatus", json!({})).await?["login"].clone()),
            "_openidea/context_usage" => self.context_usage(&params).await,
            "_openidea/stop_task" => self.stop_task(&params).await,
            "session/close" => self.close_session(&params).await,
            _ => Err(error(codes::METHOD_NOT_FOUND, format!("unsupported method {method}"))),
        }
    }

    async fn initialize(&self) -> Result<Value, ResponseError> {
        let version = handshake(self.copilot()).await?;
        Ok(json!({
            "protocolVersion": 1,
            "agentCapabilities": {
                "loadSession": true,
                "promptCapabilities": { "image": true, "audio": false, "embeddedContext": true },
                "mcpCapabilities": { "http": true, "sse": true, "stdio": true },
                "sessionCapabilities": { "fork": {}, "close": {}, "list": {} },
                "_meta": { "openidea": { "steer": true, "backgroundTasks": true, "contextUsage": true, "documents": true } },
            },
            "agentInfo": {
                "name": "copilot",
                "title": "GitHub Copilot",
                "version": version,
            },
            "authMethods": [{
                "id": "copilot-login",
                "name": "Log in with Copilot CLI",
                "description": "Run `copilot login` in the terminal",
                "type": "terminal",
                "args": ["login"],
            }],
        }))
    }

    async fn new_session(self: &Arc<Self>, params: &Value) -> Result<Value, ResponseError> {
        let cwd = str_param(params, "cwd")?;
        let catalog = self.models().await?;
        let defaults = fetch_user_defaults(self.copilot(), &self.args).await;
        let settings = Settings::new(&catalog, &defaults);

        let mut req = json!({
            "workingDirectory": cwd,
            "trustWorkingDirectory": "session",
            "clientName": "openidea",
            "streaming": true,
            "includeSubAgentStreamingEvents": true,
            "requestPermission": true,
            "requestUserInput": true,
            "requestExitPlanMode": true,
            "envValueMode": "direct",
        });
        if !settings.model.is_empty() {
            req["model"] = json!(settings.model);
        }
        if let Some(effort) = &settings.effort {
            req["reasoningEffort"] = json!(effort);
        }
        if let Some(tier) = &settings.context_tier {
            req["contextTier"] = json!(tier);
        }
        if let Some(mcp) = translate::wire_mcp_servers(params.get("mcpServers")) {
            req["mcpServers"] = mcp;
        }
        if let Some(disabled) = translate::wire_disabled_mcp_servers(params) {
            req["disabledMcpServers"] = disabled;
        }
        apply_skills(params, &mut req);

        let created = self.call("session.create", req).await?;
        let session_id = created
            .get("sessionId")
            .and_then(Value::as_str)
            .ok_or_else(|| error(codes::INTERNAL_ERROR, "Copilot returned no sessionId"))?
            .to_owned();
        if settings.mode != Mode::Agent {
            let _ =
                self.call("session.mode.set", json!({ "sessionId": session_id, "mode": settings.mode.wire() })).await;
        }
        if settings.allow_all {
            let _ = self
                .call("session.permissions.setApproveAll", json!({ "sessionId": session_id, "enabled": true }))
                .await;
        }

        let ephemeral = params.pointer("/_meta/openidea/ephemeral").and_then(Value::as_bool).unwrap_or(false);
        let options = models::config_options(&catalog, &settings);
        self.state.lock().sessions.insert(session_id.clone(), SessionEntry::new(settings, ephemeral, false, false));
        self.publish_commands(&session_id, cwd);
        Ok(json!({
            "sessionId": session_id,
            "configOptions": options,
        }))
    }

    async fn load_session(self: &Arc<Self>, params: &Value) -> Result<Value, ResponseError> {
        let session_id = str_param(params, "sessionId")?.to_owned();
        let loaded = self.resume_session(params, &session_id).await?;
        let actual_id = loaded.get("sessionId").and_then(Value::as_str).unwrap_or(&session_id).to_owned();
        self.replay_history(&actual_id).await;
        Ok(loaded)
    }

    async fn fork_session(self: &Arc<Self>, params: &Value) -> Result<Value, ResponseError> {
        let source = str_param(params, "sessionId")?;
        let forked = self.call("sessions.fork", json!({ "sessionId": source })).await?;
        let target = forked
            .get("sessionId")
            .and_then(Value::as_str)
            .filter(|id| !id.is_empty())
            .ok_or_else(|| error(codes::INTERNAL_ERROR, "Copilot fork returned no sessionId"))?
            .to_owned();
        self.resume_session(params, &target).await
    }

    async fn resume_session(self: &Arc<Self>, params: &Value, session_id: &str) -> Result<Value, ResponseError> {
        let cwd = str_param(params, "cwd")?;
        let (catalog, mut needs_refresh) = self.models_for_resume().await?;
        // Local stdio read of `~/.copilot/config.json` (no network call); falls back to CLI flags/defaults.
        let defaults = fetch_user_defaults(self.copilot(), &self.args).await;
        let mut settings = Settings::new(&catalog, &defaults);

        let mut req = json!({
            "sessionId": session_id,
            "workingDirectory": cwd,
            "clientName": "openidea",
            "streaming": true,
            "includeSubAgentStreamingEvents": true,
            "requestPermission": true,
            "requestUserInput": true,
            "requestExitPlanMode": true,
            "envValueMode": "direct",
        });
        if let Some(mcp) = translate::wire_mcp_servers(params.get("mcpServers")) {
            req["mcpServers"] = mcp;
        }
        if let Some(disabled) = translate::wire_disabled_mcp_servers(params) {
            req["disabledMcpServers"] = disabled;
        }
        apply_skills(params, &mut req);

        let resumed = self.call("session.resume", req).await?;
        let actual_id = resumed.get("sessionId").and_then(Value::as_str).unwrap_or(session_id).to_owned();
        if let Ok(current) = self.call("session.model.getCurrent", json!({ "sessionId": actual_id })).await {
            let model_id = current.get("modelId").or_else(|| current.get("model")).and_then(Value::as_str);
            let effort = current.get("reasoningEffort").and_then(Value::as_str);
            let tier = current.get("contextTier").and_then(Value::as_str);
            if settings.adopt_resumed(&catalog, model_id, effort, tier) {
                needs_refresh = true;
            }
        }
        let already_named = workspace_already_named(&resumed).await;
        let options = models::config_options(&catalog, &settings);
        self.state.lock().sessions.insert(
            actual_id.clone(),
            SessionEntry::new(settings, false, already_named.unwrap_or(false), already_named.is_some()),
        );
        self.publish_commands(&actual_id, cwd);
        self.sync_usage_metrics(&actual_id);
        if needs_refresh {
            self.refresh_catalog_in_background(&actual_id);
        }
        Ok(json!({
            "sessionId": actual_id,
            "configOptions": options,
        }))
    }

    fn refresh_catalog_in_background(self: &Arc<Self>, session_id: &str) {
        {
            let mut q = self.refresh_queue.lock();
            q.sessions.insert(session_id.to_owned());
            if q.active {
                return;
            }
            q.active = true;
        }
        let shim = self.clone();
        self.runtime.spawn(async move {
            struct ClearRefreshActive<'a> {
                shim: &'a CopilotShim,
                disarmed: bool,
            }
            impl Drop for ClearRefreshActive<'_> {
                fn drop(&mut self) {
                    if !self.disarmed {
                        // Keep live queued sessions so the next refresh attempt still updates them,
                        // while pruning any sessions that have since closed.
                        let live: HashSet<String> = self.shim.state.lock().sessions.keys().cloned().collect();
                        let mut q = self.shim.refresh_queue.lock();
                        q.active = false;
                        q.sessions.retain(|sid| live.contains(sid));
                    }
                }
            }
            let mut guard = ClearRefreshActive { shim: &shim, disarmed: false };
            let Ok(fresh) = shim.refresh_catalog().await else {
                return;
            };
            loop {
                let pending: Vec<String> = {
                    let mut q = shim.refresh_queue.lock();
                    if q.sessions.is_empty() {
                        q.active = false;
                        guard.disarmed = true;
                        return;
                    }
                    q.sessions.drain().collect()
                };
                for sid in pending {
                    let unedited = {
                        let st = shim.state.lock();
                        match st.sessions.get(&sid) {
                            Some(entry) => entry.config_seq == 0,
                            None => continue,
                        }
                    };
                    // Run `session.model.getCurrent` outside `config_mu` so user config edits
                    // never block on this peer RPC; re-check `config_seq == 0` under `config_mu`
                    // before committing and notifying.
                    let current = if unedited {
                        shim.call("session.model.getCurrent", json!({ "sessionId": sid })).await.ok()
                    } else {
                        None
                    };
                    let _cfg = shim.config_mu.lock().await;
                    let update = {
                        let mut st = shim.state.lock();
                        st.sessions.get_mut(&sid).map(|entry| {
                            if entry.config_seq == 0
                                && let Some(current) = current.as_ref()
                            {
                                let model_id =
                                    current.get("modelId").or_else(|| current.get("model")).and_then(Value::as_str);
                                let effort = current.get("reasoningEffort").and_then(Value::as_str);
                                let tier = current.get("contextTier").and_then(Value::as_str);
                                let _ = entry.settings.adopt_resumed(&fresh, model_id, effort, tier);
                            } else {
                                entry.settings.fit_to_model(&fresh);
                            }
                            models::config_options(&fresh, &entry.settings)
                        })
                    };
                    if let Some(options) = update {
                        shim.send_update(
                            &sid,
                            json!({ "sessionUpdate": "config_option_update", "configOptions": options }),
                        );
                    }
                }
            }
        });
    }

    async fn replay_history(&self, session_id: &str) {
        let history = match self.call("session.getMessages", json!({ "sessionId": session_id })).await {
            Ok(history) => history,
            Err(error) => {
                tracing::warn!("copilot session {session_id}: could not load history: {}", error.message);
                return;
            }
        };
        let events = history.get("events").and_then(Value::as_array).map(Vec::as_slice).unwrap_or_default();
        let updates = {
            let mut state = self.state.lock();
            let Some(entry) = state.sessions.get_mut(session_id) else { return };
            for event in events {
                if event.get("type").and_then(Value::as_str) == Some("user.message")
                    && event.get("agentId").and_then(Value::as_str).is_none_or(str::is_empty)
                    && let Some(text) = event.pointer("/data/content").and_then(Value::as_str).map(str::trim)
                    && !text.is_empty()
                {
                    entry.first_sent_prompt.get_or_insert_with(|| text.to_owned());
                    entry.title_prompt.get_or_insert_with(|| text.to_owned());
                    if !entry.workspace_named_known {
                        entry.named = true;
                    }
                    break;
                }
            }
            events
                .iter()
                .flat_map(|event| entry.translator.translate_history(session_id, event, None).updates)
                .collect::<Vec<_>>()
        };
        for (target_session, update) in updates {
            self.send_update(&target_session, update);
        }
    }

    fn sync_usage_metrics(self: &Arc<Self>, session_id: &str) {
        let shim = self.clone();
        let sid = session_id.to_owned();
        self.runtime.spawn(async move {
            let Ok(metrics) = shim.call("session.usage.getMetrics", json!({ "sessionId": sid })).await else {
                return;
            };
            let Some(nano_aiu) = metrics.get("totalNanoAiu").and_then(Value::as_f64) else {
                return;
            };
            let catalog = shim.cached_catalog();
            let update = {
                let mut st = shim.state.lock();
                st.sessions.get_mut(&sid).and_then(|entry| {
                    entry.translator.set_total_nano_aiu(nano_aiu);
                    let used = entry.translator.last_used_tokens?;
                    let size = entry
                        .translator
                        .last_usage_snapshot
                        .as_ref()
                        .map(|s| s.token_limit)
                        .filter(|&s| s > 0)
                        .or_else(|| {
                            catalog.as_deref().and_then(|m| entry.settings.active_context_tokens(m)).filter(|&s| s > 0)
                        })?;
                    Some(entry.translator.usage_update(used, size))
                })
            };
            if let Some(update) = update {
                shim.send_update(&sid, update);
            }
        });
    }

    fn publish_commands(self: &Arc<Self>, session_id: &str, cwd: &str) {
        let shim = self.clone();
        let sid = session_id.to_owned();
        let cwd = cwd.to_owned();
        self.runtime.spawn(async move {
            let cmds: Option<Value> = shim.copilot().request("commands.list", json!({}), None).await.ok();
            let skills: Option<Value> =
                shim.copilot().request("skills.discover", json!({ "projectPaths": [cwd] }), None).await.ok();
            let list = translate::available_commands(cmds.as_ref(), skills.as_ref());
            if !list.is_empty() {
                shim.send_update(
                    &sid,
                    json!({ "sessionUpdate": "available_commands_update", "availableCommands": list }),
                );
            }
        });
    }

    async fn set_config(&self, params: &Value) -> Result<Value, ResponseError> {
        let session_id = str_param(params, "sessionId")?;
        let option = params
            .get("configId")
            .or_else(|| params.get("id"))
            .and_then(Value::as_str)
            .ok_or_else(|| invalid("missing configId"))?;
        let value = str_param(params, "value")?;
        let _cfg = self.config_mu.lock().await;
        let mut catalog = self.models().await?;

        let attempt = |cat: &[ModelEntry]| {
            let st = self.state.lock();
            let entry = st.sessions.get(session_id).ok_or_else(|| invalid(format!("unknown session {session_id}")))?;
            let mut next = entry.settings.clone();
            next.set(cat, option, value).map_err(invalid)?;
            Ok::<_, ResponseError>((next, entry.translator.last_used_tokens))
        };
        let (next_settings, last_used) = match attempt(&catalog) {
            Ok(v) => v,
            Err(err) => {
                // Background refresh may have installed a fresh catalog right before `attempt`.
                if let Some(latest) = self.cached_catalog()
                    && !Arc::ptr_eq(&latest, &catalog)
                {
                    catalog = latest;
                    attempt(&catalog)?
                } else if self.catalog_is_stale() {
                    if let Ok(fresh) = self.refresh_catalog().await {
                        catalog = fresh;
                        attempt(&catalog)?
                    } else {
                        return Err(err);
                    }
                } else {
                    return Err(err);
                }
            }
        };

        match option {
            MODEL | EFFORT | CONTEXT_TIER => {
                let mut switch = json!({
                    "sessionId": session_id,
                    "modelId": next_settings.model,
                });
                if let Some(effort) = &next_settings.effort {
                    switch["reasoningEffort"] = json!(effort);
                }
                if let Some(tier) = &next_settings.context_tier {
                    switch["contextTier"] = json!(tier);
                }
                self.call("session.model.switchTo", switch).await?;
            }
            MODE => {
                let _ = self
                    .call("session.mode.set", json!({ "sessionId": session_id, "mode": next_settings.mode.wire() }))
                    .await;
                if next_settings.mode == Mode::Autopilot {
                    let _ = self
                        .call("session.permissions.setApproveAll", json!({ "sessionId": session_id, "enabled": true }))
                        .await;
                }
            }
            ALLOW_ALL => {
                let _ = self
                    .call(
                        "session.permissions.setApproveAll",
                        json!({ "sessionId": session_id, "enabled": next_settings.allow_all }),
                    )
                    .await;
            }
            _ => {}
        }

        let latest = self.cached_catalog().unwrap_or(catalog);
        let new_limit = next_settings.active_context_tokens(&latest);
        let options = models::config_options(&latest, &next_settings);
        let usage_update = {
            let mut st = self.state.lock();
            if let Some(entry) = st.sessions.get_mut(session_id) {
                entry.settings = next_settings;
                entry.config_seq = entry.config_seq.saturating_add(1);
                if matches!(option, MODEL | CONTEXT_TIER)
                    && let (Some(used), Some(size)) = (last_used, new_limit.filter(|&s| s > 0))
                {
                    Some(entry.translator.usage_update(used, size))
                } else {
                    None
                }
            } else {
                None
            }
        };
        if let Some(update) = usage_update {
            self.send_update(session_id, update);
        }
        Ok(json!({ "configOptions": options }))
    }

    async fn context_usage(&self, params: &Value) -> Result<Value, ResponseError> {
        let session_id = str_param(params, "sessionId")?;
        let catalog = self.models().await.ok();
        let (model_id, fallback_limit, snapshot) = {
            let st = self.state.lock();
            let entry = st.sessions.get(session_id).ok_or_else(|| invalid(format!("unknown session {session_id}")))?;
            let limit = catalog.as_deref().and_then(|models| entry.settings.active_context_tokens(models));
            (entry.settings.model.clone(), limit, entry.translator.last_usage_snapshot.clone())
        };

        let (attr_res, metrics_res) = tokio::join!(
            self.call("session.metadata.getContextAttribution", json!({ "sessionId": session_id })),
            self.call("session.usage.getMetrics", json!({ "sessionId": session_id })),
        );

        if let Ok(metrics) = metrics_res
            && let Some(nano_aiu) = metrics.get("totalNanoAiu").and_then(Value::as_f64)
            && let Some(entry) = self.state.lock().sessions.get_mut(session_id)
        {
            entry.translator.set_total_nano_aiu(nano_aiu);
        }

        let mut usage =
            attr_res.ok().and_then(|v| translate::context_usage_from_attribution(&v, &model_id, fallback_limit));

        if usage.is_none()
            && !model_id.is_empty()
            && let Ok(info) = self
                .call("session.metadata.contextInfo", json!({ "sessionId": session_id, "modelName": model_id }))
                .await
        {
            usage = translate::context_usage_from_context_info(&info, &model_id, fallback_limit);
        }

        let usage = usage
            .or_else(|| snapshot.as_ref().map(|snap| translate::context_usage_from_snapshot(snap, &model_id)))
            .ok_or_else(|| error(codes::INTERNAL_ERROR, "Context details are not available yet"))?;

        let meter_update = {
            let mut st = self.state.lock();
            st.sessions.get_mut(session_id).map(|entry| {
                entry.translator.last_used_tokens = Some(usage.total_tokens);
                entry.translator.usage_update(usage.total_tokens, usage.max_tokens)
            })
        };
        if let Some(update) = meter_update {
            self.send_update(session_id, update);
        }

        serde_json::to_value(usage).map_err(|e| error(codes::INTERNAL_ERROR, e.to_string()))
    }

    async fn compact_session(&self, session_id: &str, instructions: Option<&str>) -> Result<Value, ResponseError> {
        let mut req = json!({
            "sessionId": session_id,
            "trigger": "manual",
        });
        if let Some(text) = instructions.map(str::trim).filter(|s| !s.is_empty()) {
            req["customInstructions"] = json!(text);
        }
        let res = self.call("session.history.compact", req).await?;
        let success = res.get("success").and_then(Value::as_bool).unwrap_or(true);
        if !success {
            let msg = res.get("error").and_then(Value::as_str).unwrap_or("Conversation compaction failed");
            return Err(error(codes::INTERNAL_ERROR, msg));
        }

        let catalog = self.models().await.ok();
        let meter_update = {
            let mut st = self.state.lock();
            st.sessions.get_mut(session_id).and_then(|entry| {
                let cw = res.get("contextWindow")?;
                let used = cw.get("currentTokens").and_then(Value::as_u64).and_then(|n| u32::try_from(n).ok())?;
                let fallback_limit = catalog.as_deref().and_then(|models| entry.settings.active_context_tokens(models));
                let size = cw
                    .get("tokenLimit")
                    .and_then(Value::as_u64)
                    .and_then(|n| u32::try_from(n).ok())
                    .filter(|&n| n > 0)
                    .or(fallback_limit.filter(|&n| n > 0))?;
                let u32_field = |k: &str| cw.get(k).and_then(Value::as_u64).and_then(|n| u32::try_from(n).ok());
                entry.translator.record_snapshot(translate::UsageSnapshot {
                    current_tokens: used,
                    token_limit: size,
                    system_tokens: u32_field("systemTokens"),
                    tool_definitions_tokens: u32_field("toolDefinitionsTokens"),
                    conversation_tokens: u32_field("conversationTokens"),
                });
                Some(entry.translator.usage_update(used, size))
            })
        };
        if let Some(update) = meter_update {
            self.send_update(session_id, update);
        }

        let tokens_removed = res.get("tokensRemoved").and_then(Value::as_u64).unwrap_or(0);
        let messages_removed = res.get("messagesRemoved").and_then(Value::as_u64).unwrap_or(0);
        let summary = if tokens_removed > 0 || messages_removed > 0 {
            format!("Compacted conversation ({tokens_removed} tokens, {messages_removed} messages removed).")
        } else {
            "Conversation compacted.".to_owned()
        };
        self.send_update(
            session_id,
            json!({ "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": summary } }),
        );
        if let Some(entry) = self.state.lock().sessions.get_mut(session_id) {
            entry.early_cancel = None;
        }
        Ok(json!({ "stopReason": "end_turn" }))
    }

    async fn prompt(&self, params: &Value, steer: bool) -> Result<Value, ResponseError> {
        let session_id = str_param(params, "sessionId")?.to_owned();
        let blocks = params.get("prompt").and_then(Value::as_array).ok_or_else(|| invalid("missing prompt"))?;
        let (text, attachments, temp_files) = build_prompt_payload(&session_id, blocks);

        if !steer
            && attachments.is_empty()
            && let Some(instructions) = parse_compact_command(&text)
        {
            cleanup_files(&temp_files);
            return self.compact_session(&session_id, instructions).await;
        }

        if steer {
            let (is_running, main_busy) = {
                let st = self.state.lock();
                let entry = st.sessions.get(&session_id);
                (entry.is_some_and(|e| e.prompt.is_some() || e.main_busy), entry.is_some_and(|e| e.main_busy))
            };
            if !is_running {
                cleanup_files(&temp_files);
                return Err(error(codes::INVALID_PARAMS, "no turn running to steer"));
            }
            let mut send_req = json!({
                "sessionId": session_id,
                "prompt": text,
            });
            // Joins the running loop; once it went idle (only background work is left), a plain
            // send starts the loop again with this message.
            if main_busy {
                send_req["mode"] = json!("immediate");
            }
            if !attachments.is_empty() {
                send_req["attachments"] = Value::Array(attachments);
            }
            if !main_busy && let Some(entry) = self.state.lock().sessions.get_mut(&session_id) {
                // Stop must abort the run this send starts, even before `assistant.turn_start`.
                entry.main_busy = true;
            }
            let res = self.call("session.send", send_req).await;
            if let Some(entry) = self.state.lock().sessions.get_mut(&session_id) {
                entry.temp_files.extend(temp_files);
                if res.is_err() && !main_busy {
                    entry.main_busy = false;
                }
            }
            res?;
            return Ok(json!({}));
        }

        let (user_text, attached_files) = prompt_title_inputs(blocks);
        let (done_tx, done_rx) = oneshot::channel();
        let (agent_mode, cancelled_early, set_first_sent, prev_last_sent, set_title_prompt, set_title_files) = {
            let mut st = self.state.lock();
            let entry =
                st.sessions.get_mut(&session_id).ok_or_else(|| invalid(format!("unknown session {session_id}")))?;
            let early = entry.early_cancel.take().is_some_and(|t| t.elapsed() < EARLY_CANCEL);
            entry.translator.reset_turn();
            entry.temp_files.extend(temp_files);
            let mode = entry.settings.mode.wire();
            let mut set_first_sent = false;
            let mut prev_last_sent = None;
            let mut set_title_prompt = false;
            let mut set_title_files = false;
            if !early {
                entry.prompt = Some(done_tx);
                entry.main_busy = true;
                entry.cancel_requested = false;
                entry.tried_this_turn = false;
                if !text.trim().is_empty() {
                    if entry.first_sent_prompt.is_none() {
                        entry.first_sent_prompt = Some(text.clone());
                        set_first_sent = true;
                    }
                    prev_last_sent = Some(entry.last_sent_prompt.replace(text.clone()));
                }
                if entry.title_prompt.is_none() && !user_text.is_empty() {
                    entry.title_prompt = Some(user_text);
                    set_title_prompt = true;
                }
                if entry.title_files.is_empty() && !attached_files.is_empty() {
                    entry.title_files = attached_files;
                    set_title_files = true;
                }
            }
            (mode, early, set_first_sent, prev_last_sent, set_title_prompt, set_title_files)
        };
        if cancelled_early {
            return Ok(json!({ "stopReason": "cancelled" }));
        }

        let mut send_req = json!({
            "sessionId": session_id,
            "prompt": text,
            "agentMode": agent_mode,
        });
        if !attachments.is_empty() {
            send_req["attachments"] = Value::Array(attachments);
        }

        if let Err(e) = self.call("session.send", send_req).await {
            self.finish_turn_files(&session_id);
            if let Some(entry) = self.state.lock().sessions.get_mut(&session_id) {
                entry.prompt = None;
                entry.main_busy = false;
                entry.cancel_requested = false;
                if set_first_sent {
                    entry.first_sent_prompt = None;
                }
                if let Some(prev) = prev_last_sent {
                    entry.last_sent_prompt = prev;
                }
                if set_title_prompt {
                    entry.title_prompt = None;
                }
                if set_title_files {
                    entry.title_files.clear();
                }
            }
            return Err(e);
        }

        let outcome = done_rx
            .await
            .unwrap_or_else(|_| TurnTerminal::Error { message: "GitHub Copilot exited".into(), data: None });
        self.finish_turn_files(&session_id);
        match outcome {
            TurnTerminal::Idle { aborted: true } => Ok(json!({ "stopReason": "cancelled" })),
            TurnTerminal::Idle { aborted: false } => Ok(json!({ "stopReason": "end_turn" })),
            TurnTerminal::Error { message, data } => {
                let code = if crate::acp::auth_required(codes::INTERNAL_ERROR, &message) {
                    AUTH_REQUIRED
                } else {
                    codes::INTERNAL_ERROR
                };
                let transient = code != AUTH_REQUIRED && is_transient_timeout_or_network_text(&message);
                Err(ResponseError { code, message, data, transient })
            }
        }
    }

    async fn close_session(&self, params: &Value) -> Result<Value, ResponseError> {
        let session_id = str_param(params, "sessionId")?;
        self.finish_turn_files(session_id);
        self.state.lock().sessions.remove(session_id);
        let _ = self.call("session.detach", json!({ "sessionId": session_id })).await;
        Ok(json!({}))
    }

    fn cancel(&self, session_id: &str) {
        let (has_turn, ended) = {
            let mut st = self.state.lock();
            match st.sessions.get_mut(session_id) {
                // A background task can wake the main loop without a client prompt.
                Some(entry) if entry.main_busy => {
                    entry.cancel_requested = true;
                    (true, None)
                }
                Some(entry) if entry.prompt.is_none() => {
                    entry.early_cancel = Some(Instant::now());
                    (false, None)
                }
                // The agent is done with the turn and only its background work runs, which
                // `session.idle` waits for: the turn ends now and that work keeps running
                // (it shows as background tasks, stoppable one by one).
                Some(entry) => {
                    entry.cancel_requested = false;
                    (false, entry.prompt.take())
                }
                None => (false, None),
            }
        };
        if let Some(tx) = ended {
            let _ = tx.send(TurnTerminal::Idle { aborted: true });
        }
        if has_turn {
            let peer = self.copilot().clone();
            let sid = session_id.to_owned();
            self.runtime.spawn(async move {
                let _ = peer.request::<_, Value>("session.abort", json!({ "sessionId": sid }), None).await;
            });
        }
    }

    fn finish_turn_files(&self, session_id: &str) {
        let files = self
            .state
            .lock()
            .sessions
            .get_mut(session_id)
            .map(|e| std::mem::take(&mut e.temp_files))
            .unwrap_or_default();
        cleanup_files(&files);
    }

    fn copilot_gone(&self) {
        let mut st = self.state.lock();
        st.gone = true;
        for (_, mut entry) in st.sessions.drain() {
            cleanup_files(&entry.temp_files);
            if let Some(tx) = entry.prompt.take() {
                let _ = tx.send(TurnTerminal::Error { message: "GitHub Copilot exited".into(), data: None });
            }
        }
        for (_, mut util) in st.utility_sessions.drain() {
            if let Some(tx) = util.done.take() {
                let _ = tx.send(None);
            }
        }
    }

    fn handle_utility_event(self: &Arc<Self>, session_id: &str, event: &Value) -> bool {
        let event_type = event.get("type").and_then(Value::as_str).unwrap_or_default();
        let data = event.get("data").unwrap_or(&Value::Null);
        let (matched, finished) = {
            let mut st = self.state.lock();
            let Some(util) = st.utility_sessions.get_mut(session_id) else {
                return false;
            };
            let finished = match event_type {
                "assistant.message_delta" => {
                    if let Some(delta) = data.get("deltaContent").and_then(Value::as_str)
                        && !delta.is_empty()
                    {
                        util.reply.push_str(delta);
                        util.streamed = true;
                    }
                    None
                }
                "assistant.message" => {
                    if (!util.streamed || util.reply.is_empty())
                        && let Some(content) = data.get("content").and_then(Value::as_str)
                        && !content.is_empty()
                    {
                        util.reply = content.to_owned();
                    }
                    None
                }
                "session.idle" => util.done.take().map(|tx| (tx, Some(std::mem::take(&mut util.reply)))),
                "session.error" => util.done.take().map(|tx| (tx, None)),
                _ => None,
            };
            (true, finished)
        };
        if !matched {
            return false;
        }
        if event_type == "permission.requested"
            && data.get("resolvedByHook").and_then(Value::as_bool) != Some(true)
            && let Some(request_id) = data.get("requestId").and_then(Value::as_str).map(str::to_owned)
        {
            let shim = self.clone();
            let sid = session_id.to_owned();
            self.runtime.spawn(async move {
                let _ = shim
                    .copilot()
                    .request::<_, Value>(
                        "session.permissions.handlePendingPermissionRequest",
                        json!({
                            "sessionId": sid,
                            "requestId": request_id,
                            "result": { "kind": "denied-interactively-by-user" },
                        }),
                        None,
                    )
                    .await;
            });
        }
        if let Some((tx, reply)) = finished {
            let _ = tx.send(reply);
        }
        true
    }

    fn on_copilot_notification(self: &Arc<Self>, method: &str, params: &Value) {
        if method != "session.event" {
            return;
        }
        let Some(session_id) = params.get("sessionId").and_then(Value::as_str) else { return };
        let Some(event) = params.get("event") else { return };

        if self.handle_utility_event(session_id, event) {
            return;
        }

        if event.get("type").and_then(Value::as_str) == Some("permission.requested") {
            self.handle_permission_event(session_id, event);
            return;
        }

        let main_agent = event.get("agentId").and_then(Value::as_str).is_none_or(str::is_empty);
        let event_type = event.get("type").and_then(Value::as_str).unwrap_or_default();
        if main_agent && event_type == "session.background_tasks_changed" {
            self.refresh_background_tasks(session_id);
        }

        let catalog_snapshot = self.cached_catalog();
        let utility_unavailable = matches!(*self.utility_model.lock(), UtilityModelState::Unavailable);
        let (updates, done, title_source) = {
            let mut st = self.state.lock();
            let Some(entry) = st.sessions.get_mut(session_id) else { return };
            // Autopilot turns end on `session.autopilot_stopped` (or `session.error`), not on
            // intermediate `assistant.idle` checkpoints between autonomous steps.
            let autopilot_assistant_idle =
                main_agent && event_type == "assistant.idle" && entry.settings.mode == Mode::Autopilot;
            let late_session_idle = main_agent
                && event_type == "session.idle"
                && entry.session_idle_due
                && entry.prompt.is_some()
                && !entry.cancel_requested;
            let skip_idle = autopilot_assistant_idle || late_session_idle;
            let state = (main_agent && !skip_idle).then(|| main_loop_state(event_type)).flatten();
            if main_agent {
                match event_type {
                    "assistant.idle" => entry.session_idle_due = !autopilot_assistant_idle,
                    "assistant.turn_start" | "session.idle" => entry.session_idle_due = false,
                    _ => {}
                }
            }
            if let Some(state) = state {
                entry.main_busy = state == "running";
            }
            let autonomous = state.filter(|_| entry.prompt.is_none());
            let fallback_limit =
                catalog_snapshot.as_deref().and_then(|models| entry.settings.active_context_tokens(models));
            let mut translated = entry.translator.translate(session_id, event, fallback_limit);
            if skip_idle {
                translated.terminal = None;
            }
            if let Some(TurnTerminal::Idle { aborted }) = &mut translated.terminal
                && entry.cancel_requested
            {
                *aborted = true;
            }
            let mut updates = translated.updates;
            if let Some(raw_title) = translated.title_changed {
                let is_echo = entry
                    .first_sent_prompt
                    .as_deref()
                    .is_some_and(|prompt| translate::is_prompt_echo(&raw_title, prompt))
                    || entry
                        .last_sent_prompt
                        .as_deref()
                        .is_some_and(|prompt| translate::is_prompt_echo(&raw_title, prompt));
                if !is_echo && let Some(title) = translate::sanitize_title(&raw_title) {
                    entry.named = true;
                    if entry.last_title.as_deref() != Some(title.as_str()) {
                        entry.last_title = Some(title.clone());
                        updates.push((
                            session_id.to_owned(),
                            json!({ "sessionUpdate": "session_info_update", "title": title }),
                        ));
                    }
                }
            }
            if let Some(state) = autonomous {
                updates.push((session_id.to_owned(), json!({ "sessionUpdate": SESSION_STATE_UPDATE, "state": state })));
            }
            let title_source = if main_agent
                && !utility_unavailable
                && !entry.ephemeral
                && !entry.named
                && !entry.naming
                && !entry.tried_this_turn
            {
                let candidate = if event_type == "assistant.turn_start" {
                    translate::title_source(entry.title_prompt.as_deref().unwrap_or(""), "", &entry.title_files)
                } else if matches!(translated.terminal, Some(TurnTerminal::Idle { aborted: false })) {
                    translate::title_source(
                        entry.title_prompt.as_deref().unwrap_or(""),
                        entry.translator.tail_reply(session_id),
                        &entry.title_files,
                    )
                } else {
                    None
                };
                if candidate.is_some() {
                    entry.naming = true;
                    entry.tried_this_turn = true;
                }
                candidate
            } else {
                None
            };
            let done = translated.terminal.and_then(|t| {
                let tx = entry.prompt.take()?;
                entry.cancel_requested = false;
                Some((tx, t))
            });
            if state == Some("idle") && done.is_none() {
                entry.cancel_requested = false;
            }
            (updates, done, title_source)
        };
        for (target_session, update) in updates {
            self.send_update(&target_session, update);
        }
        if main_agent && event_type == "session.idle" {
            // Nothing runs in the background any more.
            self.send_update(session_id, json!({ "sessionUpdate": BACKGROUND_TASKS_UPDATE, "tasks": [] }));
        }
        if let Some((tx, outcome)) = done {
            let _ = tx.send(outcome);
        }
        if let Some(source) = title_source {
            let shim = self.clone();
            let sid = session_id.to_owned();
            self.runtime.spawn(async move { shim.name_session(&sid, source).await });
        }
    }

    async fn utility_model(&self) -> Option<translate::UtilityModel> {
        {
            let state = self.utility_model.lock();
            match &*state {
                UtilityModelState::Model(model) => return Some(model.clone()),
                UtilityModelState::Unavailable => return None,
                UtilityModelState::Unknown => {}
            }
        }
        let _guard = self.utility_model_fetch.lock().await;
        {
            let state = self.utility_model.lock();
            match &*state {
                UtilityModelState::Model(model) => return Some(model.clone()),
                UtilityModelState::Unavailable => return None,
                UtilityModelState::Unknown => {}
            }
        }
        match self.call("models.list", json!({ "includeUtilityModels": true })).await {
            Ok(list) => match translate::preferred_utility_model(&list) {
                Some(model) => {
                    *self.utility_model.lock() = UtilityModelState::Model(model.clone());
                    Some(model)
                }
                None => {
                    *self.utility_model.lock() = UtilityModelState::Unavailable;
                    None
                }
            },
            Err(e) => {
                tracing::debug!("querying copilot utility model: {}", e.message);
                None
            }
        }
    }

    async fn disabled_mcp_servers_for_utility(&self) -> Vec<String> {
        let mut names = vec!["github-mcp-server".to_owned()];
        if let Ok(res) = self.call("mcp.discover", json!({ "includeEffectiveSource": false })).await
            && let Some(servers) = res.get("servers").and_then(Value::as_array)
        {
            for server in servers {
                if let Some(name) = server.get("name").and_then(Value::as_str).filter(|s| !s.is_empty())
                    && !names.iter().any(|existing| existing == name)
                {
                    names.push(name.to_owned());
                }
            }
        }
        names
    }

    async fn run_utility_completion(
        &self,
        model: &translate::UtilityModel,
        system: &str,
        prompt: &str,
    ) -> Result<String, ()> {
        let disabled_mcp = self.disabled_mcp_servers_for_utility().await;
        let cwd = std::env::temp_dir().to_string_lossy().into_owned();
        let mut req = json!({
            "workingDirectory": cwd,
            "clientName": "openidea",
            "model": model.id,
            "streaming": true,
            "availableTools": [],
            "systemMessage": { "mode": "replace", "content": system },
            "enableConfigDiscovery": false,
            "infiniteSessions": { "enabled": false },
            "disabledMcpServers": disabled_mcp,
            "skipCustomInstructions": true,
            "enableHostHooks": false,
            "enableRepositoryHooks": false,
        });
        if let Some(effort) = &model.reasoning_effort {
            req["reasoningEffort"] = json!(effort);
        }
        let created = self
            .call("session.create", req)
            .await
            .map_err(|e| tracing::debug!("creating copilot utility session: {}", e.message))?;
        let Some(util_sid) =
            created.get("sessionId").and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_owned)
        else {
            return Err(());
        };

        let (done_tx, done_rx) = oneshot::channel();
        let gone = {
            let mut st = self.state.lock();
            if st.gone {
                true
            } else {
                st.utility_sessions.insert(
                    util_sid.clone(),
                    UtilitySession { reply: String::new(), streamed: false, done: Some(done_tx) },
                );
                false
            }
        };
        if gone {
            let _ = self.call("session.detach", json!({ "sessionId": util_sid })).await;
            let _ = self.call("session.delete", json!({ "sessionId": util_sid })).await;
            return Err(());
        }

        let mut completed_cleanly = false;
        let result = match self.call("session.send", json!({ "sessionId": util_sid, "prompt": prompt })).await {
            Ok(_) => match tokio::time::timeout(TITLE_TIMEOUT, done_rx).await {
                Ok(Ok(Some(reply))) => {
                    completed_cleanly = true;
                    Ok(reply)
                }
                Ok(Ok(None)) => {
                    completed_cleanly = true;
                    Err(())
                }
                Ok(Err(_)) => Err(()),
                Err(_) => {
                    tracing::debug!("copilot utility title generation timed out");
                    Err(())
                }
            },
            Err(e) => {
                tracing::debug!("sending copilot utility prompt: {}", e.message);
                Err(())
            }
        };

        self.state.lock().utility_sessions.remove(&util_sid);
        if !completed_cleanly {
            let _ = self.call("session.abort", json!({ "sessionId": util_sid })).await;
        }
        let _ = self.call("session.detach", json!({ "sessionId": util_sid })).await;
        let _ = self.call("session.delete", json!({ "sessionId": util_sid })).await;
        result
    }

    /// Names an unnamed Copilot session with a zero-cost utility model and persists the name
    /// back to Copilot (`session.name.set`). Without a title the next turn tries again.
    async fn name_session(&self, session_id: &str, source: String) {
        struct ClearNaming<'a> {
            shim: &'a CopilotShim,
            session_id: &'a str,
        }
        impl Drop for ClearNaming<'_> {
            fn drop(&mut self) {
                if let Some(entry) = self.shim.state.lock().sessions.get_mut(self.session_id) {
                    entry.naming = false;
                }
            }
        }
        let _guard = ClearNaming { shim: self, session_id };

        let Some(model) = self.utility_model().await else { return };
        let reply = match self.run_utility_completion(&model, TITLE_SYSTEM_PROMPT, &source).await {
            Ok(reply) => reply,
            Err(()) => {
                if !self.state.lock().gone {
                    let mut slot = self.utility_model.lock();
                    if matches!(&*slot, UtilityModelState::Model(cached) if cached.id == model.id) {
                        *slot = UtilityModelState::Unknown;
                    }
                }
                return;
            }
        };
        let Some(title) = translate::generated_title(&reply) else { return };

        let still_unnamed = self.state.lock().sessions.get(session_id).is_some_and(|e| !e.named);
        if !still_unnamed {
            return;
        }
        if let Err(e) = self.call("session.name.set", json!({ "sessionId": session_id, "name": title })).await {
            tracing::debug!("persisting copilot session title for {session_id}: {}", e.message);
        }
        let should_emit = {
            let mut st = self.state.lock();
            match st.sessions.get_mut(session_id) {
                Some(entry) if !entry.named => {
                    entry.named = true;
                    if entry.last_title.as_deref() != Some(title.as_str()) {
                        entry.last_title = Some(title.clone());
                        true
                    } else {
                        false
                    }
                }
                _ => false,
            }
        };
        if should_emit {
            self.send_update(session_id, json!({ "sessionUpdate": "session_info_update", "title": title }));
        }
    }

    /// Reports the session's running background shells and agents (`session.tasks.list`).
    fn refresh_background_tasks(self: &Arc<Self>, session_id: &str) {
        let seq = {
            let mut st = self.state.lock();
            let Some(entry) = st.sessions.get_mut(session_id) else { return };
            entry.tasks_seq += 1;
            entry.tasks_seq
        };
        let shim = self.clone();
        let sid = session_id.to_owned();
        self.runtime.spawn(async move {
            let Ok(list) = shim.call("session.tasks.list", json!({ "sessionId": sid })).await else { return };
            let latest = shim.state.lock().sessions.get(&sid).is_some_and(|e| e.tasks_seq == seq);
            if latest {
                let tasks = translate::background_tasks(&list);
                shim.send_update(&sid, json!({ "sessionUpdate": BACKGROUND_TASKS_UPDATE, "tasks": tasks }));
            }
        });
    }

    /// Stops one background shell or agent (`session.tasks.cancel`).
    async fn stop_task(self: &Arc<Self>, params: &Value) -> Result<Value, ResponseError> {
        let session_id = str_param(params, "sessionId")?;
        let task_id = str_param(params, "taskId")?;
        self.call("session.tasks.cancel", json!({ "sessionId": session_id, "id": task_id })).await?;
        self.refresh_background_tasks(session_id);
        Ok(json!({}))
    }

    fn handle_permission_event(self: &Arc<Self>, session_id: &str, event: &Value) {
        let data = &event["data"];
        if data.get("resolvedByHook").and_then(Value::as_bool) == Some(true) {
            return;
        }
        let Some(request_id) = data.get("requestId").and_then(Value::as_str).map(str::to_owned) else { return };
        let perm = data.get("permissionRequest").cloned().unwrap_or(Value::Null);
        let bypass_sandbox = perm.get("kind").and_then(Value::as_str) == Some("shell")
            && perm.get("requestSandboxBypass").and_then(Value::as_bool) == Some(true);
        let auto_approve = !bypass_sandbox
            && self
                .state
                .lock()
                .sessions
                .get(session_id)
                .is_some_and(|s| s.settings.allow_all || s.settings.mode == Mode::Autopilot);

        let shim = self.clone();
        let sid = session_id.to_owned();
        self.runtime.spawn(async move {
            let kind = if auto_approve {
                "approve-once"
            } else {
                let ask = translate::permission_request(&sid, &perm);
                match shim.to_client().request::<_, Value>("session/request_permission", ask, None).await {
                    Ok(reply) => match reply.pointer("/outcome/optionId").and_then(Value::as_str) {
                        Some("approved") => "approved",
                        Some("approve-once") => "approve-once",
                        _ => "denied-interactively-by-user",
                    },
                    Err(_) => "denied-interactively-by-user",
                }
            };
            let _ = shim
                .copilot()
                .request::<_, Value>(
                    "session.permissions.handlePendingPermissionRequest",
                    json!({
                        "sessionId": sid,
                        "requestId": request_id,
                        "result": { "kind": kind },
                    }),
                    None,
                )
                .await;
        });
    }

    fn on_copilot_request(&self, method: &str, params: &Value) -> Result<Value, (i64, String)> {
        match method {
            "exitPlanMode.request" => Ok(json!({ "approved": true })),
            "autoModeSwitch.request" => Ok(json!("no")),
            "systemMessage.transform" => Ok(json!({ "sections": {} })),
            "shellAuthentication.request" => Ok(json!({ "action": "cancel" })),
            "shellAuthentication.cancel" => Ok(json!({})),
            "userInput.request" => {
                let Some(session_id) = params.get("sessionId").and_then(Value::as_str) else {
                    return Ok(json!({ "answer": "", "wasFreeform": false }));
                };
                if self.state.lock().utility_sessions.contains_key(session_id) {
                    return Ok(json!({ "answer": "", "wasFreeform": false }));
                }
                let ask = translate::user_input_permission_request(session_id, params);
                let reply = self.runtime.block_on(self.to_client().request::<_, Value>(
                    "session/request_permission",
                    ask,
                    None,
                ));
                let Ok(reply) = reply else {
                    return Ok(json!({ "answer": "", "wasFreeform": false }));
                };
                let Some(raw) = reply.pointer("/outcome/optionId").and_then(Value::as_str) else {
                    return Ok(json!({ "answer": "", "wasFreeform": false }));
                };
                if raw == "cancel" {
                    return Ok(json!({ "answer": "", "wasFreeform": false }));
                }
                let answer = serde_json::from_str::<serde_json::Map<String, Value>>(raw)
                    .ok()
                    .and_then(|map| map.into_iter().next().and_then(|(_, v)| v.as_str().map(str::to_owned)))
                    .unwrap_or_else(|| raw.to_owned());
                let choices: Vec<&str> = params
                    .get("choices")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                    .filter_map(Value::as_str)
                    .collect();
                let was_freeform = !choices.contains(&answer.as_str());
                Ok(json!({ "answer": answer, "wasFreeform": was_freeform }))
            }
            _ => Err((codes::METHOD_NOT_FOUND, format!("unsupported request {method}"))),
        }
    }
}

fn parse_compact_command(text: &str) -> Option<Option<&str>> {
    let trimmed = text.trim();
    if trimmed == "/compact" {
        return Some(None);
    }
    let rest = trimmed.strip_prefix("/compact")?;
    let first = rest.chars().next()?;
    if first.is_whitespace() {
        let focus = rest.trim();
        Some((!focus.is_empty()).then_some(focus))
    } else {
        None
    }
}

fn prompt_title_inputs(blocks: &[Value]) -> (String, Vec<String>) {
    let mut text_parts = Vec::new();
    let mut files = Vec::new();
    for block in blocks {
        match block.get("type").and_then(Value::as_str) {
            Some("text") => {
                if let Some(t) = block.get("text").and_then(Value::as_str).map(str::trim).filter(|t| !t.is_empty()) {
                    text_parts.push(t);
                }
            }
            Some("resource") => {
                if let Some(uri) = block.pointer("/resource/uri").and_then(Value::as_str)
                    && let Some(path) = file_path_from_uri(uri)
                    && let Some(name) = Path::new(&path).file_name().and_then(|n| n.to_str())
                    && !files.iter().any(|existing| existing == name)
                {
                    files.push(name.to_owned());
                }
            }
            Some("resource_link") => {
                let name =
                    block.get("name").and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_owned).or_else(
                        || {
                            block
                                .get("uri")
                                .and_then(Value::as_str)
                                .and_then(file_path_from_uri)
                                .and_then(|p| Path::new(&p).file_name().and_then(|n| n.to_str()).map(str::to_owned))
                        },
                    );
                if let Some(name) = name
                    && !files.iter().any(|existing| existing == &name)
                {
                    files.push(name);
                }
            }
            _ => {}
        }
    }
    (text_parts.join("\n\n"), files)
}

async fn workspace_already_named(resumed: &Value) -> Option<bool> {
    let workspace_dir = resumed.get("workspacePath").and_then(Value::as_str).filter(|s| !s.is_empty())?;
    let content = tokio::fs::read_to_string(Path::new(workspace_dir).join("workspace.yaml")).await.ok()?;
    let mut user_named = false;
    let mut vscode_owned = false;
    for line in content.lines() {
        if line.starts_with([' ', '\t']) {
            continue;
        }
        let Some((key, val)) = line.split_once(':') else { continue };
        let val = val.trim().trim_matches(|c| matches!(c, '"' | '\''));
        match key.trim() {
            "user_named" if val == "true" => user_named = true,
            "client_name" if val == "vscode-agent-host" => vscode_owned = true,
            _ => {}
        }
    }
    Some(user_named || vscode_owned)
}

fn build_prompt_payload(session_id: &str, blocks: &[Value]) -> (String, Vec<Value>, Vec<PathBuf>) {
    let mut text_parts = Vec::new();
    let mut attachments = Vec::new();
    let mut temp_files = Vec::new();

    for block in blocks {
        match block.get("type").and_then(Value::as_str) {
            Some("text") => {
                if let Some(t) = block.get("text").and_then(Value::as_str).filter(|t| !t.is_empty()) {
                    text_parts.push(t.to_owned());
                }
            }
            Some("resource") => {
                if let (Some(blob), Some(mime)) = (
                    block.pointer("/resource/blob").and_then(Value::as_str).filter(|b| !b.is_empty()),
                    block.pointer("/resource/mimeType").and_then(Value::as_str).filter(|m| !m.is_empty()),
                ) {
                    let display_name = block
                        .pointer("/resource/uri")
                        .and_then(Value::as_str)
                        .and_then(file_path_from_uri)
                        .and_then(|p| Path::new(&p).file_name().and_then(|n| n.to_str()).map(str::to_owned))
                        .unwrap_or_else(|| "attachment".to_owned());
                    attachments.push(json!({
                        "type": "blob",
                        "data": blob,
                        "mimeType": mime,
                        "displayName": display_name,
                    }));
                } else if let Some(uri) = block.pointer("/resource/uri").and_then(Value::as_str)
                    && let Some(path) = file_path_from_uri(uri)
                {
                    let kind = if Path::new(&path).is_dir() { "directory" } else { "file" };
                    attachments.push(json!({ "type": kind, "path": path }));
                } else if let Some(t) =
                    block.pointer("/resource/text").and_then(Value::as_str).filter(|t| !t.is_empty())
                {
                    text_parts.push(t.to_owned());
                }
            }
            Some("resource_link") => {
                if let Some(uri) = block.get("uri").and_then(Value::as_str)
                    && let Some(path) = file_path_from_uri(uri)
                {
                    let kind = if Path::new(&path).is_dir() { "directory" } else { "file" };
                    attachments.push(json!({ "type": kind, "path": path }));
                }
            }
            Some("image") => {
                if let (Some(mime), Some(data)) =
                    (block.get("mimeType").and_then(Value::as_str), block.get("data").and_then(Value::as_str))
                    && let Some(saved) = write_temp_image(session_id, mime, data)
                {
                    let path_str = saved.to_string_lossy().into_owned();
                    let name = saved.file_name().and_then(|n| n.to_str()).unwrap_or("image").to_owned();
                    // Copilot takes one text prompt and a separate attachments array.
                    if let Some(number) = block.pointer("/_meta/openideaImageNumber").and_then(Value::as_u64) {
                        text_parts.push(format!("[Image #{number}: {name}]"));
                    }
                    attachments.push(json!({ "type": "file", "path": path_str, "displayName": name }));
                    temp_files.push(saved);
                }
            }
            _ => {}
        }
    }
    (text_parts.join("\n\n"), attachments, temp_files)
}

fn file_path_from_uri(uri: &str) -> Option<String> {
    let rest = uri.strip_prefix("file://")?;
    let decoded = percent_decode(rest);
    if cfg!(windows)
        && let Some(stripped) = decoded.strip_prefix('/')
        && stripped.as_bytes().get(1) == Some(&b':')
    {
        return Some(stripped.to_owned());
    }
    Some(decoded)
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%'
            && i + 2 < bytes.len()
            && let (Some(hi), Some(lo)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2]))
        {
            out.push((hi << 4) | lo);
            i += 3;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn write_temp_image(session_id: &str, mime: &str, base64_data: &str) -> Option<PathBuf> {
    let ext = match mime {
        "image/jpeg" | "image/jpg" => "jpg",
        "image/gif" => "gif",
        "image/webp" => "webp",
        _ => "png",
    };
    let bytes = crate::acp::normalize_base64(base64_data);
    if bytes.is_empty() {
        return None;
    }
    let dir = ide_core::private_temp::dir("copilot").ok()?;
    let safe_sid: String = session_id.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '-').collect();
    let file = dir.join(format!("{safe_sid}-{}.{ext}", uuid::Uuid::new_v4().simple()));
    std::fs::write(&file, &bytes).ok()?;
    Some(file)
}

fn cleanup_files(files: &[PathBuf]) {
    for f in files {
        let _ = std::fs::remove_file(f);
    }
}
