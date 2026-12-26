//! Project file index readiness, not frontend navigation-batch readiness.
//!
//! A scan can finish before its project is inserted (and a remote server can
//! get its plugin packages even later). The event pump observes the last
//! successful settled revision directly, so a subscribing plugin can catch up
//! without racing project construction or package sync. There is no filesystem
//! work here; no subscriber means no project scan even of this small list.
use super::{Batches, EventQueue, LoadedPlugin, PluginHost, WorkbenchEvent, api, event_paths};
use ide_core::ipc_path::to_ipc;
use ide_plugin::EventKind;
use parking_lot::Mutex;
use std::path::{Path, PathBuf};
use std::sync::{Arc, atomic::Ordering};
use std::time::Instant;

/// A revision is claimed while its notification is being queued. Every
/// dispatch-abort path (including a stopped actor dropping the job) releases
/// the claim. Once the handler starts, keep it for dedup across idle reclaim.
pub(super) struct IndexClaim {
    batches: Arc<Mutex<Batches>>,
    project: String,
    root: PathBuf,
    revision: u64,
    token: Arc<()>,
    delivered: bool,
}

impl IndexClaim {
    fn new(plugin: &LoadedPlugin, root: &Path, revision: u64) -> Option<Self> {
        let project = to_ipc(root);
        let mut batches = plugin.batches.lock();
        if batches.index_settled.get(&project).is_some_and(|(last, _)| *last >= revision) {
            return None;
        }
        let token = Arc::new(());
        batches.index_settled.insert(project.clone(), (revision, token.clone()));
        Some(Self {
            batches: plugin.batches.clone(),
            project,
            root: root.to_owned(),
            revision,
            token,
            delivered: false,
        })
    }

    pub(super) fn belongs_to(&self, plugin: &LoadedPlugin) -> bool {
        Arc::ptr_eq(&self.batches, &plugin.batches) && self.current()
    }

    pub(super) fn current(&self) -> bool {
        self.batches
            .lock()
            .index_settled
            .get(&self.project)
            .is_some_and(|(revision, token)| *revision == self.revision && Arc::ptr_eq(token, &self.token))
    }

    pub(super) fn root(&self) -> &Path {
        &self.root
    }

    pub(super) fn delivered(&mut self) {
        self.delivered = true;
    }
}

impl Drop for IndexClaim {
    fn drop(&mut self) {
        if !self.delivered {
            let mut batches = self.batches.lock();
            if batches
                .index_settled
                .get(&self.project)
                .is_some_and(|(revision, token)| *revision == self.revision && Arc::ptr_eq(token, &self.token))
            {
                batches.index_settled.remove(&self.project);
            }
        }
    }
}

impl PluginHost {
    pub(super) fn deliver_settled_indexes(&self, now: Instant) -> bool {
        let subscriptions = self.shared.subscriptions.lock().clone();
        let plugins: Vec<_> = self
            .plugins
            .read()
            .values()
            .filter(|p| Self::wants(p, EventKind::IndexSettled, subscriptions.kinds.get(p.id())))
            .cloned()
            .collect();
        if plugins.is_empty() {
            return false;
        }
        let Some(workspace) = self.shared.workspace() else { return false };
        let indexes = workspace.settled_indexes();
        let mut changed = false;
        for (root, client, revision) in indexes {
            let project = to_ipc(&root);
            for plugin in &plugins {
                if !self.enabled_for_project(plugin, Some(&root)) || !plugin.meta.lock().pending.is_empty() {
                    continue;
                }
                self.delivering.fetch_add(1, Ordering::SeqCst);
                // Claim once across concurrent flushes, but release if delivery
                // never reaches the handler (permission, activation, closed actor).
                let Some(claim) = IndexClaim::new(plugin, &root, revision) else {
                    self.delivering.fetch_sub(1, Ordering::SeqCst);
                    continue;
                };
                changed |= self.deliver(
                    plugin.id(),
                    Some(client.clone()),
                    EventQueue {
                        since: now,
                        last_event: now,
                        events: vec![WorkbenchEvent::IndexSettled { project: project.clone(), revision }],
                        files_source: None,
                    },
                    None,
                    Some(claim),
                );
                self.delivering.fetch_sub(1, Ordering::SeqCst);
            }
        }
        changed
    }
}

/// Checked both before posting and at the actor boundary (a window can switch
/// to another project, or a new scan start, while an earlier batch is running).
/// A rejected event never enters the handler and its claim drops, allowing
/// the event pump to catch up to the project's current settled state.
pub(super) fn still_current(
    shared: &api::Shared,
    plugin: &LoadedPlugin,
    client: Option<&str>,
    project: &str,
    revision: u64,
    subscriptions: &event_paths::Subscriptions,
) -> bool {
    let current = client.and_then(|client| shared.workspace()?.settled_index_of(client, plugin.id()));
    let wanted = PluginHost::wants(plugin, EventKind::IndexSettled, subscriptions.kinds.get(plugin.id()));
    wanted && current.is_some_and(|(root, value)| to_ipc(&root) == project && value == revision)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{Host, HostConfig};
    use ide_plugin::Invocation;
    use std::{sync::Arc, time::Duration};

    const WAIT: Duration = Duration::from_secs(30);
    const ID: &str = "test.index-settled";

    fn fixture() -> std::path::PathBuf {
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../ide-plugin/tests/fixtures/index-settled")
    }

    fn host_plugins(host: &Arc<Host>, dir: &Path) -> Arc<PluginHost> {
        let plugins = Arc::new(
            PluginHost::new(dir.join("plugins"), Arc::new(|_: Option<&str>, _| {}), Default::default()).unwrap(),
        );
        plugins.set_workspace(Some(Arc::new(super::super::HostWorkspace(Arc::downgrade(host)))));
        plugins.set_project_policy(Arc::new(|_| true));
        host.set_plugin_host(&plugins);
        plugins
    }

    fn recorded(plugins: &PluginHost) -> Vec<serde_json::Value> {
        let output = plugins.run_command(ID, "events", None, Invocation::default()).unwrap();
        output.map(|s| serde_json::from_str(&s).unwrap()).unwrap_or_default()
    }

    fn flush(plugins: &PluginHost) {
        plugins.flush_events();
        assert!(plugins.wait_events(WAIT), "index event did not finish");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn startup_before_install_rescan_and_reopen_are_project_scoped() {
        let tmp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(tmp.path()).unwrap();
        let first = base.join("first");
        let other = base.join("other");
        for (root, name) in [(&first, "first.idx"), (&other, "other.idx")] {
            std::fs::create_dir(root).unwrap();
            std::fs::write(root.join(name), "def example").unwrap();
        }
        let host = Arc::new(Host::new(HostConfig::for_test(&base)));
        let a = host.open_project("a", &first).unwrap();
        let b = host.open_project("b", &other).unwrap();
        assert!(a.index.wait_idle(WAIT));
        assert!(b.index.wait_idle(WAIT));

        // Startup may complete before plugins load; also remote package sync does
        // exactly that. A document-indexer subscriber still receives both projects.
        let plugins = host_plugins(&host, &base);
        plugins.install_from_dir(&fixture(), &super::super::Consent::all()).unwrap();
        flush(&plugins);
        let seen = recorded(&plugins);
        assert_eq!(seen.len(), 2, "{seen:?}");
        assert!(
            seen.contains(&serde_json::json!({"project": to_ipc(&first), "files": [to_ipc(&first.join("first.idx"))]}))
        );
        assert!(
            seen.contains(&serde_json::json!({"project": to_ipc(&other), "files": [to_ipc(&other.join("other.idx"))]}))
        );
        flush(&plugins);
        assert_eq!(recorded(&plugins), seen, "same revision must not repeat");
        host.open_project("second-view", &first).unwrap();
        flush(&plugins);
        assert_eq!(recorded(&plugins), seen, "a second window is not a new index");
        host.close_project("second-view");
        flush(&plugins);
        assert_eq!(recorded(&plugins), seen, "closing one view must not reset the project's delivery");

        // Change scope to bring in another root: this performs an actual full rescan.
        let extra = base.join("extra");
        std::fs::create_dir(&extra).unwrap();
        std::fs::write(first.join("rescanned.idx"), "def new").unwrap();
        assert!(a.index.set_scope(vec![extra], vec![]));
        assert!(a.index.wait_idle(WAIT));
        flush(&plugins);
        let seen = recorded(&plugins);
        assert_eq!(seen.len(), 3, "{seen:?}");
        assert_eq!(seen[2]["project"], to_ipc(&first));
        assert!(
            seen[2]["files"].as_array().unwrap().contains(&serde_json::json!(to_ipc(&first.join("rescanned.idx"))))
        );

        // Close all views then reopen the same path: a new index incarnation.
        host.close_project("a");
        drop(a);
        let added_while_closed = first.join("reopened.idx");
        std::fs::write(&added_while_closed, "def reopened").unwrap();
        let reopened = host.open_project("a", &first).unwrap();
        assert!(reopened.index.wait_idle(WAIT));
        flush(&plugins);
        let reopened_events = recorded(&plugins);
        assert_eq!(reopened_events.len(), 4, "{reopened_events:?}");
        assert_eq!(reopened_events[3]["project"], to_ipc(&first));
        assert!(
            reopened_events[3]["files"].as_array().unwrap().contains(&serde_json::json!(to_ipc(&added_while_closed)))
        );
        flush(&plugins);
        assert_eq!(recorded(&plugins), reopened_events, "same reopened revision must not repeat");
        host.close_project("a");
        host.close_project("b");
        host.shutdown().await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn stale_window_claim_is_released_for_the_project_still_open_elsewhere() {
        let tmp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(tmp.path()).unwrap();
        let root = base.join("first");
        let other = base.join("other");
        std::fs::create_dir(&root).unwrap();
        std::fs::create_dir(&other).unwrap();
        let host = Arc::new(Host::new(HostConfig::for_test(&base)));
        let first = host.open_project("main", &root).unwrap();
        host.open_project("second", &root).unwrap();
        assert!(first.index.wait_idle(WAIT));
        let plugins = host_plugins(&host, &base);
        plugins.install_from_dir(&fixture(), &super::super::Consent::all()).unwrap();

        let revision = first.index.settled_revision().unwrap();
        let plugin = plugins.get(ID).unwrap();
        // Model a pending event for main while it switches projects before
        // the actor takes the call. The other window still owns the old index.
        let claim = IndexClaim::new(&plugin, &root, revision).unwrap();
        let switched = host.open_project("main", &other).unwrap();
        assert!(switched.index.wait_idle(WAIT));
        let subs = plugins.shared.subscriptions.lock().clone();
        assert!(!still_current(&plugins.shared, &plugin, Some("main"), &to_ipc(&root), revision, &subs));
        drop(claim);
        assert!(!plugin.batches.lock().index_settled.contains_key(&to_ipc(&root)));
        flush(&plugins);
        let events = recorded(&plugins);
        assert_eq!(events.len(), 2, "{events:?}");
        assert!(events.contains(&serde_json::json!({"project":to_ipc(&root), "files": []})));
        assert!(events.contains(&serde_json::json!({"project":to_ipc(&other), "files": []})));
        host.close_project("main");
        host.close_project("second");
        host.shutdown().await;
    }

    #[test]
    fn released_125_guest_can_ignore_the_new_other_event() {
        let tmp = tempfile::tempdir().unwrap();
        let plugins =
            PluginHost::new(tmp.path().join("plugins"), Arc::new(|_: Option<&str>, _| {}), Default::default()).unwrap();
        let old = fixture().with_file_name("input-method-api125");
        plugins.install_from_dir(&old, &super::super::Consent::all()).unwrap();
        let id = "test.input-method";
        let plugin = plugins.get(id).unwrap();
        let (actor, _) = plugins.ensure_active(&plugin, None).unwrap();
        actor
            .call(None, |runtime| {
                runtime.handle_events(
                    vec![
                        WorkbenchEvent::IndexSettled { project: "/p".into(), revision: 1 },
                        WorkbenchEvent::InputMethodChanged(ide_plugin::InputMethodChangedEvent {
                            language: "CN".into(),
                            hkl: "00000804".into(),
                            ime_open: true,
                        }),
                    ],
                    Invocation::default(),
                )
            })
            .unwrap();
        let output = plugins.run_command(id, "drain", None, Invocation::default()).unwrap().unwrap();
        assert_eq!(serde_json::from_str::<serde_json::Value>(&output).unwrap()["language"], "CN");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn capability_and_frontend_spoof_are_rejected() {
        let tmp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(tmp.path()).unwrap();
        let root = base.join("project");
        std::fs::create_dir(&root).unwrap();
        std::fs::write(root.join("example.idx"), "def example").unwrap();
        let host = Arc::new(Host::new(HostConfig::for_test(&base)));
        let p = host.open_project("main", &root).unwrap();
        assert!(p.index.wait_idle(WAIT));
        let plugins = host_plugins(&host, &base);
        plugins.install_from_dir(&fixture(), &super::super::Consent::default()).unwrap();
        flush(&plugins);
        assert!(recorded(&plugins).is_empty(), "events capability must be granted");
        plugins.grant(ID, &super::super::Consent::all()).unwrap();
        let plugin = plugins.get(ID).unwrap();
        // Even if events is allowed, another grant can still be pending.
        plugin.meta.lock().pending.push(ide_extension::Capability::ProjectRead);
        flush(&plugins);
        assert!(!plugin.batches.lock().index_settled.contains_key(&to_ipc(&root)));
        plugin.meta.lock().pending.clear();
        // A dispatch claim whose job is never posted must also be released.
        let revision = p.index.settled_revision().unwrap();
        let old = IndexClaim::new(&plugin, &root, revision).unwrap();
        plugin.batches.lock().index_settled.clear();
        let next = IndexClaim::new(&plugin, &root, revision).unwrap();
        drop(old);
        assert!(next.current(), "dropping an old claim must not erase a replacement of the same revision");
        drop(next);
        assert!(!plugin.batches.lock().index_settled.contains_key(&to_ipc(&root)));
        flush(&plugins);
        let observed = recorded(&plugins);
        assert_eq!(observed.len(), 1);
        let revision = p.index.settled_revision().unwrap();
        plugins.post_window_events(
            "main",
            vec![WorkbenchEvent::IndexSettled { project: to_ipc(&root), revision }],
            None,
        );
        flush(&plugins);
        assert_eq!(recorded(&plugins), observed, "only host-generated readiness is trusted");
        host.close_project("main");
        host.shutdown().await;
    }
}
