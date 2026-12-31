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

/// In the local data folder, readable by this user only: the port and the token of this run, for
/// programs that open files without a confirmation.
const ACCESS_FILE: &str = "built-in-server.json";

const CONFIRM_TIMEOUT: Duration = Duration::from_secs(300);

/// Process-wide coordinator for the built-in server's `/api/file` endpoint and its pending
/// frontend confirmation prompts.
#[derive(Clone, Default)]
pub struct BuiltInServer {
    pub(crate) urls: url::Requests,
    pending: Arc<Mutex<HashMap<u64, oneshot::Sender<bool>>>>,
    next_id: Arc<AtomicU64>,
    applying: Arc<tokio::sync::Mutex<()>>,
}

impl BuiltInServer {
    /// Brings [`Host::web`] in line with the settings: stopped, or listening on the configured
    /// port (falling back to consecutive ports) with the desktop `/api/file` handler.
    pub fn apply(&self, app: AppHandle, host: Arc<Host>) {
        let handler = Arc::new(DesktopFileApiHandler {
            app,
            host: host.clone(),
            pending: self.pending.clone(),
            next_id: self.next_id.clone(),
        });
        let runtime_host = host.clone();
        let applying = self.applying.clone();
        host.runtime.spawn(async move {
            // Read under the lock, so the last of several quick changes is the one that stays.
            let _applying = applying.lock().await;
            let host = runtime_host;
            let (enabled, port) = host
                .global_settings
                .read_effective(|s| (s.debugger.built_in_server_enabled, s.debugger.built_in_server_port));
            let access = host.local_data_dir.join(ACCESS_FILE);
            if !enabled {
                host.web.stop_file_api().await;
                let _ = tokio::fs::remove_file(&access).await;
                return;
            }
            let port = match host.web.start_file_api(port, handler).await {
                Ok(port) => port,
                Err(error) => {
                    tracing::warn!(port, %error, "could not start built-in web server");
                    return;
                }
            };
            let token = host.web.file_api_token().await;
            let written = ide_host::ops::blocking(move || {
                let access = serde_json::json!({ "port": port, "token": token }).to_string();
                std::fs::create_dir_all(&host.local_data_dir)?;
                Ok(ide_core::private_temp::write_private(&host.local_data_dir.join(ACCESS_FILE), access.as_bytes())?)
            });
            if let Err(error) = written.await {
                tracing::warn!(%error, "could not write the built-in web server's access file");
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
