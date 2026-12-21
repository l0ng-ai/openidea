//! One background JDT builder per overlapping physical workspace on a host.
//! Windows keep their own documents and language-service settings. An explicit
//! build borrows the output directories from the background builder instead of
//! letting two Eclipse workspaces write them at the same time.

use crate::server::{Running, Server};
use ide_core::{CancellationToken, IdeError, IdeResult, ServerId};
use parking_lot::Mutex;
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;
use std::sync::{Arc, Weak};
use std::time::Duration;
use tokio::sync::Notify;

#[derive(Default)]
pub struct JavaBuildCoordinator {
    state: Mutex<State>,
    changed: Notify,
}

type Instance = (ServerId, u64);

#[derive(Default)]
struct State {
    entries: Vec<Entry>,
    builds: Vec<Build>,
}

struct Entry {
    instance: Instance,
    server: Weak<Server>,
    roots: Vec<PathBuf>,
}

struct Build {
    instance: Instance,
    roots: Vec<PathBuf>,
}

fn intersections<'a>(a: &'a [PathBuf], b: &'a [PathBuf]) -> impl Iterator<Item = &'a Path> {
    a.iter().flat_map(move |a| {
        b.iter().filter_map(move |b| {
            if a.starts_with(b) {
                Some(a.as_path())
            } else if b.starts_with(a) {
                Some(b.as_path())
            } else {
                None
            }
        })
    })
}

impl State {
    /// Keep the first live writer. A broader, later workspace is still useful for
    /// analysis; an explicit build in it can borrow the overlapping writer's turn.
    fn update_owners(&self) -> Vec<(Arc<Server>, u64, Vec<PathBuf>)> {
        let mut writers: Vec<&Entry> = Vec::new();
        let mut paused = Vec::new();
        for entry in &self.entries {
            let Some(server) = entry.server.upgrade() else { continue };
            let shadowed = writers.iter().any(|writer| intersections(&writer.roots, &entry.roots).next().is_some());
            if !shadowed {
                writers.push(entry);
            }
            let borrowed = self.builds.iter().find(|build| {
                build.instance != entry.instance && intersections(&build.roots, &entry.roots).next().is_some()
            });
            let suspended = shadowed || borrowed.is_some();
            let previous = server.java_coordinated_autobuild_suspended.swap(suspended, Ordering::SeqCst);
            if previous != suspended {
                if let Some(run) = server.initialized_gen(entry.instance.1) {
                    let settings = crate::handler::all_settings(&server.effective_config());
                    if let Err(error) =
                        run.peer.notify("workspace/didChangeConfiguration", json!({ "settings": settings }))
                    {
                        tracing::debug!(%error, "jdtls: updating coordinated autobuild");
                    }
                }
                if suspended && let Some(build) = borrowed {
                    let roots = intersections(&build.roots, &entry.roots).map(Path::to_path_buf).collect();
                    paused.push((server, entry.instance.1, roots));
                }
            }
        }
        paused
    }
}

impl JavaBuildCoordinator {
    pub(crate) async fn register(
        self: &Arc<Self>,
        server: &Arc<Server>,
        generation: u64,
        roots: Vec<PathBuf>,
        cancel: &CancellationToken,
    ) -> IdeResult<Registration> {
        let roots = roots.into_iter().map(|p| ide_core::canonicalize(&p).unwrap_or(p)).collect::<Vec<_>>();
        let instance = (server.id, generation);
        loop {
            let changed = self.changed.notified();
            tokio::pin!(changed);
            changed.as_mut().enable();
            {
                let mut state = self.state.lock();
                if !state.builds.iter().any(|build| intersections(&build.roots, &roots).next().is_some()) {
                    state.entries.retain(|entry| entry.instance.0 != server.id && entry.server.strong_count() != 0);
                    state.entries.push(Entry { instance, server: Arc::downgrade(server), roots });
                    state.update_owners();
                    return Ok(Registration { coordinator: self.clone(), instance });
                }
            }
            crate::jdtls::cancellable_wait(cancel, changed).await?;
        }
    }

    pub(crate) async fn acquire(
        self: &Arc<Self>,
        server: &Server,
        generation: u64,
        cancel: &CancellationToken,
    ) -> IdeResult<BuildPermit> {
        let instance = (server.id, generation);
        let (permit, paused) = loop {
            let changed = self.changed.notified();
            tokio::pin!(changed);
            changed.as_mut().enable();
            {
                let mut state = self.state.lock();
                let roots = state
                    .entries
                    .iter()
                    .find(|entry| entry.instance == instance)
                    .ok_or_else(|| IdeError::unavailable("Java workspace stopped before building"))?
                    .roots
                    .clone();
                if !state.builds.iter().any(|build| intersections(&build.roots, &roots).next().is_some()) {
                    state.builds.push(Build { instance, roots: roots.clone() });
                    let permit = BuildPermit { coordinator: self.clone(), instance, roots, outstanding: None };
                    break (permit, state.update_owners());
                }
            }
            crate::jdtls::cancellable_wait(cancel, changed).await?;
        };

        // Configuration stops scheduling new automatic builds. The classpath
        // request takes the Eclipse project scheduling rule, draining a build
        // already in progress before the borrower touches the same outputs.
        for (writer, generation, roots) in paused {
            let run = tokio::select! {
                ready = crate::jdtls::cancellable_wait(cancel, writer.wait_ready(Duration::from_secs(240))) => ready?,
                retired = self.wait_retired((writer.id, generation), cancel) => {
                    retired?;
                    continue;
                }
            };
            let Some(run) = run.filter(|run| run.generation == generation) else {
                if !writer.is_live(generation) {
                    self.wait_retired((writer.id, generation), cancel).await?;
                    continue;
                }
                return Err(IdeError::unavailable("Overlapping Java workspace is still starting; retry the build"));
            };
            if crate::java_project::reports_import(&writer) {
                let ready = crate::jdtls::cancellable_wait(
                    cancel,
                    tokio::time::timeout(Duration::from_secs(240), writer.wait_java_ready(generation)),
                )
                .await?;
                if !matches!(ready, Ok(true)) {
                    if !writer.is_live(generation) {
                        self.wait_retired((writer.id, generation), cancel).await?;
                        continue;
                    }
                    return Err(IdeError::unavailable(
                        "Overlapping Java workspace is still importing; retry the build",
                    ));
                }
            }
            let result = crate::jdtls::cancellable_wait(cancel, drain(&run, &roots, Some(cancel.clone()))).await?;
            if let Err(error) = result {
                if writer.is_live(generation) {
                    return Err(error);
                }
                self.wait_retired((writer.id, generation), cancel).await?;
            }
        }
        Ok(permit)
    }

    /// Stopping changes the server status before its JVM has released the
    /// output files. Wait for reaping, not merely for the transport to close.
    async fn wait_retired(&self, instance: Instance, cancel: &CancellationToken) -> IdeResult<()> {
        let wait = async {
            loop {
                let changed = self.changed.notified();
                tokio::pin!(changed);
                changed.as_mut().enable();
                if !self.state.lock().entries.iter().any(|entry| entry.instance == instance) {
                    return;
                }
                changed.await;
            }
        };
        crate::jdtls::cancellable_wait(cancel, tokio::time::timeout(Duration::from_secs(240), wait))
            .await?
            .map_err(|_| IdeError::unavailable("Overlapping Java workspace has not stopped; retry the build"))
    }
}

/// Query the project's classpaths under its Eclipse scheduling rule. An
/// ancestor can contain multiple Maven projects, and need not itself be a Java
/// project. Check the actual imported projects rather than the directory alone.
async fn drain(run: &Running, roots: &[PathBuf], cancel: Option<CancellationToken>) -> IdeResult<()> {
    let command = |name: &str, args: Value| {
        let cancel = cancel.clone();
        let peer = run.peer.clone();
        let params = json!({"command": name, "arguments": args});
        async move {
            tokio::time::timeout(
                Duration::from_secs(240),
                peer.request::<_, Value>("workspace/executeCommand", params, cancel),
            )
            .await
            .map_err(|_| IdeError::unavailable("Overlapping Java workspace is still building; retry the build"))?
            .map_err(|e| crate::rpc_err("jdtls", "workspace/executeCommand", e))
        }
    };
    let projects = command("java.project.getAll", json!([])).await?;
    let paths = match projects.as_array() {
        Some(projects) => projects
            .iter()
            .filter_map(Value::as_str)
            .filter_map(crate::jdtls::project_path)
            .map(|p| ide_core::canonicalize(&p).unwrap_or(p))
            .filter(|p| roots.iter().any(|root| p.starts_with(root)))
            .collect::<Vec<_>>(),
        None => roots.to_vec(),
    };
    for project in paths {
        command("java.project.getClasspaths", json!([crate::path_to_uri_string(&project), "{\"scope\":\"runtime\"}"]))
            .await?;
    }
    Ok(())
}

/// Owned by the actual server instance until its JVM exits, not by the window.
/// Closing the first window promotes the next compatible background writer.
pub(crate) struct Registration {
    coordinator: Arc<JavaBuildCoordinator>,
    instance: Instance,
}

impl Drop for Registration {
    fn drop(&mut self) {
        self.coordinator.retire(self.instance.0, self.instance.1);
    }
}

pub(crate) struct BuildPermit {
    coordinator: Arc<JavaBuildCoordinator>,
    instance: Instance,
    roots: Vec<PathBuf>,
    outstanding: Option<Running>,
}

impl BuildPermit {
    pub(crate) fn started(&mut self, run: &Running) {
        self.outstanding = Some(run.clone());
    }

    pub(crate) fn finished(&mut self) {
        self.outstanding = None;
    }
}

impl JavaBuildCoordinator {
    pub(crate) fn retire(&self, server: ServerId, generation: u64) {
        let mut state = self.state.lock();
        state.entries.retain(|entry| entry.instance != (server, generation));
        state.update_owners();
        self.changed.notify_waiters();
    }

    fn release(&self, instance: Instance) {
        let mut state = self.state.lock();
        state.builds.retain(|build| build.instance != instance);
        state.update_owners();
        self.changed.notify_waiters();
    }
}

impl Drop for BuildPermit {
    fn drop(&mut self) {
        let overlapping = {
            let state = self.coordinator.state.lock();
            state.builds.iter().find(|build| build.instance == self.instance).is_some_and(|build| {
                state.entries.iter().any(|entry| {
                    entry.instance != self.instance && intersections(&build.roots, &entry.roots).next().is_some()
                })
            })
        };
        if let Some(run) = self.outstanding.take().filter(|_| overlapping) {
            // A cancelled JSON-RPC request can return before Eclipse stops the
            // compiler. Don't re-enable another writer until its scheduling
            // rule is free, even if the outer future was dropped.
            let coordinator = self.coordinator.clone();
            let instance = self.instance;
            let roots = std::mem::take(&mut self.roots);
            tokio::spawn(async move {
                if drain(&run, &roots, None).await.is_err() {
                    run.peer.kill();
                    run.peer.exited().await;
                }
                coordinator.release(instance);
            });
        } else {
            self.coordinator.release(self.instance);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ide_core::LanguageId;
    use ide_language::LanguageServerConfig;

    fn server(root: &Path) -> Arc<Server> {
        let cfg: LanguageServerConfig = serde_json::from_value(json!({"name": "jdtls", "command": "jdtls"})).unwrap();
        Arc::new(Server::new(cfg, root.to_path_buf(), LanguageId::new("java")))
    }

    fn suspended(server: &Server) -> bool {
        server.java_coordinated_autobuild_suspended.load(Ordering::SeqCst)
    }

    #[tokio::test]
    async fn overlapping_windows_have_one_background_writer_and_promote_on_close() {
        let tmp = tempfile::tempdir().unwrap();
        let parent = tmp.path().join("parent");
        let child = parent.join("child");
        let independent = tmp.path().join("independent");
        std::fs::create_dir_all(&child).unwrap();
        std::fs::create_dir_all(&independent).unwrap();
        let (a, b, c) = (server(&parent), server(&child), server(&independent));
        let coordinator = Arc::new(JavaBuildCoordinator::default());
        let cancel = CancellationToken::new();
        let a_reg = coordinator.register(&a, 1, vec![parent], &cancel).await.unwrap();
        let _b_reg = coordinator.register(&b, 1, vec![child], &cancel).await.unwrap();
        let _c_reg = coordinator.register(&c, 1, vec![independent], &cancel).await.unwrap();
        assert!(!suspended(&a));
        assert!(suspended(&b));
        assert!(!suspended(&c));
        drop(a_reg);
        assert!(!suspended(&b));
    }

    #[tokio::test]
    async fn explicit_builds_of_overlapping_workspaces_wait_but_disjoint_builds_do_not() {
        let tmp = tempfile::tempdir().unwrap();
        let parent = tmp.path().join("parent");
        let child = parent.join("child");
        let independent = tmp.path().join("independent");
        std::fs::create_dir_all(&child).unwrap();
        std::fs::create_dir_all(&independent).unwrap();
        let (a, b, c) = (server(&parent), server(&child), server(&independent));
        let coordinator = Arc::new(JavaBuildCoordinator::default());
        let cancel = CancellationToken::new();
        let _a_reg = coordinator.register(&a, 1, vec![parent], &cancel).await.unwrap();
        let _b_reg = coordinator.register(&b, 1, vec![child], &cancel).await.unwrap();
        let _c_reg = coordinator.register(&c, 1, vec![independent], &cancel).await.unwrap();
        let _a_build = coordinator.acquire(&a, 1, &cancel).await.unwrap();
        let _c_build = coordinator.acquire(&c, 1, &cancel).await.unwrap();
        assert!(tokio::time::timeout(Duration::from_millis(20), coordinator.acquire(&b, 1, &cancel)).await.is_err());
        assert!(suspended(&b));
        let stopped = CancellationToken::new();
        stopped.cancel();
        assert!(coordinator.acquire(&b, 1, &stopped).await.is_err());
    }
}
