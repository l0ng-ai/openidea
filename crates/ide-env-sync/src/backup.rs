//! Pre-overwrite backup snapshots and one-click rollback (#6657).
//!
//! Before overwriting or creating any file during Push (on remote) or Pull (on desktop),
//! the previous state is snapshotted under `<data_dir>/env-sync/backups/<snapshot_id>/`.
//! Retaining the last `MAX_BACKUP_SNAPSHOTS` makes sync and push-only auto-sync safe to undo.

use crate::baseline::now_ms;
use crate::model::{
    EnvSyncBackupSummary, EnvSyncDirection, EnvSyncItemOutcome, EnvSyncRollbackResult, MAX_BACKUP_SNAPSHOTS,
};
use ide_core::{IdeError, IdeResult};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotFileRecord {
    pub item_id: String,
    pub label: String,
    pub absolute_path: String,
    pub existed: bool,
    /// Relative filename inside the snapshot's `files/` directory when `existed` is true.
    pub backup_file: Option<String>,
    /// Raw `blake3` hash of the file written by the sync operation (checked during rollback).
    pub written_hash: Option<String>,
    pub executable: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotManifest {
    pub id: String,
    pub created_at_ms: f64,
    pub direction: EnvSyncDirection,
    pub host_key: String,
    pub location: String,
    pub files: Vec<SnapshotFileRecord>,
}

fn backups_root(data_dir: &Path) -> PathBuf {
    data_dir.join("env-sync").join("backups")
}

/// Builder accumulating pre-overwrite file copies during one apply batch.
pub struct SnapshotRecorder {
    id: String,
    dir: PathBuf,
    manifest: SnapshotManifest,
    counter: usize,
}

impl SnapshotRecorder {
    pub fn begin(data_dir: &Path, host_key: &str, direction: EnvSyncDirection, location: &str) -> Self {
        let id = format!("snap-{}-{}", (now_ms() as u64), &uuid::Uuid::new_v4().to_string()[..8]);
        let dir = backups_root(data_dir).join(&id);
        Self {
            id: id.clone(),
            dir,
            manifest: SnapshotManifest {
                id,
                created_at_ms: now_ms(),
                direction,
                host_key: host_key.to_owned(),
                location: location.to_owned(),
                files: Vec::new(),
            },
            counter: 0,
        }
    }

    pub fn id(&self) -> &str {
        &self.id
    }

    /// Snapshots `target_path` before mutating it.
    pub fn record_before_write(
        &mut self,
        item_id: &str,
        label: &str,
        target_path: &Path,
        written_hash: Option<String>,
    ) -> IdeResult<()> {
        let existed = target_path.is_file();
        let mut backup_file = None;
        let mut executable = false;
        if existed {
            let files_dir = self.dir.join("files");
            std::fs::create_dir_all(&files_dir)?;
            let name = format!("{:04}.bak", self.counter);
            self.counter += 1;
            let bytes = std::fs::read(target_path)?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                if let Ok(meta) = std::fs::metadata(target_path) {
                    executable = meta.permissions().mode() & 0o111 != 0;
                }
            }
            ide_vfs::write_atomic(&files_dir.join(&name), &bytes)?;
            backup_file = Some(name);
        }
        self.manifest.files.push(SnapshotFileRecord {
            item_id: item_id.to_owned(),
            label: label.to_owned(),
            absolute_path: target_path.to_string_lossy().into_owned(),
            existed,
            backup_file,
            written_hash,
            executable,
        });
        Ok(())
    }

    /// Commits the snapshot manifest to disk and prunes snapshots beyond `MAX_BACKUP_SNAPSHOTS`.
    /// Returns `Ok(None)` if no files were recorded.
    pub fn finish(self, data_dir: &Path) -> IdeResult<Option<String>> {
        if self.manifest.files.is_empty() {
            return Ok(None);
        }
        std::fs::create_dir_all(&self.dir)?;
        let bytes = serde_json::to_vec_pretty(&self.manifest).map_err(|e| IdeError::internal(e.to_string()))?;
        ide_vfs::write_atomic(&self.dir.join("manifest.json"), &bytes)?;
        prune_old_snapshots(data_dir)?;
        Ok(Some(self.id))
    }
}

fn prune_old_snapshots(data_dir: &Path) -> IdeResult<()> {
    let root = backups_root(data_dir);
    let Ok(entries) = std::fs::read_dir(&root) else {
        return Ok(());
    };
    let mut manifests: Vec<(f64, PathBuf)> = entries
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.is_dir())
        .filter_map(|p| {
            let m: SnapshotManifest = serde_json::from_slice(&std::fs::read(p.join("manifest.json")).ok()?).ok()?;
            Some((m.created_at_ms, p))
        })
        .collect();
    manifests.sort_by(|a, b| b.0.total_cmp(&a.0));
    for (_, old_dir) in manifests.into_iter().skip(MAX_BACKUP_SNAPSHOTS) {
        let _ = std::fs::remove_dir_all(old_dir);
    }
    Ok(())
}

/// Lists available backup snapshots under `data_dir`, newest first.
pub fn list_backups(data_dir: &Path, location: &str) -> Vec<EnvSyncBackupSummary> {
    let root = backups_root(data_dir);
    let Ok(entries) = std::fs::read_dir(&root) else {
        return Vec::new();
    };
    let mut list: Vec<EnvSyncBackupSummary> = entries
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.is_dir())
        .filter_map(|p| {
            let m: SnapshotManifest = serde_json::from_slice(&std::fs::read(p.join("manifest.json")).ok()?).ok()?;
            Some(EnvSyncBackupSummary {
                id: m.id,
                created_at_ms: m.created_at_ms,
                direction: m.direction,
                host_key: m.host_key,
                item_count: m.files.len() as u32,
                paths: m.files.into_iter().map(|f| f.absolute_path).collect(),
                location: if m.location.is_empty() { location.to_owned() } else { m.location },
            })
        })
        .collect();
    list.sort_by(|a, b| b.created_at_ms.total_cmp(&a.created_at_ms));
    list
}

/// Restores a snapshot's files with CAS check against `written_hash` so concurrent edits aren't silently lost.
pub fn rollback_snapshot(data_dir: &Path, snapshot_id: &str) -> IdeResult<EnvSyncRollbackResult> {
    if snapshot_id.contains('/') || snapshot_id.contains('\\') || snapshot_id.contains("..") {
        return Err(IdeError::invalid("invalid snapshot id"));
    }
    let dir = backups_root(data_dir).join(snapshot_id);
    let manifest_bytes = std::fs::read(dir.join("manifest.json"))
        .map_err(|_| IdeError::not_found(format!("snapshot `{snapshot_id}`")))?;
    let manifest: SnapshotManifest =
        serde_json::from_slice(&manifest_bytes).map_err(|e| IdeError::internal(e.to_string()))?;

    let mut restored_count = 0u32;
    let mut conflict_count = 0u32;
    let mut outcomes = Vec::new();

    for record in &manifest.files {
        let target = PathBuf::from(&record.absolute_path);
        // Verify file wasn't modified externally since this sync snapshot was written.
        if let Some(expected_written) = record.written_hash.as_deref()
            && let Ok(current_bytes) = std::fs::read(&target)
        {
            let current_hash = blake3::hash(&current_bytes).to_hex().to_string();
            if current_hash != expected_written {
                conflict_count += 1;
                outcomes.push(EnvSyncItemOutcome {
                    item_id: record.item_id.clone(),
                    label: record.label.clone(),
                    applied: false,
                    skipped: false,
                    conflict: true,
                    dry_run: false,
                    message: "Skipped rollback: file changed since the sync snapshot was created.".to_owned(),
                    new_raw_hash: Some(current_hash),
                    new_normalized_hash: None,
                });
                continue;
            }
        }

        if record.existed {
            let Some(bak_name) = record.backup_file.as_deref() else {
                continue;
            };
            let bak_bytes = std::fs::read(dir.join("files").join(bak_name))?;
            if let Some(parent) = target.parent() {
                std::fs::create_dir_all(parent)?;
            }
            ide_vfs::write_atomic(&target, &bak_bytes)?;
            #[cfg(unix)]
            if record.executable {
                use std::os::unix::fs::PermissionsExt;
                if let Ok(meta) = std::fs::metadata(&target) {
                    let mut perms = meta.permissions();
                    perms.set_mode(perms.mode() | 0o111);
                    let _ = std::fs::set_permissions(&target, perms);
                }
            }
            let restored_hash = blake3::hash(&bak_bytes).to_hex().to_string();
            restored_count += 1;
            outcomes.push(EnvSyncItemOutcome {
                item_id: record.item_id.clone(),
                label: record.label.clone(),
                applied: true,
                skipped: false,
                conflict: false,
                dry_run: false,
                message: "Restored previous file contents from backup.".to_owned(),
                new_raw_hash: Some(restored_hash),
                new_normalized_hash: None,
            });
        } else if target.is_file() {
            std::fs::remove_file(&target)?;
            restored_count += 1;
            outcomes.push(EnvSyncItemOutcome {
                item_id: record.item_id.clone(),
                label: record.label.clone(),
                applied: true,
                skipped: false,
                conflict: false,
                dry_run: false,
                message: "Removed newly created file from backup rollback.".to_owned(),
                new_raw_hash: None,
                new_normalized_hash: None,
            });
        } else {
            outcomes.push(EnvSyncItemOutcome {
                item_id: record.item_id.clone(),
                label: record.label.clone(),
                applied: false,
                skipped: true,
                conflict: false,
                dry_run: false,
                message: "Skipped rollback: file was already absent.".to_owned(),
                new_raw_hash: None,
                new_normalized_hash: None,
            });
        }
    }

    Ok(EnvSyncRollbackResult { snapshot_id: snapshot_id.to_owned(), restored_count, conflict_count, outcomes })
}
