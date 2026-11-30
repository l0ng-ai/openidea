use crate::ChangeKind;
use ide_core::IpcPath;
use serde::{Deserialize, Serialize};
use specta::Type;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SvnInfo {
    pub root: IpcPath,
    pub url: String,
    pub repo_root_url: String,
    pub relative_url: Option<String>,
    pub branch: Option<String>,
    pub uuid: Option<String>,
    pub kind: Option<String>,
    pub depth: Option<String>,
    pub schedule: Option<String>,
    pub wc_format: Option<String>,
    pub revision: u64,
    pub last_changed_rev: Option<u64>,
    pub last_changed_author: Option<String>,
    pub last_changed_time_ms: Option<f64>,
    pub lock_owner: Option<String>,
    pub lock_comment: Option<String>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum SvnDepth {
    #[default]
    Infinity,
    Immediates,
    Files,
    Empty,
}

impl SvnDepth {
    pub(crate) fn as_cli_arg(self) -> &'static str {
        match self {
            Self::Infinity => "infinity",
            Self::Immediates => "immediates",
            Self::Files => "files",
            Self::Empty => "empty",
        }
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SvnUpdateResult {
    pub revision: Option<u64>,
    pub updated: u32,
    pub added: u32,
    pub deleted: u32,
    pub merged: u32,
    pub conflicted: u32,
    pub output: Vec<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SvnMergeResult {
    pub updated: u32,
    pub added: u32,
    pub deleted: u32,
    pub conflicted: u32,
    pub dry_run: bool,
    pub output: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum SvnCopySource {
    WorkingCopy,
    Head,
    Revision { rev: String },
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SvnBranchEntry {
    pub name: String,
    pub url: String,
    pub revision: Option<u64>,
    pub author: Option<String>,
    pub time_ms: Option<f64>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SvnBranchLayout {
    pub repo_root_url: String,
    pub trunk_url: Option<String>,
    pub branches: Vec<SvnBranchEntry>,
    pub tags: Vec<SvnBranchEntry>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SvnIncomingChange {
    pub path: IpcPath,
    pub rel_path: String,
    pub kind: ChangeKind,
    pub remote_rev: Option<u64>,
    pub author: Option<String>,
    pub time_ms: Option<f64>,
    pub local_kind: Option<ChangeKind>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SvnProperty {
    pub name: String,
    pub value: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct SvnAnnotateOptions {
    pub use_merge_history: bool,
    pub ignore_whitespace: bool,
}

impl Default for SvnAnnotateOptions {
    fn default() -> Self {
        Self { use_merge_history: false, ignore_whitespace: true }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SvnRemoteEntry {
    pub name: String,
    pub url: String,
    pub kind: String,
    pub size: Option<u64>,
    pub revision: Option<u64>,
    pub author: Option<String>,
    pub time_ms: Option<f64>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SvnEligibleRevision {
    pub revision: u64,
    pub author: String,
    pub time_ms: f64,
    pub message: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SvnPropertyDiff {
    pub name: String,
    pub value: Option<String>,
    pub base_value: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct SvnUpdateOptions {
    pub revision: Option<String>,
    pub depth: Option<SvnDepth>,
    pub set_depth: bool,
    pub ignore_externals: Option<bool>,
    pub force: bool,
    pub paths: Option<Vec<IpcPath>>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct SvnSwitchOptions {
    pub url: String,
    pub revision: Option<String>,
    pub depth: Option<SvnDepth>,
    pub set_depth: bool,
    pub ignore_ancestry: bool,
    pub force: bool,
    pub path: Option<IpcPath>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct SvnMergeOptions {
    pub source_url: String,
    pub revisions: Option<String>,
    pub reintegrate: bool,
    pub dry_run: bool,
    pub record_only: bool,
    pub ignore_ancestry: bool,
    pub force: bool,
    pub ignore_whitespace: Option<String>,
    pub target_path: Option<IpcPath>,
}
