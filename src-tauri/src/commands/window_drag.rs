//! Native drags started from the web UI: the window from its title bar, files out to other apps.

use crate::state::AppState;
use ide_command::desktop_command;
use ide_core::event::NotifyLevel;
use ide_core::{CancellationToken, IdeError, IdeEvent, IdeResult, SharedSink, TaskId};
use parking_lot::Mutex;
use serde::Deserialize;
use specta::Type;
use std::path::PathBuf;
use std::sync::Arc;
use tauri::{State, WebviewWindow};

/// Starts dragging `window` while the primary mouse button is still down; returns whether a drag began.
///
/// macOS WebKit can deliver a tap's `mousedown` after the button is already up. AppKit would then run
/// its drag loop with no release left to end it, and the window follows the pointer until the next click.
///
/// On Windows, `start_dragging` posts `WM_NCLBUTTONDOWN`/`HTCAPTION`. If the button is already up
/// (a short click that only activated a background window, after an async invoke), Win32's move loop
/// follows the pointer until the next click (#7142).
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub fn window_start_drag(window: WebviewWindow) -> IdeResult<bool> {
    #[cfg(target_os = "macos")]
    if objc2_app_kit::NSEvent::pressedMouseButtons() & 1 == 0 {
        return Ok(false);
    }
    #[cfg(windows)]
    if !primary_mouse_button_down() {
        return Ok(false);
    }
    window.start_dragging().map_err(|e| IdeError::internal(e.to_string()))?;
    Ok(true)
}

#[cfg(windows)]
fn primary_button_vk(swapped: bool) -> u16 {
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{VK_LBUTTON, VK_RBUTTON};
    if swapped { VK_RBUTTON } else { VK_LBUTTON }
}

#[cfg(windows)]
fn primary_mouse_button_down() -> bool {
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::GetAsyncKeyState;
    use windows_sys::Win32::UI::WindowsAndMessaging::{GetSystemMetrics, SM_SWAPBUTTON};
    // GetAsyncKeyState reads physical buttons; map logical primary when left-handed swap is active.
    let swapped = unsafe { GetSystemMetrics(SM_SWAPBUTTON) != 0 };
    let vk = primary_button_vk(swapped);
    // High-order bit is set while the button is down.
    unsafe { GetAsyncKeyState(i32::from(vk)) as u16 & 0x8000 != 0 }
}

#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub fn window_pointer_over_other(window: WebviewWindow) -> IdeResult<bool> {
    #[cfg(target_os = "linux")]
    let window = window.gtk_window().map_err(|error| IdeError::internal(error.to_string()))?;
    Ok(ide_drag_out::pointer_over_other_window(&window)?)
}

/// Drags `paths` (local files and folders) out of `window` while the primary mouse button is
/// still down, so the app they are dropped on copies them (#2867). Resolves when the drag ends,
/// with whether a target took the files.
#[desktop_command(trust = always)]
#[tauri::command]
#[specta::specta]
pub async fn window_drag_files(window: WebviewWindow, paths: Vec<PathBuf>) -> IdeResult<bool> {
    let paths = ide_drag_out::local_paths(paths)?;
    let (started_tx, started_rx) = tokio::sync::oneshot::channel();
    let (done_tx, done_rx) = tokio::sync::oneshot::channel();
    let source = window.clone();
    window
        .run_on_main_thread(move || {
            let done = move |outcome| {
                let _ = done_tx.send(outcome);
            };
            // A tap WebKit delivered late: nothing is held, so the drag would never end.
            #[cfg(target_os = "macos")]
            if objc2_app_kit::NSEvent::pressedMouseButtons() & 1 == 0 {
                let _ = started_tx.send(Ok(()));
                return;
            }
            #[cfg(target_os = "linux")]
            let started = source
                .gtk_window()
                .map_err(|error| std::io::Error::other(error.to_string()))
                .and_then(|gtk_window| ide_drag_out::start(&gtk_window, paths, done));
            #[cfg(any(windows, target_os = "macos"))]
            let started = ide_drag_out::start(&source, paths, done);
            let _ = started_tx.send(started);
        })
        .map_err(|error| IdeError::internal(format!("Cannot start a drag on the main thread: {error}")))?;
    started_rx.await.map_err(|error| IdeError::internal(error.to_string()))??;
    // Dropped without an outcome when the drag never began or its backend lost it.
    Ok(matches!(done_rx.await, Ok(ide_drag_out::Outcome::Dropped)))
}

/// Where promised remote drag-out files are downloaded from.
#[derive(Clone, Debug, Deserialize, Type)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum RemoteDragSource {
    /// Active SSH remote development project of this window.
    RemoteProject,
    /// Desktop-managed filesystem connection (Remote Host: Deployment server or SSH configuration).
    Connection { connection: ide_ssh::FsConnection },
}

/// One remote file or folder offered to another app as a file promise.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct RemoteDragItem {
    pub path: String,
    pub name: String,
    pub is_dir: bool,
}

enum ResolvedRemoteDrag {
    SshSession(Arc<ide_ssh::Session>),
    IrohConnection(ide_pair::Connection),
    Connection { remote: Arc<ide_remote::RemoteService>, connection: ide_ssh::FsConnection },
}

/// Drops duplicate paths and any item nested inside another selected directory so a multi-select
/// of a folder and its children does not promise the same descendant twice.
fn dedupe_remote_items(items: Vec<RemoteDragItem>) -> Vec<RemoteDragItem> {
    fn normalize(path: &str) -> &str {
        let trimmed = path.trim_end_matches('/');
        if trimmed.is_empty() && path.starts_with('/') { "/" } else { trimmed }
    }
    let dirs: Vec<String> =
        items.iter().filter(|item| item.is_dir).map(|item| normalize(&item.path).to_owned()).collect();
    let mut seen = std::collections::HashSet::new();
    items
        .into_iter()
        .filter(|item| {
            let norm = normalize(&item.path);
            if !seen.insert(norm.to_owned()) {
                return false;
            }
            !dirs.iter().any(|dir| {
                if dir == norm {
                    return false;
                }
                if dir == "/" {
                    norm.starts_with('/')
                } else {
                    norm.strip_prefix(dir.as_str()).is_some_and(|rest| rest.starts_with('/'))
                }
            })
        })
        .collect()
}

struct PromiseTransferState {
    active: usize,
}

/// Shared status-bar progress and cancellation for every file promise written by one drop.
struct PromiseTransfer {
    task_id: TaskId,
    sink: SharedSink,
    cancel: CancellationToken,
    _cancel_handle: ide_core::task::CancelHandle,
    state: Mutex<PromiseTransferState>,
}

impl PromiseTransfer {
    fn new(sink: SharedSink) -> Arc<Self> {
        let task_id = TaskId::next();
        let cancel = CancellationToken::new();
        let token = cancel.clone();
        let cancel_handle = ide_core::task::on_cancel(task_id, move || token.cancel());
        Arc::new(Self {
            task_id,
            sink,
            cancel,
            _cancel_handle: cancel_handle,
            state: Mutex::new(PromiseTransferState { active: 0 }),
        })
    }

    fn begin(&self, name: &str) {
        self.state.lock().active += 1;
        self.emit(Some(name.to_owned()), None, false);
    }

    fn progress(&self, path: &str, done: usize, total: usize) {
        let fraction = if total == 0 { None } else { Some(done as f32 / total as f32) };
        let label = path.rsplit('/').next().unwrap_or(path).to_owned();
        self.emit(Some(label), fraction, false);
    }

    fn finish(&self) {
        let mut state = self.state.lock();
        state.active = state.active.saturating_sub(1);
        let all_idle = state.active == 0;
        drop(state);
        if all_idle {
            self.emit(None, Some(1.0), true);
        }
    }

    fn emit(&self, message: Option<String>, fraction: Option<f32>, done: bool) {
        self.sink.emit(IdeEvent::Task {
            id: self.task_id,
            title: "Downloading".into(),
            message,
            fraction,
            done,
            cancellable: !done,
        });
    }

    fn report_error(&self, name: &str, message: &str) {
        self.sink.emit(IdeEvent::Notify {
            level: NotifyLevel::Error,
            title: format!("Cannot download {name}"),
            body: Some(message.to_owned()),
        });
    }
}

/// Drags remote files and folders out of `window` as OS file promises (`NSFilePromiseProvider` on
/// macOS). Resolves as soon as the drag gesture ends; when accepted by Finder or another app,
/// promised items download asynchronously over SFTP with cancellable status-bar progress.
#[desktop_command(trust = trusted)]
#[tauri::command]
#[specta::specta]
pub async fn window_drag_remote_files(
    window: WebviewWindow,
    state: State<'_, AppState>,
    source: RemoteDragSource,
    items: Vec<RemoteDragItem>,
) -> IdeResult<bool> {
    let mut items = dedupe_remote_items(items);
    let promised: Vec<ide_drag_out::PromiseItem> =
        items.iter().map(|item| ide_drag_out::PromiseItem { name: item.name.clone(), is_dir: item.is_dir }).collect();
    let promised = ide_drag_out::validate_promise_items(promised)?;

    let resolved = match source {
        RemoteDragSource::RemoteProject => {
            let label = AppState::owner_window(window.label());
            let conn =
                state.remote_dev.get(label).ok_or_else(|| IdeError::unavailable("Remote project is disconnected"))?;
            if let Some(session) = conn.ssh_session() {
                for item in &mut items {
                    item.path = crate::remote_dev::sftp_path(&item.path, &conn.os);
                }
                ResolvedRemoteDrag::SshSession(session)
            } else if let Some(iroh) = conn.iroh_connection() {
                ResolvedRemoteDrag::IrohConnection(iroh)
            } else {
                return Err(IdeError::unavailable("Dragging remote files out is only supported over SSH and P2P"));
            }
        }
        RemoteDragSource::Connection { connection } => {
            ResolvedRemoteDrag::Connection { remote: state.remote.clone(), connection }
        }
    };

    let sink = state.host.window_sink(window.label());
    let transfer = PromiseTransfer::new(sink);
    let runtime = tokio::runtime::Handle::current();
    let resolved = Arc::new(resolved);
    let items = Arc::new(items);

    let writer: ide_drag_out::PromiseWriter = Arc::new(move |index, dest| {
        let Some(item) = items.get(index) else {
            return Err(std::io::Error::new(std::io::ErrorKind::InvalidInput, "invalid drag item index"));
        };
        transfer.begin(&item.name);
        let result = runtime.block_on(async {
            let mut on_progress = |path: &str, done: usize, total: usize| {
                transfer.progress(path, done, total);
            };
            match &*resolved {
                ResolvedRemoteDrag::SshSession(session) => {
                    let fs = ide_ssh::RemoteFs::new(session.sftp().await?);
                    let res = ide_remote::service::download_entry_to(
                        &fs,
                        &item.path,
                        &dest,
                        &transfer.cancel,
                        &mut on_progress,
                    )
                    .await;
                    fs.close().await;
                    res
                }
                ResolvedRemoteDrag::IrohConnection(iroh) => {
                    let fs = crate::remote_iroh::open_fs_for_connection(iroh.clone()).await?;
                    let res = ide_remote::service::download_entry_to(
                        &fs,
                        &item.path,
                        &dest,
                        &transfer.cancel,
                        &mut on_progress,
                    )
                    .await;
                    fs.close().await;
                    res
                }
                ResolvedRemoteDrag::Connection { remote, connection } => {
                    remote.download_entry_to(connection, &item.path, &dest, &transfer.cancel, &mut on_progress).await
                }
            }
        });
        transfer.finish();
        match result {
            Ok(report) if report.errors.is_empty() => Ok(()),
            Ok(report) => {
                let message =
                    report.errors.iter().map(|e| format!("{}: {}", e.path, e.message)).collect::<Vec<_>>().join("\n");
                transfer.report_error(&item.name, &message);
                Err(std::io::Error::other(message))
            }
            Err(error) if error.kind == ide_core::error::ErrorKind::Cancelled => {
                Err(std::io::Error::new(std::io::ErrorKind::Interrupted, "Cancelled"))
            }
            Err(error) => {
                transfer.report_error(&item.name, &error.message);
                Err(std::io::Error::other(error.message))
            }
        }
    });

    let (started_tx, started_rx) = tokio::sync::oneshot::channel();
    let (done_tx, done_rx) = tokio::sync::oneshot::channel();
    let target = window.clone();
    window
        .run_on_main_thread(move || {
            let done = move |outcome| {
                let _ = done_tx.send(outcome);
            };
            #[cfg(target_os = "macos")]
            if objc2_app_kit::NSEvent::pressedMouseButtons() & 1 == 0 {
                let _ = started_tx.send(Ok(()));
                return;
            }
            let started = ide_drag_out::start_promised(&target, promised, writer, done);
            let _ = started_tx.send(started);
        })
        .map_err(|error| IdeError::internal(format!("Cannot start a drag on the main thread: {error}")))?;
    started_rx.await.map_err(|error| IdeError::internal(error.to_string()))??;
    Ok(matches!(done_rx.await, Ok(ide_drag_out::Outcome::Dropped)))
}

ide_command::desktop_domain!(window_start_drag, window_pointer_over_other, window_drag_files, window_drag_remote_files);

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dedupes_duplicate_and_nested_remote_items() {
        let item =
            |path: &str, name: &str, is_dir: bool| RemoteDragItem { path: path.into(), name: name.into(), is_dir };
        let result = dedupe_remote_items(vec![
            item("/srv/app", "app", true),
            item("/srv/app/src/main.rs", "main.rs", false),
            item("/srv/app/", "app", true),
            item("/srv/app2/readme.md", "readme.md", false),
            item("/srv/notes.txt", "notes.txt", false),
            item("/srv/notes.txt", "notes.txt", false),
        ]);
        assert_eq!(
            result,
            vec![
                item("/srv/app", "app", true),
                item("/srv/app2/readme.md", "readme.md", false),
                item("/srv/notes.txt", "notes.txt", false),
            ]
        );
    }

    #[cfg(windows)]
    #[test]
    fn primary_button_vk_respects_swapped_setting() {
        use windows_sys::Win32::UI::Input::KeyboardAndMouse::{VK_LBUTTON, VK_RBUTTON};
        assert_eq!(primary_button_vk(false), VK_LBUTTON);
        assert_eq!(primary_button_vk(true), VK_RBUTTON);
    }
}
