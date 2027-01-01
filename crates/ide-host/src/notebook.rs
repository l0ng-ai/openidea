//! Project-incarnation notebook ownership and whole-batch execution admission.
use crate::ops::Channel;
use base64::Engine;
use ide_core::error::ErrorKind;
use ide_core::{CancellationToken, IdeError, IdeEvent, IdeResult, IpcPath, SharedSink};
use ide_notebook::kernel::{KernelManager, KernelOutput, KernelTarget};
use ide_notebook::{NotebookCellText, NotebookDocument, NotebookEdit, NotebookEditAck, NotebookSnapshot};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use specta::Type;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::{Mutex as AsyncMutex, watch};

#[derive(Clone, Debug, Serialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct NotebookOutputEvent {
    pub id: String,
    pub path: IpcPath,
    pub cell: String,
    pub msg_id: String,
    pub kind: String,
    #[specta(type = specta_typescript::Unknown)]
    pub content: serde_json::Value,
    pub version: u32,
    pub dirty: bool,
    pub changed_cells: Vec<String>,
}

/// One row of the Jupyter Variables tool window.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
pub struct NotebookVariable {
    pub name: String,
    #[serde(rename = "type")]
    pub type_name: String,
    pub value: String,
}

const VARIABLES: &str = include_str!("notebook_variables.py");

/// The rows from the `user_expressions` of the variables request.
fn parse_variables(reply: &serde_json::Value) -> IdeResult<Vec<NotebookVariable>> {
    let rows = &reply["rows"];
    if rows["status"] != "ok" {
        let reason = rows["evalue"].as_str().unwrap_or("no result");
        return Err(IdeError::new(ErrorKind::Protocol, format!("could not read the kernel's variables: {reason}")));
    }
    // The value is a base64 str, so its text/plain is that text in quotes.
    let text = rows["data"]["text/plain"].as_str().unwrap_or_default().trim_matches(['\'', '"']);
    let bad =
        |error: String| IdeError::new(ErrorKind::Protocol, format!("could not read the kernel's variables: {error}"));
    let json = base64::engine::general_purpose::STANDARD.decode(text).map_err(|e| bad(e.to_string()))?;
    serde_json::from_slice(&json).map_err(|e| bad(e.to_string()))
}

#[derive(Default)]
struct Registry {
    stopped: bool,
    paths: HashMap<PathBuf, String>,
    documents: HashMap<String, Arc<ManagedDocument>>,
}

struct ManagedDocument {
    id: String,
    path: PathBuf,
    state: Mutex<DocumentState>,
    control: AsyncMutex<()>,
}

struct DocumentState {
    // Split tabs and path aliases in one window share a single frontend session.
    windows: HashSet<String>,
    document: NotebookDocument,
    generation: u64,
    transitioning: bool,
    closed: bool,
    active: Option<Arc<Batch>>,
    kernel_status: Option<(String, Option<String>)>,
}

struct Batch {
    cancel: CancellationToken,
    done: watch::Sender<bool>,
}

struct BatchGuard {
    document: Arc<ManagedDocument>,
    batch: Arc<Batch>,
}

pub(crate) struct ExecutionAdmission {
    guard: BatchGuard,
    generation: u64,
    plan: Vec<(String, String)>,
}

impl Drop for BatchGuard {
    fn drop(&mut self) {
        let mut state = self.document.state.lock();
        if state.active.as_ref().is_some_and(|active| Arc::ptr_eq(active, &self.batch)) {
            if let Err(error) = state.document.set_execution_active(false) {
                tracing::error!("notebook batch release: {error}");
            }
            state.active = None;
        }
        self.batch.done.send_replace(true);
    }
}

pub struct NotebookService {
    registry: Arc<Mutex<Registry>>,
    kernels: Arc<KernelManager>,
    sink: SharedSink,
    observer: parking_lot::RwLock<Option<Arc<dyn NotebookObserver>>>,
}

/// Reply to `notebook_edit`: a compact acknowledgement for `SetSource`, a full snapshot otherwise.
#[derive(Clone, Debug, Serialize, Type)]
#[serde(untagged)]
pub enum NotebookEditResult {
    Ack(NotebookEditAck),
    Snapshot(NotebookSnapshot),
}

impl NotebookEditResult {
    pub fn version(&self) -> u32 {
        match self {
            Self::Ack(ack) => ack.version,
            Self::Snapshot(snapshot) => snapshot.version,
        }
    }
}

/// Learns each open notebook's contents after every change of them, and when it closes (the
/// language servers' copy of its code cells).
pub trait NotebookObserver: Send + Sync {
    fn changed(&self, path: &Path, cells: &[NotebookCellText]);
    fn closed(&self, path: &Path);
}

impl NotebookService {
    pub fn new(runtime_dir: PathBuf, sink: SharedSink) -> Arc<Self> {
        let registry = Arc::new(Mutex::new(Registry::default()));
        let status_registry = registry.clone();
        let status_sink = sink.clone();
        let kernels = KernelManager::new(
            runtime_dir,
            Arc::new(move |path, status, message| {
                let document = {
                    let registry = status_registry.lock();
                    if registry.stopped {
                        return;
                    }
                    registry.paths.get(path).and_then(|id| registry.documents.get(id)).cloned()
                };
                if let Some(document) = document {
                    let deliver = {
                        let mut state = document.state.lock();
                        if state.closed {
                            return;
                        }
                        state.kernel_status = Some((status.as_str().to_owned(), message.clone()));
                        !state.transitioning
                    };
                    if deliver {
                        status_sink.emit(IdeEvent::NotebookKernel {
                            id: document.id.clone(),
                            path: path.to_path_buf().into(),
                            state: status.as_str().to_owned(),
                            message,
                        });
                    }
                }
            }),
        );
        Arc::new(Self { registry, kernels: Arc::new(kernels), sink, observer: Default::default() })
    }

    pub fn set_observer(&self, observer: Arc<dyn NotebookObserver>) {
        *self.observer.write() = Some(observer);
    }

    /// Called with the document's state locked, so observers see its changes in order.
    fn changed(&self, path: &Path, document: &NotebookDocument) {
        if let Some(observer) = self.observer.read().clone() {
            observer.changed(path, &document.cell_texts());
        }
    }

    /// The file of an open notebook.
    pub fn path_of(&self, id: &str) -> IdeResult<PathBuf> {
        Ok(self.resolve(id)?.path.clone())
    }

    pub fn open(&self, path: &Path) -> IdeResult<NotebookSnapshot> {
        self.open_for(path, "")
    }

    pub(crate) fn open_for(&self, path: &Path, window: &str) -> IdeResult<NotebookSnapshot> {
        let path = ide_core::canonicalize(path)?;
        // Serialize first load with path insertion: split views share one incarnation.
        let mut registry = self.registry.lock();
        if registry.stopped {
            return Err(IdeError::cancelled());
        }
        if let Some(id) = registry.paths.get(&path) {
            let mut state = registry.documents[id].state.lock();
            mutable(&state)?;
            state.windows.insert(window.to_owned());
            return Ok(state.document.snapshot());
        }
        let document = NotebookDocument::load(&path)?;
        let initial = document.snapshot();
        self.changed(&path, &document);
        let id = initial.id.clone();
        registry.paths.insert(path.clone(), id.clone());
        registry.documents.insert(
            id.clone(),
            Arc::new(ManagedDocument {
                id,
                path,
                state: Mutex::new(DocumentState {
                    windows: HashSet::from([window.to_owned()]),
                    document,
                    generation: 0,
                    transitioning: false,
                    closed: false,
                    active: None,
                    kernel_status: None,
                }),
                control: AsyncMutex::new(()),
            }),
        );
        Ok(initial)
    }

    fn resolve(&self, id: &str) -> IdeResult<Arc<ManagedDocument>> {
        let registry = self.registry.lock();
        if registry.stopped {
            return Err(IdeError::not_found("notebook project has closed"));
        }
        registry.documents.get(id).cloned().ok_or_else(|| IdeError::not_found("notebook incarnation is closed"))
    }

    pub fn get(&self, id: &str) -> IdeResult<NotebookSnapshot> {
        snapshot(self.resolve(id)?.as_ref())
    }

    pub fn edit(&self, id: &str, version: u32, edit: NotebookEdit) -> IdeResult<NotebookEditResult> {
        let document = self.resolve(id)?;
        let mut state = document.state.lock();
        mutable(&state)?;
        let source_only = matches!(edit, NotebookEdit::SetSource { .. });
        state.document.apply_edit(version, edit)?;
        self.changed(&document.path, &state.document);
        if source_only {
            Ok(NotebookEditResult::Ack(state.document.edit_ack()))
        } else {
            Ok(NotebookEditResult::Snapshot(state.document.snapshot()))
        }
    }

    pub fn save(&self, id: &str) -> IdeResult<NotebookSnapshot> {
        let document = self.resolve(id)?;
        let mut state = document.state.lock();
        mutable(&state)?;
        state.document.save()
    }

    pub fn undo(&self, id: &str, redo: bool) -> IdeResult<NotebookSnapshot> {
        let document = self.resolve(id)?;
        let mut state = document.state.lock();
        mutable(&state)?;
        if state.active.is_some() {
            return Err(IdeError::unavailable("stop notebook execution before undo or redo"));
        }
        let snapshot = if redo { state.document.redo() } else { state.document.undo() }?;
        self.changed(&document.path, &state.document);
        Ok(snapshot)
    }

    pub async fn interrupt(&self, id: &str) -> IdeResult<()> {
        let document = self.resolve(id)?;
        let batch = document.state.lock().active.clone();
        if let Some(batch) = &batch {
            batch.cancel.cancel();
        }
        // Draining makes prepareClose/save a stable checkpoint, including when
        // Python catches KeyboardInterrupt or cancel races with kernel startup.
        let interrupt = self.kernels.interrupt(&document.path).await;
        self.drain(&document, batch).await?;
        interrupt
    }

    async fn drain(&self, document: &ManagedDocument, batch: Option<Arc<Batch>>) -> IdeResult<()> {
        let Some(batch) = batch else { return Ok(()) };
        let mut done = batch.done.subscribe();
        match tokio::time::timeout(Duration::from_secs(5), done.wait_for(|done| *done)).await {
            Ok(Ok(_)) => return Ok(()),
            Ok(Err(_)) => return Err(IdeError::internal("notebook execution completion channel closed")),
            Err(_) => {}
        }
        // An uncooperative kernel must not outlive a close/reload authorization.
        self.kernels.shutdown_kernel(&document.path).await?;
        tokio::time::timeout(Duration::from_secs(5), done.wait_for(|done| *done))
            .await
            .map_err(|_| IdeError::unavailable("notebook execution did not stop after kernel shutdown"))?
            .map_err(|_| IdeError::internal("notebook execution completion channel closed"))?;
        Ok(())
    }

    /// Takes a notebook another program changed on disk, as an editor reloads a file without
    /// unsaved changes: only while nothing here is unsaved, running or in a lifecycle
    /// transition, and without touching its kernel. `None` when there was nothing to take.
    pub fn reload_external(&self, id: &str) -> IdeResult<Option<NotebookSnapshot>> {
        let document = self.resolve(id)?;
        let mut state = document.state.lock();
        if state.closed
            || state.transitioning
            || state.active.is_some()
            || state.document.is_dirty()
            || !state.document.changed_on_disk()
        {
            return Ok(None);
        }
        let snapshot = state.document.reload()?;
        self.changed(&document.path, &state.document);
        Ok(Some(snapshot))
    }

    pub async fn reload(&self, id: &str, restart: bool) -> IdeResult<NotebookSnapshot> {
        let document = self.resolve(id)?;
        let _control = document.control.lock().await;
        let batch = invalidate(&mut document.state.lock())?;
        let result = async {
            let _ = self.kernels.interrupt(&document.path).await;
            self.drain(&document, batch).await?;
            if document.state.lock().closed {
                return Err(IdeError::cancelled());
            }
            if restart {
                self.kernels.restart(&document.path).await?;
                snapshot(&document)
            } else {
                self.kernels.shutdown_kernel(&document.path).await?;
                let mut state = document.state.lock();
                let snapshot = state.document.reload()?;
                self.changed(&document.path, &state.document);
                Ok(snapshot)
            }
        }
        .await;
        let status = {
            let mut state = document.state.lock();
            state.transitioning = false;
            if state.closed { None } else { state.kernel_status.clone() }
        };
        if let Some((state, message)) = status {
            self.sink.emit(IdeEvent::NotebookKernel {
                id: document.id.clone(),
                path: document.path.clone().into(),
                state,
                message,
            });
        }
        result
    }

    /// Frontend disposal may arrive after project replacement has already retired this id.
    pub async fn close(&self, id: &str) -> IdeResult<()> {
        self.close_for(id, "").await
    }

    pub(crate) async fn close_window(&self, window: &str, views: &crate::ProjectViews) {
        let ids: Vec<_> = self.registry.lock().documents.keys().cloned().collect();
        for id in ids {
            if let Err(error) = self.release(&id, window, Some(views)).await {
                tracing::warn!("notebook window cleanup: {error}");
            }
        }
    }

    pub(crate) async fn close_for(&self, id: &str, window: &str) -> IdeResult<()> {
        self.release(id, window, None).await
    }

    async fn release(&self, id: &str, window: &str, detached: Option<&crate::ProjectViews>) -> IdeResult<()> {
        let document = match self.resolve(id) {
            Ok(document) => document,
            Err(error) if error.kind == ErrorKind::NotFound => return Ok(()),
            Err(error) => return Err(error),
        };
        let _control = document.control.lock().await;
        let batch = {
            let mut state = document.state.lock();
            if state.closed || !state.windows.contains(window) || detached.is_some_and(|views| views.contains(window)) {
                return Ok(());
            }
            if state.windows.len() > 1 {
                state.windows.remove(window);
                return Ok(());
            }
            // Keep the last owner on failure so it can retry. Exclude new opens atomically.
            invalidate(&mut state)?
        };
        let result = async {
            let _ = self.kernels.interrupt(&document.path).await;
            self.drain(&document, batch).await?;
            self.kernels.shutdown_kernel(&document.path).await
        }
        .await;
        if let Err(error) = result {
            document.state.lock().transitioning = false;
            return Err(error);
        }
        document.state.lock().closed = true;
        let mut registry = self.registry.lock();
        registry.documents.remove(id);
        registry.paths.remove(&document.path);
        drop(registry);
        if let Some(observer) = self.observer.read().clone() {
            observer.closed(&document.path);
        }
        Ok(())
    }

    /// The variables of the notebook's running kernel; `None` when no kernel runs.
    pub async fn variables(&self, id: &str) -> IdeResult<Option<Vec<NotebookVariable>>> {
        let document = self.resolve(id)?;
        if document.state.lock().active.is_some() {
            return Err(IdeError::unavailable("notebook is running"));
        }
        let expressions = HashMap::from([("rows".to_owned(), r#"globals().pop("_openidea_variables")()"#.to_owned())]);
        match self.kernels.inspect(&document.path, VARIABLES, expressions).await? {
            Some(reply) => parse_variables(&reply).map(Some),
            None => Ok(None),
        }
    }

    /// Opens the debugger of the notebook's kernel, starting `target` first (or replacing a
    /// kernel of another target). Also returns the notebook's code cells as (URI, source), read
    /// when called, and the prefix of its cell URIs: what Debug Cell needs (see
    /// `ide_notebook::kernel::debug`).
    pub(crate) async fn debugger(
        &self,
        id: &str,
        target: KernelTarget,
        cancel: CancellationToken,
    ) -> IdeResult<(ide_notebook::kernel::KernelDebugger, impl Fn() -> Vec<(String, String)> + Send + 'static, String)>
    {
        let document = self.resolve(id)?;
        if document.state.lock().active.is_some() {
            return Err(IdeError::unavailable("notebook is running"));
        }
        // The drop-down's kernel, which may not be the one running yet.
        tokio::select! {
            biased;
            _ = cancel.cancelled() => return Err(IdeError::cancelled()),
            result = self.kernels.start(&document.path, target) => result?,
        }
        let debugger = self.kernels.debugger(&document.path)?;
        let prefix = ide_lsp::cell_uri(&document.path, "");
        // Read again on each use: cells are added and edited while the session runs.
        let cells = move || {
            let Ok(snapshot) = snapshot(&document) else { return Vec::new() };
            snapshot
                .cells
                .into_iter()
                .filter(|cell| cell.cell_type == "code")
                .map(|cell| (ide_lsp::cell_uri(&document.path, &cell.id), cell.source))
                .collect()
        };
        Ok((debugger, cells, prefix))
    }

    pub(crate) fn admit(
        &self,
        id: &str,
        cells: Vec<String>,
        cancel: CancellationToken,
    ) -> IdeResult<ExecutionAdmission> {
        admit(self.resolve(id)?, cells, cancel)
    }

    pub(crate) async fn execute(
        self: &Arc<Self>,
        admission: ExecutionAdmission,
        target: KernelTarget,
        on_output: Channel<NotebookOutputEvent>,
    ) -> IdeResult<NotebookSnapshot> {
        let document = admission.guard.document.clone();
        let service = self.clone();
        // Keep admission and native execution owned if an IPC receiver disappears.
        tokio::spawn(async move {
            let ExecutionAdmission { guard, generation, plan } = admission;
            let result =
                service.run_batch(document.clone(), generation, plan, target, guard.batch.clone(), on_output).await;
            drop(guard);
            match result {
                Ok(()) => snapshot(&document),
                Err(error) => Err(error),
            }
        })
        .await
        .map_err(|error| IdeError::internal(error.to_string()))?
    }

    async fn run_batch(
        &self,
        document: Arc<ManagedDocument>,
        generation: u64,
        plan: Vec<(String, String)>,
        target: KernelTarget,
        batch: Arc<Batch>,
        on_output: Channel<NotebookOutputEvent>,
    ) -> IdeResult<()> {
        for (cell, source) in plan {
            {
                let mut state = document.state.lock();
                if batch.cancel.is_cancelled() || state.closed || state.generation != generation {
                    return Err(IdeError::cancelled());
                }
                // A user may delete a queued cell while an earlier one executes.
                // Never resurrect it from the captured source or a late output.
                match state.document.begin_execution(&cell) {
                    Ok(()) => {}
                    Err(error) if error.kind == ErrorKind::NotFound => continue,
                    Err(error) => return Err(error),
                }
            }
            let output_error = Arc::new(Mutex::new(None));
            let callback_document = document.clone();
            let callback_batch = batch.clone();
            let callback_error = output_error.clone();
            let callback_cell = cell.clone();
            let channel = on_output.clone();
            let result = self
                .kernels
                .execute(
                    &document.path,
                    target.clone(),
                    &source,
                    batch.cancel.clone(),
                    Arc::new(move |output: KernelOutput| {
                        let event = match commit_output(
                            &callback_document,
                            &callback_batch,
                            generation,
                            &callback_cell,
                            output,
                        ) {
                            Ok(Some(event)) => event,
                            Ok(None) => return,
                            Err(error) => {
                                *callback_error.lock() = Some(error);
                                callback_batch.cancel.cancel();
                                return;
                            }
                        };
                        let _ = channel.send(event);
                    }),
                )
                .await;
            if let Some(error) = output_error.lock().take() {
                return Err(error);
            }
            let result = result?;
            if batch.cancel.is_cancelled() {
                return Err(IdeError::cancelled());
            }
            if result.status != "ok" {
                break;
            }
        }
        let state = document.state.lock();
        if state.closed || state.generation != generation || batch.cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        Ok(())
    }

    /// Synchronously revoke admission before handing cleanup to an async runtime.
    pub fn stop_admission(&self) {
        let mut registry = self.registry.lock();
        registry.stopped = true;
        for document in registry.documents.values() {
            let mut state = document.state.lock();
            state.closed = true;
            state.generation += 1;
            if let Some(batch) = &state.active {
                batch.cancel.cancel();
            }
        }
    }

    pub async fn restrict(&self) {
        let documents: Vec<_> = self.registry.lock().documents.values().cloned().collect();
        for document in &documents {
            let mut state = document.state.lock();
            state.generation += 1;
            if let Some(batch) = &state.active {
                batch.cancel.cancel();
            }
        }
        for document in documents {
            let _ = self.kernels.shutdown_kernel(&document.path).await;
            let batch = document.state.lock().active.clone();
            if let Err(error) = self.drain(&document, batch).await {
                tracing::warn!("notebook restriction: {error}");
            }
        }
    }

    pub async fn shutdown(&self) {
        self.stop_admission();
        self.kernels.shutdown().await;
        let documents: Vec<_> = self.registry.lock().documents.values().cloned().collect();
        for document in documents {
            let batch = document.state.lock().active.clone();
            if let Err(error) = self.drain(&document, batch).await {
                tracing::error!("notebook cleanup: {error}");
            }
        }
        let mut registry = self.registry.lock();
        registry.paths.clear();
        registry.documents.clear();
    }
}

fn mutable(state: &DocumentState) -> IdeResult<()> {
    if state.closed {
        Err(IdeError::not_found("notebook incarnation is closed"))
    } else if state.transitioning {
        Err(IdeError::unavailable("notebook lifecycle operation is in progress"))
    } else {
        Ok(())
    }
}

fn snapshot(document: &ManagedDocument) -> IdeResult<NotebookSnapshot> {
    let state = document.state.lock();
    if state.closed {
        return Err(IdeError::not_found("notebook incarnation is closed"));
    }
    Ok(state.document.snapshot())
}

fn invalidate(state: &mut DocumentState) -> IdeResult<Option<Arc<Batch>>> {
    mutable(state)?;
    state.transitioning = true;
    state.generation += 1;
    if let Some(batch) = &state.active {
        batch.cancel.cancel();
    }
    Ok(state.active.clone())
}

fn execution_plan(snapshot: &NotebookSnapshot, cells: Vec<String>) -> IdeResult<Vec<(String, String)>> {
    let mut selected: HashSet<_> = cells.iter().map(String::as_str).collect();
    if selected.is_empty() || selected.len() != cells.len() {
        return Err(IdeError::invalid("select distinct code cells to execute"));
    }
    let mut plan = Vec::with_capacity(selected.len());
    for cell in &snapshot.cells {
        if selected.remove(cell.id.as_str()) {
            if cell.cell_type != "code" {
                return Err(IdeError::invalid("only code cells can execute"));
            }
            plan.push((cell.id.clone(), cell.source.clone()));
        }
    }
    if !selected.is_empty() {
        return Err(IdeError::not_found("an execution cell no longer exists"));
    }
    Ok(plan)
}

fn admit(
    document: Arc<ManagedDocument>,
    cells: Vec<String>,
    cancel: CancellationToken,
) -> IdeResult<ExecutionAdmission> {
    let (batch, generation, plan) = {
        let mut state = document.state.lock();
        mutable(&state)?;
        if state.active.is_some() {
            return Err(IdeError::unavailable("notebook execution batch is already running"));
        }
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        let plan = execution_plan(&state.document.snapshot(), cells)?;
        state.document.set_execution_active(true)?;
        let (done, _) = watch::channel(false);
        let batch = Arc::new(Batch { cancel, done });
        state.active = Some(batch.clone());
        (batch, state.generation, plan)
    };
    Ok(ExecutionAdmission { guard: BatchGuard { document, batch }, generation, plan })
}

/// Commit under the short document lock; the caller delivers only after release.
fn commit_output(
    document: &ManagedDocument,
    batch: &Arc<Batch>,
    generation: u64,
    cell: &str,
    output: KernelOutput,
) -> IdeResult<Option<NotebookOutputEvent>> {
    let mut state = document.state.lock();
    if state.closed
        || state.generation != generation
        || !state.active.as_ref().is_some_and(|active| Arc::ptr_eq(active, batch))
    {
        return Ok(None);
    }
    let changed_cells = match state.document.record_output(cell, &output) {
        Ok(changed) => changed,
        Err(error) if error.kind == ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error),
    };
    Ok(Some(NotebookOutputEvent {
        id: document.id.clone(),
        path: document.path.clone().into(),
        cell: cell.to_owned(),
        msg_id: output.msg_id,
        kind: output.kind,
        content: output.content,
        version: state.document.version(),
        dirty: state.document.is_dirty(),
        changed_cells,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn variables_are_decoded_from_the_user_expression() {
        let rows = r#"[{"name": "x", "type": "int", "value": "1"}]"#;
        let text = format!("'{}'", base64::engine::general_purpose::STANDARD.encode(rows));
        let reply = json!({"rows": {"status": "ok", "data": {"text/plain": text}, "metadata": {}}});
        assert_eq!(
            parse_variables(&reply).unwrap(),
            vec![NotebookVariable { name: "x".into(), type_name: "int".into(), value: "1".into() }]
        );
        let failed =
            json!({"rows": {"status": "error", "ename": "NameError", "evalue": "name 'get_ipython' is not defined"}});
        assert!(parse_variables(&failed).unwrap_err().message.contains("get_ipython"));
        assert!(parse_variables(&json!({})).is_err());
    }

    fn fixture() -> (tempfile::TempDir, Arc<NotebookService>, NotebookSnapshot) {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("session.ipynb");
        std::fs::write(&path, serde_json::to_vec(&json!({
            "nbformat": 4, "nbformat_minor": 5, "metadata": {},
            "cells": [
                {"id":"first","cell_type":"code","metadata":{},"source":"x = 1","outputs":[],"execution_count":null},
                {"id":"second","cell_type":"code","metadata":{},"source":"print(x)","outputs":[],"execution_count":null},
                {"id":"prose","cell_type":"markdown","metadata":{},"source":"notes"}
            ]
        })).unwrap()).unwrap();
        let service = NotebookService::new(dir.path().join("kernels"), Arc::new(ide_core::NullSink));
        let snapshot = service.open(&path).unwrap();
        (dir, service, snapshot)
    }

    fn output(kind: &str, content: serde_json::Value) -> KernelOutput {
        KernelOutput { kind: kind.into(), content, msg_id: "actual-parent-request".into() }
    }

    #[tokio::test]
    async fn the_observer_follows_every_change_of_an_open_notebook_and_its_close() {
        #[derive(Default)]
        struct Seen(Mutex<Vec<String>>);
        impl NotebookObserver for Seen {
            fn changed(&self, path: &Path, cells: &[NotebookCellText]) {
                let sources: Vec<&str> = cells.iter().map(|c| c.source.as_str()).collect();
                let name = path.file_name().unwrap().to_string_lossy();
                self.0.lock().push(format!("{name}: {}", sources.join(" | ")));
            }
            fn closed(&self, path: &Path) {
                self.0.lock().push(format!("closed {}", path.file_name().unwrap().to_string_lossy()));
            }
        }
        let (dir, service, initial) = fixture();
        let seen = Arc::new(Seen::default());
        service.set_observer(seen.clone());
        service.close(&initial.id).await.unwrap();
        let opened = service.open(&dir.path().join("session.ipynb")).unwrap();
        assert_eq!(
            service.path_of(&opened.id).unwrap(),
            ide_core::canonicalize(dir.path().join("session.ipynb")).unwrap()
        );
        let edit = NotebookEdit::SetSource { cell: "second".into(), source: "print(x + 1)".into() };
        let edited = service.edit(&opened.id, opened.version, edit).unwrap();
        service.undo(&opened.id, false).unwrap();
        // A second view of the open notebook changes nothing.
        service.open(&dir.path().join("session.ipynb")).unwrap();
        assert!(edited.version() > opened.version);
        service.close(&opened.id).await.unwrap();
        assert_eq!(
            *seen.0.lock(),
            [
                "closed session.ipynb",
                "session.ipynb: x = 1 | print(x) | notes",
                "session.ipynb: x = 1 | print(x + 1) | notes",
                "session.ipynb: x = 1 | print(x) | notes",
                "closed session.ipynb",
            ]
        );
        service.shutdown().await;
    }

    #[tokio::test]
    async fn canonical_split_opens_share_incarnation_but_reopen_and_projects_do_not() {
        let (dir, service, initial) = fixture();
        let alternate = dir.path().join(".").join("session.ipynb");
        assert_eq!(service.open(&alternate).unwrap().id, initial.id);
        let other = NotebookService::new(dir.path().join("other-runtime"), Arc::new(ide_core::NullSink));
        let independent = other.open(&alternate).unwrap();
        assert_ne!(initial.id, independent.id);
        assert_eq!(other.get(&initial.id).unwrap_err().kind, ErrorKind::NotFound);
        service.close(&initial.id).await.unwrap();
        let reopened = service.open(&alternate).unwrap();
        assert_ne!(reopened.id, initial.id);
        assert_eq!(service.get(&initial.id).unwrap_err().kind, ErrorKind::NotFound);
        // A delayed old-incarnation close cannot dispose a new session at that path.
        service.close(&initial.id).await.unwrap();
        assert_eq!(service.get(&reopened.id).unwrap().id, reopened.id);
        service.shutdown().await;
        other.shutdown().await;
    }

    #[tokio::test]
    async fn the_notebook_path_reaches_the_ui_as_the_project_tree_names_it() {
        let (dir, service, _) = fixture();
        let ui_path =
            format!("{}/session.ipynb", ide_core::ipc_path::to_ipc(&ide_core::canonicalize(dir.path()).unwrap()));
        let snapshot = service.open(Path::new(&ui_path)).unwrap();
        assert_eq!(serde_json::to_value(&snapshot).unwrap()["path"], ui_path);
        service.shutdown().await;
    }

    #[tokio::test(start_paused = true)]
    async fn failed_close_keeps_the_incarnation_recoverable_until_a_retry_succeeds() {
        let (dir, service, initial) = fixture();
        // A batch that never drains models a kernel that ignores interrupt and shutdown.
        let admission =
            service.admit(&initial.id, vec![initial.cells[0].id.clone()], CancellationToken::new()).unwrap();
        let error = service.close(&initial.id).await.unwrap_err();
        assert_eq!(error.kind, ErrorKind::Unavailable);
        assert!(admission.guard.batch.cancel.is_cancelled());
        // The backend still owns the incarnation: a reopen shares it instead of
        // starting a second kernel, and the failed close left it usable.
        let reopened = service.open(&dir.path().join("session.ipynb")).unwrap();
        assert_eq!(reopened.id, initial.id);
        assert!(matches!(service.admit(&initial.id, vec![initial.cells[0].id.clone()], CancellationToken::new()),
            Err(error) if error.kind == ErrorKind::Unavailable));
        drop(admission);
        service.close(&initial.id).await.unwrap();
        assert_eq!(service.get(&initial.id).unwrap_err().kind, ErrorKind::NotFound);
        assert_ne!(service.open(&dir.path().join("session.ipynb")).unwrap().id, initial.id);
        service.shutdown().await;
    }

    #[test]
    fn batch_admission_captures_document_order_and_retains_busy_until_drained() {
        let (_dir, service, initial) = fixture();
        let document = service.resolve(&initial.id).unwrap();
        let cells = vec![initial.cells[1].id.clone(), initial.cells[0].id.clone()];
        let admission = admit(document.clone(), cells.clone(), CancellationToken::new()).unwrap();
        assert_eq!(
            admission.plan,
            vec![(initial.cells[0].id.clone(), "x = 1".into()), (initial.cells[1].id.clone(), "print(x)".into()),]
        );
        service
            .edit(
                &initial.id,
                initial.version,
                NotebookEdit::SetSource { cell: initial.cells[1].id.clone(), source: "print('new source')".into() },
            )
            .unwrap();
        assert_eq!(admission.plan[1].1, "print(x)");
        assert_eq!(service.undo(&initial.id, false).unwrap_err().kind, ErrorKind::Unavailable);
        admission.guard.batch.cancel.cancel();
        assert!(matches!(admit(document.clone(), cells.clone(), CancellationToken::new()), Err(error)
            if error.kind == ErrorKind::Unavailable));
        drop(admission);
        let next = admit(document, cells, CancellationToken::new()).unwrap();
        assert_eq!(next.plan[1].1, "print('new source')");
    }

    #[test]
    fn output_commits_revision_and_cross_cell_display_updates_before_delivery() {
        let (_dir, service, initial) = fixture();
        let document = service.resolve(&initial.id).unwrap();
        let cells: Vec<_> = initial.cells[..2].iter().map(|cell| cell.id.clone()).collect();
        let admission = admit(document.clone(), cells.clone(), CancellationToken::new()).unwrap();
        let event = commit_output(
            &document,
            &admission.guard.batch,
            admission.generation,
            &cells[0],
            output(
                "display_data",
                json!({"data":{"text/plain":"before"},"metadata":{},"transient":{"display_id":"shared"}}),
            ),
        )
        .unwrap()
        .unwrap();
        let committed = service.get(&initial.id).unwrap();
        assert_eq!(event.version, committed.version);
        assert!(event.version > initial.version);
        assert!(event.dirty);
        assert_eq!(event.msg_id, "actual-parent-request");
        assert_eq!(committed.cells[0].outputs[0]["data"]["text/plain"], "before");
        let updated = commit_output(
            &document,
            &admission.guard.batch,
            admission.generation,
            &cells[1],
            output(
                "update_display_data",
                json!({"data":{"text/plain":"after"},"metadata":{},"transient":{"display_id":"shared"}}),
            ),
        )
        .unwrap()
        .unwrap();
        assert!(updated.changed_cells.contains(&cells[0]));
        let committed = service.get(&initial.id).unwrap();
        assert_eq!(committed.cells[0].outputs[0]["data"]["text/plain"], "after");
        assert!(committed.cells[0].outputs[0].get("transient").is_none());
        assert_eq!(updated.version, committed.version);
    }

    #[test]
    fn output_truncated_marker_is_delivered_without_revising_the_document() {
        let (_dir, service, initial) = fixture();
        let document = service.resolve(&initial.id).unwrap();
        let cell = initial.cells[0].id.clone();
        let admission = admit(document.clone(), vec![cell.clone()], CancellationToken::new()).unwrap();
        let event = commit_output(
            &document,
            &admission.guard.batch,
            admission.generation,
            &cell,
            output("output_truncated", json!({"reason": "messages"})),
        )
        .unwrap()
        .unwrap();
        assert_eq!(event.kind, "output_truncated");
        assert_eq!(event.content["reason"], "messages");
        assert_eq!(event.msg_id, "actual-parent-request");
        assert_eq!(event.version, initial.version);
        assert!(!event.dirty);
        assert!(event.changed_cells.is_empty());
        let committed = service.get(&initial.id).unwrap();
        assert_eq!(committed.version, initial.version);
        assert!(!committed.dirty);
        assert!(committed.cells[0].outputs.is_empty());
    }

    #[test]
    fn invalidated_or_completed_batches_cannot_commit_and_deleted_cells_stay_deleted() {
        let (_dir, service, initial) = fixture();
        let document = service.resolve(&initial.id).unwrap();
        let cell = initial.cells[0].id.clone();
        let admission = admit(document.clone(), vec![cell.clone()], CancellationToken::new()).unwrap();
        let deleted =
            service.edit(&initial.id, initial.version, NotebookEdit::DeleteCell { cell: cell.clone() }).unwrap();
        assert!(
            commit_output(
                &document,
                &admission.guard.batch,
                admission.generation,
                &cell,
                output("stream", json!({"name":"stdout","text":"late"}))
            )
            .unwrap()
            .is_none()
        );
        assert_eq!(service.get(&initial.id).unwrap().version, deleted.version());
        let other = initial.cells[1].id.clone();
        invalidate(&mut document.state.lock()).unwrap();
        assert!(admission.guard.batch.cancel.is_cancelled());
        assert!(
            commit_output(
                &document,
                &admission.guard.batch,
                admission.generation,
                &other,
                output("stream", json!({"name":"stdout","text":"old generation"}))
            )
            .unwrap()
            .is_none()
        );
        let batch = admission.guard.batch.clone();
        let generation = document.state.lock().generation;
        drop(admission);
        assert!(
            commit_output(
                &document,
                &batch,
                generation,
                &other,
                output("stream", json!({"name":"stdout","text":"post idle"}))
            )
            .unwrap()
            .is_none()
        );
        assert_eq!(service.get(&initial.id).unwrap().version, deleted.version());
    }

    #[tokio::test]
    async fn reload_preserves_incarnation_and_project_shutdown_revokes_all_admission() {
        let (_dir, service, initial) = fixture();
        let changed = service
            .edit(
                &initial.id,
                initial.version,
                NotebookEdit::SetSource { cell: initial.cells[0].id.clone(), source: "changed".into() },
            )
            .unwrap();
        let reloaded = service.reload(&initial.id, false).await.unwrap();
        assert_eq!(reloaded.id, initial.id);
        assert!(reloaded.version > changed.version());
        assert_eq!(reloaded.cells[0].source, "x = 1");
        assert!(!reloaded.dirty);
        let document = service.resolve(&initial.id).unwrap();
        let admission = admit(document.clone(), vec![initial.cells[0].id.clone()], CancellationToken::new()).unwrap();
        service.stop_admission();
        assert!(admission.guard.batch.cancel.is_cancelled());
        assert_eq!(service.get(&initial.id).unwrap_err().kind, ErrorKind::NotFound);
        assert!(matches!(admit(document, vec![initial.cells[0].id.clone()], CancellationToken::new()), Err(error)
            if error.kind == ErrorKind::NotFound));
        drop(admission);
        service.shutdown().await;
    }

    #[test]
    fn a_change_on_disk_reloads_only_a_notebook_without_unsaved_changes() {
        let (dir, service, initial) = fixture();
        let path = dir.path().join("session.ipynb");
        // Nothing changed on disk, or only this notebook's own save: nothing to take.
        assert!(service.reload_external(&initial.id).unwrap().is_none());
        let external = |source: &str| {
            std::fs::write(
                &path,
                serde_json::to_vec(&json!({
                    "nbformat": 4, "nbformat_minor": 5, "metadata": {},
                    "cells": [
                        {"id":"first","cell_type":"code","metadata":{},"source":source,"outputs":[
                            {"output_type":"stream","name":"stdout","text":"ran elsewhere\n"}
                        ],"execution_count":1},
                    ]
                }))
                .unwrap(),
            )
            .unwrap();
        };
        external("x = 2");
        let reloaded = service.reload_external(&initial.id).unwrap().expect("taken from disk");
        assert_eq!(reloaded.id, initial.id);
        assert!(reloaded.version > initial.version);
        assert_eq!(reloaded.cells.len(), 1);
        assert_eq!(reloaded.cells[0].source, "x = 2");
        assert_eq!(reloaded.cells[0].execution_count, Some(1));
        assert!(!reloaded.dirty);
        assert!(service.reload_external(&initial.id).unwrap().is_none());

        // Unsaved changes here win: the change on disk is left for Save to report.
        let edited = service
            .edit(
                &reloaded.id,
                reloaded.version,
                NotebookEdit::SetSource { cell: "first".into(), source: "mine".into() },
            )
            .unwrap();
        external("x = 3");
        assert!(service.reload_external(&initial.id).unwrap().is_none());
        assert_eq!(service.get(&initial.id).unwrap().cells[0].source, "mine");
        assert_eq!(service.get(&initial.id).unwrap().version, edited.version());
    }

    #[test]
    fn invalid_batch_selection_does_not_claim_admission() {
        let (_dir, service, initial) = fixture();
        let document = service.resolve(&initial.id).unwrap();
        for cells in [
            vec![],
            vec![initial.cells[0].id.clone(), initial.cells[0].id.clone()],
            vec![initial.cells[2].id.clone()],
            vec!["deleted".into()],
        ] {
            assert!(admit(document.clone(), cells, CancellationToken::new()).is_err());
        }
        let cancelled = CancellationToken::new();
        cancelled.cancel();
        assert!(matches!(admit(document.clone(), vec![initial.cells[0].id.clone()], cancelled), Err(error)
            if error.kind == ErrorKind::Cancelled));
        let valid = admit(document, vec![initial.cells[0].id.clone()], CancellationToken::new()).unwrap();
        assert_eq!(valid.plan[0].1, "x = 1");
    }

    #[tokio::test]
    async fn interrupt_cancels_before_drain_and_does_not_release_a_live_batch() {
        let (_dir, service, initial) = fixture();
        service
            .edit(
                &initial.id,
                initial.version,
                NotebookEdit::SetSource { cell: initial.cells[0].id.clone(), source: "changed source".into() },
            )
            .unwrap();
        let cancel = CancellationToken::new();
        let admission = service.admit(&initial.id, vec![initial.cells[0].id.clone()], cancel.clone()).unwrap();
        let interrupt_service = service.clone();
        let id = initial.id.clone();
        let interrupt = tokio::spawn(async move { interrupt_service.interrupt(&id).await });
        tokio::time::timeout(Duration::from_secs(1), cancel.cancelled()).await.unwrap();
        assert!(!interrupt.is_finished(), "interrupt must wait for owned execution to drain");
        assert!(matches!(service.admit(&initial.id, vec![initial.cells[0].id.clone()], CancellationToken::new()),
            Err(error) if error.kind == ErrorKind::Unavailable));
        let mut done = admission.guard.batch.done.subscribe();
        drop(admission);
        assert!(*done.borrow_and_update());
        tokio::time::timeout(Duration::from_secs(1), interrupt).await.unwrap().unwrap().unwrap();
        let next = service.admit(&initial.id, vec![initial.cells[0].id.clone()], CancellationToken::new()).unwrap();
        assert_eq!(next.plan[0].1, "changed source");
        drop(next);
        let undone = service.undo(&initial.id, false).unwrap();
        assert_eq!(undone.cells[0].source, "x = 1");
        service.close(&initial.id).await.unwrap();
    }

    fn fixture_with_outputs() -> (tempfile::TempDir, Arc<NotebookService>, NotebookSnapshot) {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("outputs.ipynb");
        std::fs::write(
            &path,
            serde_json::to_vec(&json!({
                "nbformat": 4, "nbformat_minor": 5, "metadata": {},
                "cells": [{
                    "id": "plot",
                    "cell_type": "code",
                    "metadata": {},
                    "source": "plot()",
                    "outputs": [{
                        "output_type": "display_data",
                        "data": { "image/png": "A".repeat(2048), "text/plain": "<Figure>" },
                        "metadata": {}
                    }],
                    "execution_count": 1
                }]
            }))
            .unwrap(),
        )
        .unwrap();
        let service = NotebookService::new(dir.path().join("kernels"), Arc::new(ide_core::NullSink));
        let snapshot = service.open(&path).unwrap();
        (dir, service, snapshot)
    }

    #[test]
    fn set_source_does_not_return_full_outputs() {
        let (_dir, service, initial) = fixture_with_outputs();
        assert_eq!(initial.cells[0].outputs[0]["data"]["image/png"].as_str().unwrap().len(), 2048);
        let edited = service
            .edit(
                &initial.id,
                initial.version,
                NotebookEdit::SetSource { cell: "plot".into(), source: "plot(1)".into() },
            )
            .unwrap();
        let value = serde_json::to_value(&edited).unwrap();
        assert!(value.get("cells").is_none(), "SetSource must acknowledge without resending cell outputs: {value}");
        assert_eq!(value["version"], edited.version());
        assert_eq!(value["dirty"], true);
        assert_eq!(value["canUndo"], true);
        assert!(matches!(edited, NotebookEditResult::Ack(_)));
        assert_eq!(service.get(&initial.id).unwrap().cells[0].source, "plot(1)");
        assert_eq!(
            service.get(&initial.id).unwrap().cells[0].outputs[0]["data"]["image/png"].as_str().unwrap().len(),
            2048
        );
    }

    #[test]
    fn structural_edit_still_returns_a_snapshot() {
        let (_dir, service, initial) = fixture_with_outputs();
        let edited = service
            .edit(
                &initial.id,
                initial.version,
                NotebookEdit::InsertCell { after: Some("plot".into()), cell_type: "markdown".into() },
            )
            .unwrap();
        let NotebookEditResult::Snapshot(edited) = edited else {
            panic!("structural edit must return a snapshot");
        };
        assert_eq!(edited.cells.len(), 2);
        assert_eq!(edited.cells[0].outputs[0]["data"]["image/png"].as_str().unwrap().len(), 2048);
        assert_eq!(edited.cells[1].cell_type, "markdown");
    }

    #[test]
    fn set_source_after_a_cell_ran_does_not_return_full_outputs() {
        let (_dir, service, initial) = fixture_with_outputs();
        let document = service.resolve(&initial.id).unwrap();
        let admission = admit(document.clone(), vec!["plot".into()], CancellationToken::new()).unwrap();
        commit_output(
            &document,
            &admission.guard.batch,
            admission.generation,
            "plot",
            output("stream", json!({"name":"stdout","text":"ran\n"})),
        )
        .unwrap();
        drop(admission);
        let ran = service.get(&initial.id).unwrap();
        assert!(ran.version > initial.version);
        let edited = service
            .edit(
                &initial.id,
                initial.version,
                NotebookEdit::SetSource { cell: "plot".into(), source: "plot(2)".into() },
            )
            .unwrap();
        let value = serde_json::to_value(&edited).unwrap();
        assert!(
            value.get("cells").is_none(),
            "SetSource after execution must acknowledge without resending outputs: {value}"
        );
        assert!(edited.version() > ran.version);
        assert!(matches!(edited, NotebookEditResult::Ack(_)));
        let current = service.get(&initial.id).unwrap();
        assert_eq!(current.cells[0].source, "plot(2)");
        assert!(current.cells[0].outputs.iter().any(|output| output["text"] == "ran\n"));
    }
}
