//! Calls between plugins (API 1.27): which APIs a plugin may use, the permission each one
//! needs, and the call itself.

use super::{LoadedPlugin, PluginEvent, PluginHost, PluginStatus, api, explain_capabilities};
use ide_core::{CancellationToken, IdeError, error::ErrorKind};
use ide_extension::ledger::Grant;
use ide_extension::{
    ApiTerms, Capability, CapabilityApi, CapabilityInfo, Dependency, ExportDecl, Manifest, Node, Package, reaches,
};
use ide_plugin::{ApiCall, GuestError, HostError, Invocation};
use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;
use std::sync::Arc;
use std::sync::mpsc::{RecvTimeoutError, sync_channel};
use std::time::{Duration, Instant};

/// Most bytes of params in one call.
const MAX_PARAMS: usize = 1 << 20;

/// An API a plugin lists under `apis`, exposed by a plugin that is installed.
pub(super) struct ApiLink {
    pub id: String,
    pub optional: bool,
    pub terms: ApiTerms,
    shown: CapabilityApi,
}

impl ApiLink {
    fn new(id: &str, dep: &Dependency, provider: &Manifest, export: &ExportDecl) -> Self {
        Self {
            id: id.to_owned(),
            optional: dep.optional,
            terms: export.terms(),
            shown: CapabilityApi { plugin: provider.name.clone(), description: export.description.clone() },
        }
    }

    pub fn capability(&self) -> Capability {
        Capability::PluginApi(self.id.clone())
    }

    fn info(&self, granted: bool) -> CapabilityInfo {
        CapabilityInfo {
            risk: self.terms.risk,
            api: Some(self.shown.clone()),
            ..CapabilityInfo::new(&self.capability(), self.optional, granted)
        }
    }
}

pub(super) fn terms(links: &[ApiLink]) -> BTreeMap<String, ApiTerms> {
    links.iter().map(|link| (link.id.clone(), link.terms.clone())).collect()
}

/// The permission questions about APIs, for callers whose answer is missing.
#[derive(Default)]
pub(super) struct Questions {
    /// Plugins to ask about at the next flush.
    due: BTreeSet<String>,
    /// (caller, API, its terms) asked this session: closing the dialog is not asked again.
    asked: BTreeSet<(String, String, ApiTerms)>,
}

impl PluginHost {
    /// Lets the plugins of this host call each other: calls come from their own threads.
    pub fn connect_plugins(self: &Arc<Self>) {
        *self.shared.host.write() = Arc::downgrade(self);
    }

    /// The APIs `manifest` can be given: those of the plugins in `with` (packages about to be
    /// installed) and of the installed ones, in a version it accepts, unless the plugin that
    /// exposes one depends on it in turn.
    pub(super) fn api_links(&self, manifest: &Manifest, with: &[Package]) -> Vec<ApiLink> {
        if manifest.depends.iter().all(|dep| dep.apis.is_empty()) {
            return Vec::new();
        }
        let installed: Vec<Arc<LoadedPlugin>> = self.plugins.read().values().filter(|p| !p.invalid).cloned().collect();
        let mut manifests: BTreeMap<&str, &Manifest> = installed.iter().map(|p| (p.id(), p.manifest())).collect();
        manifests.extend(with.iter().map(|p| (p.id(), &*p.manifest)));
        manifests.insert(&manifest.id, manifest);
        let nodes: Vec<Node<'_>> = manifests
            .values()
            .map(|m| Node { id: &m.id, version: &m.version, depends: &m.depends, enabled: true })
            .collect();
        let mut links = Vec::new();
        for dep in &manifest.depends {
            let Some(provider) = manifests.get(dep.id.as_str()).filter(|p| dep.accepts(&p.version)) else { continue };
            if dep.apis.is_empty() || reaches(&nodes, &dep.id, &manifest.id) {
                continue;
            }
            for (api, version) in &dep.apis {
                if let Some(export) = provider.exports.iter().find(|e| e.id == *api && e.satisfies(version)) {
                    links.push(ApiLink::new(api, dep, provider, export));
                }
            }
        }
        links
    }

    /// Every permission of `pkg` with whether `grant` gives it: the declared ones, those its
    /// contributions bring (`derived`) and the APIs it calls.
    pub(super) fn capabilities_of(
        &self,
        pkg: &Package,
        derived: &[Capability],
        links: &[ApiLink],
        grant: Option<&Grant>,
    ) -> Vec<CapabilityInfo> {
        let apis = terms(links);
        let granted = |cap: &Capability| grant.is_some_and(|g| g.confirmed && g.allows(cap, &apis));
        let mut out: Vec<_> = pkg
            .manifest
            .capabilities_with_contributions(derived)
            .map(|(cap, optional)| CapabilityInfo::new(cap, optional, granted(cap)))
            .collect();
        out.extend(links.iter().map(|link| link.info(granted(&link.capability()))));
        super::annotate_java_agent_vm_options(&mut out, &pkg.manifest);
        explain_capabilities(&mut out, pkg);
        out
    }

    /// Remembers to ask about the APIs of `plugin` the user has not answered for: the plugin
    /// exposing one was just installed, or updated to do more. Not for a plugin the user has
    /// not confirmed yet, which asks for everything at once.
    pub(super) fn note_unanswered_apis(&self, plugin: &LoadedPlugin, links: &[ApiLink]) {
        // On a remote host the desktop is who asks, and sends the answers.
        if links.is_empty() || !self.owns_secrets {
            return;
        }
        let Some(grant) = self.ledger.lock().get(&plugin.subject()).filter(|g| g.confirmed).cloned() else { return };
        let apis = terms(links);
        let mut questions = self.api_questions.lock();
        for link in links {
            let cap = link.capability();
            if !grant.allows(&cap, &apis)
                && !(link.optional && grant.declined.contains(&cap.to_string()))
                && questions.asked.insert((plugin.id().to_owned(), link.id.clone(), link.terms.clone()))
            {
                questions.due.insert(plugin.id().to_owned());
            }
        }
    }

    /// Shows the permission dialog of the plugins noted above. Later, when an install or
    /// another change is under way: it may bring the answer.
    pub(super) fn ask_about_apis(&self) {
        if self.api_questions.lock().due.is_empty() {
            return;
        }
        let Some(_guard) = self.lifecycle.try_lock() else { return };
        for id in std::mem::take(&mut self.api_questions.lock().due) {
            let Ok(info) = self.info_of(&id) else { continue };
            let open = |c: &CapabilityInfo| c.api.is_some() && !c.granted;
            if (info.status.is_live() || info.status == PluginStatus::NeedsConsent)
                && info.capabilities.iter().any(open)
            {
                self.emit(None, PluginEvent::ConsentRequested { plugin_id: id, capabilities: info.capabilities });
            }
        }
    }

    /// Calls `method` of `api` for the plugin `caller`.
    #[allow(clippy::too_many_arguments)]
    pub(super) fn call_plugin_api(
        self: Arc<Self>,
        caller: &str,
        invocation: &Invocation,
        root: &Path,
        api: &str,
        method: &str,
        params: Option<String>,
        cancel: &CancellationToken,
        timeout: Duration,
    ) -> Result<String, HostError> {
        let deadline = Instant::now() + timeout;
        let plugin = self.get(caller).map_err(|_| HostError::Cancelled)?;
        let denied = || HostError::Denied(Capability::PluginApi(api.to_owned()).to_string());
        let missing = |why: &str| HostError::NotFound(format!("{api} {why}"));

        let manifest = plugin.manifest();
        let dep = manifest.depends.iter().find(|dep| dep.apis.contains_key(api)).ok_or_else(denied)?;
        if !self.shared.workspace().is_some_and(|w| w.trusted(root)) {
            return Err(HostError::Denied("project is not trusted".into()));
        }
        let provider = self
            .get(&dep.id)
            .ok()
            .filter(|p| matches!(p.status(), PluginStatus::Active | PluginStatus::Inactive))
            .filter(|p| self.enabled_for_project(p, Some(root)))
            .ok_or_else(|| missing(&format!("is not available: {} is not running", dep.id)))?;
        let links = self.api_links(manifest, &[]);
        let export = links
            .iter()
            .find(|link| link.id == api)
            .and_then(|link| provider.manifest().exports.iter().find(|e| e.id == link.id))
            .ok_or_else(|| missing(&format!("is not available in {} {}", dep.id, provider.manifest().version)))?;
        if !export.methods.iter().any(|m| m == method) {
            return Err(missing(&format!("has no method {method:?}")));
        }
        let allowed = self
            .ledger
            .lock()
            .get(&plugin.subject())
            .is_some_and(|g| g.confirmed && g.allows(&Capability::PluginApi(api.to_owned()), &terms(&links)));
        if !allowed {
            return Err(denied());
        }
        if let Some(params) = &params {
            if params.len() > MAX_PARAMS {
                return Err(HostError::Invalid("params exceed 1 MiB".into()));
            }
            serde_json::from_str::<serde::de::IgnoredAny>(params)
                .map_err(|e| HostError::Invalid(format!("params are not JSON: {e}")))?;
        }
        let mut chain = invocation.command_chain.clone();
        chain.push(caller.to_owned());
        if chain.contains(&dep.id) {
            // It waits for this very call: a command it ran leads here.
            return Err(HostError::Invalid(format!("{} is waiting for this call", dep.id)));
        }
        let call = ApiCall {
            caller: caller.to_owned(),
            root: root.to_path_buf(),
            api: api.to_owned(),
            method: method.to_owned(),
            params,
            granted: self.granted_while_answering(&provider, export),
        };
        let invocation =
            Invocation { command_chain: chain, workspace_root: Some(root.to_path_buf()), ..Invocation::default() };
        // Not on this thread, the calling plugin's own: starting the other plugin can take the
        // lifecycle lock (an update that fails to start is rolled back), and whoever holds it
        // may be waiting for this plugin to stop.
        let (reply, answer) = sync_channel(1);
        let (id, token) = (dep.id.clone(), cancel.clone());
        std::thread::Builder::new()
            .name("plugin-api-call".into())
            .spawn(move || {
                let budget = deadline.saturating_duration_since(Instant::now());
                let result = self.code_call_with_budget(
                    &id,
                    invocation,
                    "answering another plugin",
                    Some(&token),
                    Some(budget),
                    move |rt, inv| rt.api_call(&call, inv),
                );
                let _ = reply.send(result);
            })
            .map_err(|e| HostError::Failed(e.to_string()))?;
        loop {
            match answer.recv_timeout(Duration::from_millis(20)) {
                Ok(result) => return result.map_err(call_failed)?.map_err(api_error),
                Err(RecvTimeoutError::Timeout) if cancel.is_cancelled() => return Err(HostError::Cancelled),
                Err(RecvTimeoutError::Timeout) if Instant::now() < deadline => {}
                Err(RecvTimeoutError::Timeout) => {
                    return Err(HostError::Failed(format!("{} did not answer {api} in time", provider.id())));
                }
                Err(RecvTimeoutError::Disconnected) => {
                    return Err(HostError::Failed(format!("{} stopped while answering {api}", provider.id())));
                }
            }
        }
    }

    /// The capabilities `export` lists under `uses`, as far as the user granted them to its plugin.
    fn granted_while_answering(&self, plugin: &LoadedPlugin, export: &ExportDecl) -> Vec<Capability> {
        let granted = plugin.meta.lock().granted.clone();
        let mut out: Vec<Capability> =
            export.uses.iter().filter(|cap| granted.iter().any(|g| g.covers(cap))).cloned().collect();
        if out.iter().any(|cap| matches!(cap, Capability::NetSetting { .. } | Capability::FsReadSetting(_))) {
            let api = api::PluginApi { pkg: plugin.pkg.clone(), shared: self.shared.clone() };
            let hosts = api.approved_setting_hosts(&plugin.subject());
            out.extend(hosts.into_iter().filter(|(cap, _)| export.uses.contains(cap)).map(|(_, host)| host));
            let paths = api.approved_setting_fs_paths(&plugin.subject());
            out.extend(paths.into_iter().filter(|(cap, _)| export.uses.contains(cap)).map(|(_, path)| path));
        }
        out
    }
}

/// The other plugin could not be started, crashed or ran out of time.
fn call_failed(e: IdeError) -> HostError {
    match e.kind {
        ErrorKind::Cancelled => HostError::Cancelled,
        _ => HostError::Failed(e.message),
    }
}

/// The API's own answer, passed on as it is.
fn api_error(e: GuestError) -> HostError {
    match e {
        GuestError::Denied(cap) => HostError::Denied(cap),
        GuestError::Stale => HostError::Stale,
        GuestError::NotFound(m) => HostError::NotFound(m),
        GuestError::Invalid(m) => HostError::Invalid(m),
        GuestError::Cancelled => HostError::Cancelled,
        GuestError::Failed(m) => HostError::Failed(m),
    }
}
