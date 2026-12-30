//! Keep a Cocos asset and its adjacent metadata together on Undo. The usual
//! history size and count limits apply, including to binary textures.

use super::{
    DELETED, DeletionUndo, HistoryEntry, HistoryKind, LocalHistory, UndoBlob, blob_id, now_ms, restore_deleted_bytes,
};
use crate::cocos::{
    self,
    assets::{meta_path, project_root, restore_cocos},
};
use ide_core::{IdeError, IdeResult, IpcPath};
use std::{
    fs,
    path::{Component, Path},
};

impl LocalHistory {
    pub(super) fn store_cocos_binary(&self, path: &Path, bytes: &[u8]) -> IdeResult<String> {
        let id = blob_id(bytes);
        let size = bytes.len() as u64;
        let mut state = self.state.lock();
        self.store_blob(&mut state, &id, bytes, true)?;
        self.append(
            &mut state,
            HistoryEntry {
                id: id.clone(),
                path: path.into(),
                timestamp_ms: now_ms(),
                label: DELETED.to_owned(),
                size,
                kind: HistoryKind::Snapshot,
                undo_blob: Some(UndoBlob { id: id.clone(), size }),
            },
        )?;
        self.maybe_enforce_retention(&mut state);
        Ok(id)
    }

    pub(super) fn restore_cocos_group(&self, undo: &DeletionUndo) -> Option<Vec<IpcPath>> {
        let first = undo.directories.first().or_else(|| undo.files.first().map(|file| &file.path))?;
        let root = project_root(first);
        if root.is_none() {
            // A lost manifest must not reactivate Creator or restore an old UUID
            // beside a replacement file. Reject only an archived Creator pair.
            let metadata = meta_path(first);
            let sidecar = undo.files.iter().find(|file| file.path.0 == metadata)?;
            let bytes = self.read_blob(&sidecar.id).ok()?;
            let archived: serde_json::Value =
                serde_json::from_slice(bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&bytes)).ok()?;
            let cfg = cocos::config();
            if !archived["ver"].is_string()
                || !archived["importer"].is_string()
                || !archived[&cfg.sub_assets].is_object()
                || !archived[&cfg.metadata_id].as_str().is_some_and(|id| uuid::Uuid::try_parse(id).is_ok())
            {
                return None;
            }
        }
        let result = root.ok_or_else(|| IdeError::invalid("Cocos asset project changed")).and_then(|root| {
            restore_cocos(root, first, |staged| {
                if !undo.skipped.is_empty() {
                    return Err(IdeError::invalid("Incomplete Cocos asset snapshot"));
                }
                let metadata = meta_path(first);
                let destination = |path: &Path| {
                    if path == first.as_ref() {
                        return Ok(staged.to_owned());
                    }
                    if path == metadata {
                        return Ok(meta_path(staged));
                    }
                    if let Ok(relative) = path.strip_prefix(first)
                        && relative.components().all(|part| matches!(part, Component::Normal(_)))
                    {
                        return Ok(staged.join(relative));
                    }
                    Err(IdeError::invalid("Unexpected path in Cocos asset snapshot"))
                };
                for dir in &undo.directories {
                    fs::create_dir(destination(dir)?)?;
                }
                for file in &undo.files {
                    restore_deleted_bytes(&destination(&file.path)?, &self.read_blob(&file.id)?)?;
                }
                Ok(())
            })
        });
        if let Err(error) = result {
            tracing::debug!("cannot restore Cocos asset {}: {error}", first.display());
            let mut skipped = undo.skipped.clone();
            skipped.extend(undo.paths().into_iter().map(IpcPath::from));
            skipped.sort();
            skipped.dedup();
            return Some(skipped);
        }
        Some(Vec::new())
    }
}
