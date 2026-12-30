//! Desktop glue for file and link requests from the built-in loopback server.

use crate::events::TauriSink;
use crate::state::{AppState, Host};
use ide_core::{EventSink, IdeEvent, IdeResult};
use ide_web::FileApiHandler;
use parking_lot::Mutex;
use std::collections::HashMap;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;
use tauri::{AppHandle, Manager};
use tokio::sync::oneshot;

mod url;

const CONFIRM_TIMEOUT: Duration = Duration::from_secs(300);

/// Process-wide coordinator for the built-in server's `/api/file` endpoint and its pending
/// frontend confirmation prompts.
#[derive(Clone, Default)]
pub struct BuiltInServer {
    pub(crate) urls: url::Requests,
    pending: Arc<Mutex<HashMap<u64, oneshot::Sender<bool>>>>,
    next_id: Arc<AtomicU64>,
}

impl BuiltInServer {
    /// Starts or reconfigures [`Host::web`] on `preferred_port` (falling back to consecutive ports)
    /// and attaches the desktop `/api/file` handler.
    pub fn apply(&self, app: AppHandle, host: Arc<Host>, preferred_port: u16) {
        let handler = Arc::new(DesktopFileApiHandler {
            app,
            host: host.clone(),
            pending: self.pending.clone(),
            next_id: self.next_id.clone(),
        });
        let runtime_host = host.clone();
        host.runtime.spawn(async move {
            if let Err(error) = runtime_host.web.start_file_api(preferred_port, handler).await {
                tracing::warn!(port = preferred_port, %error, "could not start built-in web server");
            }
        });
    }

    /// Resolves a pending [`IdeEvent::FileApiConfirm`] prompt from the frontend dialog.
    pub fn answer_confirm(&self, id: u64, allowed: bool) {
        if let Some(tx) = self.pending.lock().remove(&id) {
            let _ = tx.send(allowed);
        }
    }
}

struct DesktopFileApiHandler {
    app: AppHandle,
    host: Arc<Host>,
    pending: Arc<Mutex<HashMap<u64, oneshot::Sender<bool>>>>,
    next_id: Arc<AtomicU64>,
}

impl FileApiHandler for DesktopFileApiHandler {
    fn open_projects(&self) -> Vec<PathBuf> {
        crate::windows::open_project_roots(&self.app)
    }

    fn files_named(&self, project_root: &Path, name: &str) -> Vec<PathBuf> {
        let Some(project) = self.host.projects().into_iter().find(|p| p.root == project_root) else {
            return Vec::new();
        };
        project.index.files_named(name)
    }

    fn confirm_untrusted(
        &self,
        project_root: PathBuf,
        source: String,
        file: PathBuf,
        line: Option<u32>,
    ) -> Pin<Box<dyn Future<Output = bool> + Send>> {
        let app = self.app.clone();
        let pending = self.pending.clone();
        let id = self.next_id.fetch_add(1, Ordering::Relaxed).wrapping_add(1);
        Box::pin(async move {
            let Some(label) = crate::windows::project_window_label(&app, &project_root) else {
                return false;
            };
            let (tx, rx) = oneshot::channel();
            pending.lock().insert(id, tx);
            crate::windows::focus_window(&app, &label);
            TauriSink { app: app.clone(), window: Some(label) }.emit(IdeEvent::FileApiConfirm {
                id,
                source,
                path: ide_core::IpcPath::from(file),
                line,
            });
            match tokio::time::timeout(CONFIRM_TIMEOUT, rx).await {
                Ok(Ok(allowed)) => allowed,
                _ => {
                    pending.lock().remove(&id);
                    app.state::<AppState>().sink.emit(IdeEvent::FileApiConfirmDone { id });
                    false
                }
            }
        })
    }

    fn offer_url(&self, url: tauri::Url) -> Pin<Box<dyn Future<Output = ide_web::file_api::UrlOutcome> + Send>> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed).wrapping_add(1);
        Box::pin(url::offer(self.app.clone(), id, url))
    }

    fn open_file(&self, project_root: PathBuf, file: PathBuf, line: Option<u32>, column: Option<u32>) -> IdeResult<()> {
        crate::windows::open_file_in_project_window(&self.app, &project_root, file, line, column)
    }
}
