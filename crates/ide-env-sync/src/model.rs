//! IPC and domain models for Remote Environment Sync (#6657).

use serde::{Deserialize, Serialize};
use specta::Type;
use std::collections::BTreeMap;

/// Version of the declarative per-agent adapter registry schema.
pub const ADAPTER_SCHEMA_VERSION: u32 = 1;

/// Maximum size of a single synced text file (2 MiB).
pub const MAX_TEXT_FILE_BYTES: u64 = 2 * 1024 * 1024;

/// Maximum aggregate bytes inside a single skill/command directory (16 MiB).
pub const MAX_SKILL_DIR_BYTES: u64 = 16 * 1024 * 1024;

/// Maximum number of pre-overwrite backup snapshots retained per host.
pub const MAX_BACKUP_SNAPSHOTS: usize = 10;

/// Scope of an environment customization asset.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum EnvSyncScope {
    /// User / host scope (`~` ↔ remote `~`).
    User,
    /// Project / workspace scope (`<local-root>` ↔ `<remote-root>`).
    Workspace,
}

/// Functional category of an environment customization asset.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum EnvSyncCategory {
    Instructions,
    Skills,
    Commands,
    Hooks,
    McpConfig,
    AgentDefaults,
    Plugins,
}

/// Coding agent or tool owning an asset.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum EnvSyncAgent {
    OpenIdea,
    Claude,
    Copilot,
    Codex,
    Cursor,
    Gemini,
    Hermes,
    Shared,
}

/// Security trust classification of an asset.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum EnvSyncTrust {
    /// Pure declarative Markdown/TOML/text with no executable commands, scripts, hooks, or secrets.
    SafeText,
    /// Contains or configures code execution, scripts, hooks, MCP stdio commands, plugins, or secrets.
    /// Never applied silently on Pull or during push-only auto-sync.
    Executable,
}

/// How an asset is serialized and merged onto the target host.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum EnvSyncMergeStrategy {
    /// Whole UTF-8 text file (with LF normalization and Unix executable bit preservation).
    WholeTextFile,
    /// Key-level JSON patch preserving unrelated remote keys (auth state, history, etc.).
    StructuredJsonPatch,
    /// Format-preserving TOML key/table patch preserving unrelated remote keys.
    StructuredTomlPatch,
    /// Plugin manifest/provenance descriptor (never copies mismatched native OS binaries).
    PluginManifest,
}

/// Sync direction.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum EnvSyncDirection {
    /// Desktop → Remote host.
    Push,
    /// Remote host → Desktop.
    Pull,
}

/// 3-way content-hash comparison status (never uses `mtime`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum EnvSyncItemStatus {
    /// Exists only on desktop (or remote was rebuilt/wiped).
    New,
    /// Local changed since baseline; remote still matches baseline (or no baseline and local differs).
    Modified,
    /// Normalized content hash matches on both sides.
    Identical,
    /// Remote changed since baseline while local still matches baseline.
    RemoteNewer,
    /// Both sides diverged from baseline (or differ with no baseline).
    Conflict,
    /// Exists only on the remote host (candidate for Pull; never auto-deleted on Push).
    RemoteOnly,
}

/// Per-item action when applying a sync plan.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum EnvSyncConflictAction {
    /// Apply source side (local for Push, remote for Pull).
    UseSource,
    /// Preserve target side unchanged.
    KeepTarget,
    /// Skip this item.
    Skip,
}

/// Kind of cross-platform portability finding.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum EnvSyncPortabilityKind {
    HomePath,
    WorkspacePath,
    StdioBinary,
    MarkdownHardcodedPath,
}

/// One portability finding or rewrite suggestion for an asset.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct EnvSyncPortabilityHint {
    pub kind: EnvSyncPortabilityKind,
    pub original: String,
    pub suggested: Option<String>,
    /// True when the engine applies a recorded, reversible rewrite on structured config keys.
    /// False for Markdown free text (flagged as a warning only).
    pub reversible: bool,
    /// Remote `which` availability for `StdioBinary` hints (`None` if not probed).
    pub remote_available: Option<bool>,
    /// Resolved remote path from `which`, if found.
    pub remote_resolved_path: Option<String>,
    pub message: String,
}

/// Recorded reversible path rewrite applied to a structured config key.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct EnvSyncPathRewrite {
    pub key_path: String,
    pub from: String,
    pub to: String,
}

/// Kind of plugin represented in the Plugins category.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum EnvSyncPluginKind {
    AgentCli,
}

/// Metadata for a plugin asset.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct EnvSyncPluginMeta {
    pub kind: EnvSyncPluginKind,
    pub plugin_id: String,
    pub name: String,
    pub version: Option<String>,
    pub source_kind: Option<String>,
    pub provenance_json: Option<String>,
    pub has_native_binaries: bool,
    pub compatible_with_target_os: bool,
}

/// Manifest entry for one discovered asset on either desktop or remote host.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct EnvSyncFileManifest {
    /// Stable cross-host identifier (`<adapter_id>::<relative_posix_path>`).
    pub id: String,
    pub adapter_id: String,
    pub adapter_version: u32,
    pub scope: EnvSyncScope,
    pub category: EnvSyncCategory,
    pub agent: EnvSyncAgent,
    pub trust: EnvSyncTrust,
    pub merge_strategy: EnvSyncMergeStrategy,
    pub label: String,
    /// Human-readable path (e.g. `~/.claude/CLAUDE.md` or `.github/skills/foo/SKILL.md`).
    pub display_path: String,
    /// Portable POSIX relative path within its scope root (`~` or workspace root).
    pub relative_path: String,
    /// `blake3` hex digest of the canonical normalized form (LF line endings, home/workspace tokens normalized).
    pub normalized_hash: String,
    /// `blake3` hex digest of the exact raw target file on disk (used for compare-and-swap writes).
    pub raw_hash: String,
    pub size_bytes: u64,
    pub executable: bool,
    pub symlink_target: Option<String>,
    pub git_ignored: bool,
    pub case_collision: bool,
    pub warnings: Vec<String>,
    pub portability_hints: Vec<EnvSyncPortabilityHint>,
    pub stdio_binaries: Vec<String>,
    pub plugin_meta: Option<EnvSyncPluginMeta>,
}

/// Complete manifest returned by a host (`openidea-server` or local discovery).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct EnvSyncHostManifest {
    /// Persistent UUID stored in `<data_dir>/env-sync/host-id` to detect rebuilt/wiped containers.
    pub host_id: String,
    pub os: String,
    pub arch: String,
    pub home_dir: String,
    pub workspace_root: Option<String>,
    pub adapter_schema_version: u32,
    pub items: Vec<EnvSyncFileManifest>,
    /// Remote `which` lookup results: binary name/path → resolved path (or `None` if missing).
    pub which_results: BTreeMap<String, Option<String>>,
}

/// Summary counters for an environment sync plan.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct EnvSyncPlanCounts {
    pub total: u32,
    pub new_count: u32,
    pub modified_count: u32,
    pub identical_count: u32,
    pub remote_newer_count: u32,
    pub conflict_count: u32,
    pub remote_only_count: u32,
    pub executable_count: u32,
    pub warning_count: u32,
}

/// One planned item comparing desktop vs remote against the 3-way baseline.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct EnvSyncPlanItem {
    pub id: String,
    pub adapter_id: String,
    pub adapter_version: u32,
    pub scope: EnvSyncScope,
    pub category: EnvSyncCategory,
    pub agent: EnvSyncAgent,
    pub trust: EnvSyncTrust,
    pub merge_strategy: EnvSyncMergeStrategy,
    pub label: String,
    pub display_path: String,
    pub relative_path: String,
    pub status: EnvSyncItemStatus,
    pub has_path_rewrite: bool,
    pub default_selected: bool,
    pub git_ignored: bool,
    pub executable: bool,
    pub case_collision: bool,
    pub local_size_bytes: Option<u64>,
    pub remote_size_bytes: Option<u64>,
    pub local_raw_hash: Option<String>,
    pub remote_raw_hash: Option<String>,
    pub normalized_local_hash: Option<String>,
    pub normalized_remote_hash: Option<String>,
    pub baseline_hash: Option<String>,
    pub portability_hints: Vec<EnvSyncPortabilityHint>,
    pub warnings: Vec<String>,
    pub plugin_meta: Option<EnvSyncPluginMeta>,
    pub conflict_default: EnvSyncConflictAction,
}

/// Full sync plan computed between desktop and connected remote host.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct EnvSyncPlan {
    pub host_key: String,
    pub remote_host_id: String,
    /// True when the remote host's `host_id` marker is new or changed (e.g. Dev Container rebuild).
    pub remote_rebuilt: bool,
    pub remote_os: String,
    pub remote_arch: String,
    pub local_os: String,
    pub local_home: String,
    pub remote_home: String,
    pub local_workspace: Option<String>,
    pub remote_workspace: Option<String>,
    pub adapter_schema_version: u32,
    pub items: Vec<EnvSyncPlanItem>,
    pub counts: EnvSyncPlanCounts,
}

/// Content diff preview for a selected plan item.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct EnvSyncPreview {
    pub item_id: String,
    pub label: String,
    pub display_path: String,
    pub before_label: String,
    pub after_label: String,
    pub before_text: String,
    pub after_text: String,
    pub binary: bool,
    pub too_large: bool,
    pub warnings: Vec<String>,
    pub portability_hints: Vec<EnvSyncPortabilityHint>,
    pub patch_summary: Vec<String>,
    pub executable_warning: Option<String>,
}

/// Per-item execution choice in an apply request.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct EnvSyncApplyItem {
    pub item_id: String,
    pub conflict_action: EnvSyncConflictAction,
    /// Optional explicit binary command rewrites (original command → replacement command/path).
    #[serde(default)]
    pub rewrite_binaries: BTreeMap<String, String>,
    /// Explicit per-item delete (never propagated automatically).
    #[serde(default)]
    pub delete_target: bool,
}

/// Request from desktop UI to apply a set of items (Push, Pull, or Dry Run).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct EnvSyncApplyRequest {
    pub direction: EnvSyncDirection,
    pub dry_run: bool,
    /// Must be explicitly `true` (after user confirmation) to Pull any `Executable` item.
    #[serde(default)]
    pub allow_executable_pull: bool,
    pub items: Vec<EnvSyncApplyItem>,
}

/// One write/patch operation dispatched to the remote host (or executed locally on Pull).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct EnvSyncWriteOp {
    pub item_id: String,
    pub adapter_id: String,
    pub scope: EnvSyncScope,
    pub category: EnvSyncCategory,
    pub merge_strategy: EnvSyncMergeStrategy,
    pub relative_path: String,
    pub label: String,
    /// Expected raw `blake3` hash of the existing target file for compare-and-swap (`None` = must not exist).
    pub expected_raw_hash: Option<String>,
    /// Full file text (for `WholeTextFile`) or serialized JSON/TOML patch object (for structured merges).
    pub payload: String,
    /// Keys to patch when `merge_strategy` is structured.
    #[serde(default)]
    pub patch_keys: Vec<String>,
    pub executable: bool,
    /// Optional plugin provenance payload for Agent CLI plugin sync.
    #[serde(default)]
    pub plugin_files: BTreeMap<String, String>,
    #[serde(default)]
    pub delete_target: bool,
}

/// Remote batch apply payload sent to `openidea-server`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct EnvSyncRemoteApplyRequest {
    pub host_key: String,
    pub direction: EnvSyncDirection,
    pub dry_run: bool,
    pub ops: Vec<EnvSyncWriteOp>,
}

/// Per-item outcome of an apply or rollback operation.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct EnvSyncItemOutcome {
    pub item_id: String,
    pub label: String,
    pub applied: bool,
    pub skipped: bool,
    pub conflict: bool,
    pub dry_run: bool,
    pub message: String,
    pub new_raw_hash: Option<String>,
    pub new_normalized_hash: Option<String>,
}

/// Result of applying a sync batch.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct EnvSyncApplyResult {
    pub direction: EnvSyncDirection,
    pub dry_run: bool,
    pub snapshot_id: Option<String>,
    pub applied_count: u32,
    pub skipped_count: u32,
    pub conflict_count: u32,
    pub error_count: u32,
    pub outcomes: Vec<EnvSyncItemOutcome>,
    pub timestamp_ms: f64,
}

/// Summary of a pre-overwrite backup snapshot.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct EnvSyncBackupSummary {
    pub id: String,
    pub created_at_ms: f64,
    pub direction: EnvSyncDirection,
    pub host_key: String,
    pub item_count: u32,
    pub paths: Vec<String>,
    /// Where the backup lives (`"remote"` or `"local"`).
    pub location: String,
}

/// Result of rolling back a backup snapshot.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct EnvSyncRollbackResult {
    pub snapshot_id: String,
    pub restored_count: u32,
    pub conflict_count: u32,
    pub outcomes: Vec<EnvSyncItemOutcome>,
}

/// Payload for reading specific remote items for diff preview or Pull.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct EnvSyncReadItemRequest {
    pub item_id: String,
    pub adapter_id: String,
    pub scope: EnvSyncScope,
    pub merge_strategy: EnvSyncMergeStrategy,
    pub relative_path: String,
}

/// Response for reading a remote item.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct EnvSyncReadItemResponse {
    pub item_id: String,
    pub exists: bool,
    pub content: String,
    pub raw_hash: Option<String>,
    pub executable: bool,
    pub binary: bool,
    pub too_large: bool,
    /// For Agent CLI plugins: relative text files inside the plugin directory.
    #[serde(default)]
    pub plugin_files: BTreeMap<String, String>,
}
