//! Desktop glue for the built-in loopback HTTP `/api/file/<path>:<line>` server.

use ide_core::IdeResult;
use ide_web::file_api::{FileApiHandler, FileApiServer, normalize_port};
use parking_lot::Mutex;
use std::future::Future;
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::Arc;
use tauri::AppHandle;
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};

struct Running {
    requested_port: u16,
    server: Option<FileApiServer>,
    generation: u64,
}

/// Process-wide controller for the built-in `/api/file/...` HTTP server.
#[derive(Clone, Default)]
pub struct BuiltInServer {
    inner: Arc<Mutex<Running>>,
}

impl Default for Running {
    fn default() -> Self {
        Self { requested_port: 0, server: None, generation: 0 }
    }
}

impl BuiltInServer {
    /// Starts or restarts the server on `preferred_port` (falling back to consecutive ports).
    pub fn apply(&self, app: AppHandle, runtime: &tokio::runtime::Handle, preferred_port: u16) {
        let port = normalize_port(preferred_port);
        let generation = {
            let mut guard = self.inner.lock();
            if guard.requested_port == port && guard.server.is_some() {
                return;
            }
            if let Some(old) = guard.server.take() {
                old.shutdown();
            }
            guard.requested_port = port;
            guard.generation = guard.generation.wrapping_add(1);
            guard.generation
        };

        let inner = self.inner.clone();
        let handler = Arc::new(DesktopFileApiHandler { app });
        runtime.spawn(async move {
            match FileApiServer::start(port, handler).await {
                Ok(server) => {
                    let mut guard = inner.lock();
                    if guard.generation == generation {
                        guard.server = Some(server);
                    } else {
                        server.shutdown();
                    }
                }
                Err(error) => {
                    tracing::warn!(port, %error, "could not start built-in file API server");
                }
            }
        });
    }
}

struct DesktopFileApiHandler {
    app: AppHandle,
}

impl FileApiHandler for DesktopFileApiHandler {
    fn open_projects(&self) -> Vec<PathBuf> {
        crate::windows::open_project_roots(&self.app)
    }

    fn confirm_untrusted(
        &self,
        source: String,
        file: PathBuf,
        line: Option<u32>,
    ) -> Pin<Box<dyn Future<Output = bool> + Send>> {
        let app = self.app.clone();
        let target = match line {
            Some(line) => format!("{}:{line}", file.display()),
            None => file.display().to_string(),
        };
        let message = format!(
            "An external request from {source} wants to open:\n\n{target}\n\nAllow opening files from this source?"
        );
        Box::pin(async move {
            let (tx, rx) = tokio::sync::oneshot::channel();
            app.dialog()
                .message(message)
                .title("Open File Request")
                .kind(MessageDialogKind::Warning)
                .buttons(MessageDialogButtons::OkCancelCustom("Open".into(), "Cancel".into()))
                .show(move |allowed| {
                    let _ = tx.send(allowed);
                });
            rx.await.unwrap_or(false)
        })
    }

    fn open_file(&self, project_root: PathBuf, file: PathBuf, line: Option<u32>, column: Option<u32>) -> IdeResult<()> {
        crate::windows::open_file_in_project_window(&self.app, &project_root, file, line, column)
    }
}
