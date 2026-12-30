//! An embedded Game View is a page in the project's own Creator instance.
//! It has a different preload, output directory and DAP transport from a browser preview.

use super::super::CocosGameView;
use super::*;
use parking_lot::Mutex;
use std::{path::PathBuf, sync::Weak, time::Instant};
use tokio::sync::{Mutex as AsyncMutex, OwnedMutexGuard};

pub(in crate::ops::debug) mod attach;
mod cdp;
mod creator;
#[cfg(test)]
mod tests;

impl CocosGameView {
    fn status(state: &str, editor: Option<&Path>) -> Self {
        Self { state: state.to_owned(), editor_path: editor.map(to_ipc), target: None }
    }
}

// The process may take a while to appear after spawn. Keep a reservation until
// we have seen the instance or the same startup deadline as the picker expires.
static STARTS: Mutex<BTreeMap<String, Option<Instant>>> = Mutex::new(BTreeMap::new());

struct Starting {
    key: String,
    spawned: bool,
}

impl Starting {
    fn reserve(key: &str) -> Option<Self> {
        let mut starts = STARTS.lock();
        starts.retain(|_, until| until.is_none_or(|end| end > Instant::now()));
        if starts.contains_key(key) {
            return None;
        }
        starts.insert(key.to_owned(), None);
        Some(Self { key: key.to_owned(), spawned: false })
    }

    fn spawned(mut self) {
        let duration = Duration::from_millis(config().game_view.startup_timeout_ms);
        STARTS.lock().insert(self.key.clone(), Some(Instant::now() + duration));
        self.spawned = true;
    }

    fn pending(key: &str) -> bool {
        STARTS.lock().get(key).is_some_and(|until| until.is_none_or(|end| end > Instant::now()))
    }

    fn observed(key: &str) {
        let mut starts = STARTS.lock();
        if matches!(starts.get(key), Some(Some(_))) {
            starts.remove(key);
        }
    }
}

impl Drop for Starting {
    fn drop(&mut self) {
        if !self.spawned {
            STARTS.lock().remove(&self.key);
        }
    }
}

enum Inspection {
    Running(creator::Instance),
    Status(&'static str, Option<PathBuf>),
}

fn inspect(project: &crate::Project, executable: Option<String>) -> IdeResult<Inspection> {
    use creator::FindError;
    if !eligible(project) {
        return Err(IdeError::invalid("Open a trusted local Cocos Creator project to debug Game View"));
    }
    if !cfg!(windows) {
        return Ok(Inspection::Status("unsupported", None));
    }
    let root = &project.root;
    let key = to_ipc(root).to_ascii_lowercase();
    let reservation = if executable.is_some() {
        let Some(guard) = Starting::reserve(&key) else {
            return Ok(Inspection::Status("waiting", None));
        };
        Some(guard)
    } else {
        None
    };
    match creator::find(root) {
        Err(error) => {
            let state = match error {
                #[cfg(windows)]
                FindError::Ambiguous => "ambiguous",
                FindError::Unsupported => "unsupported",
                #[cfg(windows)]
                FindError::Unavailable => "unavailable",
            };
            Ok(Inspection::Status(state, None))
        }
        Ok(Some(instance)) => {
            Starting::observed(&key);
            if instance.port.is_none() {
                return Ok(Inspection::Status("needsRestart", Some(instance.executable)));
            }
            Ok(Inspection::Running(instance))
        }
        Ok(None) => {
            if let (Some(executable), Some(guard)) = (executable, reservation) {
                let path = PathBuf::from(executable);
                // A blocking lookup may finish after the window has closed or lost trust.
                if !eligible(project) {
                    return Err(IdeError::cancelled());
                }
                creator::launch(root, &path, || eligible(project))?;
                guard.spawned();
                return Ok(Inspection::Status("waiting", Some(path)));
            }
            if Starting::pending(&key) {
                return Ok(Inspection::Status("waiting", None));
            }
            let suggested = creator::suggested_editor(root);
            Ok(Inspection::Status("notRunning", suggested))
        }
    }
}

// A query must never enable the debugger while js-debug is connecting. Give
// attachment priority over subsequent polls and serialize only the same socket.
static TARGETS: Mutex<BTreeMap<String, Weak<AsyncMutex<()>>>> = Mutex::new(BTreeMap::new());

fn target_lock(socket: &str) -> Arc<AsyncMutex<()>> {
    let mut targets = TARGETS.lock();
    targets.retain(|_, lock| lock.strong_count() > 0);
    if let Some(lock) = targets.get(socket).and_then(Weak::upgrade) {
        return lock;
    }
    let lock = Arc::new(AsyncMutex::new(()));
    targets.insert(socket.to_owned(), Arc::downgrade(&lock));
    lock
}

fn row(root: &Path, pid: u32, port: u16, page: cdp::Page) -> CocosProcess {
    let cfg = config();
    let game = &cfg.game_view;
    CocosProcess {
        process: AttachableProcess {
            pid,
            name: game.display_name.clone(),
            command_line: page.url.clone(),
            kind: AttachKind::Cocos,
            adapter: cfg.debug_adapter.clone(),
            host: Some(game.debug_host.clone()),
            port: Some(port),
        },
        cocos: CocosDebugTarget {
            r#type: game.adapter_type.clone(),
            url_filter: page.url.clone(),
            url: page.url,
            web_root: to_ipc(root),
            web_socket_debugger_url: Some(page.socket),
            source_maps: cfg.source_maps,
            skip_files: cfg.skip_files.clone(),
            timeout: cfg.attach_timeout_ms,
        },
    }
}

async fn owned(host: &Host, project: &Arc<crate::Project>, instance: &creator::Instance) -> IdeResult<bool> {
    let project = project.clone();
    let instance = instance.clone();
    host.blocking(move || {
        if !eligible(&project) {
            return Err(IdeError::cancelled());
        }
        Ok(creator::owns_endpoint(&instance))
    })
    .await
}

async fn probe(host: &Host, project: &Arc<crate::Project>, instance: creator::Instance) -> IdeResult<CocosGameView> {
    let editor = Some(instance.executable.as_path());
    let Some(port) = instance.port.filter(|p| *p != 0) else {
        return Ok(CocosGameView::status("needsRestart", editor));
    };
    let cfg = config();
    if attach::active(host, instance.pid, port) {
        return Ok(CocosGameView::status("unavailable", editor));
    }
    if !owned(host, project, &instance).await? {
        return Ok(CocosGameView::status("waiting", editor));
    }
    let http = client()?;
    let page = match cdp::select(&http, port).await {
        Ok(page) => page,
        Err(state) => return Ok(CocosGameView::status(state, editor)),
    };
    let Ok(_guard) = target_lock(&page.socket).try_lock_owned() else {
        return Ok(CocosGameView::status("waiting", editor));
    };
    if !owned(host, project, &instance).await? {
        return Ok(CocosGameView::status("unavailable", editor));
    }
    let timeout = Duration::from_millis(cfg.game_view.probe_timeout_ms);
    let observed = tokio::time::timeout(timeout, cdp::observe(&http, port, &page, &project.root)).await;
    let script = match observed {
        Ok(Ok(script)) => script,
        Ok(Err(state)) => return Ok(CocosGameView::status(state, editor)),
        Err(_) => return Ok(CocosGameView::status("waiting", editor)),
    };
    let root = project.root.clone();
    if !host.blocking(move || Ok(cdp::local_chunk(&root, &script))).await? || !owned(host, project, &instance).await? {
        return Ok(CocosGameView::status("unavailable", editor));
    }
    attach::verified(project, instance.pid, port, &page);
    let mut view = CocosGameView::status("ready", editor);
    view.target = Some(row(&project.root, instance.pid, port, page));
    Ok(view)
}

pub(in crate::ops::debug) async fn query(
    host: &Host,
    window: &str,
    executable: Option<String>,
) -> IdeResult<CocosGameView> {
    let current = host.project(window)?;
    current.require_trust()?;
    if !host.local_desktop || host.environment.is_remote() || current.light {
        return Err(IdeError::invalid("Game View debugging requires a local desktop project"));
    }
    let project = current.clone();
    let operation = async {
        match host.blocking(move || inspect(&project, executable)).await? {
            Inspection::Running(instance) => probe(host, &current, instance).await,
            Inspection::Status(state, editor) => Ok(CocosGameView::status(state, editor.as_deref())),
        }
    };
    let result = tokio::select! {
        biased;
        _ = current.closed.cancelled() => return Err(IdeError::cancelled()),
        result = operation => result?,
    };
    if !Arc::ptr_eq(&current, &host.project(window)?) {
        return Err(IdeError::cancelled());
    }
    current.require_trust()?;
    Ok(result)
}
