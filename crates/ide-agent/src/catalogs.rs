//! Model availability for new tasks. Sessions own selections; discovery owns catalogs.

use crate::{
    AgentCommand, AgentConfigOption, AgentEvent, AgentModelCatalog, AgentSubagentType, Known, Shared, acp, config,
    native, provider,
};
use ide_core::{IdeError, IdeResult};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::PathBuf;
use std::sync::{Arc, Weak};
use std::time::Duration;
use tokio::sync::watch;
use tokio::time::Instant;

const FRESH_FOR: Duration = Duration::from_secs(15 * 60);
const COOLDOWN: Duration = Duration::from_secs(30);
/// Persisted catalog layout version; bump when option classification changes so stale per-model entries re-discover.
const CATALOG_SCHEMA: u8 = 2;

type Store = Arc<Mutex<HashMap<String, Known>>>;
type Key = (PathBuf, PathBuf, String);

/// Backend-wide single-flight model lookups, scoped to project and effective launch configuration.
#[derive(Default)]
pub struct AgentCatalogs {
    state: Mutex<State>,
    copilot_catalogs: Arc<native::copilot::CatalogCache>,
    /// Orders model requests by when they were made, not when they reach `state`.
    tickets: std::sync::atomic::AtomicU64,
    #[cfg(test)]
    clock_ms: std::sync::atomic::AtomicU64,
}

#[derive(Default)]
struct State {
    stores: HashMap<PathBuf, Store>,
    entries: HashMap<Key, Entry>,
    subscribers: Vec<Weak<Shared>>,
    generation: u64,
    claimed_sessions: HashSet<Key>,
}

struct Entry {
    // Launch credentials remain only in memory, never serialized or logged.
    context: LaunchContext,
    generation: u64,
    completed: Option<Instant>,
    successful: Option<Instant>,
    retry_at_ms: Option<f64>,
    error: Option<String>,
    flight: Option<watch::Receiver<bool>>,
    abort: Option<tokio::task::AbortHandle>,
    flight_model: Option<String>,
    requested_model: Option<String>,
    /// Ticket of the newest model request applied: an older one arriving late can't supersede it.
    model_ticket: u64,
    model_failures: HashMap<String, ModelFailure>,
    catalog: Option<CatalogData>,
}

struct ModelFailure {
    completed: Instant,
    retry_at_ms: f64,
    error: String,
}

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CatalogData {
    pub config: Vec<AgentConfigOption>,
    pub thought_levels: BTreeMap<String, Vec<AgentConfigOption>>,
    pub refreshed_at_ms: Option<f64>,
}

impl CatalogData {
    pub(crate) fn model_option(&self) -> Option<&AgentConfigOption> {
        self.config.iter().find(|o| o.category.as_deref() == Some("model"))
    }

    fn lists(&self, model: &str) -> bool {
        self.model_option().is_some_and(|o| o.values.iter().any(|v| v.value == model))
    }
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SavedCatalog {
    /// An opaque cryptographic digest, never raw launch arguments or credentials.
    fingerprint: String,
    #[serde(default)]
    schema: u8,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    unused_session: Option<ReservedSession>,
    #[serde(flatten)]
    catalog: CatalogData,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ReservedSession {
    pub id: String,
    pub default_model: Option<crate::AgentConfigChoice>,
    pub reset_model: Option<String>,
    #[serde(default)]
    pub needs_model_restore: bool,
}

#[derive(PartialEq)]
struct LaunchContext {
    spec: provider::ProviderSpec,
    executable: PathBuf,
    modified: Option<std::time::SystemTime>,
    len: Option<u64>,
}

impl LaunchContext {
    fn new(spec: provider::ProviderSpec, root: &std::path::Path) -> Self {
        let resolved = spec.clone().resolve_for_launch(root);
        let executable = ide_core::canonicalize(&resolved.command).unwrap_or_else(|_| PathBuf::from(&resolved.command));
        let metadata = std::fs::metadata(&executable).ok();
        Self {
            spec,
            executable,
            modified: metadata.as_ref().and_then(|m| m.modified().ok()),
            len: metadata.as_ref().map(std::fs::Metadata::len),
        }
    }

    fn fingerprint(&self) -> String {
        let mut hash = blake3::Hasher::new();
        fn field(hash: &mut blake3::Hasher, value: &[u8]) {
            hash.update(&(value.len() as u64).to_le_bytes());
            hash.update(value);
        }
        field(&mut hash, b"openidea-model-catalog-v2");
        field(
            &mut hash,
            match self.spec.driver {
                provider::Driver::Acp => b"acp",
                provider::Driver::Codex => b"codex",
                provider::Driver::Claude => b"claude",
                provider::Driver::Copilot => b"copilot",
            },
        );
        field(&mut hash, self.spec.command.as_bytes());
        hash.update(&(self.spec.args.len() as u64).to_le_bytes());
        for arg in &self.spec.args {
            field(&mut hash, arg.as_bytes());
        }
        hash.update(&(self.spec.env.len() as u64).to_le_bytes());
        for (name, value) in &self.spec.env {
            field(&mut hash, name.as_bytes());
            field(&mut hash, value.as_bytes());
        }
        if let Some(service) = &self.spec.service {
            field(&mut hash, &serde_json::to_vec(service).expect("serializable model service"));
        }
        field(&mut hash, self.executable.to_string_lossy().as_bytes());
        if let Some(modified) = self.modified.and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()) {
            hash.update(&modified.as_nanos().to_le_bytes());
        }
        if let Some(len) = self.len {
            hash.update(&len.to_le_bytes());
        }
        hash.finalize().to_hex().to_string()
    }
}

pub(crate) struct Discovered {
    /// A resumed ACP session may omit the model list even after the update wait.
    pub resumed_without_models: bool,
    pub config: Vec<AgentConfigOption>,
    pub commands: Option<Vec<AgentCommand>>,
    pub subagent_types: Vec<AgentSubagentType>,
    pub levels: BTreeMap<String, Vec<AgentConfigOption>>,
}

pub(crate) struct KillPeer(pub ide_jsonrpc::Peer);

impl Drop for KillPeer {
    fn drop(&mut self) {
        self.0.kill();
    }
}

pub(crate) struct DiscoverySession<'a> {
    shared: &'a Shared,
    key: Key,
    pub id: String,
    pub default_model: Option<crate::AgentConfigChoice>,
}

impl DiscoverySession<'_> {
    /// A task owns this session now. Remove the persisted reservation before its first prompt.
    pub fn consume(self) -> Result<(), String> {
        let mut cache = self.shared.known.lock();
        let root = self.shared.root_key();
        let saved = cache
            .get_mut(&self.key.2)
            .and_then(|known| known.catalogs.get_mut(&root))
            .ok_or("The discovery reservation disappeared.")?;
        if saved.unused_session.as_ref().map(|session| session.id.as_str()) != Some(&self.id) {
            return Err("The discovery reservation changed.".into());
        }
        let reservation = saved.unused_session.take();
        if let Err(e) = self.shared.write_known(&cache) {
            cache.get_mut(&self.key.2).unwrap().catalogs.get_mut(&root).unwrap().unused_session = reservation;
            return Err(e);
        }
        Ok(())
    }
}

impl Drop for DiscoverySession<'_> {
    fn drop(&mut self) {
        self.shared.paths.catalogs.state.lock().claimed_sessions.remove(&self.key);
    }
}

impl AgentCatalogs {
    pub(crate) fn copilot_catalogs(&self) -> &Arc<native::copilot::CatalogCache> {
        &self.copilot_catalogs
    }

    fn now(&self) -> Instant {
        let now = Instant::now();
        #[cfg(test)]
        let now = now + Duration::from_millis(self.clock_ms.load(std::sync::atomic::Ordering::Relaxed));
        now
    }

    fn epoch_ms(&self) -> f64 {
        let now = crate::now_ms();
        #[cfg(test)]
        let now = now + self.clock_ms.load(std::sync::atomic::Ordering::Relaxed) as f64;
        now
    }

    pub(crate) fn store(&self, path: &std::path::Path) -> Store {
        self.state
            .lock()
            .stores
            .entry(path.to_path_buf())
            .or_insert_with(|| {
                Arc::new(Mutex::new(
                    std::fs::read(path).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default(),
                ))
            })
            .clone()
    }

    pub(crate) fn subscribe(&self, shared: &Arc<Shared>) {
        let mut state = self.state.lock();
        state.subscribers.retain(|s| s.strong_count() > 0);
        state.subscribers.push(Arc::downgrade(shared));
    }

    fn key(shared: &Shared, provider: &str) -> Key {
        (shared.paths.models_file.clone(), shared.paths.project_root.clone(), provider.to_owned())
    }

    /// The catalog saved for this project, for before this run looked anything up.
    fn saved(shared: &Shared, provider: &str) -> CatalogData {
        let cache = shared.known.lock();
        cache
            .get(provider)
            .and_then(|known| known.catalogs.get(&shared.root_key()))
            .map(|saved| {
                let mut catalog = saved.catalog.clone();
                if saved.schema < CATALOG_SCHEMA {
                    catalog.refreshed_at_ms = None;
                    catalog.thought_levels.clear();
                }
                catalog
            })
            .unwrap_or_default()
    }

    pub(crate) fn cached(&self, shared: &Shared, provider: &str) -> CatalogData {
        self.state
            .lock()
            .entries
            .get(&Self::key(shared, provider))
            .and_then(|e| e.catalog.clone())
            .unwrap_or_else(|| Self::saved(shared, provider))
    }

    /// Returns a cached catalog (in-memory or persisted `models.json`) only when its schema
    /// and launch fingerprint match `spec`, safe for cold-start seeding of native drivers.
    pub(crate) fn cached_matching(&self, shared: &Shared, spec: &provider::ProviderSpec) -> Option<CatalogData> {
        let context = LaunchContext::new(spec.clone(), &shared.paths.project_root);
        if let Some(entry) = self.state.lock().entries.get(&Self::key(shared, &spec.id))
            && entry.context == context
            && let Some(catalog) = entry.catalog.as_ref().filter(|c| c.refreshed_at_ms.is_some())
        {
            return Some(catalog.clone());
        }
        let cache = shared.known.lock();
        let saved = cache.get(&spec.id)?.catalogs.get(&shared.root_key())?;
        (saved.schema == CATALOG_SCHEMA && saved.fingerprint == context.fingerprint()).then(|| saved.catalog.clone())
    }

    pub(crate) fn is_reserved_session(shared: &Shared, provider: &str, session_id: &str) -> bool {
        shared
            .known
            .lock()
            .get(provider)
            .and_then(|known| known.catalogs.get(&shared.root_key()))
            .and_then(|saved| saved.unused_session.as_ref())
            .map(|session| session.id.as_str())
            == Some(session_id)
    }

    /// Claim an unused ACP session for one task; discovery and other tasks cannot claim it
    /// until this task either consumes it or releases the claim after a failed resume.
    pub(crate) fn claim_session<'a>(
        &self,
        shared: &'a Shared,
        spec: &provider::ProviderSpec,
        cwd: &std::path::Path,
        fingerprint: &str,
    ) -> Option<DiscoverySession<'a>> {
        if cwd != ide_core::canonicalize(&shared.paths.project_root).ok()?.as_path() {
            return None;
        }
        let key = Self::key(shared, &spec.id);
        let mut state = self.state.lock();
        if state.claimed_sessions.contains(&key) || state.entries.get(&key).is_some_and(|entry| entry.flight.is_some())
        {
            return None;
        }
        let cache = shared.known.lock();
        let saved = cache.get(&spec.id)?.catalogs.get(&shared.root_key())?;
        if saved.fingerprint != fingerprint || saved.schema < CATALOG_SCHEMA {
            return None;
        }
        let reserved = saved.unused_session.as_ref().filter(|session| !session.needs_model_restore)?;
        let id = reserved.id.clone();
        let default_model = saved
            .catalog
            .model_option()
            .and_then(|model| Some(crate::AgentConfigChoice { id: model.id.clone(), value: model.current.clone()? }))
            .or_else(|| reserved.default_model.clone());
        state.claimed_sessions.insert(key.clone());
        Some(DiscoverySession { shared, key, id, default_model })
    }

    pub(crate) fn launch_fingerprint(spec: &provider::ProviderSpec, root: &std::path::Path) -> String {
        LaunchContext::new(spec.clone(), root).fingerprint()
    }

    /// The entry a chat may switch to: exactly what the picker offers from the cached catalog,
    /// however long ago it was read. Refreshing keeps that catalog current; a listed model is
    /// never refused because the catalog aged. An agent that accepts any model also takes one
    /// its catalog doesn't list.
    pub(super) fn selectable_model(
        &self,
        shared: &Shared,
        provider: &str,
        model: &str,
    ) -> Option<crate::AgentConfigValue> {
        let catalog = self.cached(shared, provider);
        let listed = catalog.model_option().and_then(|o| o.values.iter().find(|value| value.value == model)).cloned();
        listed.or_else(|| {
            (shared.accepts_any_model(provider) && !model.trim().is_empty()).then(|| config::unlisted_model(model))
        })
    }

    /// Whether `model` is missing from the models `provider` reported, though it accepts any.
    pub(super) fn is_unlisted(&self, shared: &Shared, provider: &str, model: &str) -> bool {
        shared.accepts_any_model(provider) && !self.cached(shared, provider).lists(model)
    }

    pub(crate) fn levels(&self, shared: &Shared, provider: &str, model: &str) -> Option<Vec<AgentConfigOption>> {
        let state = self.state.lock();
        if let Some(catalog) = state.entries.get(&Self::key(shared, provider)).and_then(|entry| entry.catalog.as_ref())
        {
            return catalog.thought_levels.get(model).cloned();
        }
        drop(state);
        let cache = shared.known.lock();
        let saved = cache.get(provider)?.catalogs.get(&shared.root_key())?;
        (saved.schema >= CATALOG_SCHEMA).then(|| saved.catalog.thought_levels.get(model).cloned()).flatten()
    }

    pub(super) async fn load_levels(
        self: &Arc<Self>,
        shared: &Arc<Shared>,
        provider: &str,
        model: &str,
    ) -> Result<Vec<AgentConfigOption>, String> {
        if let Some(levels) = self.levels(shared, provider, model) {
            return Ok(levels);
        }
        // Discovery can't describe a model the agent doesn't list: it has no known settings.
        let no_settings =
            || self.cached(shared, provider).model_option().is_some() && self.is_unlisted(shared, provider, model);
        if no_settings() {
            return Ok(Vec::new());
        }
        let unavailable = || "The agent did not report settings for the selected model".to_owned();
        let spec = shared.spec(provider).ok_or_else(unavailable)?;
        // Taken now: the blocking task may run after a newer selection's request.
        let ticket = self.ticket();
        let flight = {
            let catalogs = self.clone();
            let shared = shared.clone();
            let model = model.to_owned();
            tokio::task::spawn_blocking(move || catalogs.request_with(&shared, spec, false, Some(&model), ticket).1)
                .await
                .map_err(|e| e.to_string())?
        };
        if let Some(mut ready) = flight {
            while !*ready.borrow_and_update() {
                if ready.changed().await.is_err() {
                    break;
                }
            }
        }
        if no_settings() {
            return Ok(Vec::new());
        }
        self.levels(shared, provider, model).ok_or_else(|| {
            let state = self.state.lock();
            state
                .entries
                .get(&Self::key(shared, provider))
                .and_then(|entry| {
                    entry.model_failures.get(model).map(|failure| &failure.error).or(entry.error.as_ref())
                })
                .cloned()
                .unwrap_or_else(unavailable)
        })
    }

    pub(crate) fn evict_if_idle(&self, shared: &Shared, provider: &str) {
        let key = Self::key(shared, provider);
        let mut state = self.state.lock();
        if state.entries.get(&key).is_some_and(|e| e.flight.is_none()) {
            state.entries.remove(&key);
        }
    }

    /// Clears a failed discovery cooldown so a fresh sign-in can immediately load models.
    pub(crate) fn clear_failed_cooldown(&self, shared: &Shared, provider: &str) {
        let key = Self::key(shared, provider);
        let mut state = self.state.lock();
        if let Some(entry) = state.entries.get_mut(&key)
            && entry.flight.is_none()
            && entry.error.is_some()
        {
            entry.completed = None;
            entry.retry_at_ms = None;
            entry.error = None;
        }
    }

    fn snapshot(&self, shared: &Shared, provider: &str, entry: &Entry) -> AgentModelCatalog {
        let catalog = entry.catalog.clone().unwrap_or_default();
        let model_failure = entry.requested_model.as_ref().and_then(|model| entry.model_failures.get(model));
        let unknown_model = entry
            .requested_model
            .as_deref()
            .is_some_and(|model| catalog.lists(model) && !catalog.thought_levels.contains_key(model));
        AgentModelCatalog {
            provider: provider.to_owned(),
            config: shared.config_for_new_task(catalog.config, provider),
            thought_levels: shared.thought_levels_for_new_task(catalog.thought_levels, provider),
            refreshing: entry.flight.is_some(),
            refreshed_at_ms: catalog.refreshed_at_ms,
            retry_at_ms: model_failure
                .filter(|failure| self.now().duration_since(failure.completed) < COOLDOWN)
                .map(|failure| failure.retry_at_ms)
                .or_else(|| {
                    (!unknown_model)
                        .then_some(entry.retry_at_ms)
                        .flatten()
                        .filter(|_| entry.completed.is_some_and(|at| self.now().duration_since(at) < COOLDOWN))
                }),
            error: model_failure.map(|failure| failure.error.clone()).or_else(|| entry.error.clone()),
        }
    }

    /// Start or join a lookup. No queued refresh can outlive the request that asked for it.
    /// The model the running discovery of `provider` looks up, if one is running.
    #[cfg(test)]
    pub(crate) fn flight_model(&self, shared: &Shared, provider: &str) -> Option<Option<String>> {
        let state = self.state.lock();
        let entry = state.entries.get(&Self::key(shared, provider))?;
        entry.flight.as_ref().map(|_| entry.flight_model.clone())
    }

    #[cfg(test)]
    pub(crate) fn request_as_of(
        self: &Arc<Self>,
        shared: &Arc<Shared>,
        spec: provider::ProviderSpec,
        model: &str,
        ticket: u64,
    ) -> Option<watch::Receiver<bool>> {
        self.request_with(shared, spec, false, Some(model), ticket).1
    }

    pub(crate) fn ticket(&self) -> u64 {
        self.tickets.fetch_add(1, std::sync::atomic::Ordering::Relaxed) + 1
    }

    pub(crate) fn request(
        self: &Arc<Self>,
        shared: &Arc<Shared>,
        spec: provider::ProviderSpec,
        force: bool,
        model: Option<&str>,
    ) -> (AgentModelCatalog, Option<watch::Receiver<bool>>) {
        let ticket = self.ticket();
        self.request_with(shared, spec, force, model, ticket)
    }

    /// [`Self::request`] for a request made when `ticket` was taken. A model request older than
    /// the newest one applied neither changes the requested model nor supersedes its flight.
    fn request_with(
        self: &Arc<Self>,
        shared: &Arc<Shared>,
        spec: provider::ProviderSpec,
        force: bool,
        model: Option<&str>,
        ticket: u64,
    ) -> (AgentModelCatalog, Option<watch::Receiver<bool>>) {
        let acp = spec.driver == provider::Driver::Acp;
        let key = Self::key(shared, &spec.id);
        let context = LaunchContext::new(spec.clone(), &shared.paths.project_root);
        let now = self.now();
        let mut state = self.state.lock();
        let changed = state.entries.get(&key).is_none_or(|e| e.context != context);
        if changed {
            if let Some(abort) = state.entries.get_mut(&key).and_then(|entry| entry.abort.take()) {
                abort.abort();
            }
            state.generation += 1;
            let generation = state.generation;
            let saved =
                shared.known.lock().get(&spec.id).and_then(|known| known.catalogs.get(&shared.root_key())).cloned();
            let matching = saved
                .as_ref()
                .is_some_and(|saved| saved.schema >= CATALOG_SCHEMA && saved.fingerprint == context.fingerprint());
            let age = saved
                .as_ref()
                .filter(|_| matching)
                .and_then(|saved| saved.catalog.refreshed_at_ms)
                .map(|at| self.epoch_ms() - at)
                .filter(|age| *age >= 0.0 && *age < FRESH_FOR.as_millis() as f64)
                .map(|age| Duration::from_secs_f64(age / 1000.0));
            let successful = if acp && matching && saved.as_ref().is_some_and(|s| s.catalog.refreshed_at_ms.is_some()) {
                // ACP discovery can create a session. A matching catalog is reusable across
                // restarts until a manual refresh or a model needs more information.
                Some(now)
            } else {
                age.and_then(|age| now.checked_sub(age))
            };
            let completed = age.filter(|age| *age < COOLDOWN).and_then(|age| now.checked_sub(age));
            let retry_at_ms = completed
                .and_then(|_| saved.as_ref().and_then(|s| s.catalog.refreshed_at_ms))
                .map(|at| at + COOLDOWN.as_millis() as f64);
            let catalog = saved.map(|saved| {
                let mut catalog = saved.catalog;
                if !matching {
                    catalog.refreshed_at_ms = None;
                    catalog.thought_levels.clear();
                }
                catalog
            });
            state.entries.insert(
                key.clone(),
                Entry {
                    context,
                    generation,
                    completed,
                    successful,
                    retry_at_ms,
                    catalog,
                    error: None,
                    flight: None,
                    abort: None,
                    flight_model: None,
                    requested_model: None,
                    model_ticket: 0,
                    model_failures: HashMap::new(),
                },
            );
        }
        state.generation += 1;
        let generation = state.generation;
        let claimed = state.claimed_sessions.contains(&key);
        let entry = state.entries.get_mut(&key).expect("catalog entry");
        let empty = CatalogData::default();
        let catalog = entry.catalog.as_ref().unwrap_or(&empty);
        let fresh = entry.successful.is_some_and(|at| acp || now.duration_since(at) < FRESH_FOR);
        let target = model
            .filter(|model| {
                (catalog.lists(model) && !catalog.thought_levels.contains_key(*model))
                    || (!fresh && catalog.model_option().is_none())
            })
            .map(str::to_owned);
        let stale = model.is_some() && ticket < entry.model_ticket;
        if model.is_some() && !stale {
            entry.model_ticket = ticket;
            if entry.requested_model.as_deref() != model {
                entry.requested_model = model.map(str::to_owned);
            }
        }
        let superseded = !stale
            && model.is_some()
            && entry.flight.is_some()
            && (entry.flight_model.is_some() || target.is_some())
            && entry.flight_model.as_deref() != target.as_deref();
        if superseded {
            if let Some(abort) = entry.abort.take() {
                abort.abort();
            }
            entry.flight = None;
            entry.generation = generation;
            entry.flight_model = None;
        }
        let cooling = match target.as_ref() {
            Some(model) => entry.model_failures.get(model).is_some_and(|f| now.duration_since(f.completed) < COOLDOWN),
            None => entry.completed.is_some_and(|at| now.duration_since(at) < COOLDOWN),
        };
        let eligible = !claimed && !cooling && (target.is_some() || force || !fresh);
        let mut start = None;
        if entry.flight.is_none() && eligible {
            let (done, ready) = watch::channel(false);
            entry.flight = Some(ready);
            entry.flight_model = target.clone();
            entry.error = None;
            if let Some(model) = target.as_ref() {
                entry.model_failures.remove(model);
            }
            entry.retry_at_ms = None;
            // Every flight has its own generation, including superseded model selections.
            entry.generation = generation;
            let reserved = if acp {
                shared
                    .known
                    .lock()
                    .get(&spec.id)
                    .and_then(|known| known.catalogs.get(&shared.root_key()))
                    .filter(|saved| saved.schema >= CATALOG_SCHEMA && saved.fingerprint == entry.context.fingerprint())
                    .and_then(|saved| saved.unused_session.clone())
            } else {
                None
            };
            start = Some((entry.generation, target, reserved, done));
        }
        let snapshot = self.snapshot(shared, &spec.id, entry);
        let flight = entry.flight.clone();
        drop(state);
        if superseded && start.is_none() {
            self.broadcast(shared, &snapshot);
        }
        if let Some((generation, model, reserved, done)) = start {
            self.broadcast(shared, &snapshot);
            let coordinator = self.clone();
            let shared = shared.clone();
            let flight_key = key.clone();
            let task = shared.runtime.clone().spawn(async move {
                let reserve = |session| coordinator.reserve_session(&shared, &flight_key, generation, session);
                let result = discover(&shared, spec, model.as_deref(), reserved.as_ref(), Some(&reserve)).await;
                let current = {
                    let shared = shared.clone();
                    let provider_id = flight_key.2.clone();
                    tokio::task::spawn_blocking(move || {
                        shared
                            .paths
                            .provider_specs()
                            .into_iter()
                            .find(|spec| spec.id == provider_id)
                            .map(|spec| LaunchContext::new(spec, &shared.paths.project_root))
                    })
                    .await
                    .ok()
                    .flatten()
                };
                coordinator.complete(&shared, flight_key, generation, model, current, result);
                let _ = done.send(true);
            });
            // A subscriber can re-enter and change configuration during the start event.
            let mut state = self.state.lock();
            if let Some(entry) = state.entries.get_mut(&key).filter(|entry| entry.generation == generation) {
                if entry.flight.is_some() {
                    entry.abort = Some(task.abort_handle());
                }
            } else {
                task.abort();
            }
        }
        (snapshot, flight)
    }

    fn reserve_session(
        &self,
        shared: &Shared,
        key: &Key,
        generation: u64,
        session: ReservedSession,
    ) -> Result<(), String> {
        let state = self.state.lock();
        let entry =
            state.entries.get(key).filter(|e| e.generation == generation).ok_or("Model discovery was superseded")?;
        let fingerprint = entry.context.fingerprint();
        let mut cache = shared.known.lock();
        let saved =
            cache.entry(key.2.clone()).or_default().catalogs.entry(shared.root_key()).or_insert_with(|| SavedCatalog {
                fingerprint: fingerprint.clone(),
                schema: CATALOG_SCHEMA,
                catalog: CatalogData::default(),
                unused_session: None,
            });
        if saved.fingerprint != fingerprint || saved.schema < CATALOG_SCHEMA {
            saved.fingerprint = fingerprint;
            saved.schema = CATALOG_SCHEMA;
            saved.catalog.refreshed_at_ms = None;
            saved.catalog.thought_levels.clear();
        }
        saved.unused_session = Some(session);
        shared.write_known(&cache)
    }

    fn complete(
        &self,
        shared: &Shared,
        key: Key,
        generation: u64,
        model: Option<String>,
        current: Option<LaunchContext>,
        result: Result<Discovered, String>,
    ) {
        let mut state = self.state.lock();
        let Some(entry) = state.entries.get_mut(&key).filter(|e| e.generation == generation) else { return };
        // Configuration may have changed without another refresh request arriving.
        if current.as_ref() != Some(&entry.context) {
            entry.flight = None;
            entry.abort = None;
            entry.flight_model = None;
            entry.completed = None;
            entry.retry_at_ms = None;
            entry.error = None;
            let snapshot = self.snapshot(shared, &key.2, entry);
            state.entries.remove(&key);
            drop(state);
            self.broadcast(shared, &snapshot);
            return;
        }
        let now = self.now();
        if model.is_none() {
            entry.completed = Some(now);
            entry.retry_at_ms = Some(self.epoch_ms() + COOLDOWN.as_millis() as f64);
        }
        entry.flight = None;
        entry.abort = None;
        entry.flight_model = None;
        let success = match result {
            Ok(found)
                if found.resumed_without_models
                    && entry.catalog.as_ref().and_then(CatalogData::model_option).is_some() =>
            {
                tracing::info!(provider = %key.2, "keeping the previous catalog because discovery resumed without models");
                false
            }
            Ok(found) => {
                let previous = entry.catalog.take().unwrap_or_default();
                let mut cache = shared.known.lock();
                let known = cache.entry(key.2.clone()).or_default();
                let mut catalog = CatalogData {
                    config: found.config,
                    thought_levels: found.levels,
                    refreshed_at_ms: Some(self.epoch_ms()),
                };
                // Efforts sessions reported for models discovery doesn't read stay while listed.
                for (model, levels) in previous.thought_levels {
                    if catalog.lists(&model) && !catalog.thought_levels.contains_key(&model) {
                        catalog.thought_levels.insert(model, levels);
                    }
                }
                if let Some(commands) = found.commands {
                    known.commands.insert(shared.root_key(), commands);
                }
                known.keep_subagent_types(shared.root_key(), found.subagent_types);
                let root = shared.root_key();
                let reserved = known.catalogs.get_mut(&root).and_then(|saved| {
                    if saved.fingerprint == entry.context.fingerprint() { saved.unused_session.take() } else { None }
                });
                // Resume can report a changed model. Keep the original selection for
                // new tasks while retaining levels read from the actual model.
                if let Some(session) = &reserved
                    && let Some(default) = &session.default_model
                    && let Some(model) =
                        catalog.config.iter_mut().find(|o| o.id == default.id && o.category.as_deref() == Some("model"))
                    && model.values.iter().any(|value| value.value == default.value)
                {
                    model.current = Some(default.value.clone());
                    model.default_value = session
                        .reset_model
                        .as_ref()
                        .filter(|reset| model.values.iter().any(|value| &value.value == *reset))
                        .cloned()
                        .or_else(|| model.current.clone());
                }
                known.catalogs.insert(
                    root,
                    SavedCatalog {
                        fingerprint: entry.context.fingerprint(),
                        schema: CATALOG_SCHEMA,
                        unused_session: reserved,
                        catalog: catalog.clone(),
                    },
                );
                entry.catalog = Some(catalog);
                shared.persist_known(&cache);
                entry.successful = Some(now);
                entry.completed = Some(now);
                entry.retry_at_ms = Some(self.epoch_ms() + COOLDOWN.as_millis() as f64);
                entry.model_failures.retain(|model, _| {
                    entry
                        .catalog
                        .as_ref()
                        .is_some_and(|catalog| catalog.lists(model) && !catalog.thought_levels.contains_key(model))
                });
                entry.error = None;
                true
            }
            Err(error) => {
                if let Some(model) = model {
                    entry.model_failures.insert(
                        model,
                        ModelFailure {
                            completed: now,
                            retry_at_ms: self.epoch_ms() + COOLDOWN.as_millis() as f64,
                            error,
                        },
                    );
                } else {
                    entry.error = Some(error);
                }
                false
            }
        };
        let snapshot = self.snapshot(shared, &key.2, entry);
        drop(state);
        self.broadcast(shared, &snapshot);
        if success {
            for subscriber in self.subscribers(shared) {
                subscriber.emit(AgentEvent::Providers);
            }
        }
    }

    /// Records the efforts a session reported for a listed `model` other than the one discovery
    /// read: ACP discovery opens one session, so it knows only that model's efforts.
    pub(crate) fn learn_levels(&self, shared: &Shared, provider: &str, model: &str, levels: Vec<AgentConfigOption>) {
        let lacks = |catalog: &CatalogData| {
            catalog.lists(model)
                && catalog.model_option().and_then(|o| o.current.as_deref()) != Some(model)
                && catalog.thought_levels.get(model) != Some(&levels)
        };
        let key = Self::key(shared, provider);
        let mut state = self.state.lock();
        let mut learned = false;
        if let Some(catalog) = state.entries.get_mut(&key).and_then(|e| e.catalog.as_mut()).filter(|c| lacks(c)) {
            catalog.thought_levels.insert(model.to_owned(), levels.clone());
            learned = true;
        }
        let mut cache = shared.known.lock();
        if let Some(saved) = cache
            .get_mut(provider)
            .and_then(|known| known.catalogs.get_mut(&shared.root_key()))
            .filter(|saved| lacks(&saved.catalog))
        {
            saved.catalog.thought_levels.insert(model.to_owned(), levels);
            learned = true;
        }
        if !learned {
            return;
        }
        shared.persist_known(&cache);
        drop(cache);
        let snapshot = state.entries.get(&key).map(|entry| self.snapshot(shared, provider, entry));
        drop(state);
        if let Some(snapshot) = snapshot {
            self.broadcast(shared, &snapshot);
        }
    }

    // Signing out affects all projects using this account, even when the initiating project had no limits.
    pub(crate) fn clear_peer_limits(&self, shared: &Shared, provider: &str) {
        let peers: Vec<_> = self
            .state
            .lock()
            .subscribers
            .iter()
            .filter_map(Weak::upgrade)
            .filter(|s| s.paths.models_file == shared.paths.models_file && !std::ptr::eq(s.as_ref(), shared))
            .collect();
        for peer in peers {
            peer.clear_limits(provider);
        }
    }

    fn subscribers(&self, shared: &Shared) -> Vec<Arc<Shared>> {
        self.state
            .lock()
            .subscribers
            .iter()
            .filter_map(Weak::upgrade)
            .filter(|s| {
                s.paths.models_file == shared.paths.models_file && s.paths.project_root == shared.paths.project_root
            })
            .collect()
    }

    fn broadcast(&self, shared: &Shared, catalog: &AgentModelCatalog) {
        for subscriber in self.subscribers(shared) {
            subscriber.emit(AgentEvent::ModelCatalog { catalog: catalog.clone() });
        }
    }
}

impl crate::AgentManager {
    /// Return cached choices immediately and schedule discovery when eligible.
    pub fn refresh_models(&self, provider: &str, force: bool, model: Option<&str>) -> IdeResult<AgentModelCatalog> {
        // Settings and environment secrets can change while this window is open.
        self.shared.replace_providers(self.shared.paths.provider_specs());
        let spec = self.shared.spec(provider).ok_or_else(|| IdeError::invalid(format!("unknown agent {provider}")))?;
        Ok(self.shared.paths.catalogs.request(&self.shared, spec, force, model).0)
    }

    /// Probes Copilot's model catalog for a staged `account` selection (`""` = Copilot CLI
    /// default) without mutating `models.json` or broadcasting to active sessions before Apply.
    pub async fn preview_copilot_models(&self, account: &str, model: Option<&str>) -> IdeResult<AgentModelCatalog> {
        let mut spec = self
            .shared
            .paths
            .provider_specs()
            .into_iter()
            .find(|p| p.id == "copilot")
            .ok_or_else(|| IdeError::not_found("unknown agent 'copilot'"))?;
        spec.env.retain(|(name, _)| name != provider::COPILOT_GITHUB_ACCOUNT_ENV);
        let account = account.trim();
        if !account.is_empty() {
            spec.env.push((provider::COPILOT_GITHUB_ACCOUNT_ENV.into(), account.to_owned()));
        }
        match discover(&self.shared, spec, model, None, None).await {
            Ok(found) => Ok(AgentModelCatalog {
                provider: "copilot".into(),
                config: self.shared.config_for_new_task(found.config, "copilot"),
                thought_levels: self.shared.thought_levels_for_new_task(found.levels, "copilot"),
                refreshing: false,
                refreshed_at_ms: Some(self.shared.paths.catalogs.epoch_ms()),
                retry_at_ms: None,
                error: None,
            }),
            Err(error) => Ok(AgentModelCatalog {
                provider: "copilot".into(),
                config: Vec::new(),
                thought_levels: BTreeMap::new(),
                refreshing: false,
                refreshed_at_ms: None,
                retry_at_ms: None,
                error: Some(error),
            }),
        }
    }
}

async fn discover(
    shared: &Arc<Shared>,
    spec: provider::ProviderSpec,
    model: Option<&str>,
    reserved: Option<&ReservedSession>,
    reserve: Option<&(dyn Fn(ReservedSession) -> Result<(), String> + Sync)>,
) -> Result<Discovered, String> {
    match spec.driver {
        provider::Driver::Acp => acp::discover::run(shared, &spec, model, reserved, reserve).await,
        provider::Driver::Codex => native::codex::discover(spec, shared.paths.project_root.clone()).await,
        provider::Driver::Claude => {
            let found = native::claude::discover(spec.clone(), shared.paths.project_root.clone()).await?;
            Ok(Discovered {
                resumed_without_models: false,
                commands: Some(config::commands_of(
                    &serde_json::json!({ "availableCommands": found.commands }),
                    spec.base_id(),
                )),
                subagent_types: found.subagent_types,
                config: config::options_of(&serde_json::json!({ "configOptions": found.options })),
                levels: found
                    .settings
                    .into_iter()
                    .map(|(model, options)| {
                        (model, config::options_of(&serde_json::json!({ "configOptions": options })))
                    })
                    .collect(),
            })
        }
        provider::Driver::Copilot => {
            if shared.uses_copilot_acp_fallback(&spec) {
                let acp_spec = native::copilot::acp_fallback_spec(&spec);
                return acp::discover::run(shared, &acp_spec, model, None, None).await;
            }
            match native::copilot::discover(
                spec.clone(),
                shared.paths.project_root.clone(),
                shared.paths.catalogs.copilot_catalogs().clone(),
            )
            .await
            {
                Ok(found) => Ok(Discovered {
                    resumed_without_models: false,
                    commands: Some(config::commands_of(
                        &serde_json::json!({ "availableCommands": found.commands }),
                        spec.base_id(),
                    )),
                    subagent_types: Vec::new(),
                    config: config::options_of(&serde_json::json!({ "configOptions": found.options })),
                    levels: found
                        .per_model
                        .into_iter()
                        .map(|(model, opts)| {
                            let parsed = if opts.is_empty() {
                                Vec::new()
                            } else {
                                config::options_of(&serde_json::json!({ "configOptions": opts }))
                            };
                            (model, parsed)
                        })
                        .collect(),
                }),
                Err(err) if err.acp_fallback != native::copilot::AcpFallback::None => {
                    tracing::warn!(
                        "Copilot headless catalog discovery failed ({}); falling back to `copilot --acp`",
                        err.message
                    );
                    let acp_spec = native::copilot::acp_fallback_spec(&spec);
                    let fallback = acp::discover::run(shared, &acp_spec, model, None, None).await;
                    if fallback.is_ok() && err.acp_fallback == native::copilot::AcpFallback::Sticky {
                        shared.mark_copilot_acp_fallback(&spec);
                    }
                    fallback.map_err(|acp_err| {
                        format!("{} (fallback to `copilot --acp` also failed: {acp_err})", err.message)
                    })
                }
                Err(err) => Err(err.message),
            }
        }
    }
}

#[cfg(test)]
mod tests;
