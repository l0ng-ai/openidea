//! Persistent desktop 3-way sync baseline store.

use crate::model::EnvSyncPathRewrite;
use ide_core::{IdeError, IdeResult};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

/// Current UTC timestamp in milliseconds as `f64` (matches OpenIDEA IPC conventions).
pub fn now_ms() -> f64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_secs_f64() * 1000.0
}

/// Recorded state of one item from the last successful sync with a host.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BaselineEntry {
    pub normalized_hash: String,
    #[serde(default)]
    pub rewrites: Vec<EnvSyncPathRewrite>,
    pub last_synced_ms: u64,
}

/// Per-`(host_key, workspace_key)` baseline persisted on the desktop.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostBaseline {
    pub host_key: String,
    /// Last observed remote `host-id` UUID marker; a mismatch signals a rebuilt/wiped remote.
    pub remote_host_id: Option<String>,
    pub entries: BTreeMap<String, BaselineEntry>,
}

fn baseline_path(data_dir: &Path, host_key: &str) -> PathBuf {
    let hash = blake3::hash(host_key.as_bytes()).to_hex();
    data_dir.join("env-sync").join("baselines").join(format!("{}.json", &hash[..24]))
}

pub fn load_baseline(data_dir: &Path, host_key: &str) -> HostBaseline {
    let path = baseline_path(data_dir, host_key);
    std::fs::read(&path).ok().and_then(|bytes| serde_json::from_slice::<HostBaseline>(&bytes).ok()).unwrap_or_else(
        || HostBaseline { host_key: host_key.to_owned(), remote_host_id: None, entries: BTreeMap::new() },
    )
}

pub fn save_baseline(data_dir: &Path, baseline: &HostBaseline) -> IdeResult<()> {
    let path = baseline_path(data_dir, &baseline.host_key);
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let bytes = serde_json::to_vec_pretty(baseline).map_err(|e| IdeError::internal(e.to_string()))?;
    ide_vfs::write_atomic(&path, &bytes)?;
    Ok(())
}
