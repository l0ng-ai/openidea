use crate::{TaskFile, write_file};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::fs::{self, File, OpenOptions, TryLockError};
use std::io;
use std::path::{Path, PathBuf};

const INACTIVE_MS: f64 = 30.0 * 24.0 * 60.0 * 60.0 * 1_000.0;

const STORE_MAX: u64 = 4 * 1024 * 1024 * 1024;
const STORE_TARGET: u64 = 3 * 1024 * 1024 * 1024;

pub(crate) const EXPIRED: &str = "File rollback is unavailable because this checkpoint expired.";

/// Every open manager holds a shared lease. Only the first opener can sweep, before
/// it publishes any tasks, and keeps an exclusive lease until the sweep has finished.
pub(super) struct StoreLease {
    lock: File,
    exclusive: bool,
}

impl StoreLease {
    pub(super) fn open(store: &Path) -> io::Result<Self> {
        let mut lock_name = store.file_name().ok_or(io::ErrorKind::InvalidInput)?.to_os_string();
        lock_name.push(".checkpoint-retention.lock");
        let lock_path = store.with_file_name(lock_name);
        if let Some(parent) = lock_path.parent() {
            fs::create_dir_all(parent)?;
        }
        let lock = OpenOptions::new().create(true).truncate(false).read(true).write(true).open(lock_path)?;
        let exclusive = match lock.try_lock() {
            Ok(()) => true,
            Err(TryLockError::WouldBlock) => {
                lock.lock_shared()?;
                false
            }
            Err(TryLockError::Error(error)) => return Err(error),
        };
        Ok(Self { lock, exclusive })
    }

    pub(super) fn can_sweep(&self) -> bool {
        self.exclusive
    }

    pub(super) fn finish_sweep(&mut self) -> io::Result<()> {
        if self.exclusive {
            self.lock.unlock()?;
            self.lock.lock_shared()?;
            self.exclusive = false;
        }
        Ok(())
    }
}

pub(super) struct SavedTask {
    pub path: PathBuf,
    pub file: TaskFile,
    pub entries: usize,
}

pub(super) fn sweep(
    store: &Path,
    tasks: &mut [SavedTask],
    all_readable: bool,
    externally_live: &HashSet<String>,
    now: f64,
) {
    // A fork's saved baseline can belong to its source, even if both tasks are archived.
    let fork_baselines: HashSet<_> = tasks
        .iter()
        .filter_map(|task| {
            let saved = task.file.saved.as_ref()?;
            (saved != &format!("{}.before", task.file.task.id)).then(|| saved.clone())
        })
        .collect();

    let mut eligible: Vec<_> = tasks
        .iter_mut()
        .filter(|task| {
            let snapshot = &task.file.task;
            let id = &snapshot.id;
            // Restart has cleared stale runtime state for tasks with no live worker.
            valid_id(id)
                && task.path == store.join(format!("{id}.json"))
                && !externally_live.contains(id)
                && snapshot.queue.is_empty()
        })
        .collect();
    let baseline_can_expire = |task: &SavedTask, path: &Path| {
        all_readable
            && path
                .file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| task.file.saved.as_deref() == Some(name) && !fork_baselines.contains(name))
    };

    for task in &mut eligible {
        if now - task.file.task.updated_ms > INACTIVE_MS {
            let (baseline, turns) = copy_dirs(store, task);
            let prune_baseline = baseline_can_expire(task, &baseline) && is_directory(&baseline);
            expire(task, prune_baseline.then_some(baseline.as_path()), is_directory(&turns).then_some(turns.as_path()));
        }
    }

    let sizes = store_copy_sizes(store);
    let mut total = sizes.values().copied().fold(0u64, u64::saturating_add);
    if total <= STORE_MAX {
        return;
    }
    eligible.sort_unstable_by(|a, b| {
        a.file.task.updated_ms.total_cmp(&b.file.task.updated_ms).then_with(|| a.file.task.id.cmp(&b.file.task.id))
    });
    for task in eligible {
        let (baseline, turns) = copy_dirs(store, task);
        let baseline_exists = is_directory(&baseline);
        // Evict whole tasks. Keep tasks whose baseline is shared with another task.
        if baseline_exists && !baseline_can_expire(task, &baseline) {
            continue;
        }
        let baseline = baseline_exists.then_some(baseline.as_path());
        let turns = is_directory(&turns).then_some(turns.as_path());
        if expire(task, baseline, turns) {
            for path in [baseline, turns].into_iter().flatten() {
                let remaining = if is_directory(path) { directory_bytes(path).ok() } else { Some(0) };
                if let (Some(previous), Some(remaining)) = (sizes.get(path), remaining) {
                    total = total.saturating_sub(previous.saturating_sub(remaining));
                }
            }
        }
        if total <= STORE_TARGET {
            break;
        }
    }
}

fn copy_dirs(store: &Path, task: &SavedTask) -> (PathBuf, PathBuf) {
    let id = &task.file.task.id;
    (store.join(format!("{id}.before")), store.join(format!("{id}.turn")))
}

fn expire(task: &mut SavedTask, baseline: Option<&Path>, turns: Option<&Path>) -> bool {
    if baseline.is_none() && turns.is_none() {
        return false;
    }
    if let Err(error) = mark_expired(task, baseline.is_some(), turns.is_some()) {
        tracing::warn!("expiring agent checkpoints for {}: {error}", task.file.task.id);
        return false;
    }
    for path in [baseline, turns].into_iter().flatten() {
        remove(path);
    }
    true
}

fn store_copy_sizes(store: &Path) -> HashMap<PathBuf, u64> {
    fs::read_dir(store)
        .into_iter()
        .flatten()
        .filter_map(Result::ok)
        .map(|entry| entry.path())
        .filter(|path| path.extension().is_some_and(|ext| ext == "before" || ext == "turn") && is_directory(path))
        .filter_map(|path| match directory_bytes(&path) {
            Ok(bytes) => Some((path, bytes)),
            Err(error) => {
                tracing::warn!("measuring agent checkpoints {}: {error}", path.display());
                None
            }
        })
        .collect()
}

fn directory_bytes(path: &Path) -> io::Result<u64> {
    let mut bytes = 0u64;
    let mut pending = vec![path.to_path_buf()];
    while let Some(dir) = pending.pop() {
        for entry in fs::read_dir(dir)? {
            let entry = entry?;
            let meta = entry.metadata()?;
            if meta.is_dir() {
                pending.push(entry.path());
            } else if meta.is_file() {
                bytes = bytes.saturating_add(meta.len());
            }
        }
    }
    Ok(bytes)
}

fn valid_id(id: &str) -> bool {
    id.len() == 32 && id.bytes().all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn is_directory(path: &Path) -> bool {
    path.symlink_metadata().is_ok_and(|metadata| metadata.is_dir())
}

fn remove(path: &Path) {
    if let Err(error) = fs::remove_dir_all(path) {
        tracing::warn!("removing expired agent checkpoints {}: {error}", path.display());
    }
}

/// Commit the unavailable state first. A failed or interrupted deletion can then retry
/// next time without advertising a restore whose files might already be gone.
fn mark_expired(task: &mut SavedTask, baseline: bool, turns: bool) -> Result<(), String> {
    let bytes = fs::read(&task.path).map_err(|error| error.to_string())?;
    let mut record: Value = serde_json::from_slice(&bytes).map_err(|error| error.to_string())?;
    let mut expired = task.file.task.expired_checkpoints.as_deref().cloned().unwrap_or_default();
    expired.baseline |= baseline;
    let entries = record.get("entries").and_then(Value::as_array).ok_or("missing task entries")?;
    let count = entries
        .iter()
        .filter(|entry| {
            entry.get("type").and_then(Value::as_str) == Some("user")
                && entry.get("steered").and_then(Value::as_bool) != Some(true)
        })
        .count();
    let count = u32::try_from(count).map_err(|error| error.to_string())?;
    // The task baseline is the first turn's fallback when it has no separate snapshot.
    expired.turns = expired.turns.max(if turns { count } else { count.min(1) });
    let header = record.get_mut("task").and_then(Value::as_object_mut).ok_or("missing task header")?;
    header.insert("expiredCheckpoints".into(), serde_json::to_value(&expired).map_err(|error| error.to_string())?);
    write_file(&task.path, &serde_json::to_vec(&record).map_err(|error| error.to_string())?)?;
    task.file.task.expired_checkpoints = Some(Box::new(expired));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_open_manager_blocks_the_next_sweep_until_it_closes() {
        let store = tempfile::tempdir().unwrap();
        let path = store.path().join("store");
        let mut first = StoreLease::open(&path).unwrap();
        assert!(!path.exists());
        assert!(first.can_sweep());
        first.finish_sweep().unwrap();
        let second = StoreLease::open(&path).unwrap();
        assert!(!second.can_sweep());
        drop(first);
        drop(second);
        assert!(StoreLease::open(&path).unwrap().can_sweep());
    }
}
