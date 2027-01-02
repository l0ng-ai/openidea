//! A short-lived ACP session to learn models, effort levels and other config options
//! before the user's first task (Cursor and other ACP agents do not expose these in
//! `initialize` alone).

use super::{Conn, Dialect};
use crate::catalogs::{Discovered, ReservedSession};
use crate::config;
use crate::model::AgentConfigOption;
use crate::provider::ProviderSpec;
use crate::{Shared, client_info};
use parking_lot::Mutex;
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashMap};
use std::sync::Arc;
use std::time::Duration;

const CONFIG_UPDATE_TIMEOUT: Duration = if cfg!(test) { Duration::from_millis(100) } else { Duration::from_secs(5) };
const DISCOVER_TIMEOUT: Duration = if cfg!(test) { Duration::from_secs(3) } else { Duration::from_secs(120) };
const MISSING_MODEL_SETTINGS: &str = "The agent did not report settings for the selected model";

/// Opens `session/new`, reads `configOptions`, and records the `thought_level` choices of the
/// session's model: they describe that model only, and other models may offer different ones.
pub(crate) async fn run(
    shared: &Arc<Shared>,
    spec: &ProviderSpec,
    model: Option<&str>,
    reserved: Option<&ReservedSession>,
    reserve: Option<&(dyn Fn(ReservedSession) -> Result<(), String> + Sync)>,
) -> Result<Discovered, String> {
    let prefer_stored = crate::provider::prefer_stored_copilot_auth();
    match run_once(shared, spec, prefer_stored, model, reserved, reserve).await {
        Err(err)
            if !prefer_stored
                && crate::provider::is_copilot_provider(spec.base_id())
                && crate::provider::has_unconfigured_copilot_ambient_token(&spec.env, &shared.paths.project_root)
                && super::auth_required(0, &err) =>
        {
            let retry = run_once(shared, spec, true, model, None, None).await;
            if retry.is_ok() {
                crate::provider::mark_prefer_stored_copilot_auth();
            }
            retry
        }
        other => other,
    }
}

async fn run_once(
    shared: &Arc<Shared>,
    spec: &ProviderSpec,
    strip_ambient: bool,
    selected_model: Option<&str>,
    reserved: Option<&ReservedSession>,
    reserve: Option<&(dyn Fn(ReservedSession) -> Result<(), String> + Sync)>,
) -> Result<Discovered, String> {
    let root = shared.paths.project_root.clone();
    let launch = spec.clone();
    let launch = tokio::task::spawn_blocking({
        let root = root.clone();
        move || {
            launch
                .resolve_for_launch_with_copilot_env(&root, strip_ambient)?
                .prepare_node(&root)
                .map_err(|error| error.message)
        }
    })
    .await
    .map_err(|e| e.to_string())??;
    let cwd = ide_core::canonicalize(&root).unwrap_or(root);
    let updates = Arc::new(DiscoveryUpdates { provider: spec.base_id().to_owned(), ..Default::default() });
    let client = Dialect::wrap(updates.clone());
    let on_stderr: Box<dyn Fn(String) + Send + Sync> = Box::new(|_| {});
    let peer = (shared.connector)(&launch, &cwd, client.clone(), on_stderr)
        .map_err(|e| format!("Couldn't start {} for model discovery: {e}", launch.name))?;
    let _stop = crate::catalogs::KillPeer(peer.clone());
    let conn = Conn::new(peer.clone(), client);
    let mut session_to_close = None;
    let mut model_to_restore = None;
    let work = async {
        let negotiated = conn.initialize(&client_info()).await.map_err(discovery_error)?;
        let cwd_s = cwd.to_string_lossy().into_owned();
        if negotiated.session("options") && selected_model.is_none() && reserved.is_none() {
            match conn.request::<_, Value>("session/options", json!({ "cwd": cwd_s }), None).await {
                Ok(response) => {
                    let mut options = config::options_of(&response);
                    config::add_client_options(spec, &mut options);
                    let model_option = options.iter().find(|o| o.category.as_deref() == Some("model"));
                    let mut levels = BTreeMap::new();
                    if response.get("configOptions").is_some_and(Value::is_array)
                        && let Some(model) = model_option.and_then(|o| o.current.as_ref())
                    {
                        levels.insert(model.clone(), levels_for_model_from_slice(&options));
                    }
                    let commands =
                        response.get("availableCommands").map(|_| config::commands_of(&response, launch.base_id()));
                    return Ok::<_, String>(Discovered {
                        resumed_without_models: false,
                        config: options,
                        commands,
                        subagent_types: Vec::new(),
                        levels,
                    });
                }
                Err(ide_jsonrpc::RpcError::Server { code: ide_jsonrpc::codes::METHOD_NOT_FOUND, .. }) => {}
                Err(e) => return Err(discovery_error(e)),
            }
        }
        // No project MCP during discovery: Cursor can spend a long time spawning servers.
        // `ephemeral` asks agents that persist at `session/new` to drop the discovery session.
        let mut params = json!({ "cwd": cwd_s, "mcpServers": [] });
        crate::mark_ephemeral(&mut params);
        let can_resume = negotiated.session("resume");
        let resumed = if let Some(id) = reserved.filter(|_| can_resume).map(|session| session.id.as_str()) {
            let mut resume_params = params.clone();
            resume_params["sessionId"] = json!(id);
            match conn.request::<_, Value>("session/resume", resume_params, None).await {
                Ok(response) => Some((id, response)),
                Err(e) if session_gone(&e) => None,
                Err(e) => return Err(discovery_error(e)),
            }
        } else {
            None
        };
        let (resumed_id, mut new) = if let Some((id, response)) = resumed {
            (Some(id), response)
        } else {
            (None, conn.request::<_, Value>("session/new", params, None).await.map_err(discovery_error)?)
        };
        let session_owned = new.get("sessionId").and_then(Value::as_str).or(resumed_id).map(str::to_owned);
        // Some agents (Junie) answer before their model provider is ready and publish the
        // models in a later `config_option_update`.
        if !has_model(&new)
            && let Some(id) = session_owned.as_deref()
            && let Some(update) = late_model_options(&updates, id).await
        {
            new["configOptions"] = update["configOptions"].clone();
        }
        let session_id = session_owned.as_deref();
        if negotiated.session("close") {
            session_to_close = session_id.map(str::to_owned);
        }
        let mut options = config::options_of(&new);
        config::add_client_options(spec, &mut options);
        let model_option = options.iter().find(|o| o.category.as_deref() == Some("model"));
        let resumed_without_models = resumed_id.is_some() && model_option.is_none();
        // A selected model with unknown settings needs its own retry cooldown.
        if resumed_without_models && selected_model.is_some() {
            return Err(MISSING_MODEL_SETTINGS.to_owned());
        }
        let mut levels = BTreeMap::new();
        let has_config = new.get("configOptions").is_some_and(Value::is_array);
        if has_config && let Some(model) = model_option.and_then(|o| o.current.as_ref()) {
            levels.insert(model.clone(), levels_for_model_from_slice(&options));
        }
        let probe = selected_model.zip(model_option).filter(|(selected, option)| {
            option.values.iter().any(|value| value.value == *selected) && !levels.contains_key(*selected)
        });
        if can_resume && let (Some(id), Some(reserve)) = (session_id, reserve) {
            let mut reservation =
                reserved.filter(|_| resumed_id.is_some()).cloned().unwrap_or_else(|| ReservedSession {
                    id: id.to_owned(),
                    default_model: model_option.and_then(|model| {
                        Some(crate::AgentConfigChoice { id: model.id.clone(), value: model.current.clone()? })
                    }),
                    reset_model: model_option.and_then(|model| model.default_value.clone()),
                    needs_model_restore: false,
                });
            let original = reservation.default_model.as_ref();
            let observed = model_option.and_then(|model| model.current.as_ref());
            let needs_restore = reservation.needs_model_restore
                || probe.is_some()
                || original.zip(observed).is_some_and(|(model, current)| &model.value != current);
            if resumed_id.is_none() || probe.is_some() || needs_restore != reservation.needs_model_restore {
                // Keep the session visible to discovery but unavailable for tasks until restored.
                reservation.needs_model_restore = needs_restore;
                if let Err(error) = reserve(reservation.clone()) {
                    if probe.is_some() {
                        return Err(format!("Could not save the discovery session: {error}"));
                    }
                    tracing::warn!("saving discovery session: {error}");
                }
            }
            if needs_restore
                && let (Some(original), Some(option)) = (original, model_option)
                && option.id == original.id
                && option.values.iter().any(|value| value.value == original.value)
            {
                let (method, mut params) = config::set_request(option, &original.value);
                params["sessionId"] = json!(id);
                model_to_restore = Some((method, params, original.clone(), reservation));
            }
        }
        if let Some((selected, option)) = probe {
            let session = session_id.ok_or("The agent did not return a session ID")?;
            let (method, mut params) = config::set_request(option, selected);
            params["sessionId"] = json!(session);
            updates.config.lock().session = Some(session.to_owned());
            let response: Value = conn.request(method, params, None).await.map_err(discovery_error)?;
            let settings = if let Some(settings) = selected_settings(&response, selected) {
                Some(settings)
            } else {
                tokio::time::timeout(CONFIG_UPDATE_TIMEOUT, async {
                    loop {
                        let notified = updates.changed.notified();
                        if let Some(settings) = updates
                            .config
                            .lock()
                            .options
                            .as_ref()
                            .and_then(|options| selected_settings(options, selected))
                        {
                            return settings;
                        }
                        notified.await;
                    }
                })
                .await
                .ok()
            };
            match settings {
                Some(settings) => levels.insert(selected.to_owned(), levels_for_model_from_slice(&settings)),
                // An agent on the legacy `models` field that says nothing more: the model has
                // no settings of its own, and switching to it must not fail.
                None if !has_config => levels.insert(selected.to_owned(), Vec::new()),
                None => return Err(MISSING_MODEL_SETTINGS.to_owned()),
            };
        }
        let commands = updates
            .commands
            .lock()
            .clone()
            .or_else(|| new.get("availableCommands").map(|_| config::commands_of(&new, launch.base_id())));
        Ok::<_, String>(Discovered {
            resumed_without_models,
            config: options,
            commands,
            subagent_types: Vec::new(),
            levels,
        })
    };
    let result = tokio::time::timeout(DISCOVER_TIMEOUT, work).await;
    // Try restoring even if the probe timed out or failed after changing the model.
    if let (Some((method, params, original, mut reservation)), Some(reserve)) = (model_to_restore, reserve) {
        let restore = conn.request::<_, Value>(method, params, None);
        if matches!(tokio::time::timeout(CONFIG_UPDATE_TIMEOUT, restore).await, Ok(Ok(reply))
            if config::accepts_model(&reply, &original.id, &original.value))
        {
            reservation.needs_model_restore = false;
            if let Err(error) = reserve(reservation) {
                tracing::warn!("saving restored discovery session: {error}");
            }
        }
    }
    // Close frees the resources of the active session. The ephemeral hint above controls persistence.
    if let Some(session_id) = session_to_close {
        let close = conn.request::<_, Value>("session/close", json!({ "sessionId": session_id }), None);
        let _ = tokio::time::timeout(CONFIG_UPDATE_TIMEOUT, close).await;
    }
    peer.kill();
    match result {
        Ok(result) => result,
        Err(_) => Err("the agent did not answer in time".into()),
    }
}

#[derive(Default)]
struct DiscoveryUpdates {
    provider: String,
    commands: Mutex<Option<Vec<crate::AgentCommand>>>,
    config: Mutex<DiscoveryConfig>,
    changed: tokio::sync::Notify,
}

#[derive(Default)]
struct DiscoveryConfig {
    session: Option<String>,
    options: Option<Value>,
    /// The newest `config_option_update` of each session, whether or not it was awaited yet.
    latest: HashMap<String, Value>,
}

fn has_model(response: &Value) -> bool {
    config::options_of(response).iter().any(|o| o.category.as_deref() == Some("model"))
}

/// Waits briefly for a `config_option_update` of `session` that offers models.
async fn late_model_options(updates: &DiscoveryUpdates, session: &str) -> Option<Value> {
    tokio::time::timeout(CONFIG_UPDATE_TIMEOUT, async {
        loop {
            let notified = updates.changed.notified();
            if let Some(update) = updates.config.lock().latest.get(session).filter(|u| has_model(u)).cloned() {
                return update;
            }
            notified.await;
        }
    })
    .await
    .ok()
}

impl ide_jsonrpc::Handler for DiscoveryUpdates {
    fn on_notification(&self, method: &str, params: Value) {
        if method != "session/update" {
            return;
        }
        let Some(update) = params.get("update") else { return };
        match update["sessionUpdate"].as_str() {
            Some("available_commands_update") => {
                // Commands are protocol data, not stderr (which may contain credentials).
                *self.commands.lock() = Some(config::commands_of(update, &self.provider));
            }
            Some("config_option_update") => {
                let mut config = self.config.lock();
                if let Some(session) = params.get("sessionId").and_then(Value::as_str)
                    && update.get("configOptions").is_some_and(Value::is_array)
                {
                    config.latest.insert(session.to_owned(), update.clone());
                    self.changed.notify_one();
                }
                if config.session.as_deref() == params.get("sessionId").and_then(Value::as_str)
                    && config.session.is_some()
                    && update.get("configOptions").is_some_and(Value::is_array)
                {
                    config.options = Some(update.clone());
                    self.changed.notify_one();
                }
            }
            _ => {}
        }
    }

    fn on_request(&self, method: &str, _: Value) -> Result<Value, (i64, String)> {
        Err((ide_jsonrpc::codes::METHOD_NOT_FOUND, format!("unsupported discovery request {method}")))
    }
}

/// Only for `session/resume` of an unused discovery session. claude-agent-acp reports
/// `Resource not found` for an unpersisted probe. Qwen appends `: session:<id>`, and OMP names
/// the session in `data.details`.
pub(crate) fn session_gone(error: &ide_jsonrpc::RpcError) -> bool {
    const RESOURCE_NOT_FOUND: i64 = -32002;
    let ide_jsonrpc::RpcError::Server { code, message, data } = error else {
        return false;
    };
    if *code == RESOURCE_NOT_FOUND {
        return message.trim().to_ascii_lowercase().starts_with("resource not found");
    }
    if !matches!(*code, ide_jsonrpc::codes::INVALID_PARAMS | ide_jsonrpc::codes::INTERNAL_ERROR) {
        return false;
    }
    let lower = crate::with_details(message.clone(), data.as_ref()).to_ascii_lowercase();
    lower.contains("unknown session")
        || lower.contains("session not found")
        || lower.contains("session is not resumable")
}

fn discovery_error(error: ide_jsonrpc::RpcError) -> String {
    match error {
        ide_jsonrpc::RpcError::Server { code, message, .. } if super::auth_required(code, &message) => {
            "Sign in required: the agent could not authenticate model discovery".into()
        }
        other => format!("The agent could not complete model discovery: {other}"),
    }
}

fn selected_settings(response: &Value, model: &str) -> Option<Vec<AgentConfigOption>> {
    response.get("configOptions")?.as_array()?;
    let options = config::options_of(response);
    let current = options.iter().find(|o| o.category.as_deref() == Some("model")).and_then(|o| o.current.as_deref());
    current.is_none_or(|current| current == model).then_some(options)
}

fn levels_for_model_from_slice(options: &[AgentConfigOption]) -> Vec<AgentConfigOption> {
    options
        .iter()
        .filter(|o| config::is_per_model_option(o))
        .cloned()
        .map(|mut o| {
            if config::is_context_option(&o.id) || config::is_fast_option(&o.id) {
                if o.category.is_none() {
                    o.category = Some("model_config".into());
                }
            } else if o.category.is_none() {
                o.category = Some("thought_level".into());
            }
            o
        })
        .collect()
}
