use super::blocking;
use crate::Host;
use ide_command::command;
use ide_core::{ChangeSet, DocId, IdeResult};
use ide_workspace::DocumentInfo;
use std::path::PathBuf;

/// Opens a document. Async: reading and decoding a large file must not block
/// the main thread (synchronous commands run on it).
#[command(trust = always)]
pub async fn doc_open(host: &Host, window: &str, path: PathBuf) -> IdeResult<DocumentInfo> {
    let project = host.project(window)?;
    host.blocking(move || {
        let info = project.documents.open(&path)?;
        project.index.mark_recent(&path);
        if let Some(dir) = path.parent().filter(|_| project.light) {
            project.watch_light_dir(dir);
        }
        Ok(info)
    })
    .await
}

#[command(trust = always)]
pub async fn doc_close(host: &Host, window: &str, doc: DocId) -> IdeResult<()> {
    let project = host.project(window)?;
    blocking(move || {
        project.documents.close(doc);
        ide_core::memory::release_free_pages_soon();
        Ok(())
    })
    .await
}

/// Opens an editable untitled buffer (a new-file tab); it reaches the disk
/// through `doc_save_as`, which turns it into a regular file document.
#[command(trust = always)]
pub async fn doc_open_untitled(host: &Host, window: &str, name: Option<String>) -> IdeResult<DocumentInfo> {
    // `name` re-references an already minted buffer instead of creating one.
    let project = host.project(window)?;
    host.blocking(move || project.documents.open_untitled(name.as_deref())).await
}

/// Save As for an untitled buffer: writes it to `path` and re-keys the buffer
/// (undo history and version are kept; the language is re-detected).
#[command(trust = always)]
pub async fn doc_save_as(host: &Host, window: &str, doc: DocId, path: PathBuf) -> IdeResult<DocumentInfo> {
    // LightEdit windows start watching the saved file's folder.
    let project = host.project(window)?;
    host.blocking(move || {
        let info = project.documents.save_as(doc, &path)?;
        if ide_build::maven::is_load_input_path(&path) {
            ide_build::maven::invalidate_loads(&project.root);
        }
        project.agents.review_ide_created(&path);
        if let Some(dir) = path.parent().filter(|_| project.light) {
            project.watch_light_dir(dir);
        }
        Ok(info)
    })
    .await
}

/// Copies the current buffer, including unsaved edits, without changing the source; false for the source itself.
#[command(trust = always)]
pub async fn doc_copy_as(host: &Host, window: &str, doc: DocId, path: PathBuf) -> IdeResult<bool> {
    let project = host.project(window)?;
    let open = project.documents.snapshot(doc)?;
    let copies = [ide_workspace::FileMove { from: open.path.clone(), to: path.clone().into() }];
    let edit = super::refactor::copy_edits(&project, &copies, Some(open)).await;
    let sink = host.window_sink(window);
    host.blocking(move || {
        let copied = project.documents.copy_as(doc, &path)?;
        if copied {
            if ide_build::maven::is_load_input_path(&path) {
                ide_build::maven::invalidate_loads(&project.root);
            }
            super::refactor::update_copies(edit, &sink);
            project.agents.review_ide_created(&path);
        }
        if let Some(dir) = path.parent().filter(|_| project.light) {
            project.watch_light_dir(dir);
        }
        Ok(copied)
    })
    .await
}

/// Applies a CodeMirror change set; returns the new version. Rejects with
/// `outOfSync` when `base_version` is stale; the UI then calls `doc_snapshot`. The project's
/// other windows get the edit as a patch: the backend does not echo an edit to the window that
/// made it.
#[command(trust = always, desktop_body = async)]
pub async fn doc_edit(host: &Host, window: &str, doc: DocId, base_version: u32, changes: ChangeSet) -> IdeResult<u32> {
    let project = host.project(window)?;
    let views = project.views.clone();
    let mirrored = (views.windows().len() > 1).then(|| changes.changes.clone());
    let version = blocking(move || project.documents.edit(doc, base_version, changes)).await?;
    if let Some(changes) = mirrored {
        views.emit_except(
            host.owner_window(window),
            ide_core::IdeEvent::DocPatched { doc, base_version, version, changes, workspace_edit: false },
        );
    }
    Ok(version)
}

#[command(trust = always)]
pub async fn doc_save(host: &Host, window: &str, doc: DocId) -> IdeResult<()> {
    let project = host.project(window)?;
    host.blocking(move || {
        let (_, written) = project.documents.save_written(doc, false)?;
        user_saved(&project, doc, written);
        remember_saved_encodings(&project);
        Ok(())
    })
    .await?;
    host.debugger.refresh_source_mirrors(host.owner_window(window)).await
}

/// Load Changes from Disk: discards the buffer's unsaved changes and reads its file again.
#[command(trust = always)]
pub async fn doc_reload_from_disk(host: &Host, window: &str, doc: DocId) -> IdeResult<()> {
    let project = host.project(window)?;
    host.blocking(move || project.documents.discard_and_reload(doc)).await
}

/// Tells review what a save asked for in the editor put on disk. Saves made for an agent's
/// tools do not come this way.
fn user_saved(project: &crate::project::Project, doc: DocId, written: Option<Vec<u8>>) {
    if let Some(bytes) = written
        && let Ok((path, _)) = project.documents.identity(doc)
    {
        if ide_build::maven::is_load_input_path(&path) {
            ide_build::maven::invalidate_loads(&project.root);
        }
        project.agents.review_user_saved(&path, &bytes);
    }
}

/// An automatic save: `false` (nothing written) when the file changed on disk after the
/// buffer was edited, which only an explicit save overwrites.
#[command(trust = always)]
pub async fn doc_autosave(host: &Host, window: &str, doc: DocId) -> IdeResult<bool> {
    let project = host.project(window)?;
    let saved = host
        .blocking(move || {
            let (saved, written) = project.documents.save_written(doc, true)?;
            user_saved(&project, doc, written);
            remember_saved_encodings(&project);
            Ok(saved)
        })
        .await?;
    if saved {
        host.debugger.refresh_source_mirrors(host.owner_window(window)).await?;
    }
    Ok(saved)
}

#[command(trust = always)]
pub async fn doc_sync_from_disk(host: &Host, window: &str) -> IdeResult<()> {
    // Recovers external changes missed by the project's file watchers.
    let project = host.project(window)?;
    host.blocking(move || {
        if project.settings.effective().files.sync_on_focus {
            project.documents.sync_from_disk();
        }
        Ok(())
    })
    .await
}

#[command(trust = always)]
pub async fn doc_snapshot(host: &Host, window: &str, doc: DocId) -> IdeResult<DocumentInfo> {
    let project = host.project(window)?;
    host.blocking(move || project.documents.snapshot(doc)).await
}

pub mod commands;
pub use commands::*;

#[cfg(test)]
mod tests;

ide_command::domain!(
    doc:
    doc_close,
    doc_copy_as,
    doc_edit,
    doc_open,
    doc_open_untitled,
    doc_reload_from_disk,
    doc_save,
    doc_autosave,
    doc_save_as,
    doc_snapshot,
    doc_sync_from_disk,
);
