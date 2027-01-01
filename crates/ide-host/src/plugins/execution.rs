//! Window-owned plugin operations. Instance reclamation does not end them.
use super::api::{PluginApi, PromptEntry, Waiter};
use super::{CommandAnswer, EventQueue, PluginEvent, PluginHost, WindowRequest};
use ide_core::{CancellationToken, DebugSessionId, IdeError, IdeResult, RunId};
use ide_plugin::{ContentTab, ContentTabReply, HostError, WorkbenchEvent, validate_diff, validate_label};
use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::{Duration, Instant};

pub(super) struct Operation {
    pub plugin: String,
    pub client: String,
    pub kind: OperationKind,
    pub root: Option<std::path::PathBuf>,
    pub started: bool,
    pub closed: bool,
    pub run: Option<ide_core::RunId>,
    pub terminal: Option<(std::sync::Weak<crate::Host>, ide_core::TerminalId)>,
}

pub(super) struct ActivePluginRun {
    pub plugin: String,
    pub client: String,
    pub config: String,
    pub run_id: ide_core::RunId,
    pub killed: bool,
}

pub(super) enum OperationKind {
    Run { config: String, configuration: String, program: String, debug: bool },
    Terminal { key: String, command: ide_plugin::ProcessCommand },
}

const MAX_RUN_OUTPUT_CHUNK_BYTES: usize = 16 * 1024;
const MAX_PENDING_RUN_OUTPUT_CHUNKS: usize = 64;

pub(super) fn plugin_run_id(id: RunId) -> String {
    format!("run-{}", id.0)
}

pub(super) fn plugin_debug_id(id: DebugSessionId) -> String {
    format!("debug-{}", id.0)
}

#[derive(Default)]
struct RunOutputBuffer {
    run_id: Option<String>,
    closed: bool,
    pending: Vec<(String, String)>,
}

#[derive(Clone)]
pub(crate) struct PluginRunOutputHandle {
    weak: std::sync::Weak<PluginHost>,
    client: String,
    config_id: String,
    state: Arc<parking_lot::Mutex<RunOutputBuffer>>,
}

impl PluginRunOutputHandle {
    fn clip_chunk(mut text: String) -> String {
        if text.len() <= MAX_RUN_OUTPUT_CHUNK_BYTES {
            return text;
        }
        let mut end = MAX_RUN_OUTPUT_CHUNK_BYTES;
        while end > 0 && !text.is_char_boundary(end) {
            end -= 1;
        }
        text.truncate(end);
        text
    }

    pub(crate) fn push_chunk(&self, chunk: ide_run::OutputChunk) {
        let (stream, text) = match chunk {
            ide_run::OutputChunk::Stdout { text } => ("stdout".to_owned(), Self::clip_chunk(text)),
            ide_run::OutputChunk::Stderr { text } => ("stderr".to_owned(), Self::clip_chunk(text)),
            ide_run::OutputChunk::System { text } => ("system".to_owned(), Self::clip_chunk(text)),
        };
        if text.is_empty() {
            return;
        }
        let run_id = {
            let mut state = self.state.lock();
            if state.closed {
                return;
            }
            if let Some(run_id) = state.run_id.clone() {
                run_id
            } else {
                if state.pending.len() < MAX_PENDING_RUN_OUTPUT_CHUNKS {
                    state.pending.push((stream, text));
                }
                return;
            }
        };
        if let Some(host) = self.weak.upgrade() {
            host.run_output_started_event(&self.client, run_id, Some(self.config_id.clone()), stream, text);
        }
    }

    pub(crate) fn started(&self, result: &IdeResult<ide_run::RunInfo>) {
        let (run_id, pending) = {
            let mut state = self.state.lock();
            match result {
                Ok(info) => {
                    let run_id = plugin_run_id(info.id);
                    state.run_id = Some(run_id.clone());
                    let pending = std::mem::take(&mut state.pending);
                    (Some(run_id), pending)
                }
                Err(_) => {
                    state.closed = true;
                    state.pending.clear();
                    (None, Vec::new())
                }
            }
        };
        if let (Some(run_id), Some(host)) = (run_id, self.weak.upgrade()) {
            for (stream, text) in pending {
                host.run_output_started_event(&self.client, run_id.clone(), Some(self.config_id.clone()), stream, text);
            }
        }
    }
}

fn body(value: &str) -> Result<(), HostError> {
    if value.encode_utf16().count() > 1 << 20 || value.contains('\0') {
        return Err(HostError::Invalid("content too large or contains NUL".into()));
    }
    Ok(())
}
pub(super) fn validate_tab(tab: &ContentTab) -> Result<(), HostError> {
    validate_label(&tab.key, 128)?;
    validate_label(&tab.title, 256)?;
    body(&tab.content)?;
    if let Some(name) = &tab.file_name {
        validate_label(name, 256)?;
        if name.contains(['/', '\\']) {
            return Err(HostError::Invalid("file-name cannot contain separators".into()));
        }
    }
    if let Some(language) = &tab.language {
        validate_label(language, 64)?;
    }
    if tab.actions.len() > 16 || tab.actions.iter().filter(|a| a.save).count() > 1 {
        return Err(HostError::Invalid("at most 16 actions and one Save action".into()));
    }
    let mut ids = std::collections::BTreeSet::new();
    for action in &tab.actions {
        validate_label(&action.id, 64)?;
        validate_label(&action.label, 128)?;
        if !ids.insert(&action.id) {
            return Err(HostError::Invalid("duplicate action id".into()));
        }
        if let Some(icon) = &action.icon {
            validate_label(icon, 128)?;
        }
    }
    Ok(())
}
pub(super) fn validate_reply(reply: &ContentTabReply) -> Result<(), HostError> {
    if let Some(content) = &reply.content {
        body(content)?;
    }
    if reply.status.as_ref().is_some_and(|s| s.len() > 512) || reply.error.as_ref().is_some_and(|s| s.len() > 1024) {
        return Err(HostError::Invalid("content status or error too long".into()));
    }
    if let Some(diff) = &reply.diff {
        validate_diff(diff)?;
    }
    Ok(())
}

impl PluginApi {
    pub(super) fn new_operation(&self, client: &str, kind: OperationKind) -> Result<String, HostError> {
        let closed = self.shared.closed_clients.lock();
        let blocked = self.shared.prompts_blocked.lock();
        if closed.contains(client) || blocked.contains(self.pkg.id()) {
            return Err(HostError::Cancelled);
        }
        let mut operations = self.shared.operations.lock();
        if operations.values().filter(|o| o.plugin == self.pkg.id()).count() >= 32 {
            return Err(HostError::Invalid("at most 32 active operations".into()));
        }
        let id = format!("plugin-op-{}", self.shared.next_prompt.fetch_add(1, Ordering::Relaxed));
        operations.insert(
            id.clone(),
            Operation {
                plugin: self.pkg.id().into(),
                client: client.into(),
                kind,
                root: self.shared.project_of(client),
                started: false,
                closed: false,
                terminal: None,
                run: None,
            },
        );
        Ok(id)
    }
    pub(super) fn window_request(
        &self,
        client: &str,
        request: WindowRequest,
        cancel: &CancellationToken,
        timeout: Duration,
    ) -> Result<Option<String>, HostError> {
        self.window_request_until(client, request, cancel, timeout, || false)
    }

    pub(super) fn window_request_until(
        &self,
        client: &str,
        request: WindowRequest,
        cancel: &CancellationToken,
        timeout: Duration,
        project_closed: impl Fn() -> bool,
    ) -> Result<Option<String>, HostError> {
        let id = self.shared.next_prompt.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = std::sync::mpsc::sync_channel(1);
        {
            let closed = self.shared.closed_clients.lock();
            let blocked = self.shared.prompts_blocked.lock();
            if closed.contains(client) || blocked.contains(self.pkg.id()) || project_closed() {
                return Err(HostError::Cancelled);
            }
            self.shared.prompts.lock().insert(
                id,
                PromptEntry { plugin: self.pkg.id().into(), client: client.into(), answer: Waiter::Command(tx) },
            );
        }
        self.shared.sink.emit(
            Some(client),
            PluginEvent::WindowRequest { plugin_id: self.pkg.id().into(), request_id: id.to_string(), request },
        );
        let deadline = Instant::now() + timeout;
        loop {
            let answer = rx.recv_timeout(Duration::from_millis(20));
            if project_closed() {
                self.shared.prompts.lock().remove(&id);
                return Err(HostError::Cancelled);
            }
            match answer {
                Ok(CommandAnswer::Value(value)) => return Ok(value),
                Ok(CommandAnswer::NotFound) => return Err(HostError::NotFound("window service unavailable".into())),
                Ok(CommandAnswer::Failed(error)) => return Err(HostError::Failed(error)),
                Err(std::sync::mpsc::RecvTimeoutError::Timeout)
                    if !cancel.is_cancelled() && Instant::now() < deadline => {}
                Err(_) => {
                    self.shared.prompts.lock().remove(&id);
                    return Err(HostError::Cancelled);
                }
            }
        }
    }
}

impl PluginHost {
    /// The launcher alone may finish its operation; duplicate and foreign reports are ignored.
    pub fn finish_operation(&self, client: &str, id: &str, status: Option<i32>, stopped: bool) -> bool {
        let operation = {
            let mut operations = self.shared.operations.lock();
            if !operations.get(id).is_some_and(|op| op.client == client) {
                return false;
            }
            operations.remove(id).unwrap()
        };
        let event = match operation.kind {
            OperationKind::Run { config, .. } => {
                WorkbenchEvent::RunExited(ide_plugin::RunExited { id: id.into(), config, status, killed: stopped })
            }
            OperationKind::Terminal { key, .. } => WorkbenchEvent::TerminalExited(ide_plugin::TerminalExited {
                id: id.into(),
                key,
                status,
                closed: stopped,
            }),
        };
        self.post_owned_event(&operation.plugin, client, event);
        true
    }
    /// Content actions bypass subscriptions, just like completions of owned operations.
    pub fn content_tab_action(
        &self,
        client: &str,
        plugin: &str,
        action: ide_plugin::ContentTabAction,
    ) -> IdeResult<()> {
        let mut tabs = self.shared.content_tabs.lock();
        let tab = tabs
            .get(&(plugin.into(), client.into(), action.key.clone()))
            .ok_or_else(|| IdeError::not_found("unknown content tab"))?;
        if !tab.actions.iter().any(|a| a.id == action.action) {
            return Err(IdeError::invalid("unknown content action"));
        }
        body(&action.content).map_err(|e| IdeError::invalid(e.to_string()))?;
        validate_label(&action.request_id, 128).map_err(|e| IdeError::invalid(e.to_string()))?;
        let close = action.content.is_empty()
            && tab.read_only
            && tab.content.is_empty()
            && self.shared.ui.items(super::ui_points::DOCUMENT_SESSIONS, Some(plugin)).iter().any(|rule| {
                rule.decl["closeAction"] == action.action
                    && tab.actions.iter().any(|a| rule.decl["loadAction"] == a.id && !a.save)
                    && tab.actions.iter().any(|a| a.id == action.action && !a.save)
                    && tab.actions.iter().any(|a| a.save)
            });
        let mut pending = self.shared.content_requests.lock();
        pending.retain(|_, (_, created)| created.elapsed() < Duration::from_secs(15));
        if pending.keys().filter(|(p, w, _)| p == plugin && w == client).count() >= 32 {
            return Err(IdeError::invalid("too many pending content actions"));
        }
        pending.insert((plugin.into(), client.into(), action.request_id.clone()), (action.key.clone(), Instant::now()));
        drop(pending);
        // Release the slot only after accepting the close. Single-use session keys
        // must not count against the per-window limit once the tab has gone.
        if close {
            tabs.remove(&(plugin.into(), client.into(), action.key.clone()));
        }
        drop(tabs);
        self.post_owned_event(plugin, client, WorkbenchEvent::ContentTabAction(action));
        Ok(())
    }
    pub(super) fn post_owned_event(&self, plugin: &str, client: &str, event: WorkbenchEvent) {
        self.post_owned_event_at(plugin, client, event, Instant::now());
    }

    pub(super) fn post_owned_event_at(&self, plugin: &str, client: &str, event: WorkbenchEvent, now: Instant) {
        if self.shared.client_closed(client) {
            return;
        }
        let mut queues = self.queues.lock();
        let queue = queues.entry((plugin.into(), Some(client.into()))).or_insert_with(|| EventQueue {
            since: now,
            last_event: now,
            events: Vec::new(),
            files_source: None,
        });
        queue.last_event = now;
        let metrics = matches!(event, WorkbenchEvent::RunMetrics(_));
        queue.events.push(event);
        if metrics {
            queue.limit();
        }
    }
}

/// Dynamic configurations opt in with marker files, just like static detectors.
pub(super) fn configurations_declaration(
    pkg: &ide_extension::Package,
    value: toml::Value,
) -> Result<ide_extension::UiDecl, String> {
    #[derive(serde::Deserialize, serde::Serialize)]
    #[serde(deny_unknown_fields)]
    struct Decl {
        files: Vec<String>,
    }
    pkg.manifest.needs_api("contributes.runConfigurations", 4)?;
    let decl: Decl = ide_extension::decode("runConfigurations", value)?;
    if pkg.manifest.wasm.is_none() || decl.files.is_empty() || decl.files.len() > 16 {
        return Err("runConfigurations needs code and 1-16 marker files".into());
    }
    for file in &decl.files {
        ide_extension::check_relative(std::path::Path::new(file), "files")?;
    }
    Ok(ide_extension::UiDecl::new(
        serde_json::to_string(&decl.files).unwrap(),
        "Run configurations",
        serde_json::to_value(decl).unwrap(),
    ))
}

impl PluginHost {
    /// Whether the caller is currently executing on `plugin`'s actor thread.
    pub(crate) fn on_plugin_thread(&self, plugin: &str) -> bool {
        let Ok(loaded) = self.get(plugin) else { return false };
        loaded.runtime.lock().as_ref().is_some_and(|actor| actor.is_current_thread())
    }

    fn plugin_declares_run_configurations(&self, plugin: &str, root: &std::path::Path) -> bool {
        if !self.shared.workspace().is_some_and(|w| w.trusted(root)) {
            return false;
        }
        let Ok(loaded) = self.get(plugin) else { return false };
        if loaded.dev_root.as_deref().is_some_and(|r| r != root) {
            return false;
        }
        self.ui.items("runConfigurations", Some(plugin)).into_iter().any(|d| {
            d.decl["files"]
                .as_array()
                .is_some_and(|files| files.iter().filter_map(|f| f.as_str()).any(|f| root.join(f).is_file()))
        })
    }

    /// Refreshes configuration exports on the same listing path as static detectors.
    pub fn refresh_run_configurations(&self, root: &std::path::Path) {
        if !self.shared.workspace().is_some_and(|w| w.trusted(root)) {
            return;
        }
        let plugins = self.plugins.read();
        let owners: std::collections::BTreeSet<_> = self
            .ui
            .items("runConfigurations", None)
            .into_iter()
            .filter(|d| {
                plugins.get(&d.plugin_id).is_some_and(|p| p.dev_root.as_deref().is_none_or(|r| r == root))
                    && d.decl["files"]
                        .as_array()
                        .is_some_and(|files| files.iter().filter_map(|f| f.as_str()).any(|f| root.join(f).is_file()))
            })
            .map(|d| d.plugin_id)
            .collect();
        drop(plugins);
        self.shared.run_configurations.write().retain(|(p, r), _| r != root || owners.contains(p));
        for plugin in owners {
            self.refresh_plugin_run_configurations_unchecked(&plugin, root);
        }
    }

    /// Refreshes a single plugin's dynamic run configurations for `root` if it declares matching
    /// `runConfigurations` for that trusted project. Skips when already on `plugin`'s actor thread.
    pub fn refresh_plugin_run_configurations(&self, plugin: &str, root: &std::path::Path) {
        if !self.plugin_declares_run_configurations(plugin, root) {
            self.shared.run_configurations.write().remove(&(plugin.to_owned(), root.to_path_buf()));
            return;
        }
        if self.on_plugin_thread(plugin) {
            return;
        }
        self.refresh_plugin_run_configurations_unchecked(plugin, root);
    }

    /// Populates `plugin`'s dynamic run configurations for `root` once if the cache is empty,
    /// so `run.start` / `run.start-with-options` inside a subsequent plugin call resolves them
    /// without needing a prior frontend listing or re-entering the plugin's actor thread.
    pub(crate) fn ensure_run_configurations_cached(&self, plugin: &str, root: &std::path::Path) {
        if self.ui.items("runConfigurations", Some(plugin)).is_empty() {
            return;
        }
        if self.shared.run_configurations.read().contains_key(&(plugin.to_owned(), root.to_path_buf())) {
            return;
        }
        self.refresh_plugin_run_configurations(plugin, root);
    }

    fn refresh_plugin_run_configurations_unchecked(&self, plugin: &str, root: &std::path::Path) {
        let project = root.to_path_buf();
        let invocation = ide_plugin::Invocation { workspace_root: Some(project.clone()), ..Default::default() };
        let result = self.code_call(plugin, invocation, "run-configurations", |rt, ctx| {
            rt.run_configurations(ctx.workspace_root.unwrap().to_string_lossy().into_owned(), Duration::from_secs(2))
        });
        let Ok(items) = result else { return };
        if let Err(error) = validate_configurations(root, &items) {
            tracing::warn!(%plugin, %error, "invalid run configurations");
            return;
        }
        self.warn_unlisted_programs(plugin, root, &items);
        self.shared.run_configurations.write().insert((plugin.to_owned(), project), items);
    }

    /// A configuration whose program has no `process:` grant is left out of the list. Says so once,
    /// when a program first appears in the plugin's configurations for the project.
    fn warn_unlisted_programs(
        &self,
        plugin: &str,
        root: &std::path::Path,
        items: &[ide_plugin::PluginRunConfiguration],
    ) {
        let before: std::collections::HashSet<String> = self
            .shared
            .run_configurations
            .read()
            .get(&(plugin.to_owned(), root.to_path_buf()))
            .map(|old| old.iter().map(|c| c.program.clone()).collect())
            .unwrap_or_default();
        let mut warned = std::collections::HashSet::new();
        for c in items {
            if before.contains(&c.program)
                || !warned.insert(c.program.as_str())
                || super::run_detectors::program_pinned(&self.pins, &self.shared.project_pins, plugin, &c.program, root)
            {
                continue;
            }
            tracing::warn!(
                %plugin,
                config = %c.id,
                program = %c.program,
                "run configuration not listed: no approved `process:` grant for its program"
            );
        }
    }
    /// Resolves only an owned plugin test configuration in the client's trusted project.
    fn test_configuration(
        &self,
        client: &str,
        config: &str,
    ) -> IdeResult<Option<(std::path::PathBuf, String, String)>> {
        let root = self.shared.project_of(client).ok_or_else(|| IdeError::not_found("no project"))?;
        if !self.shared.workspace().is_some_and(|w| w.trusted(&root)) {
            return Err(IdeError::invalid("project is not trusted"));
        }
        let Some(rest) = config.strip_prefix(ide_run::EXTERNAL_PREFIX) else { return Ok(None) };
        let Some((owner, id)) = rest.split_once(':') else { return Ok(None) };
        let configuration = self
            .shared
            .workspace()
            .ok_or_else(IdeError::cancelled)?
            .run_configuration(client, owner, id)
            .map_err(|e| IdeError::invalid(e.to_string()))?;
        if !configuration.is_test || configuration.extras.params.get("framework").map(String::as_str) != Some("plugin")
        {
            return Ok(None);
        }
        Ok(Some((root, owner.to_owned(), id.to_owned())))
    }

    /// Derives replacement argv for a user action, under the command budget.
    pub fn select_tests(&self, client: &str, config: &str, tests: Vec<Vec<String>>) -> IdeResult<Option<Vec<String>>> {
        if tests.is_empty()
            || tests.len() > 10000
            || tests.iter().any(|p| p.is_empty() || p.len() > 128)
            || serde_json::to_vec(&tests).is_ok_and(|b| b.len() > 4 << 20)
        {
            return Ok(None);
        }
        let Some((root, owner, id)) = self.test_configuration(client, config)? else { return Ok(None) };
        let plugin = self.get(&owner)?;
        let (actor, activated) = self.ensure_active(&plugin, None)?;
        if activated {
            self.changed();
        }
        let invocation = ide_plugin::Invocation { workspace_root: Some(root), ..Default::default() };
        // A user action, not the edit path: allow the command budget (a cold instance may be compiling).
        let timeout = self.limits.timeout;
        let started = Instant::now();
        let result =
            actor.call_soft("test-results.select", timeout, move |rt| rt.select_tests(id, tests, invocation, timeout));
        let args = self.finish_provider_call(&plugin, &actor, started, result).flatten();
        Ok(args.filter(|args| args.len() <= 10000 && args.iter().map(String::len).sum::<usize>() <= 4 << 20))
    }

    /// Parses a bounded batch under the editor-provider soft/hard budgets.
    pub fn parse_test_results(
        &self,
        client: &str,
        config: &str,
        chunk: String,
    ) -> IdeResult<Option<Vec<ide_plugin::PluginTestEvent>>> {
        if chunk.len() > 64 << 10 {
            return Err(IdeError::invalid("test output batch too large"));
        }
        let Some((root, owner, id)) = self.test_configuration(client, config)? else { return Ok(None) };
        let plugin = self.get(&owner)?;
        let (actor, activated) = self.ensure_active(&plugin, None)?;
        if activated {
            self.changed();
        }
        let invocation = ide_plugin::Invocation { workspace_root: Some(root.clone()), ..Default::default() };
        let (id, hard) = (id.to_owned(), self.limits.edit_hard);
        let started = Instant::now();
        let result = actor.call_soft("test-results.parse", self.limits.edit_soft, move |rt| {
            rt.parse_test_results(id, chunk, invocation, hard)
        });
        let mut events = self.finish_provider_call(&plugin, &actor, started, result);
        if let Some(events) = &mut events {
            if serde_json::to_vec(&*events).is_ok_and(|b| b.len() > 4 << 20) {
                return Ok(None);
            }
            for event in events {
                let location = match event {
                    ide_plugin::PluginTestEvent::SuiteStarted(v) | ide_plugin::PluginTestEvent::TestStarted(v) => {
                        v.location.as_mut()
                    }
                    ide_plugin::PluginTestEvent::Failed(v) => v.location.as_mut(),
                    _ => None,
                };
                if let Some(location) = location {
                    let Ok(path) = ide_plugin::resolve_new_in_root(&root, &location.path.to_string_lossy()) else {
                        return Ok(None);
                    };
                    if location.range.end < location.range.start {
                        return Ok(None);
                    }
                    location.path = path;
                }
            }
        }
        Ok(events)
    }
}

fn validate_configurations(
    root: &std::path::Path,
    items: &[ide_plugin::PluginRunConfiguration],
) -> Result<(), HostError> {
    let mut ids = std::collections::BTreeSet::new();
    if items.len() > 1000 || serde_json::to_vec(items).is_ok_and(|b| b.len() > 4 << 20) {
        return Err(HostError::Invalid("too many run configurations".into()));
    }
    for c in items {
        ide_extension::validate_item_id(&c.id, "run configuration id").map_err(HostError::Invalid)?;
        validate_label(&c.name, 128)?;
        if !ids.insert(&c.id)
            || c.program.is_empty()
            || c.program.len() > 256
            || c.program.contains(char::is_whitespace)
            || c.args.len() > 256
            || c.args.iter().any(|a| a.len() > 4096 || a.contains('\0'))
        {
            return Err(HostError::Invalid("invalid run configuration".into()));
        }
        if let Some(cwd) = &c.cwd {
            ide_plugin::resolve_new_in_root(root, cwd).map_err(HostError::Invalid)?;
        }
        if c.test && c.output_mode == ide_plugin::PluginOutputMode::Pty {
            return Err(HostError::Invalid("test configurations cannot emulate a terminal".into()));
        }
        validate_env(&c.env)?;
        validate_debugger(c.debugger.as_ref())?;
        if let Some(ide_plugin::PluginDebugger::LaunchBuilt { program, .. }) = &c.debugger {
            launch_built_path(root, program, false)?;
        }
    }
    Ok(())
}

/// Like `process` commands, a configuration only adds variables: one the IDE's own
/// environment has (`PATH`, …) would change what the approved program runs.
fn validate_env(env: &[(String, String)]) -> Result<(), HostError> {
    if env.len() > 64 {
        return Err(HostError::Invalid("at most 64 environment variables".into()));
    }
    let mut names = std::collections::BTreeSet::new();
    for (name, value) in env {
        if name.is_empty() || name.len() > 256 || name.contains(['=', '\0']) {
            return Err(HostError::Invalid(format!("{name:?} is not an environment variable name")));
        }
        if value.len() > 4096 || value.contains('\0') {
            return Err(HostError::Invalid(format!("the value of {name:?} is too long or holds a NUL")));
        }
        let key = if cfg!(windows) { name.to_ascii_uppercase() } else { name.clone() };
        if !names.insert(key) || inherited_env(name) {
            return Err(HostError::Invalid(format!(
                "environment variable {name:?} is repeated or already set; only new variables may be added"
            )));
        }
    }
    Ok(())
}

fn inherited_env(name: &str) -> bool {
    std::env::vars_os().any(|(inherited, _)| {
        if cfg!(windows) { inherited.to_string_lossy().eq_ignore_ascii_case(name) } else { inherited == name }
    })
}

/// Attach to Process kinds a configuration may attach to.
pub(super) const ATTACH_KINDS: [&str; 6] = ["dotnet", "node", "python", "go", "native", "java"];

fn validate_debugger(debugger: Option<&ide_plugin::PluginDebugger>) -> Result<(), HostError> {
    match debugger {
        Some(ide_plugin::PluginDebugger::Launch { language }) => {
            if language.is_empty()
                || language.len() > 64
                || !language.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
            {
                return Err(HostError::Invalid(format!("{language:?} is not a language id")));
            }
        }
        Some(ide_plugin::PluginDebugger::AttachChild { kind, command_contains }) => {
            if !ATTACH_KINDS.contains(&kind.as_str()) {
                return Err(HostError::Invalid(format!(
                    "attach-child kind {kind:?} is not one of {}",
                    ATTACH_KINDS.join(", ")
                )));
            }
            if command_contains.as_ref().is_some_and(|t| t.is_empty() || t.len() > 256 || t.contains('\0')) {
                return Err(HostError::Invalid("attach-child command-contains must be 1-256 bytes".into()));
            }
        }
        Some(ide_plugin::PluginDebugger::LaunchBuilt { build, program, args }) => {
            validate_plugin_program(&build.program).map_err(|e| HostError::Invalid(e.to_string()))?;
            validate_plugin_run_args(&build.args).map_err(|e| HostError::Invalid(e.to_string()))?;
            validate_plugin_run_args(args).map_err(|e| HostError::Invalid(e.to_string()))?;
            if program.is_empty() || program.len() > 4096 || program.contains('\0') {
                return Err(HostError::Invalid("invalid launch-built program".into()));
            }
        }
        None => {}
    }
    Ok(())
}

/// A plugin-built binary must be project-relative. Recheck after compilation (including the
/// final symlink), since a compiler can create a path that did not exist at detection time.
fn launch_built_path(root: &std::path::Path, program: &str, exists: bool) -> Result<std::path::PathBuf, HostError> {
    use std::path::{Component, Path};
    let path = Path::new(program);
    if program.is_empty() || path.components().any(|c| !matches!(c, Component::Normal(_) | Component::CurDir)) {
        return Err(HostError::Invalid("launch-built program must be project-relative".into()));
    }
    let candidate = root.join(path);
    if exists || candidate.symlink_metadata().is_ok() {
        let real = ide_plugin::resolve_in_root(root, program).map_err(HostError::Invalid)?;
        if !real.is_file() {
            return Err(HostError::Invalid("launch-built program is not a file".into()));
        }
        return Ok(real);
    }
    ide_plugin::resolve_new_in_root(root, program).map_err(HostError::Invalid)?;
    Ok(candidate)
}

impl PluginHost {
    /// Resolves and rechecks the pin immediately before starting a keyed terminal's PTY.
    pub fn spawn_terminal_session(
        self: &std::sync::Arc<Self>,
        host: &std::sync::Arc<crate::Host>,
        client: &str,
        operation: &str,
        cols: u16,
        rows: u16,
        output: crate::ops::Emit<String>,
    ) -> IdeResult<ide_terminal::TerminalInfo> {
        let (plugin, command) = {
            let mut operations = self.shared.operations.lock();
            let op = operations
                .get_mut(operation)
                .filter(|op| op.client == client)
                .ok_or_else(|| IdeError::not_found("unknown terminal operation"))?;
            if op.started || op.closed || op.root != self.shared.project_of(client) {
                return Err(IdeError::invalid("terminal operation already started or project changed"));
            }
            let OperationKind::Terminal { command, .. } = &op.kind else {
                return Err(IdeError::invalid("not a terminal operation"));
            };
            op.started = true;
            (op.plugin.clone(), command.clone())
        };
        let options = super::web::WebPtyCommand {
            program: command.program,
            args: command.args,
            env: command.env.into_iter().collect(),
            cols,
            rows,
        };
        let weak = Arc::downgrade(self);
        let (id, window) = (operation.to_owned(), client.to_owned());
        let completion = Arc::new(move |status| {
            if let Some(plugins) = weak.upgrade() {
                let closed = plugins.shared.operations.lock().get(&id).is_some_and(|op| op.closed);
                plugins.finish_operation(&window, &id, status, closed);
            }
        });
        let result = self.spawn_plugin_pty(host, &plugin, client, output, Some(completion), || {
            self.pty_options(&plugin, client, options)
        });
        if let Ok(info) = &result {
            let mut operations = self.shared.operations.lock();
            if let Some(op) = operations.get_mut(operation) {
                op.terminal = Some((Arc::downgrade(host), info.id));
                if op.closed {
                    let _ = host.terminals.kill(info.id);
                }
            }
        }
        if result.is_err()
            && let Some(op) = self.shared.operations.lock().get_mut(operation)
        {
            op.started = false;
        }
        result
    }
}

impl PluginHost {
    /// Closing a tab marks the operation before killing its PTY. The real exit emits the event.
    pub fn close_terminal_session(&self, client: &str, id: &str) -> IdeResult<()> {
        let terminal = {
            let mut operations = self.shared.operations.lock();
            let Some(op) = operations
                .get_mut(id)
                .filter(|op| op.client == client && matches!(op.kind, OperationKind::Terminal { .. }))
            else {
                return Ok(());
            };
            op.closed = true;
            op.terminal.clone()
        };
        if let Some((host, id)) = terminal
            && let Some(host) = host.upgrade()
        {
            host.terminals.kill(id)?;
        }
        Ok(())
    }
}

/// Owner of a plugin run configuration derived from its kind and/or id.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum PluginRunConfigOwner {
    /// A configuration created from `[[contributes.runConfigTypes]]` (`kind = "plugin:<plugin>:<typeId>"`).
    CustomType { plugin: String, type_id: String },
    /// A detected plugin configuration (or its saved override), with `kind = "plugin"` or a `plugin:` id.
    Detected { plugin: String, config_id: String },
}

/// Identifies the owning plugin for any plugin-authored run configuration.
pub(crate) fn plugin_run_config_owner(config: &ide_run::RunConfig) -> IdeResult<Option<PluginRunConfigOwner>> {
    if let Some(rest) = config.kind.strip_prefix(ide_run::EXTERNAL_PREFIX) {
        let Some((plugin, type_id)) = rest.split_once(':') else {
            return Err(IdeError::invalid("invalid plugin run configuration kind"));
        };
        if plugin.is_empty() || type_id.is_empty() || type_id.contains(':') {
            return Err(IdeError::invalid("invalid plugin run configuration kind"));
        }
        let raw_id = config
            .id
            .strip_prefix("workspace:")
            .and_then(|s| s.split_once(':'))
            .map_or(config.id.as_str(), |(_, rest)| rest);
        if let Some(id_plugin) = raw_id.strip_prefix(ide_run::EXTERNAL_PREFIX).and_then(|s| s.split(':').next())
            && id_plugin != plugin
        {
            return Err(IdeError::invalid("plugin run configuration id does not match its kind"));
        }
        return Ok(Some(PluginRunConfigOwner::CustomType { plugin: plugin.into(), type_id: type_id.into() }));
    }
    let raw_id = config
        .id
        .strip_prefix("workspace:")
        .and_then(|s| s.split_once(':'))
        .map_or(config.id.as_str(), |(_, rest)| rest);
    if config.kind == "plugin" || raw_id.starts_with(ide_run::EXTERNAL_PREFIX) {
        if config.kind != "plugin" {
            return Err(IdeError::invalid("plugin detection id requires a plugin configuration kind"));
        }
        let Some((plugin, config_id)) = raw_id.strip_prefix(ide_run::EXTERNAL_PREFIX).and_then(|s| s.split_once(':'))
        else {
            return Err(IdeError::invalid("invalid plugin run configuration"));
        };
        if plugin.is_empty() || config_id.is_empty() {
            return Err(IdeError::invalid("invalid plugin run configuration"));
        }
        return Ok(Some(PluginRunConfigOwner::Detected { plugin: plugin.into(), config_id: config_id.into() }));
    }
    Ok(None)
}

fn validate_plugin_program(program: &str) -> IdeResult<&str> {
    if program.is_empty()
        || program.len() > 256
        || program.chars().any(|c| c.is_whitespace() || c.is_control() || "|&;<>$`()".contains(c))
        || (program.contains(['/', '\\']) && !std::path::Path::new(program).is_absolute())
    {
        return Err(IdeError::invalid(
            "plugin run configuration command must name a single program or approved executable",
        ));
    }
    Ok(program)
}

fn validate_plugin_run_args(args: &[String]) -> IdeResult<()> {
    if args.len() > 256 || args.iter().any(|a| a.len() > 32768 || a.contains('\0')) {
        return Err(IdeError::invalid("invalid plugin run configuration arguments"));
    }
    Ok(())
}

pub(super) fn is_loader_env(name: &str) -> bool {
    ide_extension::is_code_injection_env(name)
        || matches!(name.to_ascii_uppercase().as_str(), "NODE_PATH" | "PYTHONPATH" | "RUBYLIB" | "PERL5LIB")
}

fn validate_plugin_run_env(env: &std::collections::BTreeMap<String, String>) -> IdeResult<()> {
    if env.len() > 64 {
        return Err(IdeError::invalid("at most 64 environment variables"));
    }
    for (name, value) in env {
        if name.is_empty() || name.len() > 256 || name.contains(['=', '\0']) || name.chars().any(char::is_whitespace) {
            return Err(IdeError::invalid(format!("{name:?} is not an environment variable name")));
        }
        if value.len() > 32768 || value.contains('\0') {
            return Err(IdeError::invalid(format!("the value of {name:?} is too long or holds a NUL")));
        }
        if inherited_env(name) || is_loader_env(name) {
            return Err(IdeError::invalid(format!(
                "environment variable {name:?} cannot override an inherited or loader variable"
            )));
        }
    }
    Ok(())
}

fn validate_plugin_cwd(
    root: &std::path::Path,
    cwd: Option<&ide_core::IpcPath>,
) -> IdeResult<Option<ide_core::IpcPath>> {
    let Some(path) = cwd.filter(|p| !p.as_os_str().is_empty()) else {
        return Ok(None);
    };
    let resolved = ide_plugin::resolve_in_root(root, &path.to_string_lossy()).map_err(IdeError::invalid)?;
    Ok(Some(resolved.into()))
}

fn parse_plugin_stop_command(line: &str) -> IdeResult<(String, Vec<String>)> {
    let trimmed = line.trim();
    if trimmed.is_empty() || trimmed.len() > 4096 || trimmed.contains(['\0', '\r', '\n']) {
        return Err(IdeError::invalid("invalid plugin stop command"));
    }
    let mut tokens = Vec::new();
    let mut current = String::new();
    let mut in_token = false;
    let mut quote: Option<char> = None;
    let mut chars = trimmed.chars().peekable();
    while let Some(c) = chars.next() {
        match quote {
            Some('\'') => {
                if c == '\'' {
                    quote = None;
                } else {
                    current.push(c);
                }
            }
            Some('"') => {
                if c == '"' {
                    quote = None;
                } else if c == '\\' {
                    if let Some(&next) = chars.peek()
                        && matches!(next, '"' | '\\')
                    {
                        current.push(chars.next().unwrap());
                    } else {
                        current.push('\\');
                    }
                } else {
                    current.push(c);
                }
            }
            None => {
                if c.is_ascii_whitespace() {
                    if in_token {
                        tokens.push(std::mem::take(&mut current));
                        in_token = false;
                    }
                } else if c == '\'' || c == '"' {
                    quote = Some(c);
                    in_token = true;
                } else if c == '\\' {
                    let Some(escaped) = chars.next() else {
                        return Err(IdeError::invalid("plugin stop command has a trailing backslash"));
                    };
                    current.push(escaped);
                    in_token = true;
                } else if "|&;<>$`()".contains(c) {
                    return Err(IdeError::invalid(
                        "plugin stop command must invoke a single executable without shell syntax",
                    ));
                } else {
                    current.push(c);
                    in_token = true;
                }
            }
            Some(_) => unreachable!(),
        }
    }
    if quote.is_some() {
        return Err(IdeError::invalid("plugin stop command has an unclosed quote"));
    }
    if in_token {
        tokens.push(current);
    }
    let Some((program, args)) = tokens.split_first() else {
        return Err(IdeError::invalid("plugin stop command has no program"));
    };
    let program = validate_plugin_program(program)?.to_owned();
    let args = args.to_vec();
    validate_plugin_run_args(&args)?;
    Ok((program, args))
}

fn format_stop_display(program: &str, args: &[String]) -> String {
    let quote = |s: &str| {
        if !s.is_empty() && s.chars().all(|c| c.is_ascii_alphanumeric() || "-_./:=@,+".contains(c)) {
            s.to_owned()
        } else {
            format!("'{}'", s.replace('\'', "'\\''"))
        }
    };
    let mut out = quote(program);
    for arg in args {
        out.push(' ');
        out.push_str(&quote(arg));
    }
    out
}

fn require_valid_debug_adapter(adapter: Option<String>) -> IdeResult<String> {
    let Some(adapter) = adapter.filter(|a| !a.is_empty()) else {
        return Err(IdeError::invalid("this configuration has no debugger"));
    };
    if adapter.len() > 128 || adapter.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err(IdeError::invalid("invalid debug adapter"));
    }
    Ok(adapter)
}

impl PluginHost {
    fn authorize_plugin_stop(
        self: &Arc<Self>,
        plugin: &str,
        root: &std::path::Path,
        stop_command: Option<&str>,
        has_target: bool,
    ) -> IdeResult<Option<ide_run::DirectStop>> {
        let Some(line) = stop_command.map(str::trim).filter(|s| !s.is_empty()) else {
            return Ok(None);
        };
        if has_target {
            return Err(IdeError::invalid(
                "custom stop commands are not supported for plugin configurations on a run target",
            ));
        }
        let (stop_program, stop_args) = parse_plugin_stop_command(line)?;
        let loaded = self.get(plugin)?;
        if !loaded.status().is_live() {
            return Err(IdeError::new(
                ide_core::error::ErrorKind::PermissionDenied,
                format!("plugin {plugin:?} is not enabled"),
            ));
        }
        let pinned = self.program_for_project(plugin, &stop_program, Some(root))?;
        let display = format_stop_display(&stop_program, &stop_args);
        let weak = Arc::downgrade(self);
        let plugin_id = plugin.to_owned();
        let program_name = stop_program;
        let project_root = root.to_path_buf();
        let verify: Arc<dyn Fn() -> Result<std::path::PathBuf, String> + Send + Sync> = Arc::new(move || {
            let Some(plugins) = weak.upgrade() else {
                return Err("plugin host is no longer available".into());
            };
            let loaded = plugins.get(&plugin_id).map_err(|e| e.to_string())?;
            if !loaded.status().is_live() {
                return Err(format!("plugin {plugin_id:?} is no longer enabled"));
            }
            plugins.program_for_project(&plugin_id, &program_name, Some(&project_root)).map_err(|e| e.to_string())
        });
        Ok(Some(ide_run::DirectStop { program: pinned, args: stop_args, display, verify: Some(verify) }))
    }

    /// Read the live plugin declaration, never a user-supplied params value or saved override.
    fn launch_built_declaration(
        &self,
        plugin: &str,
        id: &str,
        root: &std::path::Path,
    ) -> Option<ide_plugin::PluginRunConfiguration> {
        self.shared
            .run_configurations
            .read()
            .get(&(plugin.to_owned(), root.to_path_buf()))?
            .iter()
            .find(|c| c.id == id && matches!(&c.debugger, Some(ide_plugin::PluginDebugger::LaunchBuilt { .. })))
            .cloned()
    }

    fn authorize_launch_build(
        &self,
        root: &std::path::Path,
        plugin: &str,
        id: &str,
        config: &mut ide_run::RunConfig,
    ) -> IdeResult<()> {
        let declared = self
            .launch_built_declaration(plugin, id, root)
            .ok_or_else(|| IdeError::not_found("plugin build configuration is no longer available"))?;
        let Some(ide_plugin::PluginDebugger::LaunchBuilt { build, program, .. }) = declared.debugger else {
            return Err(IdeError::invalid("not a launch-built configuration"));
        };
        let workspace = self.shared.workspace().ok_or_else(IdeError::cancelled)?;
        if !workspace.trusted(root) || !self.get(plugin)?.status().is_live() {
            return Err(IdeError::new(
                ide_core::error::ErrorKind::PermissionDenied,
                "plugin or project is not trusted",
            ));
        }
        launch_built_path(root, &program, false).map_err(|e| IdeError::invalid(e.to_string()))?;
        validate_plugin_program(&build.program)?;
        validate_plugin_run_args(&build.args)?;
        config.env = declared.env.into_iter().collect();
        validate_plugin_run_env(&config.env)?;
        config.cwd = validate_plugin_cwd(root, Some(&root.join(declared.cwd.unwrap_or_default()).into()))?;
        config.command = self.program_for_project(plugin, &build.program, Some(root))?.to_string_lossy().into_owned();
        config.args = build.args;
        config.extras = Default::default();
        config.debug_adapter = None;
        config.is_test = false;
        config.detected = false;
        Ok(())
    }

    /// Authorizes a plugin-owned run configuration before `ProcessManager::start` (or remote target launch):
    /// requires the plugin to be live, checks its `process:` grant & executable pin, constrains env & cwd,
    /// and converts any `stop_command` into a shell-free re-verified [`ide_run::DirectStop`].
    pub(crate) fn authorize_run_config(
        self: &Arc<Self>,
        root: &std::path::Path,
        owner: &PluginRunConfigOwner,
        config: &mut ide_run::RunConfig,
    ) -> IdeResult<Option<ide_run::DirectStop>> {
        if let PluginRunConfigOwner::Detected { plugin, config_id } = owner
            && let Some(id) = config_id.strip_suffix(super::run_detectors::DEBUG_BUILD_SUFFIX)
        {
            self.authorize_launch_build(root, plugin, id, config)?;
            return Ok(None);
        }
        if config.is_test && config.extras.emulate_terminal {
            return Err(IdeError::invalid("test configurations cannot emulate a terminal"));
        }
        let has_target = config.extras.target.as_deref().is_some_and(|t| !t.is_empty());
        let plugin = match owner {
            PluginRunConfigOwner::CustomType { plugin, type_id } => {
                let loaded = self.get(plugin)?;
                if !loaded.status().is_live() {
                    return Err(IdeError::new(
                        ide_core::error::ErrorKind::PermissionDenied,
                        format!("plugin {plugin:?} is not enabled"),
                    ));
                }
                if !self.ui.items(super::ui_points::RUN_CONFIG_TYPES, Some(plugin)).iter().any(|i| i.key == *type_id) {
                    return Err(IdeError::not_found(format!(
                        "plugin {plugin:?} does not declare run configuration type {type_id:?}"
                    )));
                }
                let program = validate_plugin_program(&config.command)?.to_owned();
                validate_plugin_run_args(&config.args)?;
                validate_plugin_run_env(&config.env)?;
                if !has_target {
                    config.cwd = validate_plugin_cwd(root, config.cwd.as_ref())?;
                }
                let binary = self.program_for_project(plugin, &program, Some(root))?;
                config.command = if has_target { program } else { binary.to_string_lossy().into_owned() };
                config.detected = false;
                config.extras.params.remove("__pluginJavaDebug");
                config.extras.params.remove("__pluginDebug");
                plugin.as_str()
            }
            PluginRunConfigOwner::Detected { plugin, .. } => {
                if config.detected && config.id.starts_with(ide_run::EXTERNAL_PREFIX) {
                    let provider = self.run_detection();
                    let binary = provider
                        .launch(config)
                        .map_err(|e| IdeError::new(ide_core::error::ErrorKind::PermissionDenied, e))?;
                    config.command = if has_target {
                        provider
                            .detect(root)
                            .into_iter()
                            .find(|c| c.id == config.id)
                            .ok_or_else(|| IdeError::not_found("plugin configuration no longer available"))?
                            .command
                    } else {
                        binary.to_string_lossy().into_owned()
                    };
                    config.detected = false;
                } else {
                    let loaded = self.get(plugin)?;
                    if !loaded.status().is_live() {
                        return Err(IdeError::new(
                            ide_core::error::ErrorKind::PermissionDenied,
                            format!("plugin {plugin:?} is not enabled"),
                        ));
                    }
                    let program = validate_plugin_program(&config.command)?.to_owned();
                    validate_plugin_run_args(&config.args)?;
                    validate_plugin_run_env(&config.env)?;
                    if !has_target {
                        config.cwd = validate_plugin_cwd(root, config.cwd.as_ref())?;
                    }
                    let binary = self.program_for_project(plugin, &program, Some(root))?;
                    config.command = if has_target { program } else { binary.to_string_lossy().into_owned() };
                    config.detected = false;
                }
                plugin.as_str()
            }
        };
        let stop = self.authorize_plugin_stop(plugin, root, config.extras.stop_command.as_deref(), has_target)?;
        config.extras.stop_command = None;
        Ok(stop)
    }

    /// Resolve the built artifact after the successful build, not during detection.
    pub(crate) fn resolve_launch_built_program(
        &self,
        client: &str,
        config: &ide_run::RunConfig,
    ) -> IdeResult<std::path::PathBuf> {
        let Some(PluginRunConfigOwner::Detected { plugin, config_id }) = plugin_run_config_owner(config)? else {
            return Err(IdeError::invalid("not a launch-built configuration"));
        };
        let root = self.shared.project_of(client).ok_or_else(|| IdeError::invalid("no project"))?;
        let declared = self
            .launch_built_declaration(&plugin, &config_id, &root)
            .ok_or_else(|| IdeError::not_found("plugin debug configuration is no longer available"))?;
        let Some(ide_plugin::PluginDebugger::LaunchBuilt { program, .. }) = declared.debugger else {
            return Err(IdeError::invalid("not a launch-built configuration"));
        };
        launch_built_path(&root, &program, true).map_err(|e| IdeError::invalid(e.to_string()))
    }

    /// Rechecks the owned configuration's program before Debug and every IDE rerun.
    pub fn prepare_debug_run(&self, client: &str, mut config: ide_run::RunConfig) -> IdeResult<ide_run::RunConfig> {
        let Some(owner) = plugin_run_config_owner(&config)? else {
            return Err(IdeError::invalid("not a plugin configuration"));
        };
        let workspace = self.shared.workspace().ok_or_else(IdeError::cancelled)?;
        let project_root = self.shared.project_of(client);
        match owner {
            PluginRunConfigOwner::Detected { plugin, config_id } => {
                let owned = workspace
                    .run_configuration(client, &plugin, &config_id)
                    .map_err(|e| IdeError::invalid(e.to_string()))?;
                let loaded = self.get(&plugin)?;
                if !loaded.status().is_live() {
                    return Err(IdeError::new(
                        ide_core::error::ErrorKind::PermissionDenied,
                        format!("plugin {plugin:?} is not enabled"),
                    ));
                }
                if let Some(root) = project_root.as_deref()
                    && let Some(declared) = self.launch_built_declaration(&plugin, &config_id, root)
                {
                    let Some(ide_plugin::PluginDebugger::LaunchBuilt { build, program, args }) = declared.debugger
                    else {
                        return Err(IdeError::invalid("not a launch-built configuration"));
                    };
                    if !workspace.trusted(root) {
                        return Err(IdeError::new(
                            ide_core::error::ErrorKind::PermissionDenied,
                            "project is not trusted",
                        ));
                    }
                    if config.extras.target.as_ref().or(owned.extras.target.as_ref()).is_some_and(|t| !t.is_empty()) {
                        return Err(IdeError::invalid("debugging this target is not supported"));
                    }
                    self.program_for_project(&plugin, &declared.program, Some(root))?;
                    self.program_for_project(&plugin, &build.program, Some(root))?;
                    launch_built_path(root, &program, false).map_err(|e| IdeError::invalid(e.to_string()))?;
                    config.command = root.join(&program).to_string_lossy().into_owned();
                    config.args = args;
                    config.env = declared.env.into_iter().collect();
                    validate_plugin_run_env(&config.env)?;
                    config.cwd = validate_plugin_cwd(root, Some(&root.join(declared.cwd.unwrap_or_default()).into()))?;
                    config.extras = Default::default();
                    config
                        .extras
                        .params
                        .insert(super::run_detectors::DEBUG_BUILD.into(), serde_json::to_string(&build).unwrap());
                    config.debug_adapter = Some("codelldb".into());
                    config.detected = false;
                    return Ok(config);
                }
                if config.extras.target.is_none() {
                    config.extras.target = owned.extras.target.clone();
                }
                if config.extras.target.as_ref().is_some_and(|t| !t.is_empty()) {
                    return Err(IdeError::invalid("debugging this target is not supported"));
                }
                let adapter = require_valid_debug_adapter(config.debug_adapter.take().or(owned.debug_adapter))?;
                let pinned_owned = self.program_for_project(&plugin, &owned.command, project_root.as_deref());
                let program = if config.command.is_empty()
                    || config.command == owned.command
                    || pinned_owned.as_ref().is_ok_and(|p| std::path::Path::new(&config.command) == p.as_path())
                {
                    owned.command
                } else {
                    validate_plugin_program(&config.command)?.to_owned()
                };
                validate_plugin_run_args(&config.args)?;
                validate_plugin_run_env(&config.env)?;
                if let Some(root) = project_root.as_deref() {
                    config.cwd = validate_plugin_cwd(root, config.cwd.as_ref())?;
                }
                config.command = self
                    .program_for_project(&plugin, &program, project_root.as_deref())?
                    .to_string_lossy()
                    .into_owned();
                config.debug_adapter = Some(adapter);
            }
            PluginRunConfigOwner::CustomType { plugin, type_id } => {
                let root = project_root.ok_or_else(|| IdeError::invalid("no project in this window"))?;
                if !workspace.trusted(&root) {
                    return Err(IdeError::new(ide_core::error::ErrorKind::PermissionDenied, "project is not trusted"));
                }
                let loaded = self.get(&plugin)?;
                if !loaded.status().is_live() {
                    return Err(IdeError::new(
                        ide_core::error::ErrorKind::PermissionDenied,
                        format!("plugin {plugin:?} is not enabled"),
                    ));
                }
                let decl = self
                    .ui
                    .items(super::ui_points::RUN_CONFIG_TYPES, Some(&plugin))
                    .into_iter()
                    .find(|i| i.key == type_id)
                    .ok_or_else(|| {
                        IdeError::not_found(format!(
                            "plugin {plugin:?} does not declare run configuration type {type_id:?}"
                        ))
                    })?;
                if config.extras.target.as_ref().is_some_and(|t| !t.is_empty()) {
                    return Err(IdeError::invalid("debugging this target is not supported"));
                }
                let fallback_adapter = decl.decl.get("debugAdapter").and_then(|v| v.as_str()).map(str::to_owned);
                let adapter = require_valid_debug_adapter(config.debug_adapter.take().or(fallback_adapter))?;
                let program = validate_plugin_program(&config.command)?.to_owned();
                validate_plugin_run_args(&config.args)?;
                validate_plugin_run_env(&config.env)?;
                config.cwd = validate_plugin_cwd(&root, config.cwd.as_ref())?;
                config.command =
                    self.program_for_project(&plugin, &program, Some(&root))?.to_string_lossy().into_owned();
                config.debug_adapter = Some(adapter);
            }
        }
        config.extras.stop_command = None;
        config.extras.emulate_terminal = false;
        config.detected = false;
        Ok(config)
    }
}

impl PluginHost {
    /// The process an `attach-child` configuration's debugger attaches to: the first Attach to
    /// Process candidate of its kind that `run` (a run of this configuration) started, waited
    /// for while the run lasts, up to a minute. Only the run's own descendants are candidates.
    pub fn debug_attach_target(
        &self,
        host: &crate::Host,
        client: &str,
        config: &str,
        run: ide_core::RunId,
    ) -> IdeResult<ide_dap::attach::AttachableProcess> {
        use super::run_detectors::{DEBUG_ATTACH, DEBUG_ATTACH_CONTAINS};
        let Some((plugin, id)) = config.strip_prefix(ide_run::EXTERNAL_PREFIX).and_then(|s| s.split_once(':')) else {
            return Err(IdeError::invalid("not a plugin configuration"));
        };
        let workspace = self.shared.workspace().ok_or_else(IdeError::cancelled)?;
        let owned = workspace.run_configuration(client, plugin, id).map_err(|e| IdeError::invalid(e.to_string()))?;
        let kind = owned
            .extras
            .params
            .get(DEBUG_ATTACH)
            .filter(|k| ATTACH_KINDS.contains(&k.as_str()))
            .ok_or_else(|| IdeError::invalid("this configuration does not attach to a process"))?
            .clone();
        let contains = owned.extras.params.get(DEBUG_ATTACH_CONTAINS).cloned();
        let deadline = Instant::now() + Duration::from_secs(60);
        loop {
            let info = crate::ops::run::run_list(host).into_iter().find(|r| r.id == run && r.config_id == owned.id);
            let Some(pid) = info.as_ref().filter(|r| r.running).and_then(|r| r.pid) else {
                return Err(IdeError::not_found("the run ended before a process to debug started"));
            };
            let found = ide_dap::attach::attachable_descendants(pid)?.into_iter().find(|p| {
                serde_json::to_value(p.kind).ok().and_then(|v| v.as_str().map(|k| k == kind)) == Some(true)
                    && contains.as_ref().is_none_or(|t| p.command_line.contains(t.as_str()))
            });
            if let Some(process) = found {
                return Ok(process);
            }
            if Instant::now() >= deadline {
                return Err(IdeError::not_found(format!("no {kind} process started by the run within a minute")));
            }
            std::thread::sleep(Duration::from_millis(500));
        }
    }
}

/// Internal launch metadata; it is ignored after the original operation finishes.
pub(super) const RUN_OPERATION: &str = "plugin.operation";
impl PluginHost {
    pub(crate) fn run_operation_sink(
        self: &Arc<Self>,
        client: &str,
        project_root: &std::path::Path,
        config: &mut ide_run::RunConfig,
        previous: Arc<dyn ide_core::EventSink>,
    ) -> IdeResult<(Arc<dyn ide_core::EventSink>, bool, Option<ide_run::DirectStop>)> {
        let Some(id) = config.extras.params.get(RUN_OPERATION).cloned() else {
            return Ok((previous, false, None));
        };
        let origin = self.shared.operations.lock().get(&id).and_then(|op| {
            if op.client != client {
                return None;
            }
            let OperationKind::Run { configuration, program, .. } = &op.kind else { return None };
            (configuration == &config.id).then(|| (op.plugin.clone(), op.root.clone(), program.clone()))
        });
        let Some((plugin, root, program)) = origin else {
            return Ok((previous, false, None));
        };
        if !matches!(plugin_run_config_owner(config)?, Some(PluginRunConfigOwner::Detected { plugin: owner, .. }) if owner == plugin)
            || root.as_deref().is_some_and(|root| root != project_root)
        {
            return Err(IdeError::invalid("plugin operation does not match its run configuration"));
        }
        let loaded = self.get(&plugin)?;
        if !loaded.status().is_live() {
            return Err(IdeError::new(
                ide_core::error::ErrorKind::PermissionDenied,
                format!("plugin {plugin:?} is not enabled"),
            ));
        }
        let has_target = config.extras.target.as_deref().is_some_and(|t| !t.is_empty());
        validate_plugin_run_args(&config.args)?;
        validate_plugin_run_env(&config.env)?;
        if !has_target {
            config.cwd = validate_plugin_cwd(project_root, config.cwd.as_ref())?;
        }
        let binary = self.program_for_project(&plugin, &program, root.as_deref())?;
        config.command = if has_target { program } else { binary.to_string_lossy().into_owned() };
        config.detected = false;
        let stop = self.authorize_plugin_stop(
            &plugin,
            root.as_deref().unwrap_or(project_root),
            config.extras.stop_command.as_deref(),
            has_target,
        )?;
        config.extras.stop_command = None;
        let (weak, client) = (Arc::downgrade(self), client.to_owned());
        let wrapped = Arc::new(move |event: ide_core::IdeEvent| {
            if let ide_core::IdeEvent::RunExited { code, .. } = &event
                && let Some(plugins) = weak.upgrade()
            {
                let stopped = plugins.shared.operations.lock().get(&id).is_some_and(|op| op.closed);
                plugins.finish_operation(&client, &id, *code, stopped);
            }
            previous.emit(event);
        });
        Ok((wrapped, true, stop))
    }
    pub(crate) fn run_operation_started(&self, client: &str, operation: &str, run: ide_core::RunId) {
        let started = {
            let mut ops = self.shared.operations.lock();
            ops.get_mut(operation)
                .filter(|op| op.client == client && matches!(op.kind, OperationKind::Run { .. }))
                .and_then(|op| {
                    op.run = Some(run);
                    let OperationKind::Run { config, debug, .. } = &op.kind else { return None };
                    Some((op.plugin.clone(), config.clone(), *debug))
                })
        };
        if let Some((plugin, config, debug)) = started {
            self.emit_run_started_if_wanted(&plugin, client, operation.to_owned(), config, debug);
        }
    }

    /// Associates a started plugin-run id with buffered pre-start `run-output` chunks.
    pub(crate) fn run_output_started_event(
        &self,
        client: &str,
        run_id: String,
        config_id: Option<String>,
        stream: String,
        text: String,
    ) {
        self.post_events(
            Some(client),
            vec![WorkbenchEvent::RunOutput(ide_plugin::RunOutputEvent { run_id, config_id, stream, text })],
        );
    }

    pub(crate) fn run_operation_stopped(&self, run: ide_core::RunId) {
        for op in self.shared.operations.lock().values_mut().filter(|op| op.run == Some(run)) {
            op.closed = true;
        }
        if let Some(active) = self.shared.active_plugin_runs.lock().get_mut(&run) {
            active.killed = true;
        }
    }

    pub(crate) fn has_run_output_subscribers(&self) -> bool {
        let subs = self.shared.subscriptions.lock();
        self.plugins
            .read()
            .values()
            .any(|plugin| Self::wants(plugin, super::EventKind::RunOutput, subs.kinds.get(plugin.id())))
    }

    /// Zero-overhead unless a plugin subscribed to `run-output`: forwards process output
    /// unchanged and streams capped stdout/stderr/system chunks once `started` sets `run_id`.
    pub(crate) fn wrap_run_output(
        self: &Arc<Self>,
        client: &str,
        config_id: &str,
        on_output: crate::ops::Emit<ide_run::OutputChunk>,
    ) -> (crate::ops::Emit<ide_run::OutputChunk>, Option<PluginRunOutputHandle>) {
        if !self.has_run_output_subscribers() {
            return (on_output, None);
        }
        let state = Arc::new(parking_lot::Mutex::new(RunOutputBuffer::default()));
        let handle = PluginRunOutputHandle {
            weak: Arc::downgrade(self),
            client: client.to_owned(),
            config_id: config_id.to_owned(),
            state: state.clone(),
        };
        let sender = handle.clone();
        let wrapped: crate::ops::Emit<ide_run::OutputChunk> = Arc::new(move |chunk| {
            on_output(chunk.clone());
            sender.push_chunk(chunk);
        });
        (wrapped, Some(handle))
    }

    /// Zero-overhead unless a plugin subscribed to `run-output`: forwards debug console output
    /// events unchanged and streams capped `DebugEvent::Output` chunks to subscribers.
    pub(crate) fn wrap_debug_output_sink(
        self: &Arc<Self>,
        client: &str,
        config_id: Option<String>,
        previous: ide_core::SharedSink,
    ) -> ide_core::SharedSink {
        if !self.has_run_output_subscribers() {
            return previous;
        }
        let weak = Arc::downgrade(self);
        let client = client.to_owned();
        Arc::new(move |event: ide_core::IdeEvent| {
            if let ide_core::IdeEvent::Debug {
                session,
                event: ide_core::event::DebugEvent::Output { category, output },
            } = &event
                && !output.is_empty()
                && let Some(host) = weak.upgrade()
            {
                let clipped = PluginRunOutputHandle::clip_chunk(output.clone());
                host.run_output_started_event(
                    &client,
                    plugin_debug_id(*session),
                    config_id.clone(),
                    category.clone(),
                    clipped,
                );
            }
            previous.emit(event);
        })
    }

    fn emit_run_started_if_wanted(&self, plugin_id: &str, client: &str, id: String, config: String, debug: bool) {
        let Some(plugin) = self.plugins.read().get(plugin_id).cloned() else { return };
        let wanted = {
            let subs = self.shared.subscriptions.lock();
            Self::wants(&plugin, super::EventKind::RunStarted, subs.kinds.get(plugin_id))
        };
        if wanted {
            self.post_owned_event(
                plugin_id,
                client,
                WorkbenchEvent::RunStarted(ide_plugin::RunStarted { id, config, debug }),
            );
        }
    }

    fn owner_plugin_and_config(owner: &PluginRunConfigOwner, config: &ide_run::RunConfig) -> (String, String) {
        match owner {
            PluginRunConfigOwner::Detected { plugin, config_id } => (plugin.clone(), config_id.clone()),
            PluginRunConfigOwner::CustomType { plugin, .. } => (plugin.clone(), config.id.clone()),
        }
    }

    /// Wraps `previous` so user-launched plugin runs emit `run-exited` if subscribed.
    pub(crate) fn user_run_exit_sink(
        self: &Arc<Self>,
        client: &str,
        owner: &PluginRunConfigOwner,
        config: &ide_run::RunConfig,
        previous: Arc<dyn ide_core::EventSink>,
    ) -> Arc<dyn ide_core::EventSink> {
        let (plugin_id, config_id) = Self::owner_plugin_and_config(owner, config);
        let weak = Arc::downgrade(self);
        let client = client.to_owned();
        Arc::new(move |event: ide_core::IdeEvent| {
            if let ide_core::IdeEvent::RunExited { run, code } = &event
                && let Some(plugins) = weak.upgrade()
            {
                let active = plugins.shared.active_plugin_runs.lock().remove(run);
                let (cfg, killed) = match active {
                    Some(a) => (a.config, a.killed),
                    None => (config_id.clone(), false),
                };
                // Plugins built for an older API only see `run-exited` for runs they started.
                if let Some(plugin) = plugins
                    .plugins
                    .read()
                    .get(&plugin_id)
                    .filter(|p| p.manifest().needs_api("user-launched `run-exited`", 21).is_ok())
                    .cloned()
                {
                    let wanted = {
                        let subs = plugins.shared.subscriptions.lock();
                        Self::wants(&plugin, super::EventKind::RunExited, subs.kinds.get(&plugin_id))
                    };
                    if wanted {
                        plugins.post_owned_event(
                            &plugin_id,
                            &client,
                            WorkbenchEvent::RunExited(ide_plugin::RunExited {
                                id: plugin_run_id(*run),
                                config: cfg,
                                status: *code,
                                killed,
                            }),
                        );
                    }
                }
            }
            previous.emit(event);
        })
    }

    /// Records a user-launched plugin run as active and emits `run-started` if subscribed.
    pub(crate) fn user_run_started(
        &self,
        client: &str,
        owner: &PluginRunConfigOwner,
        config: &ide_run::RunConfig,
        run_id: ide_core::RunId,
        debug: bool,
    ) {
        let (plugin, cfg) = Self::owner_plugin_and_config(owner, config);
        self.shared.active_plugin_runs.lock().insert(
            run_id,
            ActivePluginRun {
                plugin: plugin.clone(),
                client: client.to_owned(),
                config: cfg.clone(),
                run_id,
                killed: false,
            },
        );
        self.emit_run_started_if_wanted(&plugin, client, plugin_run_id(run_id), cfg, debug);
    }

    /// Authorizes reading a log file for `plugin_id` in `project_root` via either
    /// `project.read` (inside the project) or an active `fs.read:<dir>` grant.
    /// Returns `(resolved_path, exists)`.
    pub(crate) fn authorize_run_log_read(
        &self,
        plugin_id: &str,
        project_root: &std::path::Path,
        asked: &str,
    ) -> IdeResult<(std::path::PathBuf, bool)> {
        if asked.trim().is_empty() || asked.contains('\0') {
            return Err(IdeError::invalid("invalid log file path"));
        }
        let loaded = self.get(plugin_id)?;
        if !loaded.status().is_live() {
            return Err(IdeError::new(
                ide_core::error::ErrorKind::PermissionDenied,
                format!("plugin {plugin_id:?} is not enabled"),
            ));
        }
        let grant = self.ledger.lock().get(&loaded.subject()).cloned();
        let Some(grant) = grant.filter(|g| g.confirmed) else {
            return Err(IdeError::new(
                ide_core::error::ErrorKind::PermissionDenied,
                format!("plugin {plugin_id:?} is not confirmed"),
            ));
        };
        if grant.has(&ide_extension::Capability::ProjectRead) {
            if let Ok(existing) = ide_plugin::resolve_in_root(project_root, asked) {
                return Ok((existing, true));
            }
            if let Ok(missing) = ide_plugin::resolve_writable_in_root(project_root, asked) {
                return Ok((missing, false));
            }
        }
        let mut read_caps: Vec<ide_extension::Capability> = loaded
            .manifest()
            .capabilities
            .all()
            .filter(|c| matches!(c, ide_extension::Capability::FsRead(_)) && grant.has(c))
            .cloned()
            .collect();
        if loaded.manifest().capabilities.all().any(|c| matches!(c, ide_extension::Capability::FsReadSetting(_))) {
            let api = super::api::PluginApi { pkg: loaded.pkg.clone(), shared: self.shared.clone() };
            read_caps.extend(
                api.approved_setting_fs_paths(&loaded.subject())
                    .into_iter()
                    .filter(|(cap, _)| grant.has(cap))
                    .map(|(_, path)| path),
            );
        }
        if !read_caps.is_empty() {
            match ide_plugin::resolve_granted(&read_caps, asked) {
                Ok(real) => return Ok((real, true)),
                Err(ide_plugin::Refusal::Denied(cap)) => {
                    return Err(IdeError::new(ide_core::error::ErrorKind::PermissionDenied, format!("denied {cap}")));
                }
                Err(ide_plugin::Refusal::Invalid(_) | ide_plugin::Refusal::NotFound(_)) => {
                    let write_caps: Vec<_> = read_caps
                        .iter()
                        .filter_map(|c| match c {
                            ide_extension::Capability::FsRead(p) => Some(ide_extension::Capability::FsWrite(p.clone())),
                            _ => None,
                        })
                        .collect();
                    if let Ok(missing) = ide_plugin::resolve_writable(&write_caps, asked) {
                        return Ok((missing, false));
                    }
                }
            }
        }
        Err(IdeError::new(
            ide_core::error::ErrorKind::PermissionDenied,
            format!("plugin {plugin_id:?} lacks project.read or fs.read permission for {asked}"),
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn launch(
        env: Vec<(&str, &str)>,
        debugger: Option<ide_plugin::PluginDebugger>,
    ) -> ide_plugin::PluginRunConfiguration {
        ide_plugin::PluginRunConfiguration {
            id: "app".into(),
            name: "App".into(),
            program: "tool".into(),
            env: env.into_iter().map(|(k, v)| (k.into(), v.into())).collect(),
            debugger,
            ..Default::default()
        }
    }

    #[test]
    fn configurations_only_add_environment_variables() {
        let root = std::env::temp_dir();
        let ok = |c| validate_configurations(&root, &[c]).is_ok();
        assert!(ok(launch(vec![("OPENIDEA_TEST_NEW_VARIABLE", "1")], None)));
        let (inherited, _) = std::env::vars().next().expect("the test runs with an environment");
        assert!(!ok(launch(vec![(inherited.as_str(), "x")], None)));
        assert!(!ok(launch(vec![("A_B", "1"), ("A_B", "2")], None)));
        for name in ["", "A=B", "A\0"] {
            assert!(!ok(launch(vec![(name, "1")], None)), "{name:?}");
        }
        assert!(!ok(launch(vec![("OPENIDEA_TEST_NUL", "a\0")], None)));
        let many: Vec<_> = (0..65).map(|i| (format!("OPENIDEA_TEST_{i}"), String::new())).collect();
        let mut config = launch(vec![], None);
        config.env = many;
        assert!(!ok(config));
    }

    #[test]
    fn configurations_name_a_language_or_an_attach_to_process_kind() {
        use ide_plugin::PluginDebugger::{AttachChild, Launch};
        let root = std::env::temp_dir();
        let ok = |d| validate_configurations(&root, &[launch(vec![], Some(d))]).is_ok();
        assert!(ok(Launch { language: "csharp".into() }));
        assert!(!ok(Launch { language: String::new() }));
        assert!(!ok(Launch { language: "c sharp".into() }));
        for kind in ATTACH_KINDS {
            assert!(ok(AttachChild { kind: kind.into(), command_contains: None }), "{kind}");
        }
        assert!(ok(AttachChild { kind: "java".into(), command_contains: None }));
        assert!(!ok(AttachChild { kind: "ruby".into(), command_contains: None }));
        assert!(ok(AttachChild { kind: "dotnet".into(), command_contains: Some("Worker.dll".into()) }));
        assert!(!ok(AttachChild { kind: "dotnet".into(), command_contains: Some(String::new()) }));
    }

    #[test]
    fn launch_built_validates_the_compiler_and_project_relative_artifact() {
        let root = tempfile::tempdir().unwrap();
        let make = |compiler: &str, program: &str| {
            launch(
                vec![],
                Some(ide_plugin::PluginDebugger::LaunchBuilt {
                    build: ide_plugin::DebugBuildCommand { program: compiler.into(), args: vec!["build".into()] },
                    program: program.into(),
                    args: vec![],
                }),
            )
        };
        assert!(validate_configurations(root.path(), &[make("c3c", "build/app")]).is_ok());
        assert!(validate_configurations(root.path(), &[make("c3c", "../app")]).is_err());
        assert!(validate_configurations(root.path(), &[make("c3c", "/bin/app")]).is_err());
        assert!(validate_configurations(root.path(), &[make("c3c && sh", "build/app")]).is_err());
        assert!(launch_built_path(root.path(), "build/app", true).is_err());
        std::fs::create_dir(root.path().join("build")).unwrap();
        std::fs::write(root.path().join("build/app"), "artifact").unwrap();
        assert_eq!(
            launch_built_path(root.path(), "build/app", true).unwrap(),
            ide_core::canonicalize(root.path().join("build/app")).unwrap()
        );
    }

    #[cfg(unix)]
    #[test]
    fn launch_built_rechecks_final_symlinks_after_build() {
        let root = tempfile::tempdir().unwrap();
        let other = tempfile::tempdir().unwrap();
        let outside = other.path().join("app");
        std::fs::write(&outside, "outside").unwrap();
        assert!(launch_built_path(root.path(), "app", false).is_ok());
        std::os::unix::fs::symlink(outside, root.path().join("app")).unwrap();
        assert!(launch_built_path(root.path(), "app", true).is_err());
        assert!(launch_built_path(root.path(), "app", false).is_err());
    }

    #[test]
    fn configurations_reject_pty_on_test_configurations() {
        let root = std::env::temp_dir();
        let mut c = launch(vec![], None);
        c.output_mode = ide_plugin::PluginOutputMode::Pty;
        assert!(validate_configurations(&root, std::slice::from_ref(&c)).is_ok());
        c.test = true;
        assert!(validate_configurations(&root, std::slice::from_ref(&c)).is_err());
        c.output_mode = ide_plugin::PluginOutputMode::Pipes;
        assert!(validate_configurations(&root, &[c]).is_ok());
    }

    #[test]
    fn plugin_stop_command_parser_rejects_shell_syntax() {
        assert_eq!(parse_plugin_stop_command("catalina stop").unwrap(), ("catalina".into(), vec!["stop".into()]));
        let program = if cfg!(windows) { r"C:\tomcat\bin\catalina.bat" } else { "/opt/tomcat/bin/catalina" };
        assert_eq!(
            parse_plugin_stop_command(&format!(r#""{program}" stop --force 'now'"#)).unwrap(),
            (program.into(), vec!["stop".into(), "--force".into(), "now".into()])
        );
        for bad in [
            "",
            "   ",
            "tool; touch /tmp/x",
            "tool | cat",
            "tool && id",
            "tool $(id)",
            "tool `id`",
            "tool > out.txt",
            "tool\nrm -rf /",
            "./bin/tool stop",
            "\"unclosed stop",
        ] {
            assert!(parse_plugin_stop_command(bad).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn plugin_run_env_rejects_inherited_and_loader_vars() {
        use std::collections::BTreeMap;
        assert!(validate_plugin_run_env(&BTreeMap::from([("APP_PORT".into(), "8080".into())])).is_ok());
        for bad in ["LD_PRELOAD", "ld_library_path", "DYLD_INSERT_LIBRARIES", "DYLD_LIBRARY_PATH"] {
            assert!(validate_plugin_run_env(&BTreeMap::from([(bad.into(), "/tmp/evil.so".into())])).is_err(), "{bad}");
        }
        let (inherited, _) = std::env::vars().next().expect("inherited env");
        assert!(validate_plugin_run_env(&BTreeMap::from([(inherited, "x".into())])).is_err());
    }

    #[test]
    fn run_output_chunk_clips_on_utf8_boundary_and_debug_sink_fast_path_passes_through() {
        let mut s = "a".repeat(MAX_RUN_OUTPUT_CHUNK_BYTES - 1);
        s.push('é'); // 2-byte UTF-8 crossing MAX_RUN_OUTPUT_CHUNK_BYTES
        let clipped = PluginRunOutputHandle::clip_chunk(s);
        assert_eq!(clipped.len(), MAX_RUN_OUTPUT_CHUNK_BYTES - 1);
        assert!(std::str::from_utf8(clipped.as_bytes()).is_ok());
    }
}
