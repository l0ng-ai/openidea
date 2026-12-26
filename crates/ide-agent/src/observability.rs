//! Agent Observability engine (Phases 1–3):
//! - Three-state asset accounting (`Attached` → `LoadedOnly` → `Invoked`) across MCP servers,
//!   built-in tools, skills, memory/rules, Agent Plugin Bundles, and IDE WASM Plugins.
//! - Epistemic provenance honesty (`Observed` vs. `Inferred` vs. `LoadedOnly`).
//! - Per-session / per-turn / per-subagent rollups and chronological trace waterfalls.
//! - Cross-task workspace analytics (Dead-Weight Context Report, Reliability & Latency Hotspots,
//!   Unified Plugin Impact) across interactive, swarm, and automation tasks.
//! - OpenTelemetry GenAI (`gen_ai.*`) OTLP/JSON trace export.

use crate::model::{
    AgentCost, AgentEntry, AgentMemoryCatalog, AgentMemoryKind, AgentMemoryOp, AgentMemorySource, AgentPluginCatalog,
    AgentPluginEcosystem, AgentPluginRef, AgentSkillMode, AgentSkillSource, AgentSkillState, AgentStatus,
    AgentSubagentStatus, AgentTask, AgentTokens, AgentToolAttribution, AgentToolCategory, AgentToolDiff,
    AgentToolStatus, AttributionConfidence, McpInvocationRecord, McpScope, McpServer,
};
use ide_core::IpcPath;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use specta::Type;
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::path::{Path, PathBuf};

/// Approximate schema definition tokens per tool on an MCP server when no exact breakdown is reported.
const EST_TOKENS_PER_MCP_TOOL: u32 = 200;
/// Fallback estimated tool count per external MCP server when it has not been probed yet.
const DEFAULT_UNPROBED_MCP_TOOLS: u32 = 8;
/// Fallback token footprint per Auto-mode skill description in prompt metadata.
const EST_TOKENS_PER_AUTO_SKILL: u32 = 120;

/// Metadata about an enabled IDE WASM plugin that contributes MCP tools via `ide-host`.
#[derive(Clone, Debug, Default)]
pub struct IdeWasmPluginInfo {
    pub id: String,
    pub name: String,
    pub enabled: bool,
    pub mcp_tools: Vec<String>,
}

/// Live catalog snapshot passed by `ide-host` to join execution traces against attached assets.
#[derive(Clone, Debug, Default)]
pub struct ObservabilityCatalog {
    pub mcp_servers: Vec<McpServer>,
    pub skills: Vec<AgentSkillState>,
    pub memories: AgentMemoryCatalog,
    pub agent_plugins: AgentPluginCatalog,
    pub ide_wasm_plugins: Vec<IdeWasmPluginInfo>,
    pub ide_mcp_enabled: bool,
    pub ide_mcp_tool_count: u32,
}

/// Complete snapshot of one task's conversation, subagents, and server-verified IDE MCP calls.
#[derive(Clone, Debug)]
pub struct TaskObservabilitySnapshot {
    pub task: AgentTask,
    pub entries: Vec<AgentEntry>,
    pub subagents: Vec<(String, Option<String>, Vec<AgentEntry>)>,
    pub ide_mcp_invocations: Vec<McpInvocationRecord>,
    /// Instruction memory IDs captured at first session launch (`None` for legacy tasks).
    pub startup_memory_ids: Option<Vec<String>>,
}

/// Filter selecting which slice of a task session to inspect.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum ObservabilityScope {
    #[default]
    Session,
    Turn {
        /// 1-based turn index.
        turn: u32,
    },
    Subagent {
        id: String,
    },
}

/// Three-state accounting status for any attached asset.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum AssetUsageState {
    Invoked,
    LoadedOnly,
    Unused,
}

/// How a skill invocation was detected.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum SkillTriggerKind {
    SkillTool,
    SlashCommand,
    SkillFileRead,
}

/// Aggregated statistics for a single tool (MCP or built-in).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ToolUsageRow {
    pub name: String,
    pub display_name: String,
    pub category: AgentToolCategory,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub server: Option<String>,
    pub state: AssetUsageState,
    pub calls: u32,
    pub failures: u32,
    pub total_ms: u64,
    pub avg_ms: u32,
    pub p95_ms: u32,
    pub permission_wait_ms: u64,
    pub output_bytes: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub plugin: Option<AgentPluginRef>,
    pub confidence: AttributionConfidence,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub first_entry_index: Option<u32>,
    pub turns_used: Vec<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub last_error: Option<String>,
    /// Bounded sorted call durations (ms) retained in-memory for accurate cross-task workspace p95
    /// indexing; omitted from IPC serialization.
    #[serde(skip)]
    pub(crate) durations_ms: Vec<u32>,
}

/// Aggregated usage for one MCP server (built-in `openidea` or external).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct McpServerUsage {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub server_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub scope: Option<McpScope>,
    pub builtin: bool,
    pub enabled_in_session: bool,
    pub state: AssetUsageState,
    pub calls: u32,
    pub failures: u32,
    pub total_ms: u64,
    pub avg_ms: u32,
    pub permission_wait_ms: u64,
    pub output_bytes: u64,
    pub tool_count: u32,
    pub est_schema_tokens: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub plugin: Option<AgentPluginRef>,
    pub confidence: AttributionConfidence,
    pub tools: Vec<ToolUsageRow>,
}

/// Aggregated usage for one skill in the session.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SkillUsageRow {
    pub name: String,
    pub source: AgentSkillSource,
    pub mode: AgentSkillMode,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub path: Option<IpcPath>,
    pub state: AssetUsageState,
    pub invocations: u32,
    pub triggers: Vec<SkillTriggerKind>,
    pub turns_used: Vec<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub plugin: Option<AgentPluginRef>,
    pub confidence: AttributionConfidence,
    pub est_tokens: u32,
}

/// Aggregated usage for one memory / instruction / rule file, explicitly separating
/// `Observed` file reads/writes from `LoadedOnly` startup instructions.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct MemoryUsageRow {
    pub id: String,
    pub title: String,
    pub kind: AgentMemoryKind,
    pub source: AgentMemorySource,
    pub path: IpcPath,
    pub state: AssetUsageState,
    pub ops: Vec<AgentMemoryOp>,
    pub read_count: u32,
    pub write_count: u32,
    pub approx_tokens: u32,
    pub line_count: u32,
    pub byte_len: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub plugin: Option<AgentPluginRef>,
    pub confidence: AttributionConfidence,
    pub turns_used: Vec<u32>,
}

/// Unified plugin rollup spanning Agent Plugin Bundles, IDE WASM Plugins, and IDE Core MCP.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct PluginUsageRow {
    pub id: String,
    pub name: String,
    pub ecosystem: AgentPluginEcosystem,
    pub enabled: bool,
    pub state: AssetUsageState,
    pub mcp_calls: u32,
    pub skill_uses: u32,
    pub memory_ops: u32,
    pub failures: u32,
    pub total_ms: u64,
    pub attached_mcp_servers: u32,
    pub attached_skills: u32,
    pub attached_memories: u32,
    pub confidence: AttributionConfidence,
}

/// Span kind in the chronological Turn Trace Waterfall.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum TraceSpanKind {
    Model,
    Tool,
    Mcp,
    Skill,
    Memory,
    Subagent,
}

/// One bar in the Turn Trace Waterfall.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct TraceSpan {
    pub id: String,
    pub label: String,
    pub kind: TraceSpanKind,
    pub turn_index: u32,
    pub offset_ms: u64,
    pub duration_ms: u64,
    pub wait_ms: u64,
    pub status: AgentToolStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub entry_index: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub subagent_id: Option<String>,
    pub depth: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub mcp_server: Option<String>,
    /// Canonical tool identifier for OpenTelemetry `gen_ai.tool.name` (e.g. `check_files`, `Read`, `verify`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub tool_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub plugin_name: Option<String>,
}

/// Per-turn rollup shown in the scope selector and turn summaries.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct TurnUsageSummary {
    pub turn_index: u32,
    pub prompt_preview: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub started_ms: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub ended_ms: Option<f64>,
    pub duration_ms: u64,
    pub model_ms: u64,
    pub tool_ms: u64,
    pub permission_wait_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub tokens: Option<AgentTokens>,
    pub tool_calls: u32,
    pub mcp_calls: u32,
    pub skill_uses: u32,
    pub memory_ops: u32,
    pub failures: u32,
    pub subagent_count: u32,
    pub added_lines: u32,
    pub removed_lines: u32,
}

/// Subagent summary in the scope selector.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SubagentUsageSummary {
    pub id: String,
    pub title: String,
    pub status: AgentSubagentStatus,
    pub tool_calls: u32,
    pub failures: u32,
    pub duration_ms: u64,
    pub turn_index: u32,
}

/// A file the agent changed in the selected scope, attributed to the agents that changed it.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct FileChangeProvenance {
    pub path: IpcPath,
    /// Relative to the task's working directory when inside it.
    pub display_path: String,
    pub added: u32,
    pub removed: u32,
    /// Completed tool calls that changed the file.
    pub edits: u32,
    /// 1-based turns that changed it, ascending.
    pub turns: Vec<u32>,
    /// Agent providers that changed it, in order of their first change.
    pub providers: Vec<String>,
    /// Subagents that changed it, in order of their first change.
    pub subagent_ids: Vec<String>,
    /// Some of its changes were seen in the working copy without an edit reporting them (a shell
    /// command, a generator…): they belong to the turn, not to a known tool call.
    pub outside_edit: bool,
    /// The latest change: its main-conversation entry, or the subagent that made it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub last_entry_index: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub last_subagent_id: Option<String>,
}

/// The tokens of the selected turns, summed.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct TokenTotals {
    /// Everything the model read, the cached part included.
    pub input: u64,
    pub cached: u64,
    pub output: u64,
    /// Turns without counts, but the running one: the totals leave them out.
    pub missing_turns: u32,
}

impl TokenTotals {
    /// `None` when no turn has counts.
    fn of<'a>(turns: impl Iterator<Item = &'a TurnUsageSummary>, running: Option<u32>) -> Option<Self> {
        let (mut totals, mut counted) = (Self::default(), false);
        for turn in turns {
            match &turn.tokens {
                Some(t) => {
                    counted = true;
                    totals.input += u64::from(t.input);
                    totals.cached += u64::from(t.cached);
                    totals.output += u64::from(t.output);
                }
                None if running == Some(turn.turn_index) => {}
                None => totals.missing_turns += 1,
            }
        }
        counted.then_some(totals)
    }
}

/// Top-level KPI counters for the selected scope.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SessionObservabilityKpis {
    pub duration_ms: u64,
    pub model_ms: u64,
    pub tool_ms: u64,
    pub permission_wait_ms: u64,
    pub total_calls: u32,
    pub mcp_calls: u32,
    pub builtin_calls: u32,
    pub skill_uses: u32,
    pub memory_reads: u32,
    pub memory_writes: u32,
    pub failures: u32,
    pub attached_assets: u32,
    pub used_assets: u32,
    pub unused_mcp_schema_tokens: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub context_used_tokens: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub context_max_tokens: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub cost: Option<AgentCost>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub tokens: Option<TokenTotals>,
}

/// Full Level 1 observability report for one task session (or scoped turn/subagent).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SessionObservabilityReport {
    pub task_id: String,
    pub task_title: String,
    pub provider: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub model: Option<String>,
    pub scope: ObservabilityScope,
    pub kpis: SessionObservabilityKpis,
    pub turns: Vec<TurnUsageSummary>,
    pub subagents: Vec<SubagentUsageSummary>,
    pub mcp_servers: Vec<McpServerUsage>,
    pub builtin_tools: Vec<ToolUsageRow>,
    pub skills: Vec<SkillUsageRow>,
    pub memories: Vec<MemoryUsageRow>,
    pub plugins: Vec<PluginUsageRow>,
    /// Files changed by completed tool calls, sorted by path.
    pub changes: Vec<FileChangeProvenance>,
    pub waterfall: Vec<TraceSpan>,
    pub server_verified_ide_mcp_calls: u32,
}

// ─── Phase 3: Cross-Task Workspace Analytics & OTel Export ──────────────────────

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum WorkspaceTimeRange {
    #[default]
    Days7,
    Days30,
    All,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum WorkspaceTaskKindFilter {
    #[default]
    All,
    Interactive,
    Swarm,
    Automation,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceObservabilityFilter {
    pub range: WorkspaceTimeRange,
    pub kind: WorkspaceTaskKindFilter,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub dead_weight_min_sessions: Option<u32>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum DeadWeightAssetKind {
    McpServer,
    AgentPlugin,
    IdeWasmPlugin,
    Skill,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct DeadWeightAsset {
    pub id: String,
    pub name: String,
    pub kind: DeadWeightAssetKind,
    pub attached_tasks: u32,
    pub est_tokens_per_turn: u32,
    /// Action target identifier (e.g., MCP server ID, skill name, or plugin ID) for 1-click disable.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub disable_target: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub scope: Option<McpScope>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ToolHotspot {
    pub key: String,
    pub display_name: String,
    pub category: AgentToolCategory,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub server: Option<String>,
    pub calls: u32,
    pub failures: u32,
    pub fail_rate: f64,
    pub avg_ms: u32,
    pub p95_ms: u32,
    pub avg_wait_ms: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub plugin: Option<AgentPluginRef>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct WorkspacePluginImpact {
    pub id: String,
    pub name: String,
    pub ecosystem: AgentPluginEcosystem,
    pub tasks_used: u32,
    pub total_tasks: u32,
    pub total_calls: u32,
    pub errors: u32,
    pub avg_latency_ms: u32,
    pub activity_share_pct: f64,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceObservabilityReport {
    pub range: WorkspaceTimeRange,
    pub kind: WorkspaceTaskKindFilter,
    pub total_tasks: u32,
    pub interactive_tasks: u32,
    pub swarm_tasks: u32,
    pub automation_tasks: u32,
    pub total_turns: u32,
    pub total_calls: u32,
    pub ide_mcp_calls: u32,
    pub ext_mcp_calls: u32,
    pub builtin_calls: u32,
    pub total_failures: u32,
    pub error_rate: f64,
    pub reclaimable_schema_tokens: u32,
    pub dead_weight: Vec<DeadWeightAsset>,
    pub hotspots: Vec<ToolHotspot>,
    pub plugins: Vec<WorkspacePluginImpact>,
    pub otlp_configured: bool,
}

/// Soft byte budget for an OTLP JSON export returned over IPC (2 MiB).
/// Note: the first root span is always emitted for valid OTLP structure, and per-span sizes are
/// estimated before wrapping the outer envelope, so single-task payloads may slightly exceed this cap.
pub const MAX_OTEL_EXPORT_BYTES: usize = 2 * 1024 * 1024;

/// Maximum per-tool raw call durations stored per task in `observability-index.jsonl` for
/// call-level workspace p95 aggregation (evenly quantile-sampled when a tool has more calls).
const MAX_INDEXED_TOOL_DURATIONS: usize = 256;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct OtelExportResult {
    pub json: String,
    pub span_count: u32,
    #[serde(default)]
    pub truncated: bool,
    pub pushed_to_otlp: bool,
    #[serde(default)]
    pub otlp_rejected_spans: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub otlp_status: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub otlp_error: Option<String>,
}

/// Compact per-tool metrics stored in the workspace observability index.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexedToolSummary {
    pub name: String,
    pub display_name: String,
    pub category: AgentToolCategory,
    pub calls: u32,
    pub failures: u32,
    pub total_ms: u64,
    pub p95_ms: u32,
    /// Bounded per-call durations (ms) so cross-task workspace p95 reflects true call durations
    /// rather than a percentile of per-task p95s.
    #[serde(default)]
    pub durations_ms: Vec<u32>,
    pub permission_wait_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plugin: Option<AgentPluginRef>,
}

/// Compact per-MCP-server metrics stored in the workspace observability index.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexedServerSummary {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub server_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scope: Option<McpScope>,
    pub builtin: bool,
    pub enabled_in_session: bool,
    pub calls: u32,
    pub est_schema_tokens: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plugin: Option<AgentPluginRef>,
    #[serde(default)]
    pub tools: Vec<IndexedToolSummary>,
}

/// Compact per-skill metrics stored in the workspace observability index.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexedSkillSummary {
    pub name: String,
    pub mode: AgentSkillMode,
    pub invocations: u32,
    pub est_tokens: u32,
}

/// Compact per-plugin metrics stored in the workspace observability index.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexedPluginSummary {
    pub id: String,
    pub name: String,
    pub ecosystem: AgentPluginEcosystem,
    pub enabled: bool,
    pub mcp_calls: u32,
    pub skill_uses: u32,
    pub memory_ops: u32,
    pub failures: u32,
    pub total_ms: u64,
    pub attached_mcp_servers: u32,
    pub attached_skills: u32,
}

/// Compact local JSONL index entry persisted per task under `<store_dir>/observability-index.jsonl`
/// and consumed by [`build_workspace_report_from_records`] to avoid re-scanning unchanged tasks.
/// Keyed on both `updated_ms` and `catalog_fingerprint` so catalog edits invalidate cached rows.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ObservabilityIndexRecord {
    pub task_id: String,
    pub updated_ms: f64,
    #[serde(default)]
    pub catalog_fingerprint: String,
    #[serde(default)]
    pub overrides_fingerprint: String,
    pub provider: String,
    pub kind: WorkspaceTaskKindFilter,
    pub turns: u32,
    pub total_calls: u32,
    pub ide_mcp_calls: u32,
    pub ext_mcp_calls: u32,
    pub builtin_calls: u32,
    pub failures: u32,
    #[serde(default)]
    pub mcp_servers: Vec<IndexedServerSummary>,
    #[serde(default)]
    pub builtin_tools: Vec<IndexedToolSummary>,
    #[serde(default)]
    pub skills: Vec<IndexedSkillSummary>,
    #[serde(default)]
    pub plugins: Vec<IndexedPluginSummary>,
}

/// Computes a deterministic BLAKE3 fingerprint of a task's provider and per-task MCP/skill
/// overrides so workspace cache rows invalidate when overrides change without mutating `updated_ms`.
pub fn task_overrides_fingerprint(task: &AgentTask) -> String {
    let mut h = blake3::Hasher::new();
    h.update(b"openidea-obs-task-overrides-v1\0");
    h.update(task.provider.as_bytes());
    h.update(b"\0");
    for (k, v) in &task.mcp_overrides {
        h.update(k.as_bytes());
        h.update(&[u8::from(*v)]);
        h.update(b"\0");
    }
    h.update(b"|\0");
    for (k, v) in &task.skill_overrides {
        h.update(k.as_bytes());
        h.update(format!("{v:?}").as_bytes());
        h.update(b"\0");
    }
    h.finalize().to_hex().as_str()[..16].to_owned()
}

/// Computes a deterministic BLAKE3 fingerprint of the workspace catalog (MCP servers, skills,
/// memories, Agent Bundles, IDE WASM plugins, and IDE MCP status) so cached index entries
/// invalidate whenever workspace assets are added, removed, or toggled.
pub fn catalog_fingerprint(catalog: &ObservabilityCatalog) -> String {
    let mut h = blake3::Hasher::new();
    h.update(b"openidea-obs-catalog-v3\0");
    h.update(&[u8::from(catalog.ide_mcp_enabled)]);
    h.update(&catalog.ide_mcp_tool_count.to_le_bytes());

    let mut servers: Vec<String> = catalog
        .mcp_servers
        .iter()
        .map(|s| {
            let mut agents: Vec<String> = s.agents.iter().map(|a| a.trim().to_ascii_lowercase()).collect();
            agents.sort();
            format!(
                "{}|{:?}|{}|{}|{}|{}",
                s.name,
                s.scope,
                s.enabled,
                s.unapproved,
                s.plugin_id.as_deref().unwrap_or(""),
                agents.join(",")
            )
        })
        .collect();
    servers.sort();
    for s in &servers {
        h.update(s.as_bytes());
        h.update(b"\0");
    }

    let mut skills: Vec<String> = catalog
        .skills
        .iter()
        .map(|s| {
            format!(
                "{}|{:?}|{}|{}",
                s.skill.name,
                s.mode,
                s.skill.path.0.to_string_lossy(),
                s.skill.plugin_id.as_deref().unwrap_or("")
            )
        })
        .collect();
    skills.sort();
    for s in &skills {
        h.update(s.as_bytes());
        h.update(b"\0");
    }

    let mut memories: Vec<String> =
        catalog.memories.entries.iter().map(|m| format!("{}|{}", m.id, m.path.0.to_string_lossy())).collect();
    memories.sort();
    for m in &memories {
        h.update(m.as_bytes());
        h.update(b"\0");
    }

    let mut bundles: Vec<String> = catalog
        .agent_plugins
        .plugins
        .iter()
        .map(|p| format!("{}|{}|{}", p.plugin.id, p.enabled, p.plugin.capabilities.mcp_count))
        .collect();
    bundles.sort();
    for b in &bundles {
        h.update(b.as_bytes());
        h.update(b"\0");
    }

    let mut wasm: Vec<String> = catalog
        .ide_wasm_plugins
        .iter()
        .map(|p| {
            let mut tools = p.mcp_tools.clone();
            tools.sort();
            format!("{}|{}|{}", p.id, p.enabled, tools.join(","))
        })
        .collect();
    wasm.sort();
    for w in &wasm {
        h.update(w.as_bytes());
        h.update(b"\0");
    }

    h.finalize().to_hex().as_str()[..16].to_owned()
}

/// Builds a compact cacheable [`ObservabilityIndexRecord`] from `task`, `report`, and `catalog_fp`.
pub fn index_record_of(
    task: &AgentTask,
    report: &SessionObservabilityReport,
    catalog_fp: &str,
) -> ObservabilityIndexRecord {
    let ide_mcp_calls: u32 = report.mcp_servers.iter().filter(|s| s.builtin).map(|s| s.calls).sum();
    let ext_mcp_calls: u32 = report.mcp_servers.iter().filter(|s| !s.builtin).map(|s| s.calls).sum();
    ObservabilityIndexRecord {
        task_id: task.id.clone(),
        updated_ms: task.updated_ms,
        catalog_fingerprint: catalog_fp.to_owned(),
        overrides_fingerprint: task_overrides_fingerprint(task),
        provider: task.provider.clone(),
        kind: classify_task_kind(task),
        turns: report.turns.len() as u32,
        total_calls: report.kpis.total_calls,
        ide_mcp_calls,
        ext_mcp_calls,
        builtin_calls: report.kpis.builtin_calls,
        failures: report.kpis.failures,
        mcp_servers: report
            .mcp_servers
            .iter()
            .map(|s| IndexedServerSummary {
                name: s.name.clone(),
                server_id: s.server_id.clone(),
                scope: s.scope,
                builtin: s.builtin,
                enabled_in_session: s.enabled_in_session,
                calls: s.calls,
                est_schema_tokens: s.est_schema_tokens,
                plugin: s.plugin.clone(),
                tools: s
                    .tools
                    .iter()
                    .map(|t| IndexedToolSummary {
                        name: t.name.clone(),
                        display_name: t.display_name.clone(),
                        category: t.category,
                        calls: t.calls,
                        failures: t.failures,
                        total_ms: t.total_ms,
                        p95_ms: t.p95_ms,
                        durations_ms: t.durations_ms.clone(),
                        permission_wait_ms: t.permission_wait_ms,
                        plugin: t.plugin.clone(),
                    })
                    .collect(),
            })
            .collect(),
        builtin_tools: report
            .builtin_tools
            .iter()
            .map(|t| IndexedToolSummary {
                name: t.name.clone(),
                display_name: t.display_name.clone(),
                category: t.category,
                calls: t.calls,
                failures: t.failures,
                total_ms: t.total_ms,
                p95_ms: t.p95_ms,
                durations_ms: t.durations_ms.clone(),
                permission_wait_ms: t.permission_wait_ms,
                plugin: t.plugin.clone(),
            })
            .collect(),
        skills: report
            .skills
            .iter()
            .map(|s| IndexedSkillSummary {
                name: s.name.clone(),
                mode: s.mode,
                invocations: s.invocations,
                est_tokens: s.est_tokens,
            })
            .collect(),
        plugins: report
            .plugins
            .iter()
            .map(|p| IndexedPluginSummary {
                id: p.id.clone(),
                name: p.name.clone(),
                ecosystem: p.ecosystem,
                enabled: p.enabled,
                mcp_calls: p.mcp_calls,
                skill_uses: p.skill_uses,
                memory_ops: p.memory_ops,
                failures: p.failures,
                total_ms: p.total_ms,
                attached_mcp_servers: p.attached_mcp_servers,
                attached_skills: p.attached_skills,
            })
            .collect(),
    }
}

/// Crash-safely writes one compacted JSONL line per active task into
/// `<store_dir>/observability-index.jsonl` (`create_dir_all` + `sync_all` + atomic `rename`).
/// Returns `true` only when the atomic rename succeeds.
pub fn save_compacted_index(store_dir: &Path, records: &BTreeMap<String, ObservabilityIndexRecord>) -> bool {
    use std::io::Write as _;
    if let Err(err) = std::fs::create_dir_all(store_dir) {
        tracing::warn!("observability index: failed to create store dir {}: {err}", store_dir.display());
        return false;
    }
    let path = store_dir.join("observability-index.jsonl");
    let tmp_path = store_dir.join(format!("observability-index.{}.tmp", uuid::Uuid::new_v4().simple()));
    let mut file = match std::fs::File::create(&tmp_path) {
        Ok(f) => f,
        Err(err) => {
            tracing::warn!("observability index: failed to create temp file {}: {err}", tmp_path.display());
            return false;
        }
    };
    for rec in records.values() {
        match serde_json::to_string(rec) {
            Ok(line) => {
                if let Err(err) = writeln!(file, "{line}") {
                    tracing::warn!("observability index: write failed: {err}");
                    let _ = std::fs::remove_file(&tmp_path);
                    return false;
                }
            }
            Err(err) => {
                tracing::warn!("observability index: serialization failed for {}: {err}", rec.task_id);
            }
        }
    }
    if let Err(err) = file.flush().and_then(|()| file.sync_all()) {
        tracing::warn!("observability index: sync failed: {err}");
        let _ = std::fs::remove_file(&tmp_path);
        return false;
    }
    drop(file);
    if let Err(err) = std::fs::rename(&tmp_path, &path) {
        tracing::warn!("observability index: atomic rename to {} failed: {err}", path.display());
        let _ = std::fs::remove_file(&tmp_path);
        return false;
    }
    true
}

/// Reads the latest index record per `task_id` from `<store_dir>/observability-index.jsonl`.
pub fn load_index_records(store_dir: &Path) -> BTreeMap<String, ObservabilityIndexRecord> {
    let path = store_dir.join("observability-index.jsonl");
    let Ok(text) = std::fs::read_to_string(path) else {
        return BTreeMap::new();
    };
    let mut map = BTreeMap::new();
    for line in text.lines() {
        if let Ok(rec) = serde_json::from_str::<ObservabilityIndexRecord>(line) {
            map.insert(rec.task_id.clone(), rec);
        }
    }
    map
}

// ─── Core Attribution & Rollup Implementation ───────────────────────────────────

#[derive(Clone)]
struct NormalizedCall {
    turn_index: u32,
    entry_index: Option<u32>,
    subagent_id: Option<String>,
    id: String,
    title: String,
    status: AgentToolStatus,
    started_ms: Option<f64>,
    duration_ms: u64,
    wait_ms: u64,
    output_bytes: u64,
    error: Option<String>,
    attribution: AgentToolAttribution,
    server_verified: bool,
}

#[derive(Default)]
struct ToolAgg {
    name: String,
    display_name: String,
    category: AgentToolCategory,
    server: Option<String>,
    calls: u32,
    failures: u32,
    total_ms: u64,
    durations: Vec<u64>,
    wait_ms: u64,
    output_bytes: u64,
    plugin: Option<AgentPluginRef>,
    confidence: AttributionConfidence,
    first_entry_index: Option<u32>,
    turns: BTreeSet<u32>,
    last_error: Option<String>,
}

impl ToolAgg {
    fn into_row(mut self) -> ToolUsageRow {
        self.durations.sort_unstable();
        let avg_ms =
            if self.calls > 0 { (self.total_ms / u64::from(self.calls)).min(u64::from(u32::MAX)) as u32 } else { 0 };
        let p95_ms = percentile_ms(&self.durations, 95);
        let durations_ms = sample_sorted_durations(&self.durations, MAX_INDEXED_TOOL_DURATIONS);
        ToolUsageRow {
            name: self.name,
            display_name: self.display_name,
            category: self.category,
            server: self.server,
            state: if self.calls > 0 { AssetUsageState::Invoked } else { AssetUsageState::Unused },
            calls: self.calls,
            failures: self.failures,
            total_ms: self.total_ms,
            avg_ms,
            p95_ms,
            permission_wait_ms: self.wait_ms,
            output_bytes: self.output_bytes,
            plugin: self.plugin,
            confidence: self.confidence,
            first_entry_index: self.first_entry_index,
            turns_used: self.turns.into_iter().collect(),
            last_error: self.last_error,
            durations_ms,
        }
    }
}

fn sample_sorted_durations(sorted: &[u64], cap: usize) -> Vec<u32> {
    if sorted.len() <= cap || cap == 0 {
        return sorted.iter().map(|&d| d.min(u64::from(u32::MAX)) as u32).collect();
    }
    if cap == 1 {
        return vec![sorted[sorted.len() - 1].min(u64::from(u32::MAX)) as u32];
    }
    (0..cap)
        .map(|i| {
            let idx = (i * (sorted.len() - 1)) / (cap - 1);
            sorted[idx].min(u64::from(u32::MAX)) as u32
        })
        .collect()
}

fn percentile_ms(sorted: &[u64], pct: usize) -> u32 {
    if sorted.is_empty() {
        return 0;
    }
    let idx = ((sorted.len() - 1) * pct) / 100;
    sorted[idx].min(u64::from(u32::MAX)) as u32
}

/// Lexical path normalization (zero filesystem syscalls): collapses `.` and internal `..`,
/// preserves leading `..` on relative paths, and converts separators to `/`.
fn lexical_path_key(path: &Path) -> String {
    use std::path::Component;
    let mut parts: Vec<Component<'_>> = Vec::new();
    for comp in path.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => match parts.last() {
                Some(Component::Normal(_)) => {
                    parts.pop();
                }
                Some(Component::RootDir | Component::Prefix(_)) => {}
                _ => parts.push(Component::ParentDir),
            },
            other => parts.push(other),
        }
    }
    let out: PathBuf = parts.into_iter().collect();
    out.to_string_lossy().replace('\\', "/")
}

/// Resolves a catalog path once (indexing both its lexical spelling and canonical symlink target).
fn catalog_path_keys(path: &Path) -> [String; 2] {
    let lexical = lexical_path_key(path);
    let canonical = ide_core::canonicalize(path)
        .map(|p| p.to_string_lossy().replace('\\', "/"))
        .unwrap_or_else(|_| lexical.clone());
    [lexical, canonical]
}

/// Matches a tool location without issuing syscalls for already-absolute paths.
fn tool_location_key(path: &Path, cwd: &Path) -> String {
    if path.is_absolute() { lexical_path_key(path) } else { lexical_path_key(&cwd.join(path)) }
}

fn is_mcp_server_active(server: &McpServer, provider: &str, overrides: &BTreeMap<String, bool>) -> bool {
    if server.unapproved {
        return false;
    }
    let explicit = overrides.get(&server.name).copied();
    let active = explicit.unwrap_or(server.enabled);
    if !active {
        return false;
    }
    if explicit == Some(true) || server.agents.is_empty() {
        return true;
    }
    let target = crate::plugins::normalize_provider_id(provider);
    server.agents.iter().any(|a| a.trim() == provider || crate::plugins::normalize_provider_id(a.trim()) == target)
}

fn memory_applies_to_provider(source: AgentMemorySource, provider: &str) -> bool {
    let norm = crate::plugins::normalize_provider_id(provider);
    match source {
        AgentMemorySource::Workspace => true,
        AgentMemorySource::ClaudeWorkspace | AgentMemorySource::ClaudeUser | AgentMemorySource::ClaudeAuto => {
            norm == "claude"
        }
        AgentMemorySource::GithubWorkspace | AgentMemorySource::CopilotUser => norm == "copilot",
        AgentMemorySource::CodexUser | AgentMemorySource::CodexAuto => norm == "codex",
        AgentMemorySource::CursorWorkspace => norm == "cursor",
        AgentMemorySource::GeminiWorkspace | AgentMemorySource::GeminiUser => norm == "gemini",
        AgentMemorySource::HermesAuto => norm == "hermes",
    }
}

fn classify_task_kind(task: &AgentTask) -> WorkspaceTaskKindFilter {
    if task.automation.is_some() {
        WorkspaceTaskKindFilter::Automation
    } else if task.swarm.is_some() {
        WorkspaceTaskKindFilter::Swarm
    } else {
        WorkspaceTaskKindFilter::Interactive
    }
}

/// Builds a complete Level 1 observability report for `snapshot` joined with `catalog`.
pub fn build_session_report(
    snapshot: &TaskObservabilitySnapshot,
    catalog: &ObservabilityCatalog,
    scope: ObservabilityScope,
) -> SessionObservabilityReport {
    let task = &snapshot.task;

    // 1. Build lookup maps from the live catalog.
    let mut mcp_server_map: HashMap<String, &McpServer> = HashMap::new();
    for srv in &catalog.mcp_servers {
        mcp_server_map.entry(srv.name.to_ascii_lowercase()).or_insert(srv);
    }

    // IDE WASM plugin tool name -> PluginRef
    let mut wasm_tool_map: HashMap<String, AgentPluginRef> = HashMap::new();
    for plugin in &catalog.ide_wasm_plugins {
        let pref = AgentPluginRef {
            ecosystem: AgentPluginEcosystem::IdeWasm,
            id: plugin.id.clone(),
            name: plugin.name.clone(),
        };
        for tool in &plugin.mcp_tools {
            wasm_tool_map.insert(tool.clone(), pref.clone());
        }
    }

    // Path -> skill name & skill lookup (indexed once per catalog entry: both lexical & canonical)
    let mut skill_by_path: HashMap<String, String> = HashMap::new();
    let mut skill_by_name: HashMap<String, &AgentSkillState> = HashMap::new();
    for sk in &catalog.skills {
        skill_by_name.insert(sk.skill.name.to_ascii_lowercase(), sk);
        for key in catalog_path_keys(&sk.skill.path.0) {
            skill_by_path.insert(key, sk.skill.name.clone());
        }
        for key in catalog_path_keys(&sk.skill.path.0.join("SKILL.md")) {
            skill_by_path.insert(key, sk.skill.name.clone());
        }
        if let Some(parent) = sk.skill.path.0.parent() {
            for key in catalog_path_keys(&parent.join("SKILL.md")) {
                skill_by_path.insert(key, sk.skill.name.clone());
            }
        }
    }

    // Path -> memory entry (indexed once per catalog entry: both lexical & canonical)
    let mut memory_by_path: HashMap<String, &crate::model::AgentMemoryEntry> = HashMap::new();
    for mem in &catalog.memories.entries {
        for key in catalog_path_keys(&mem.path.0) {
            memory_by_path.insert(key, mem);
        }
    }

    // 2. Assign every entry in `snapshot.entries` to its 1-based turn and extract subagent cards.
    let mut turns_meta: Vec<TurnUsageSummary> = Vec::new();
    // Top-level subagent id -> (turn, provider of the agent that started it).
    let mut subagent_turn: HashMap<String, (u32, &str)> = HashMap::new();
    let mut subagent_cards: Vec<SubagentUsageSummary> = Vec::new();
    let mut prompt_skill_mentions: Vec<(u32, String)> = Vec::new();
    let mut all_calls: Vec<NormalizedCall> = Vec::new();
    let mut raw_changes: Vec<RawFileChange<'_>> = Vec::new();
    let provider_at = |idx: usize| provider_at(task, idx);

    let mut current_turn: u32 = 0;
    for (idx, entry) in snapshot.entries.iter().enumerate() {
        match entry {
            AgentEntry::User { text, sent_ms, done_ms, steered, turn_tokens, turn_diffs, .. } => {
                if !*steered {
                    current_turn += 1;
                    let duration_ms = match (sent_ms, done_ms) {
                        (Some(a), Some(b)) if b >= a => (b - a).round() as u64,
                        _ => 0,
                    };
                    let preview: String = text.trim().lines().next().unwrap_or_default().chars().take(120).collect();
                    turns_meta.push(TurnUsageSummary {
                        turn_index: current_turn,
                        prompt_preview: preview,
                        started_ms: *sent_ms,
                        ended_ms: *done_ms,
                        duration_ms,
                        model_ms: 0,
                        tool_ms: 0,
                        permission_wait_ms: 0,
                        tokens: turn_tokens.clone(),
                        tool_calls: 0,
                        mcp_calls: 0,
                        skill_uses: 0,
                        memory_ops: 0,
                        failures: 0,
                        subagent_count: 0,
                        added_lines: 0,
                        removed_lines: 0,
                    });
                    if !turn_diffs.is_empty() {
                        raw_changes.push(RawFileChange {
                            turn_index: current_turn,
                            // Pointed at the tool call after which each change was seen, below.
                            entry_index: Some(idx as u32),
                            subagent_id: None,
                            provider: provider_at(idx),
                            diffs: turn_diffs,
                            at_ms: done_ms.or(*sent_ms),
                            outside_edit: true,
                        });
                    }
                }
                // Only treat a leading `/skill` or `$skill` command token as a slash invocation
                // (avoid false positives from literal mid-sentence mentions like "Explain /verify").
                let turn_no = current_turn.max(1);
                if let Some(first_tok) = text.split_whitespace().next()
                    && let Some(raw) = first_tok.strip_prefix('/').or_else(|| first_tok.strip_prefix('$'))
                {
                    let clean = raw.trim_matches(|c: char| !c.is_ascii_alphanumeric() && c != '-' && c != '_');
                    if let Some(sk) = skill_by_name.get(&clean.to_ascii_lowercase()) {
                        prompt_skill_mentions.push((turn_no, sk.skill.name.clone()));
                    }
                }
            }
            AgentEntry::Subagent { id, title, description, status, tools, started_ms, ended_ms, .. } => {
                let turn_no = current_turn.max(1);
                subagent_turn.insert(id.clone(), (turn_no, provider_at(idx)));
                let dur = ended_ms.filter(|e| *e >= *started_ms).map(|e| (e - *started_ms).round() as u64).unwrap_or(0);
                subagent_cards.push(SubagentUsageSummary {
                    id: id.clone(),
                    title: title.clone().or_else(|| description.clone()).unwrap_or_else(|| "Subagent".into()),
                    status: *status,
                    tool_calls: *tools,
                    failures: 0,
                    duration_ms: dur,
                    turn_index: turn_no,
                });
                if let Some(turn) = turns_meta.get_mut(turn_no.saturating_sub(1) as usize) {
                    turn.subagent_count += 1;
                }
            }
            AgentEntry::Tool {
                id,
                title,
                kind,
                status,
                locations,
                output,
                diffs,
                started_ms,
                ended_ms,
                attribution,
                ..
            } => {
                let turn_no = current_turn.max(1);
                if *status == AgentToolStatus::Completed && !diffs.is_empty() {
                    raw_changes.push(RawFileChange {
                        turn_index: turn_no,
                        entry_index: Some(idx as u32),
                        subagent_id: None,
                        provider: provider_at(idx),
                        diffs,
                        at_ms: ended_ms.or(*started_ms),
                        outside_edit: false,
                    });
                }
                let call = normalize_tool_call(
                    turn_no,
                    Some(idx as u32),
                    None,
                    id,
                    title,
                    kind,
                    *status,
                    *started_ms,
                    *ended_ms,
                    output.as_deref(),
                    locations,
                    &task.cwd.0,
                    attribution.as_deref(),
                    &mcp_server_map,
                    &wasm_tool_map,
                    &skill_by_path,
                    &skill_by_name,
                    &memory_by_path,
                );
                all_calls.push(call);
            }
            _ => {}
        }
    }

    // 3. Resolve nested subagent parent links and cards, then collect tool calls inside all subagents.
    let mut subagent_parent: HashMap<String, String> = HashMap::new();
    let mut nested_cards: Vec<(String, String, AgentSubagentStatus, u32, u64)> = Vec::new();
    for (sub_id, parent, sub_entries) in &snapshot.subagents {
        if let Some(p) = parent {
            subagent_parent.insert(sub_id.clone(), p.clone());
        }
        for entry in sub_entries {
            if let AgentEntry::Subagent { id, title, description, status, tools, started_ms, ended_ms, .. } = entry {
                subagent_parent.entry(id.clone()).or_insert_with(|| sub_id.clone());
                let dur = ended_ms.filter(|e| *e >= *started_ms).map(|e| (e - *started_ms).round() as u64).unwrap_or(0);
                nested_cards.push((
                    id.clone(),
                    title.clone().or_else(|| description.clone()).unwrap_or_else(|| "Subagent".into()),
                    *status,
                    *tools,
                    dur,
                ));
            }
        }
    }
    let resolve_subagent_origin = |sub_id: &str| {
        let mut cur = sub_id;
        let mut seen = BTreeSet::new();
        while seen.insert(cur) {
            if let Some(&origin) = subagent_turn.get(cur) {
                return Some(origin);
            }
            if let Some(p) = subagent_parent.get(cur) {
                cur = p.as_str();
            } else {
                break;
            }
        }
        None
    };
    for (id, title, status, tools, duration_ms) in nested_cards {
        let Some((turn_no, _)) = resolve_subagent_origin(&id) else {
            // Ancestor card was dropped during rollback: do not attribute orphaned subagent to a retained turn.
            continue;
        };
        if !subagent_cards.iter().any(|c| c.id == id) {
            subagent_cards.push(SubagentUsageSummary {
                id,
                title,
                status,
                tool_calls: tools,
                failures: 0,
                duration_ms,
                turn_index: turn_no,
            });
        }
    }

    for (sub_id, _parent, sub_entries) in &snapshot.subagents {
        let Some((turn_no, sub_provider)) = resolve_subagent_origin(sub_id) else {
            continue;
        };
        let mut sub_calls = 0u32;
        let mut sub_fails = 0u32;
        for (idx, entry) in sub_entries.iter().enumerate() {
            if let AgentEntry::Tool {
                id,
                title,
                kind,
                status,
                locations,
                output,
                diffs,
                started_ms,
                ended_ms,
                attribution,
                ..
            } = entry
            {
                sub_calls += 1;
                if *status == AgentToolStatus::Failed {
                    sub_fails += 1;
                }
                if *status == AgentToolStatus::Completed && !diffs.is_empty() {
                    raw_changes.push(RawFileChange {
                        turn_index: turn_no,
                        entry_index: None,
                        subagent_id: Some(sub_id),
                        provider: sub_provider,
                        diffs,
                        at_ms: ended_ms.or(*started_ms),
                        outside_edit: false,
                    });
                }
                let call = normalize_tool_call(
                    turn_no,
                    Some(idx as u32),
                    Some(sub_id.clone()),
                    id,
                    title,
                    kind,
                    *status,
                    *started_ms,
                    *ended_ms,
                    output.as_deref(),
                    locations,
                    &task.cwd.0,
                    attribution.as_deref(),
                    &mcp_server_map,
                    &wasm_tool_map,
                    &skill_by_path,
                    &skill_by_name,
                    &memory_by_path,
                );
                all_calls.push(call);
            }
        }
        if let Some(card) = subagent_cards.iter_mut().find(|c| &c.id == sub_id) {
            card.tool_calls = card.tool_calls.max(sub_calls);
            card.failures = sub_fails;
        }
    }

    // A turn's line totals count the same changes as its files.
    for change in &raw_changes {
        if let Some(turn) = turns_meta.get_mut(change.turn_index.saturating_sub(1) as usize) {
            for d in change.diffs {
                turn.added_lines += d.added;
                turn.removed_lines += d.removed;
            }
        }
    }

    // 4. Reconcile authoritative server-verified `ide-mcp` invocations against OpenIDEA MCP calls.
    // Pair by nearest start timestamp (not completion order) so concurrent same-tool calls finishing
    // out of order do not cross-assign wait times, durations, or errors.
    const MAX_START_SKEW_MS: f64 = 30_000.0;
    let mut matched_ide_records = vec![false; snapshot.ide_mcp_invocations.len()];
    for call in &mut all_calls {
        let is_openidea = call
            .attribution
            .mcp_server
            .as_deref()
            .is_some_and(|s| s.eq_ignore_ascii_case(crate::mcp::BUILTIN_MCP_NAME));
        if !is_openidea {
            continue;
        }
        let tool_name = call.attribution.mcp_tool.as_deref().unwrap_or(&call.attribution.raw_name);
        let best_match = snapshot
            .ide_mcp_invocations
            .iter()
            .enumerate()
            .filter(|(i, rec)| {
                !matched_ide_records[*i]
                    && rec.tool_name == tool_name
                    && (rec.turn_index == 0 || rec.turn_index == call.turn_index)
            })
            .filter_map(|(i, rec)| {
                let skew = match call.started_ms {
                    Some(cs) if rec.started_ms > 0.0 => {
                        let d = (cs - rec.started_ms).abs();
                        if d > MAX_START_SKEW_MS {
                            return None;
                        }
                        d
                    }
                    _ => 0.0,
                };
                Some((i, skew, rec))
            })
            .min_by(|a, b| a.1.total_cmp(&b.1).then_with(|| a.0.cmp(&b.0)));

        if let Some((i, _, rec)) = best_match {
            matched_ide_records[i] = true;
            call.server_verified = true;
            call.duration_ms = u64::from(rec.duration_ms).max(call.duration_ms);
            call.wait_ms = call.wait_ms.max(u64::from(rec.confirm_wait_ms));
            call.output_bytes = call.output_bytes.max(u64::from(rec.result_bytes));
            call.attribution.confidence = AttributionConfidence::Observed;
            // Prefer authoritative server-verified plugin identity over timeline/catalog fallback
            // (e.g. a previously installed IDE WASM plugin no longer in the live catalog).
            if rec.plugin.is_some() {
                call.attribution.plugin = rec.plugin.clone();
            }
            if !rec.ok && call.error.is_none() {
                call.error = rec.error.clone();
            }
        }
    }
    // Any server-verified IDE MCP call not present in the ACP timeline (e.g., hidden CLI calls)
    // is still preserved directly in the ledger!
    for (i, rec) in snapshot.ide_mcp_invocations.iter().enumerate() {
        if matched_ide_records[i] {
            continue;
        }
        let plugin = rec.plugin.clone().or_else(|| wasm_tool_map.get(&rec.tool_name).cloned()).or_else(|| {
            Some(AgentPluginRef {
                ecosystem: AgentPluginEcosystem::IdeCore,
                id: "openidea".into(),
                name: "OpenIDEA Core MCP".into(),
            })
        });
        let turn_no = if rec.turn_index > 0 { rec.turn_index } else { current_turn.max(1) };
        all_calls.push(NormalizedCall {
            turn_index: turn_no,
            entry_index: None,
            subagent_id: None,
            id: format!("ide-mcp:{i}"),
            title: format!("openidea: {}", rec.tool_name),
            status: if rec.ok { AgentToolStatus::Completed } else { AgentToolStatus::Failed },
            started_ms: Some(rec.started_ms),
            duration_ms: u64::from(rec.duration_ms),
            wait_ms: u64::from(rec.confirm_wait_ms),
            output_bytes: u64::from(rec.result_bytes),
            error: rec.error.clone(),
            attribution: AgentToolAttribution {
                raw_name: format!("mcp__openidea__{}", rec.tool_name),
                category: AgentToolCategory::Mcp,
                mcp_server: Some(crate::mcp::BUILTIN_MCP_NAME.into()),
                mcp_tool: Some(rec.tool_name.clone()),
                plugin,
                confidence: AttributionConfidence::Observed,
                permission_wait_ms: (rec.confirm_wait_ms > 0).then_some(rec.confirm_wait_ms),
                result_bytes: Some(rec.result_bytes),
                ..Default::default()
            },
            server_verified: true,
        });
    }

    // 5. Populate per-turn aggregates (across all calls before scope filtering so the turn selector stays accurate).
    // Track per-turn wall-clock intervals so concurrent overlapping tools do not inflate measured turn duration.
    let mut turn_intervals: HashMap<u32, Vec<(f64, f64)>> = HashMap::new();
    for call in &all_calls {
        if let Some(turn) = turns_meta.get_mut(call.turn_index.saturating_sub(1) as usize) {
            turn.tool_calls += 1;
            turn.tool_ms += call.duration_ms.saturating_sub(call.wait_ms);
            turn.permission_wait_ms += call.wait_ms;
            if let Some(start) = call.started_ms
                && call.duration_ms > 0
            {
                let end = start + call.duration_ms as f64;
                turn_intervals.entry(call.turn_index).or_default().push((start, end));
            }
            if call.status == AgentToolStatus::Failed {
                turn.failures += 1;
            }
            if call.attribution.category == AgentToolCategory::Mcp {
                turn.mcp_calls += 1;
            }
            if call.attribution.skill_name.is_some() {
                turn.skill_uses += 1;
            }
            if call.attribution.memory_entry_id.is_some() {
                turn.memory_ops += 1;
            }
        }
    }
    for (turn_no, _) in &prompt_skill_mentions {
        if let Some(turn) = turns_meta.get_mut(turn_no.saturating_sub(1) as usize) {
            turn.skill_uses += 1;
        }
    }
    for turn in &mut turns_meta {
        let non_model = turn.tool_ms.saturating_add(turn.permission_wait_ms);
        let occupied_wall_ms = if let Some(intervals) = turn_intervals.get_mut(&turn.turn_index) {
            intervals.sort_by(|a, b| a.0.total_cmp(&b.0));
            let mut merged_ms = 0.0f64;
            let mut cur_start: Option<f64> = None;
            let mut cur_end: f64 = 0.0;
            for &(s, e) in intervals.iter() {
                let s = turn.started_ms.map_or(s, |ts| s.max(ts));
                let e = turn.ended_ms.map_or(e, |te| e.min(te));
                if e <= s {
                    continue;
                }
                match cur_start {
                    None => {
                        cur_start = Some(s);
                        cur_end = e;
                    }
                    Some(cs) if s <= cur_end => {
                        cur_end = cur_end.max(e);
                        let _ = cs;
                    }
                    Some(cs) => {
                        merged_ms += cur_end - cs;
                        cur_start = Some(s);
                        cur_end = e;
                    }
                }
            }
            if let Some(cs) = cur_start {
                merged_ms += cur_end - cs;
            }
            merged_ms.round().max(0.0) as u64
        } else {
            non_model
        };
        if turn.duration_ms == 0 {
            // Unmeasured / still-running turn: fall back to occupied wall time (or cumulative tool time).
            turn.duration_ms =
                occupied_wall_ms.max(if turn_intervals.contains_key(&turn.turn_index) { 0 } else { non_model });
        }
        turn.model_ms = turn.duration_ms.saturating_sub(occupied_wall_ms);
    }

    // 6. Filter calls & prompt mentions by requested `scope`.
    let scoped_calls: Vec<&NormalizedCall> = all_calls
        .iter()
        .filter(|c| match &scope {
            ObservabilityScope::Session => true,
            ObservabilityScope::Turn { turn } => c.turn_index == *turn,
            ObservabilityScope::Subagent { id } => c.subagent_id.as_deref() == Some(id.as_str()),
        })
        .collect();

    let tool_entries: HashMap<&str, u32> = snapshot
        .entries
        .iter()
        .enumerate()
        .filter_map(|(idx, e)| match e {
            AgentEntry::Tool { id, .. } => Some((id.as_str(), idx as u32)),
            _ => None,
        })
        .collect();
    let changes = build_file_changes(
        raw_changes.iter().filter(|c| match &scope {
            ObservabilityScope::Session => true,
            ObservabilityScope::Turn { turn } => c.turn_index == *turn,
            ObservabilityScope::Subagent { id } => c.subagent_id == Some(id.as_str()),
        }),
        &task.cwd.0,
        &tool_entries,
    );

    let scoped_prompt_skills: Vec<&(u32, String)> = prompt_skill_mentions
        .iter()
        .filter(|(t, _)| match &scope {
            ObservabilityScope::Session => true,
            ObservabilityScope::Turn { turn } => t == turn,
            ObservabilityScope::Subagent { .. } => false,
        })
        .collect();

    // 7. Build MCP Server + Built-in Tool rollups.
    let mut mcp_tool_aggs: BTreeMap<String, BTreeMap<String, ToolAgg>> = BTreeMap::new();
    let mut builtin_aggs: BTreeMap<String, ToolAgg> = BTreeMap::new();

    for call in &scoped_calls {
        if call.attribution.category == AgentToolCategory::Mcp {
            let server = call.attribution.mcp_server.clone().unwrap_or_else(|| "unknown".into());
            let tool = call.attribution.mcp_tool.clone().unwrap_or_else(|| call.attribution.raw_name.clone());
            let entry =
                mcp_tool_aggs.entry(server.clone()).or_default().entry(tool.clone()).or_insert_with(|| ToolAgg {
                    name: tool.clone(),
                    display_name: tool.clone(),
                    category: AgentToolCategory::Mcp,
                    server: Some(server.clone()),
                    confidence: call.attribution.confidence,
                    plugin: call.attribution.plugin.clone(),
                    ..Default::default()
                });
            accumulate_tool_agg(entry, call);
        } else {
            let key = call.attribution.raw_name.clone();
            let display = if call.attribution.raw_name.is_empty() {
                call.title.clone()
            } else {
                call.attribution.raw_name.clone()
            };
            let entry = builtin_aggs.entry(key.clone()).or_insert_with(|| ToolAgg {
                name: key,
                display_name: display,
                category: call.attribution.category,
                server: None,
                confidence: call.attribution.confidence,
                plugin: call.attribution.plugin.clone(),
                ..Default::default()
            });
            accumulate_tool_agg(entry, call);
        }
    }

    // Build unified `mcp_servers` list (attached + invoked).
    let mut seen_servers: BTreeSet<String> = BTreeSet::new();
    let mut mcp_servers: Vec<McpServerUsage> = Vec::new();

    // Always include built-in `openidea` MCP server when enabled or invoked.
    let openidea_enabled =
        task.mcp_overrides.get(crate::mcp::BUILTIN_MCP_NAME).copied().unwrap_or(catalog.ide_mcp_enabled);
    let openidea_tools = mcp_tool_aggs
        .remove(crate::mcp::BUILTIN_MCP_NAME)
        .or_else(|| mcp_tool_aggs.remove("OpenIDEA"))
        .unwrap_or_default();
    if openidea_enabled || !openidea_tools.is_empty() {
        seen_servers.insert(crate::mcp::BUILTIN_MCP_NAME.to_owned());
        let rows: Vec<ToolUsageRow> = openidea_tools.into_values().map(ToolAgg::into_row).collect();
        let tool_count = catalog.ide_mcp_tool_count.max(rows.len() as u32);
        mcp_servers.push(build_mcp_server_usage(
            crate::mcp::BUILTIN_MCP_NAME.to_owned(),
            None,
            None,
            true,
            openidea_enabled,
            tool_count,
            Some(AgentPluginRef {
                ecosystem: AgentPluginEcosystem::IdeCore,
                id: "openidea".into(),
                name: "OpenIDEA Core MCP".into(),
            }),
            rows,
        ));
    }

    // Add configured external MCP servers (workspace overrides user on same name).
    let ordered_servers = catalog
        .mcp_servers
        .iter()
        .filter(|s| s.scope == McpScope::Workspace)
        .chain(catalog.mcp_servers.iter().filter(|s| s.scope == McpScope::User));
    for srv in ordered_servers {
        let key_lower = srv.name.to_ascii_lowercase();
        if !seen_servers.insert(key_lower.clone()) {
            continue;
        }
        let enabled_in_session = is_mcp_server_active(srv, &task.provider, &task.mcp_overrides);
        let invoked_tools = take_case_insensitive(&mut mcp_tool_aggs, &srv.name).unwrap_or_default();
        if !enabled_in_session && invoked_tools.is_empty() {
            continue;
        }
        let rows: Vec<ToolUsageRow> = invoked_tools.into_values().map(ToolAgg::into_row).collect();
        let plugin = srv.plugin_id.as_ref().map(|pid| AgentPluginRef {
            ecosystem: AgentPluginEcosystem::AgentBundle,
            id: pid.clone(),
            name: srv.plugin_name.clone().unwrap_or_else(|| pid.clone()),
        });
        let tool_count = (rows.len() as u32).max(DEFAULT_UNPROBED_MCP_TOOLS);
        mcp_servers.push(build_mcp_server_usage(
            srv.name.clone(),
            Some(srv.id.clone()),
            Some(srv.scope),
            false,
            enabled_in_session,
            tool_count,
            plugin,
            rows,
        ));
    }

    // Add any remaining external MCP servers discovered strictly from execution traces (e.g. CLI-native configs).
    for (name, tool_map) in mcp_tool_aggs {
        if !seen_servers.insert(name.to_ascii_lowercase()) {
            continue;
        }
        let rows: Vec<ToolUsageRow> = tool_map.into_values().map(ToolAgg::into_row).collect();
        let tool_count = rows.len() as u32;
        mcp_servers.push(build_mcp_server_usage(name, None, None, false, true, tool_count, None, rows));
    }

    mcp_servers.sort_by(|a, b| {
        b.builtin.cmp(&a.builtin).then_with(|| b.calls.cmp(&a.calls)).then_with(|| a.name.cmp(&b.name))
    });

    let mut builtin_tools: Vec<ToolUsageRow> = builtin_aggs.into_values().map(ToolAgg::into_row).collect();
    builtin_tools.sort_by(|a, b| b.calls.cmp(&a.calls).then_with(|| a.name.cmp(&b.name)));

    // 8. Build Skills rollup.
    let mut skill_uses: HashMap<String, (u32, BTreeSet<SkillTriggerKind>, BTreeSet<u32>, AttributionConfidence)> =
        HashMap::new();
    for call in &scoped_calls {
        if let Some(skill_name) = &call.attribution.skill_name {
            let key = skill_name.to_ascii_lowercase();
            let entry = skill_uses
                .entry(key)
                .or_insert_with(|| (0, BTreeSet::new(), BTreeSet::new(), call.attribution.confidence));
            entry.0 += 1;
            let trigger = if call.attribution.category == AgentToolCategory::Skill {
                SkillTriggerKind::SkillTool
            } else {
                SkillTriggerKind::SkillFileRead
            };
            entry.1.insert(trigger);
            entry.2.insert(call.turn_index);
            if call.attribution.confidence == AttributionConfidence::Observed {
                entry.3 = AttributionConfidence::Observed;
            }
        }
    }
    for (turn_no, skill_name) in &scoped_prompt_skills {
        let key = skill_name.to_ascii_lowercase();
        let entry = skill_uses
            .entry(key)
            .or_insert_with(|| (0, BTreeSet::new(), BTreeSet::new(), AttributionConfidence::Observed));
        // Avoid double-counting when the prompt's `/skill` also triggered an explicit Skill tool in the same turn.
        let already_in_turn = entry.2.contains(turn_no);
        if !already_in_turn {
            entry.0 += 1;
            entry.2.insert(*turn_no);
        }
        entry.1.insert(SkillTriggerKind::SlashCommand);
        entry.3 = AttributionConfidence::Observed;
    }

    let mut skills: Vec<SkillUsageRow> = Vec::new();
    let mut seen_skills: BTreeSet<String> = BTreeSet::new();
    for sk in &catalog.skills {
        let name = &sk.skill.name;
        let key = name.to_ascii_lowercase();
        if !seen_skills.insert(key.clone()) {
            continue;
        }
        let mode = task.skill_overrides.get(name).copied().unwrap_or(sk.mode);
        let usage = skill_uses.remove(&key);
        if mode == AgentSkillMode::Off && usage.is_none() {
            continue;
        }
        let plugin = sk.skill.plugin_id.as_ref().map(|pid| AgentPluginRef {
            ecosystem: AgentPluginEcosystem::AgentBundle,
            id: pid.clone(),
            name: sk.skill.plugin_name.clone().unwrap_or_else(|| pid.clone()),
        });
        let (invocations, triggers, turns_used, confidence) = match usage {
            Some((n, t, turns, conf)) => (n, t.into_iter().collect(), turns.into_iter().collect(), conf),
            None => (0, Vec::new(), Vec::new(), AttributionConfidence::Observed),
        };
        skills.push(SkillUsageRow {
            name: name.clone(),
            source: sk.skill.source,
            mode,
            path: Some(sk.skill.path.clone()),
            state: if invocations > 0 { AssetUsageState::Invoked } else { AssetUsageState::Unused },
            invocations,
            triggers,
            turns_used,
            plugin,
            confidence,
            est_tokens: if mode == AgentSkillMode::Auto { EST_TOKENS_PER_AUTO_SKILL } else { 0 },
        });
    }
    for (key, (invocations, triggers, turns_used, confidence)) in skill_uses {
        skills.push(SkillUsageRow {
            name: key,
            source: AgentSkillSource::Workspace,
            mode: AgentSkillMode::Auto,
            path: None,
            state: AssetUsageState::Invoked,
            invocations,
            triggers: triggers.into_iter().collect(),
            turns_used: turns_used.into_iter().collect(),
            plugin: None,
            confidence,
            est_tokens: 0,
        });
    }
    skills.sort_by(|a, b| b.invocations.cmp(&a.invocations).then_with(|| a.name.cmp(&b.name)));

    // 9. Build Memory & Rules rollup (strictly separating Observed operations from LoadedOnly instructions).
    let mut mem_ops: HashMap<String, (u32, u32, BTreeSet<u32>)> = HashMap::new();
    for call in &scoped_calls {
        if let Some(mem_id) = &call.attribution.memory_entry_id {
            let entry = mem_ops.entry(mem_id.clone()).or_default();
            match call.attribution.memory_op {
                Some(AgentMemoryOp::Write) => entry.1 += 1,
                _ => entry.0 += 1,
            }
            entry.2.insert(call.turn_index);
        }
    }

    let startup_mem_set: Option<BTreeSet<&str>> =
        snapshot.startup_memory_ids.as_ref().map(|ids| ids.iter().map(String::as_str).collect());
    let mut memories: Vec<MemoryUsageRow> = Vec::new();
    for mem in &catalog.memories.entries {
        let op_counts = mem_ops.remove(&mem.id);
        let applies = memory_applies_to_provider(mem.source, &task.provider);
        let loaded_at_startup = match &startup_mem_set {
            Some(ids) => ids.contains(mem.id.as_str()),
            // Without an explicit startup snapshot (idle or legacy task), keep load state unknown
            // rather than retrospectively claiming catalog files were loaded at session start.
            None => false,
        };
        let (read_count, write_count, turns_used) =
            op_counts.map(|(r, w, t)| (r, w, t.into_iter().collect::<Vec<_>>())).unwrap_or_default();
        let (state, ops, confidence) = if read_count > 0 || write_count > 0 {
            let mut list = Vec::new();
            if read_count > 0 {
                list.push(AgentMemoryOp::Read);
            }
            if write_count > 0 {
                list.push(AgentMemoryOp::Write);
            }
            (AssetUsageState::Invoked, list, AttributionConfidence::Observed)
        } else if applies && mem.kind == AgentMemoryKind::Instruction && loaded_at_startup {
            (AssetUsageState::LoadedOnly, vec![AgentMemoryOp::Loaded], AttributionConfidence::LoadedOnly)
        } else {
            (AssetUsageState::Unused, Vec::new(), AttributionConfidence::Observed)
        };
        let plugin = mem.plugin_id.as_ref().map(|pid| AgentPluginRef {
            ecosystem: AgentPluginEcosystem::AgentBundle,
            id: pid.clone(),
            name: mem.plugin_name.clone().unwrap_or_else(|| pid.clone()),
        });
        memories.push(MemoryUsageRow {
            id: mem.id.clone(),
            title: mem.title.clone(),
            kind: mem.kind,
            source: mem.source,
            path: mem.path.clone(),
            state,
            ops,
            read_count,
            write_count,
            approx_tokens: mem.approx_tokens,
            line_count: mem.line_count,
            byte_len: mem.byte_len,
            plugin,
            confidence,
            turns_used,
        });
    }
    memories.sort_by(|a, b| {
        let rank = |s: AssetUsageState| match s {
            AssetUsageState::Invoked => 0,
            AssetUsageState::LoadedOnly => 1,
            AssetUsageState::Unused => 2,
        };
        rank(a.state)
            .cmp(&rank(b.state))
            .then_with(|| (b.read_count + b.write_count).cmp(&(a.read_count + a.write_count)))
            .then_with(|| a.title.cmp(&b.title))
    });

    // 10. Build Unified Plugins rollup (Agent Plugin Bundles + IDE WASM Plugins + IDE Core MCP).
    let mut plugin_map: BTreeMap<(u8, String), PluginUsageRow> = BTreeMap::new();
    let eco_order = |e: AgentPluginEcosystem| match e {
        AgentPluginEcosystem::IdeWasm => 0,
        AgentPluginEcosystem::AgentBundle => 1,
        AgentPluginEcosystem::IdeCore => 2,
    };

    for p in &catalog.ide_wasm_plugins {
        if !p.enabled && p.mcp_tools.is_empty() {
            continue;
        }
        plugin_map.insert(
            (eco_order(AgentPluginEcosystem::IdeWasm), p.id.clone()),
            PluginUsageRow {
                id: p.id.clone(),
                name: p.name.clone(),
                ecosystem: AgentPluginEcosystem::IdeWasm,
                enabled: p.enabled,
                state: AssetUsageState::Unused,
                mcp_calls: 0,
                skill_uses: 0,
                memory_ops: 0,
                failures: 0,
                total_ms: 0,
                attached_mcp_servers: u32::from(!p.mcp_tools.is_empty()),
                attached_skills: 0,
                attached_memories: 0,
                confidence: AttributionConfidence::Observed,
            },
        );
    }
    for p in &catalog.agent_plugins.plugins {
        plugin_map.insert(
            (eco_order(AgentPluginEcosystem::AgentBundle), p.plugin.id.clone()),
            PluginUsageRow {
                id: p.plugin.id.clone(),
                name: p.plugin.display_name.clone(),
                ecosystem: AgentPluginEcosystem::AgentBundle,
                enabled: p.enabled,
                state: AssetUsageState::Unused,
                mcp_calls: 0,
                skill_uses: 0,
                memory_ops: 0,
                failures: 0,
                total_ms: 0,
                attached_mcp_servers: p.plugin.capabilities.mcp_count,
                attached_skills: p.plugin.capabilities.skill_count,
                attached_memories: p.plugin.capabilities.rule_count,
                confidence: AttributionConfidence::Observed,
            },
        );
    }

    // Roll up calls attributed to any plugin.
    for call in &scoped_calls {
        if let Some(pref) = &call.attribution.plugin {
            let key = (eco_order(pref.ecosystem), pref.id.clone());
            let row = plugin_map.entry(key).or_insert_with(|| PluginUsageRow {
                id: pref.id.clone(),
                name: pref.name.clone(),
                ecosystem: pref.ecosystem,
                enabled: true,
                state: AssetUsageState::Unused,
                mcp_calls: 0,
                skill_uses: 0,
                memory_ops: 0,
                failures: 0,
                total_ms: 0,
                attached_mcp_servers: 0,
                attached_skills: 0,
                attached_memories: 0,
                confidence: call.attribution.confidence,
            });
            match call.attribution.category {
                AgentToolCategory::Mcp => row.mcp_calls += 1,
                AgentToolCategory::Skill => row.skill_uses += 1,
                AgentToolCategory::Memory => row.memory_ops += 1,
                _ => row.mcp_calls += 1,
            }
            if call.status == AgentToolStatus::Failed {
                row.failures += 1;
            }
            row.total_ms += call.duration_ms;
            row.state = AssetUsageState::Invoked;
        }
    }
    for sk in &skills {
        if sk.invocations > 0
            && let Some(pref) = &sk.plugin
        {
            let key = (eco_order(pref.ecosystem), pref.id.clone());
            if let Some(row) = plugin_map.get_mut(&key) {
                row.skill_uses = row.skill_uses.max(sk.invocations);
                row.state = AssetUsageState::Invoked;
            }
        }
    }
    for mem in &memories {
        let ops = mem.read_count + mem.write_count;
        if ops > 0
            && let Some(pref) = &mem.plugin
        {
            let key = (eco_order(pref.ecosystem), pref.id.clone());
            if let Some(row) = plugin_map.get_mut(&key) {
                row.memory_ops = row.memory_ops.max(ops);
                row.state = AssetUsageState::Invoked;
            }
        }
    }

    let mut plugins: Vec<PluginUsageRow> =
        plugin_map.into_values().filter(|p| p.enabled || p.state == AssetUsageState::Invoked).collect();
    plugins.sort_by(|a, b| {
        let a_tot = a.mcp_calls + a.skill_uses + a.memory_ops;
        let b_tot = b.mcp_calls + b.skill_uses + b.memory_ops;
        b_tot.cmp(&a_tot).then_with(|| a.name.cmp(&b.name))
    });

    // 11. Build chronological Trace Waterfall for the selected scope.
    let waterfall = build_waterfall(&scoped_calls, &turns_meta, &subagent_cards, &scope);

    // 12. Compute top-level KPIs.
    let (duration_ms, model_ms, tool_ms, permission_wait_ms) = match &scope {
        ObservabilityScope::Session => {
            let dur: u64 = turns_meta.iter().map(|t| t.duration_ms).sum();
            let model: u64 = turns_meta.iter().map(|t| t.model_ms).sum();
            let tool: u64 = turns_meta.iter().map(|t| t.tool_ms).sum();
            let wait: u64 = turns_meta.iter().map(|t| t.permission_wait_ms).sum();
            (dur, model, tool, wait)
        }
        ObservabilityScope::Turn { turn } => turns_meta
            .iter()
            .find(|t| t.turn_index == *turn)
            .map(|t| (t.duration_ms, t.model_ms, t.tool_ms, t.permission_wait_ms))
            .unwrap_or_default(),
        ObservabilityScope::Subagent { id } => {
            let dur = subagent_cards.iter().find(|s| &s.id == id).map_or(0, |s| s.duration_ms);
            let wait: u64 = scoped_calls.iter().map(|c| c.wait_ms).sum();
            let tool: u64 = scoped_calls.iter().map(|c| c.duration_ms.saturating_sub(c.wait_ms)).sum();
            let total = dur.max(tool + wait);
            (total, total.saturating_sub(tool + wait), tool, wait)
        }
    };

    let mcp_calls: u32 = mcp_servers.iter().map(|s| s.calls).sum();
    let builtin_calls: u32 = builtin_tools.iter().map(|t| t.calls).sum();
    let total_calls = scoped_calls.len() as u32;
    let skill_uses_total: u32 = skills.iter().map(|s| s.invocations).sum();
    let memory_reads: u32 = memories.iter().map(|m| m.read_count).sum();
    let memory_writes: u32 = memories.iter().map(|m| m.write_count).sum();
    let failures: u32 = scoped_calls.iter().filter(|c| c.status == AgentToolStatus::Failed).count() as u32;

    let attached_assets = (mcp_servers.iter().filter(|s| s.enabled_in_session).count()
        + skills.iter().filter(|s| s.mode != AgentSkillMode::Off).count()
        + plugins.iter().filter(|p| p.enabled).count()) as u32;
    let used_assets = (mcp_servers.iter().filter(|s| s.state == AssetUsageState::Invoked).count()
        + skills.iter().filter(|s| s.state == AssetUsageState::Invoked).count()
        + plugins.iter().filter(|p| p.state == AssetUsageState::Invoked).count()) as u32;
    let unused_mcp_schema_tokens: u32 = mcp_servers
        .iter()
        .filter(|s| s.enabled_in_session && s.state == AssetUsageState::Unused)
        .map(|s| s.est_schema_tokens)
        .sum();
    let server_verified_ide_mcp_calls = scoped_calls.iter().filter(|c| c.server_verified).count() as u32;

    // A turn cut off by a restart has no end either: only the last one of a busy task runs.
    let busy = matches!(task.status, AgentStatus::Starting | AgentStatus::Running | AgentStatus::NeedsInput);
    let running = turns_meta.last().filter(|t| busy && t.ended_ms.is_none()).map(|t| t.turn_index);
    let tokens = match &scope {
        ObservabilityScope::Session => TokenTotals::of(turns_meta.iter(), running),
        ObservabilityScope::Turn { turn } => {
            TokenTotals::of(turns_meta.iter().filter(|t| t.turn_index == *turn), running)
        }
        // A subagent's tokens are part of its turn's.
        ObservabilityScope::Subagent { .. } => None,
    };

    let kpis = SessionObservabilityKpis {
        duration_ms,
        model_ms,
        tool_ms,
        permission_wait_ms,
        total_calls,
        mcp_calls,
        builtin_calls,
        skill_uses: skill_uses_total,
        memory_reads,
        memory_writes,
        failures,
        attached_assets,
        used_assets,
        unused_mcp_schema_tokens,
        context_used_tokens: task.usage.as_ref().map(|u| u.used),
        context_max_tokens: task.usage.as_ref().map(|u| u.size),
        cost: task.usage.as_ref().and_then(|u| u.cost.as_deref().cloned()),
        tokens,
    };

    SessionObservabilityReport {
        task_id: task.id.clone(),
        task_title: task.title.clone(),
        provider: task.provider.clone(),
        model: task.model.clone(),
        scope,
        kpis,
        turns: turns_meta,
        subagents: subagent_cards,
        mcp_servers,
        builtin_tools,
        skills,
        memories,
        plugins,
        changes,
        waterfall,
        server_verified_ide_mcp_calls,
    }
}

/// The agent that wrote entry `idx`: as in the conversation view, the first earlier agent whose
/// segment ends after it, else the task's current one.
pub(crate) fn provider_at(task: &AgentTask, idx: usize) -> &str {
    task.previous_agents
        .iter()
        .find(|segment| idx < segment.end_entry as usize)
        .map_or(task.provider.as_str(), |segment| segment.provider.as_str())
}

/// One completed tool call's diffs with who made them, before aggregation by file.
struct RawFileChange<'a> {
    turn_index: u32,
    entry_index: Option<u32>,
    subagent_id: Option<&'a str>,
    provider: &'a str,
    diffs: &'a [AgentToolDiff],
    /// When the call ended (or started), to order main-conversation and subagent changes.
    at_ms: Option<f64>,
    /// A turn's working-copy changes that no edit reported ([`AgentEntry::User::turn_diffs`]).
    outside_edit: bool,
}

/// `tool_entries` maps main-conversation tool call ids to their entries, to show where a change
/// made outside an edit was first seen.
fn build_file_changes<'a>(
    changes: impl Iterator<Item = &'a RawFileChange<'a>>,
    cwd: &Path,
    tool_entries: &HashMap<&str, u32>,
) -> Vec<FileChangeProvenance> {
    let mut ordered: Vec<&RawFileChange<'_>> = changes.collect();
    ordered.sort_by(|a, b| {
        let time = |c: &RawFileChange<'_>| c.at_ms.unwrap_or(f64::NEG_INFINITY);
        a.turn_index.cmp(&b.turn_index).then_with(|| time(a).total_cmp(&time(b)))
    });
    let cwd_key = lexical_path_key(cwd);
    let mut by_path: BTreeMap<String, FileChangeProvenance> = BTreeMap::new();
    for change in ordered {
        // One call may report several hunks for the same file: count it once per file.
        let mut counted: BTreeSet<String> = BTreeSet::new();
        for diff in change.diffs {
            let key = tool_location_key(&diff.path.0, cwd);
            let row = by_path.entry(key.clone()).or_insert_with(|| {
                let display_path = Path::new(&key)
                    .strip_prefix(&cwd_key)
                    .map_or_else(|_| key.clone(), |rel| rel.to_string_lossy().replace('\\', "/"));
                FileChangeProvenance {
                    path: diff.path.clone(),
                    display_path,
                    added: 0,
                    removed: 0,
                    edits: 0,
                    turns: Vec::new(),
                    providers: Vec::new(),
                    subagent_ids: Vec::new(),
                    outside_edit: false,
                    last_entry_index: None,
                    last_subagent_id: None,
                }
            });
            row.added += diff.added;
            row.removed += diff.removed;
            if change.outside_edit {
                row.outside_edit = true;
            } else if counted.insert(key) {
                row.edits += 1;
            }
            if !row.turns.contains(&change.turn_index) {
                row.turns.push(change.turn_index);
            }
            if !row.providers.iter().any(|p| p == change.provider) {
                row.providers.push(change.provider.to_owned());
            }
            if let Some(sub) = change.subagent_id
                && !row.subagent_ids.iter().any(|s| s == sub)
            {
                row.subagent_ids.push(sub.to_owned());
            }
            row.last_entry_index = match &diff.after_tool_id {
                Some(id) if change.outside_edit => tool_entries.get(id.as_str()).copied().or(change.entry_index),
                _ => change.entry_index,
            };
            row.last_subagent_id = change.subagent_id.map(str::to_owned);
        }
    }
    by_path
        .into_values()
        .map(|mut row| {
            row.turns.sort_unstable();
            row
        })
        .collect()
}

#[allow(clippy::too_many_arguments)]
fn normalize_tool_call(
    turn_index: u32,
    entry_index: Option<u32>,
    subagent_id: Option<String>,
    id: &str,
    title: &str,
    kind: &str,
    status: AgentToolStatus,
    started_ms: Option<f64>,
    ended_ms: Option<f64>,
    output: Option<&str>,
    locations: &[IpcPath],
    cwd: &Path,
    existing: Option<&AgentToolAttribution>,
    mcp_server_map: &HashMap<String, &McpServer>,
    wasm_tool_map: &HashMap<String, AgentPluginRef>,
    skill_by_path: &HashMap<String, String>,
    skill_by_name: &HashMap<String, &AgentSkillState>,
    memory_by_path: &HashMap<String, &crate::model::AgentMemoryEntry>,
) -> NormalizedCall {
    let mut attr = existing.cloned().unwrap_or_else(|| fallback_attribution(title, kind));

    // Match file locations lexically against MemoryHub and SkillsHub (zero per-call syscalls).
    for loc in locations {
        let norm = tool_location_key(&loc.0, cwd);
        if attr.skill_name.is_none()
            && let Some(sk_name) = skill_by_path.get(&norm)
        {
            attr.skill_name = Some(sk_name.clone());
            attr.confidence = AttributionConfidence::Observed;
            if let Some(sk_state) = skill_by_name.get(&sk_name.to_ascii_lowercase())
                && let Some(pid) = &sk_state.skill.plugin_id
            {
                attr.plugin = Some(AgentPluginRef {
                    ecosystem: AgentPluginEcosystem::AgentBundle,
                    id: pid.clone(),
                    name: sk_state.skill.plugin_name.clone().unwrap_or_else(|| pid.clone()),
                });
            }
        }
        if attr.memory_entry_id.is_none()
            && let Some(mem) = memory_by_path.get(&norm)
        {
            attr.memory_entry_id = Some(mem.id.clone());
            attr.memory_op = Some(if kind == "edit" { AgentMemoryOp::Write } else { AgentMemoryOp::Read });
            attr.confidence = AttributionConfidence::Observed;
            if attr.plugin.is_none()
                && let Some(pid) = &mem.plugin_id
            {
                attr.plugin = Some(AgentPluginRef {
                    ecosystem: AgentPluginEcosystem::AgentBundle,
                    id: pid.clone(),
                    name: mem.plugin_name.clone().unwrap_or_else(|| pid.clone()),
                });
            }
        }
    }

    // Resolve Skill plugin origin when triggered via Skill tool.
    if let Some(sk_name) = &attr.skill_name
        && attr.plugin.is_none()
        && let Some(sk_state) = skill_by_name.get(&sk_name.to_ascii_lowercase())
        && let Some(pid) = &sk_state.skill.plugin_id
    {
        attr.plugin = Some(AgentPluginRef {
            ecosystem: AgentPluginEcosystem::AgentBundle,
            id: pid.clone(),
            name: sk_state.skill.plugin_name.clone().unwrap_or_else(|| pid.clone()),
        });
    }

    // Resolve MCP plugin origin (IDE WASM Plugin, Agent Bundle, or OpenIDEA Core MCP).
    if attr.category == AgentToolCategory::Mcp && attr.plugin.is_none() {
        let server_lower = attr.mcp_server.as_deref().unwrap_or_default().to_ascii_lowercase();
        let tool_name = attr.mcp_tool.as_deref().unwrap_or(&attr.raw_name);
        if server_lower == crate::mcp::BUILTIN_MCP_NAME {
            if let Some(wasm) = wasm_tool_map.get(tool_name) {
                attr.plugin = Some(wasm.clone());
            } else {
                attr.plugin = Some(AgentPluginRef {
                    ecosystem: AgentPluginEcosystem::IdeCore,
                    id: "openidea".into(),
                    name: "OpenIDEA Core MCP".into(),
                });
            }
        } else if let Some(srv) = mcp_server_map.get(&server_lower)
            && let Some(pid) = &srv.plugin_id
        {
            attr.plugin = Some(AgentPluginRef {
                ecosystem: AgentPluginEcosystem::AgentBundle,
                id: pid.clone(),
                name: srv.plugin_name.clone().unwrap_or_else(|| pid.clone()),
            });
        }
    }

    let duration_ms = match (started_ms, ended_ms) {
        (Some(a), Some(b)) if b >= a => (b - a).round() as u64,
        _ => 0,
    };
    let wait_ms = u64::from(attr.permission_wait_ms.unwrap_or(0));
    let output_bytes = attr.result_bytes.map(u64::from).unwrap_or_else(|| output.map_or(0, |s| s.len() as u64));
    let error = (status == AgentToolStatus::Failed)
        .then(|| output.map(|s| s.lines().next().unwrap_or_default().chars().take(160).collect()))
        .flatten();

    NormalizedCall {
        turn_index,
        entry_index,
        subagent_id,
        id: id.to_owned(),
        title: title.to_owned(),
        status,
        started_ms,
        duration_ms,
        wait_ms,
        output_bytes,
        error,
        attribution: attr,
        server_verified: false,
    }
}

fn fallback_attribution(title: &str, kind: &str) -> AgentToolAttribution {
    if let Some((server, tool)) = title.strip_prefix("mcp__").and_then(|r| r.split_once("__")) {
        return AgentToolAttribution {
            raw_name: title.to_owned(),
            category: AgentToolCategory::Mcp,
            mcp_server: Some(server.to_owned()),
            mcp_tool: Some(tool.to_owned()),
            confidence: AttributionConfidence::Inferred,
            ..Default::default()
        };
    }
    if let Some(skill) = title.strip_prefix("Load skill: ").map(str::trim).filter(|s| !s.is_empty()) {
        return AgentToolAttribution {
            raw_name: "Skill".into(),
            category: AgentToolCategory::Skill,
            skill_name: Some(skill.to_owned()),
            confidence: AttributionConfidence::Inferred,
            ..Default::default()
        };
    }
    if kind == "other"
        && let Some((server, tool)) = title.split_once(": ")
        && !server.is_empty()
        && !tool.is_empty()
        && !server.contains(' ')
        && !tool.contains(' ')
    {
        return AgentToolAttribution {
            raw_name: format!("mcp__{server}__{tool}"),
            category: AgentToolCategory::Mcp,
            mcp_server: Some(server.to_owned()),
            mcp_tool: Some(tool.to_owned()),
            confidence: AttributionConfidence::Inferred,
            ..Default::default()
        };
    }
    let (category, canonical_name) = match kind {
        "read" => (AgentToolCategory::Builtin, "read"),
        "edit" => (AgentToolCategory::Builtin, "edit"),
        "execute" => (AgentToolCategory::Builtin, "shell"),
        "search" => (AgentToolCategory::Builtin, "search"),
        "fetch" => (AgentToolCategory::Builtin, "fetch"),
        "switch_mode" => (AgentToolCategory::Builtin, "switch_mode"),
        "think" => (AgentToolCategory::Subagent, "subagent"),
        _ => (AgentToolCategory::Other, "tool"),
    };
    // Never copy raw display titles (such as `!` shell command lines containing arguments/tokens)
    // into canonical `raw_name` / exported `gen_ai.tool.name`.
    AgentToolAttribution {
        raw_name: canonical_name.to_owned(),
        category,
        confidence: AttributionConfidence::Inferred,
        ..Default::default()
    }
}

fn accumulate_tool_agg(agg: &mut ToolAgg, call: &NormalizedCall) {
    agg.calls += 1;
    if call.status == AgentToolStatus::Failed {
        agg.failures += 1;
        if let Some(err) = &call.error {
            agg.last_error = Some(err.clone());
        }
    }
    agg.total_ms += call.duration_ms;
    agg.durations.push(call.duration_ms);
    agg.wait_ms += call.wait_ms;
    agg.output_bytes += call.output_bytes;
    agg.turns.insert(call.turn_index);
    if agg.first_entry_index.is_none() && call.subagent_id.is_none() {
        agg.first_entry_index = call.entry_index;
    }
    if call.attribution.confidence == AttributionConfidence::Observed {
        agg.confidence = AttributionConfidence::Observed;
    }
    if agg.plugin.is_none() {
        agg.plugin = call.attribution.plugin.clone();
    }
}

#[allow(clippy::too_many_arguments)]
fn build_mcp_server_usage(
    name: String,
    server_id: Option<String>,
    scope: Option<McpScope>,
    builtin: bool,
    enabled_in_session: bool,
    tool_count: u32,
    plugin: Option<AgentPluginRef>,
    mut tools: Vec<ToolUsageRow>,
) -> McpServerUsage {
    tools.sort_by(|a, b| b.calls.cmp(&a.calls).then_with(|| a.name.cmp(&b.name)));
    let calls: u32 = tools.iter().map(|t| t.calls).sum();
    let failures: u32 = tools.iter().map(|t| t.failures).sum();
    let total_ms: u64 = tools.iter().map(|t| t.total_ms).sum();
    let avg_ms = if calls > 0 { (total_ms / u64::from(calls)).min(u64::from(u32::MAX)) as u32 } else { 0 };
    let permission_wait_ms: u64 = tools.iter().map(|t| t.permission_wait_ms).sum();
    let output_bytes: u64 = tools.iter().map(|t| t.output_bytes).sum();
    let confidence = if tools.iter().any(|t| t.confidence == AttributionConfidence::Observed) || tools.is_empty() {
        AttributionConfidence::Observed
    } else {
        AttributionConfidence::Inferred
    };
    McpServerUsage {
        name,
        server_id,
        scope,
        builtin,
        enabled_in_session,
        state: if calls > 0 { AssetUsageState::Invoked } else { AssetUsageState::Unused },
        calls,
        failures,
        total_ms,
        avg_ms,
        permission_wait_ms,
        output_bytes,
        tool_count,
        est_schema_tokens: tool_count.saturating_mul(EST_TOKENS_PER_MCP_TOOL),
        plugin,
        confidence,
        tools,
    }
}

fn take_case_insensitive<V>(map: &mut BTreeMap<String, V>, key: &str) -> Option<V> {
    let found = map.keys().find(|k| k.eq_ignore_ascii_case(key)).cloned()?;
    map.remove(&found)
}

fn build_waterfall(
    calls: &[&NormalizedCall],
    turns: &[TurnUsageSummary],
    subagents: &[SubagentUsageSummary],
    scope: &ObservabilityScope,
) -> Vec<TraceSpan> {
    let base_ms: f64 = match scope {
        ObservabilityScope::Turn { turn } => turns
            .iter()
            .find(|t| t.turn_index == *turn)
            .and_then(|t| t.started_ms)
            .or_else(|| calls.iter().filter_map(|c| c.started_ms).reduce(f64::min))
            .unwrap_or(0.0),
        _ => turns
            .first()
            .and_then(|t| t.started_ms)
            .or_else(|| calls.iter().filter_map(|c| c.started_ms).reduce(f64::min))
            .unwrap_or(0.0),
    };

    let mut spans: Vec<TraceSpan> = Vec::new();
    let mut running_offset = 0u64;

    // Emit model thinking / orchestration span for each scoped turn that has model time.
    for t in turns {
        if let ObservabilityScope::Turn { turn } = scope
            && t.turn_index != *turn
        {
            continue;
        }
        if matches!(scope, ObservabilityScope::Subagent { .. }) {
            continue;
        }
        if t.model_ms > 0 {
            let off = t.started_ms.map(|s| (s - base_ms).max(0.0).round() as u64).unwrap_or(running_offset);
            spans.push(TraceSpan {
                id: format!("turn:{}:model", t.turn_index),
                label: format!("Turn {} · Model", t.turn_index),
                kind: TraceSpanKind::Model,
                turn_index: t.turn_index,
                offset_ms: off,
                duration_ms: t.model_ms,
                wait_ms: 0,
                status: AgentToolStatus::Completed,
                entry_index: None,
                subagent_id: None,
                depth: 0,
                error: None,
                mcp_server: None,
                tool_name: None,
                plugin_name: None,
            });
        }
    }

    for call in calls {
        let offset_ms = call.started_ms.map(|s| (s - base_ms).max(0.0).round() as u64).unwrap_or(running_offset);
        let dur = call.duration_ms.max(1);
        running_offset = running_offset.max(offset_ms + dur);
        let kind = if call.attribution.skill_name.is_some() {
            TraceSpanKind::Skill
        } else if call.attribution.memory_entry_id.is_some() {
            TraceSpanKind::Memory
        } else if call.attribution.category == AgentToolCategory::Mcp {
            TraceSpanKind::Mcp
        } else if call.subagent_id.is_some() {
            TraceSpanKind::Subagent
        } else {
            TraceSpanKind::Tool
        };
        let label = if let Some(skill) = &call.attribution.skill_name {
            format!("Skill: {skill}")
        } else if let (Some(srv), Some(tool)) = (&call.attribution.mcp_server, &call.attribution.mcp_tool) {
            format!("MCP: {srv}.{tool}")
        } else if !call.title.is_empty() {
            call.title.clone()
        } else {
            call.attribution.raw_name.clone()
        };
        let canonical_tool_name = call
            .attribution
            .mcp_tool
            .clone()
            .or_else(|| call.attribution.skill_name.clone())
            .or_else(|| (!call.attribution.raw_name.is_empty()).then(|| call.attribution.raw_name.clone()));
        spans.push(TraceSpan {
            id: call.id.clone(),
            label,
            kind,
            turn_index: call.turn_index,
            offset_ms,
            duration_ms: dur,
            wait_ms: call.wait_ms.min(dur),
            status: call.status,
            entry_index: call.entry_index,
            subagent_id: call.subagent_id.clone(),
            depth: u32::from(call.subagent_id.is_some()),
            error: call.error.clone(),
            mcp_server: call.attribution.mcp_server.clone(),
            tool_name: canonical_tool_name,
            plugin_name: call.attribution.plugin.as_ref().map(|p| p.name.clone()),
        });
    }

    // Add subagent envelope spans if none of their internal tools were emitted.
    for sub in subagents {
        if let ObservabilityScope::Turn { turn } = scope
            && sub.turn_index != *turn
        {
            continue;
        }
        if let ObservabilityScope::Subagent { id } = scope
            && sub.id != *id
        {
            continue;
        }
        if !spans.iter().any(|s| s.subagent_id.as_deref() == Some(sub.id.as_str())) {
            spans.push(TraceSpan {
                id: format!("subagent:{}", sub.id),
                label: format!("Subagent: {}", sub.title),
                kind: TraceSpanKind::Subagent,
                turn_index: sub.turn_index,
                offset_ms: running_offset,
                duration_ms: sub.duration_ms.max(1),
                wait_ms: 0,
                status: match sub.status {
                    AgentSubagentStatus::Failed | AgentSubagentStatus::Cancelled => AgentToolStatus::Failed,
                    AgentSubagentStatus::Done => AgentToolStatus::Completed,
                    AgentSubagentStatus::Running | AgentSubagentStatus::NeedsInput => AgentToolStatus::Running,
                },
                entry_index: None,
                subagent_id: Some(sub.id.clone()),
                depth: 1,
                error: None,
                mcp_server: None,
                tool_name: None,
                plugin_name: None,
            });
        }
    }

    spans.sort_by(|a, b| a.offset_ms.cmp(&b.offset_ms).then_with(|| a.depth.cmp(&b.depth)));
    spans
}

// ─── Phase 3: Cross-Task Workspace Rollup & OTel Export ─────────────────────────

/// Aggregates observability across all live task snapshots in a workspace.
pub fn build_workspace_report(
    snapshots: &[TaskObservabilitySnapshot],
    catalog: &ObservabilityCatalog,
    filter: &WorkspaceObservabilityFilter,
    now_ms: f64,
    otlp_configured: bool,
) -> WorkspaceObservabilityReport {
    let fp = catalog_fingerprint(catalog);
    let records: Vec<ObservabilityIndexRecord> = snapshots
        .iter()
        .map(|snap| {
            let report = build_session_report(snap, catalog, ObservabilityScope::Session);
            index_record_of(&snap.task, &report, &fp)
        })
        .collect();
    build_workspace_report_from_records(&records, filter, now_ms, otlp_configured)
}

/// Aggregates workspace analytics directly from cached/compacted [`ObservabilityIndexRecord`]s
/// (avoiding per-task timeline cloning and path matching for unchanged tasks).
pub fn build_workspace_report_from_records(
    records: &[ObservabilityIndexRecord],
    filter: &WorkspaceObservabilityFilter,
    now_ms: f64,
    otlp_configured: bool,
) -> WorkspaceObservabilityReport {
    let cutoff_ms = match filter.range {
        WorkspaceTimeRange::Days7 => Some(now_ms - 7.0 * 86_400_000.0),
        WorkspaceTimeRange::Days30 => Some(now_ms - 30.0 * 86_400_000.0),
        WorkspaceTimeRange::All => None,
    };

    let mut total_tasks = 0u32;
    let mut interactive_tasks = 0u32;
    let mut swarm_tasks = 0u32;
    let mut automation_tasks = 0u32;
    let mut total_turns = 0u32;
    let mut total_calls = 0u32;
    let mut ide_mcp_calls = 0u32;
    let mut ext_mcp_calls = 0u32;
    let mut builtin_calls = 0u32;
    let mut total_failures = 0u32;

    // Asset key -> (attached_tasks, invoked_tasks, meta)
    struct DwTrack {
        id: String,
        name: String,
        kind: DeadWeightAssetKind,
        attached_tasks: u32,
        invoked_tasks: u32,
        est_tokens: u32,
        disable_target: Option<String>,
        scope: Option<McpScope>,
    }
    let mut dw_map: BTreeMap<String, DwTrack> = BTreeMap::new();

    // Tool key -> hotspot accumulator
    struct HotspotAgg {
        display_name: String,
        category: AgentToolCategory,
        server: Option<String>,
        calls: u32,
        failures: u32,
        total_ms: u64,
        durations: Vec<u64>,
        total_wait_ms: u64,
        plugin: Option<AgentPluginRef>,
    }
    let mut hotspot_map: BTreeMap<String, HotspotAgg> = BTreeMap::new();

    // Plugin key -> workspace impact accumulator
    struct PluginImpactAgg {
        id: String,
        name: String,
        ecosystem: AgentPluginEcosystem,
        tasks_used: u32,
        total_calls: u32,
        errors: u32,
        total_ms: u64,
    }
    let mut plugin_impact_map: BTreeMap<(u8, String), PluginImpactAgg> = BTreeMap::new();
    let eco_key = |e: AgentPluginEcosystem| match e {
        AgentPluginEcosystem::IdeCore => 0,
        AgentPluginEcosystem::IdeWasm => 1,
        AgentPluginEcosystem::AgentBundle => 2,
    };

    for rec in records {
        if let Some(cutoff) = cutoff_ms
            && rec.updated_ms < cutoff
        {
            continue;
        }
        if filter.kind != WorkspaceTaskKindFilter::All && rec.kind != filter.kind {
            continue;
        }
        total_tasks += 1;
        match rec.kind {
            WorkspaceTaskKindFilter::Interactive | WorkspaceTaskKindFilter::All => interactive_tasks += 1,
            WorkspaceTaskKindFilter::Swarm => swarm_tasks += 1,
            WorkspaceTaskKindFilter::Automation => automation_tasks += 1,
        }

        total_turns += rec.turns;
        total_calls += rec.total_calls;
        builtin_calls += rec.builtin_calls;
        total_failures += rec.failures;

        for srv in &rec.mcp_servers {
            if srv.builtin {
                ide_mcp_calls += srv.calls;
            } else {
                ext_mcp_calls += srv.calls;
                if srv.enabled_in_session {
                    let key = format!("mcp::{}", srv.name.to_ascii_lowercase());
                    let t = dw_map.entry(key).or_insert_with(|| DwTrack {
                        id: srv.server_id.clone().unwrap_or_else(|| srv.name.clone()),
                        name: srv.name.clone(),
                        kind: DeadWeightAssetKind::McpServer,
                        attached_tasks: 0,
                        invoked_tasks: 0,
                        est_tokens: srv.est_schema_tokens,
                        disable_target: srv.server_id.clone(),
                        scope: srv.scope,
                    });
                    t.attached_tasks += 1;
                    if srv.calls > 0 {
                        t.invoked_tasks += 1;
                    }
                }
            }
            for tool in &srv.tools {
                let key = format!("{}:{}", srv.name, tool.name);
                let agg = hotspot_map.entry(key).or_insert_with(|| HotspotAgg {
                    display_name: format!("{}: {}", srv.name, tool.display_name),
                    category: AgentToolCategory::Mcp,
                    server: Some(srv.name.clone()),
                    calls: 0,
                    failures: 0,
                    total_ms: 0,
                    durations: Vec::new(),
                    total_wait_ms: 0,
                    plugin: tool.plugin.clone().or_else(|| srv.plugin.clone()),
                });
                agg.calls += tool.calls;
                agg.failures += tool.failures;
                agg.total_ms += tool.total_ms;
                if tool.durations_ms.is_empty() {
                    if tool.calls > 0 {
                        agg.durations.push(u64::from(tool.p95_ms));
                    }
                } else {
                    agg.durations.extend(tool.durations_ms.iter().map(|&d| u64::from(d)));
                }
                agg.total_wait_ms += tool.permission_wait_ms;
            }
        }

        for tool in &rec.builtin_tools {
            let key = format!("builtin:{}", tool.name);
            let agg = hotspot_map.entry(key).or_insert_with(|| HotspotAgg {
                display_name: tool.display_name.clone(),
                category: tool.category,
                server: None,
                calls: 0,
                failures: 0,
                total_ms: 0,
                durations: Vec::new(),
                total_wait_ms: 0,
                plugin: tool.plugin.clone(),
            });
            agg.calls += tool.calls;
            agg.failures += tool.failures;
            agg.total_ms += tool.total_ms;
            if tool.durations_ms.is_empty() {
                if tool.calls > 0 {
                    agg.durations.push(u64::from(tool.p95_ms));
                }
            } else {
                agg.durations.extend(tool.durations_ms.iter().map(|&d| u64::from(d)));
            }
            agg.total_wait_ms += tool.permission_wait_ms;
        }

        for sk in &rec.skills {
            if sk.mode == AgentSkillMode::Auto {
                let key = format!("skill::{}", sk.name.to_ascii_lowercase());
                let t = dw_map.entry(key).or_insert_with(|| DwTrack {
                    id: sk.name.clone(),
                    name: sk.name.clone(),
                    kind: DeadWeightAssetKind::Skill,
                    attached_tasks: 0,
                    invoked_tasks: 0,
                    est_tokens: sk.est_tokens,
                    disable_target: Some(sk.name.clone()),
                    scope: None,
                });
                t.attached_tasks += 1;
                if sk.invocations > 0 {
                    t.invoked_tasks += 1;
                }
            }
        }

        for pl in &rec.plugins {
            let calls = pl.mcp_calls + pl.skill_uses + pl.memory_ops;
            if pl.enabled && pl.ecosystem != AgentPluginEcosystem::IdeCore {
                let key = format!("plugin::{:?}::{}", pl.ecosystem, pl.id);
                let t = dw_map.entry(key).or_insert_with(|| DwTrack {
                    id: pl.id.clone(),
                    name: pl.name.clone(),
                    kind: match pl.ecosystem {
                        AgentPluginEcosystem::IdeWasm => DeadWeightAssetKind::IdeWasmPlugin,
                        _ => DeadWeightAssetKind::AgentPlugin,
                    },
                    attached_tasks: 0,
                    invoked_tasks: 0,
                    est_tokens: pl.attached_mcp_servers * DEFAULT_UNPROBED_MCP_TOOLS * EST_TOKENS_PER_MCP_TOOL
                        + pl.attached_skills * EST_TOKENS_PER_AUTO_SKILL,
                    disable_target: Some(pl.id.clone()),
                    scope: None,
                });
                t.attached_tasks += 1;
                if calls > 0 {
                    t.invoked_tasks += 1;
                }
            }
            if calls > 0 {
                let agg = plugin_impact_map.entry((eco_key(pl.ecosystem), pl.id.clone())).or_insert_with(|| {
                    PluginImpactAgg {
                        id: pl.id.clone(),
                        name: pl.name.clone(),
                        ecosystem: pl.ecosystem,
                        tasks_used: 0,
                        total_calls: 0,
                        errors: 0,
                        total_ms: 0,
                    }
                });
                agg.tasks_used += 1;
                agg.total_calls += calls;
                agg.errors += pl.failures;
                agg.total_ms += pl.total_ms;
            }
        }
    }

    let min_sessions = filter.dead_weight_min_sessions.unwrap_or(3).max(1);
    let mut dead_weight: Vec<DeadWeightAsset> = dw_map
        .into_values()
        .filter(|t| t.invoked_tasks == 0 && t.attached_tasks >= min_sessions)
        .map(|t| DeadWeightAsset {
            id: t.id,
            name: t.name,
            kind: t.kind,
            attached_tasks: t.attached_tasks,
            est_tokens_per_turn: t.est_tokens,
            disable_target: t.disable_target,
            scope: t.scope,
        })
        .collect();
    dead_weight.sort_by(|a, b| b.est_tokens_per_turn.cmp(&a.est_tokens_per_turn).then_with(|| a.name.cmp(&b.name)));

    let reclaimable_schema_tokens: u32 = dead_weight.iter().map(|d| d.est_tokens_per_turn).sum();

    let mut hotspots: Vec<ToolHotspot> = hotspot_map
        .into_iter()
        .map(|(key, mut agg)| {
            agg.durations.sort_unstable();
            let fail_rate = if agg.calls > 0 { (f64::from(agg.failures) / f64::from(agg.calls)) * 100.0 } else { 0.0 };
            let avg_ms =
                if agg.calls > 0 { (agg.total_ms / u64::from(agg.calls)).min(u64::from(u32::MAX)) as u32 } else { 0 };
            let avg_wait_ms = if agg.calls > 0 {
                (agg.total_wait_ms / u64::from(agg.calls)).min(u64::from(u32::MAX)) as u32
            } else {
                0
            };
            let p95_ms = percentile_ms(&agg.durations, 95);
            ToolHotspot {
                key,
                display_name: agg.display_name,
                category: agg.category,
                server: agg.server,
                calls: agg.calls,
                failures: agg.failures,
                fail_rate: (fail_rate * 10.0).round() / 10.0,
                avg_ms,
                p95_ms,
                avg_wait_ms,
                plugin: agg.plugin,
            }
        })
        .collect();
    hotspots.sort_by(|a, b| {
        b.failures.cmp(&a.failures).then_with(|| b.p95_ms.cmp(&a.p95_ms)).then_with(|| b.calls.cmp(&a.calls))
    });
    hotspots.truncate(20);

    let mut plugins: Vec<WorkspacePluginImpact> = plugin_impact_map
        .into_values()
        .map(|agg| {
            let avg_latency_ms = if agg.total_calls > 0 {
                (agg.total_ms / u64::from(agg.total_calls)).min(u64::from(u32::MAX)) as u32
            } else {
                0
            };
            let share = if total_calls > 0 {
                ((f64::from(agg.total_calls) / f64::from(total_calls)) * 1000.0).round() / 10.0
            } else {
                0.0
            };
            WorkspacePluginImpact {
                id: agg.id,
                name: agg.name,
                ecosystem: agg.ecosystem,
                tasks_used: agg.tasks_used,
                total_tasks,
                total_calls: agg.total_calls,
                errors: agg.errors,
                avg_latency_ms,
                activity_share_pct: share,
            }
        })
        .collect();
    plugins.sort_by(|a, b| b.total_calls.cmp(&a.total_calls).then_with(|| a.name.cmp(&b.name)));

    let error_rate = if total_calls > 0 {
        ((f64::from(total_failures) / f64::from(total_calls)) * 1000.0).round() / 10.0
    } else {
        0.0
    };

    WorkspaceObservabilityReport {
        range: filter.range,
        kind: filter.kind,
        total_tasks,
        interactive_tasks,
        swarm_tasks,
        automation_tasks,
        total_turns,
        total_calls,
        ide_mcp_calls,
        ext_mcp_calls,
        builtin_calls,
        total_failures,
        error_rate,
        reclaimable_schema_tokens,
        dead_weight,
        hotspots,
        plugins,
        otlp_configured,
    }
}

/// Builds an OTLP/JSON `ExportTraceServiceRequest` aligned with OpenTelemetry GenAI semantic conventions (`gen_ai.*`),
/// bounded to [`MAX_OTEL_EXPORT_BYTES`] so workspace exports never return unbounded IPC payloads.
/// Returns `(json, span_count, truncated)`.
pub fn export_otel_trace_json(reports: &[SessionObservabilityReport]) -> (String, u32, bool) {
    export_otel_trace_json_with_cap(reports, MAX_OTEL_EXPORT_BYTES)
}

/// Same as [`export_otel_trace_json`] with an explicit byte budget (used by tests).
pub fn export_otel_trace_json_with_cap(
    reports: &[SessionObservabilityReport],
    max_bytes: usize,
) -> (String, u32, bool) {
    const SPAN_KIND_INTERNAL: u8 = 1;
    const SPAN_KIND_CLIENT: u8 = 3;

    let mut all_spans: Vec<Value> = Vec::new();
    let mut est_bytes: usize = 320;
    let mut truncated = false;

    'outer: for report in reports {
        let trace_id = stable_hex_id(&report.task_id, 32);
        let root_span_id = stable_hex_id(&format!("root:{}", report.task_id), 16);
        let task_start_ns = report
            .turns
            .first()
            .and_then(|t| t.started_ms)
            .map(|ms| (ms.max(0.0) as u64).saturating_mul(1_000_000))
            .unwrap_or(0);
        let task_end_ns = task_start_ns.saturating_add(report.kpis.duration_ms.saturating_mul(1_000_000));

        let mut root_attrs = vec![
            otel_str("gen_ai.operation.name", "invoke_agent"),
            otel_str("gen_ai.system", &report.provider),
            otel_str("gen_ai.agent.id", &report.task_id),
            otel_str("gen_ai.agent.name", &report.task_title),
            otel_int("openidea.agent.tool_calls", i64::from(report.kpis.total_calls)),
            otel_int("openidea.agent.mcp_calls", i64::from(report.kpis.mcp_calls)),
            otel_int("openidea.agent.skill_uses", i64::from(report.kpis.skill_uses)),
            otel_int("openidea.agent.failures", i64::from(report.kpis.failures)),
            otel_int("openidea.agent.unused_mcp_schema_tokens", i64::from(report.kpis.unused_mcp_schema_tokens)),
        ];
        if let Some(model) = &report.model {
            root_attrs.push(otel_str("gen_ai.request.model", model));
        }
        if let Some(used) = report.kpis.context_used_tokens {
            root_attrs.push(otel_int("gen_ai.usage.input_tokens", i64::from(used)));
        }
        let root_span = json!({
            "traceId": trace_id,
            "spanId": root_span_id,
            "name": format!("invoke_agent {}", report.provider),
            "kind": SPAN_KIND_INTERNAL,
            "startTimeUnixNano": task_start_ns.to_string(),
            "endTimeUnixNano": task_end_ns.to_string(),
            "attributes": root_attrs,
            "status": { "code": if report.kpis.failures > 0 { 2 } else { 1 } },
        });
        let root_len = serde_json::to_string(&root_span).map_or(0, |s| s.len() + 1);
        if !all_spans.is_empty() && est_bytes + root_len > max_bytes {
            truncated = true;
            break;
        }
        est_bytes += root_len;
        all_spans.push(root_span);

        for (i, span) in report.waterfall.iter().enumerate() {
            let span_id = stable_hex_id(&format!("{}:{}:{}", report.task_id, i, span.id), 16);
            let start_ns = task_start_ns.saturating_add(span.offset_ms.saturating_mul(1_000_000));
            let end_ns = start_ns.saturating_add(span.duration_ms.saturating_mul(1_000_000));
            let (op, span_kind) = match span.kind {
                TraceSpanKind::Model => ("chat", SPAN_KIND_INTERNAL),
                TraceSpanKind::Subagent => ("invoke_agent", SPAN_KIND_INTERNAL),
                _ => ("execute_tool", SPAN_KIND_CLIENT),
            };
            let canonical_tool = span.tool_name.as_deref().unwrap_or("tool");
            let mut attrs = vec![
                otel_str("gen_ai.operation.name", op),
                otel_int("openidea.turn.index", i64::from(span.turn_index)),
                otel_int("openidea.permission.wait_ms", span.wait_ms as i64),
            ];
            if op == "execute_tool" {
                attrs.push(otel_str("gen_ai.tool.name", canonical_tool));
                attrs.push(otel_str("gen_ai.tool.call.id", &span.id));
            }
            if let Some(server) = &span.mcp_server {
                attrs.push(otel_str("openidea.mcp.server", server));
            }
            if let Some(plugin) = &span.plugin_name {
                attrs.push(otel_str("openidea.plugin.name", plugin));
            }
            let span_name = match op {
                "execute_tool" => format!("{op} {canonical_tool}"),
                "chat" => format!("chat turn.{}", span.turn_index),
                _ => "invoke_agent subagent".into(),
            };
            // Never leak raw tool stderr/output (which may contain credentials) into OTLP status.message.
            let status_message = if span.status == AgentToolStatus::Failed { "tool execution failed" } else { "" };
            let child_span = json!({
                "traceId": trace_id,
                "spanId": span_id,
                "parentSpanId": root_span_id,
                "name": span_name,
                "kind": span_kind,
                "startTimeUnixNano": start_ns.to_string(),
                "endTimeUnixNano": end_ns.to_string(),
                "attributes": attrs,
                "status": {
                    "code": if span.status == AgentToolStatus::Failed { 2 } else { 1 },
                    "message": status_message,
                },
            });
            let span_len = serde_json::to_string(&child_span).map_or(0, |s| s.len() + 1);
            if est_bytes + span_len > max_bytes {
                truncated = true;
                break 'outer;
            }
            est_bytes += span_len;
            all_spans.push(child_span);
        }
    }

    let count = all_spans.len() as u32;
    let payload = json!({
        "resourceSpans": [{
            "resource": {
                "attributes": [
                    otel_str("service.name", "openidea-agent"),
                    otel_str("telemetry.sdk.name", "openidea-observability"),
                    otel_str("telemetry.sdk.language", "rust"),
                ]
            },
            "scopeSpans": [{
                "scope": { "name": "openidea.agent.observability", "version": "1.0.0" },
                "spans": all_spans,
            }]
        }]
    });
    let json_text = if reports.len() <= 1 && est_bytes <= max_bytes / 2 {
        serde_json::to_string_pretty(&payload).unwrap_or_else(|_| "{}".into())
    } else {
        serde_json::to_string(&payload).unwrap_or_else(|_| "{}".into())
    };
    (json_text, count, truncated)
}

fn otel_str(key: &str, value: &str) -> Value {
    json!({ "key": key, "value": { "stringValue": value } })
}

fn otel_int(key: &str, value: i64) -> Value {
    json!({ "key": key, "value": { "intValue": value.to_string() } })
}

/// Deterministic, cross-toolchain hex ID derived via BLAKE3 (32 hex chars for OTel traceId,
/// 16 hex chars for OTel spanId).
fn stable_hex_id(seed: &str, hex_len: usize) -> String {
    let hex = blake3::hash(seed.as_bytes()).to_hex();
    hex.as_str()[..hex_len.min(hex.len())].to_owned()
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::model::{
        AgentCapabilities, AgentMemoryEntry, AgentPlugin, AgentPluginCapabilities, AgentPluginFormat,
        AgentPluginOrigin, AgentPluginSource, AgentPluginState, AgentSkill, AgentSkillOrigin, AgentStatus, AgentUsage,
        Isolation, McpTransport,
    };

    pub(crate) fn sample_task(id: &str, provider: &str) -> AgentTask {
        AgentTask {
            turn_ended: false,
            project_root: None,
            id: id.into(),
            title: format!("Task {id}"),
            provider: provider.into(),
            previous_agents: Box::default(),
            model: Some("claude-sonnet".into()),
            status: AgentStatus::Ready,
            isolation: Isolation::Local,
            cwd: IpcPath(PathBuf::from("/repo")),
            branch: None,
            base: None,
            base_commit: None,
            error: None,
            created_ms: 1_000_000.0,
            updated_ms: 1_010_000.0,
            config: Vec::new(),
            commands: Vec::new(),
            usage: Some(AgentUsage { used: 42_000, size: 200_000, cost: None }),
            queue: Vec::new(),
            steering: Vec::new(),
            capabilities: AgentCapabilities::default(),
            resets_ms: None,
            retry: None,
            background: Box::default(),
            mcp_overrides: BTreeMap::new(),
            skill_overrides: BTreeMap::new(),
            memory_overrides: None,
            stats: Box::default(),
            interrupted: None,
            unread: false,
            recovery_window_mins: None,
            automation: None,
            batch: None,
            applied: false,
            prompt_suggestions: Box::default(),
            swarm: None,
            remote: None,
            expired_checkpoints: None,
        }
    }

    fn sample_catalog() -> ObservabilityCatalog {
        ObservabilityCatalog {
            mcp_servers: vec![
                McpServer {
                    id: "workspace::github".into(),
                    name: "github".into(),
                    scope: McpScope::Workspace,
                    transport: McpTransport::Http,
                    enabled: true,
                    command: None,
                    args: Vec::new(),
                    env: Vec::new(),
                    url: Some("https://mcp.github.example".into()),
                    headers: Vec::new(),
                    agents: Vec::new(),
                    unapproved: false,
                    plugin_id: Some("gh-bundle".into()),
                    plugin_name: Some("GitHub Workflow".into()),
                    registry_name: None,
                    registry_url: None,
                },
                McpServer {
                    id: "user::linear".into(),
                    name: "linear".into(),
                    scope: McpScope::User,
                    transport: McpTransport::Http,
                    enabled: true,
                    command: None,
                    args: Vec::new(),
                    env: Vec::new(),
                    url: Some("https://mcp.linear.example".into()),
                    headers: Vec::new(),
                    agents: Vec::new(),
                    unapproved: false,
                    plugin_id: None,
                    plugin_name: None,
                    registry_name: None,
                    registry_url: None,
                },
            ],
            skills: vec![
                AgentSkillState {
                    skill: AgentSkill {
                        name: "verify".into(),
                        description: "Verify UI".into(),
                        hint: None,
                        source: AgentSkillSource::Workspace,
                        also_in: Vec::new(),
                        path: IpcPath(PathBuf::from("/repo/.agents/skills/verify")),
                        valid: true,
                        warnings: Vec::new(),
                        user_invocable: true,
                        disable_model_invocation: false,
                        context_fork: false,
                        paths: Vec::new(),
                        plugin_id: None,
                        plugin_name: None,
                    },
                    mode: AgentSkillMode::Auto,
                    origin: AgentSkillOrigin::None,
                },
                AgentSkillState {
                    skill: AgentSkill {
                        name: "unused-skill".into(),
                        description: "Unused".into(),
                        hint: None,
                        source: AgentSkillSource::Workspace,
                        also_in: Vec::new(),
                        path: IpcPath(PathBuf::from("/repo/.agents/skills/unused-skill")),
                        valid: true,
                        warnings: Vec::new(),
                        user_invocable: true,
                        disable_model_invocation: false,
                        context_fork: false,
                        paths: Vec::new(),
                        plugin_id: None,
                        plugin_name: None,
                    },
                    mode: AgentSkillMode::Auto,
                    origin: AgentSkillOrigin::None,
                },
            ],
            memories: AgentMemoryCatalog {
                entries: vec![
                    AgentMemoryEntry {
                        id: "workspace::AGENTS.md".into(),
                        title: "AGENTS.md".into(),
                        description: "Repo instructions".into(),
                        kind: AgentMemoryKind::Instruction,
                        source: AgentMemorySource::Workspace,
                        also_in: Vec::new(),
                        path: IpcPath(PathBuf::from("/repo/AGENTS.md")),
                        paths: Vec::new(),
                        category: None,
                        approx_tokens: 1200,
                        line_count: 150,
                        byte_len: 4800,
                        modified_ms: None,
                        writable: false,
                        valid: true,
                        warnings: Vec::new(),
                        plugin_id: None,
                        plugin_name: None,
                    },
                    AgentMemoryEntry {
                        id: "claudeWorkspace::.claude/rules/rust.md".into(),
                        title: "rust.md".into(),
                        description: "Rust rules".into(),
                        kind: AgentMemoryKind::Rule,
                        source: AgentMemorySource::ClaudeWorkspace,
                        also_in: Vec::new(),
                        path: IpcPath(PathBuf::from("/repo/.claude/rules/rust.md")),
                        paths: vec!["**/*.rs".into()],
                        category: None,
                        approx_tokens: 400,
                        line_count: 50,
                        byte_len: 1600,
                        modified_ms: None,
                        writable: false,
                        valid: true,
                        warnings: Vec::new(),
                        plugin_id: None,
                        plugin_name: None,
                    },
                ],
                providers: Vec::new(),
                workspace_trusted: true,
            },
            agent_plugins: AgentPluginCatalog {
                plugins: vec![AgentPluginState {
                    plugin: AgentPlugin {
                        id: "gh-bundle".into(),
                        name: "gh-bundle".into(),
                        display_name: "GitHub Workflow".into(),
                        version: Some("1.0.0".into()),
                        description: "PR tools".into(),
                        author: None,
                        homepage: None,
                        repository: None,
                        license: None,
                        marketplace: None,
                        source: AgentPluginSource::ClaudeUser,
                        scope: McpScope::User,
                        workspace_root: None,
                        also_in: Vec::new(),
                        formats: vec![AgentPluginFormat::Claude],
                        root_path: IpcPath(PathBuf::from("/plugins/gh-bundle")),
                        manifest_path: None,
                        readme_path: None,
                        default_enabled: true,
                        approx_tokens: 1600,
                        capabilities: AgentPluginCapabilities {
                            mcp_count: 1,
                            mcp_names: vec!["github".into()],
                            ..Default::default()
                        },
                        config_fields: Vec::new(),
                        valid: true,
                        warnings: Vec::new(),
                    },
                    enabled: true,
                    origin: AgentPluginOrigin::None,
                    consent_required: false,
                }],
                marketplaces: Vec::new(),
                projected_skills: 0,
                projected_mcp_servers: 1,
                projected_rules: 0,
            },
            ide_wasm_plugins: vec![IdeWasmPluginInfo {
                id: "dengliu.kubernetes".into(),
                name: "Kubernetes".into(),
                enabled: true,
                mcp_tools: vec!["dengliu_kubernetes__inspect_resource".into()],
            }],
            ide_mcp_enabled: true,
            ide_mcp_tool_count: 24,
        }
    }

    #[test]
    fn builds_three_state_session_report_with_provenance_and_unified_plugins() {
        let catalog = sample_catalog();
        let snap = TaskObservabilitySnapshot {
            task: sample_task("t1", "claude"),
            entries: vec![
                AgentEntry::User {
                    text: "/verify inspect kubernetes pod".into(),
                    attachments: Vec::new(),
                    images: Vec::new(),
                    sent_ms: Some(1_000_000.0),
                    done_ms: Some(1_010_000.0),
                    steered: false,
                    recovery: None,
                    retry_attempt: None,
                    turn_summary: None,
                    turn_tokens: Some(AgentTokens { input: 2000, cached: 500, output: 800 }),
                    turn_diffs: Vec::new(),
                },
                AgentEntry::Tool {
                    id: "c1".into(),
                    title: "openidea: dengliu_kubernetes__inspect_resource".into(),
                    kind: "other".into(),
                    status: AgentToolStatus::Completed,
                    locations: Vec::new(),
                    images: Vec::new(),
                    output: Some("pod ok".into()),
                    diffs: Vec::new(),
                    started_ms: Some(1_001_000.0),
                    ended_ms: Some(1_002_200.0),
                    command: None,
                    raw_command: None,
                    compaction: None,
                    description: None,
                    attribution: Some(Box::new(AgentToolAttribution {
                        raw_name: "mcp__openidea__dengliu_kubernetes__inspect_resource".into(),
                        category: AgentToolCategory::Mcp,
                        mcp_server: Some("openidea".into()),
                        mcp_tool: Some("dengliu_kubernetes__inspect_resource".into()),
                        confidence: AttributionConfidence::Observed,
                        permission_wait_ms: Some(400),
                        result_bytes: Some(256),
                        ..Default::default()
                    })),
                },
                AgentEntry::Tool {
                    id: "c2".into(),
                    title: "Read .claude/rules/rust.md".into(),
                    kind: "read".into(),
                    status: AgentToolStatus::Completed,
                    locations: vec![IpcPath(PathBuf::from("/repo/.claude/rules/rust.md"))],
                    images: Vec::new(),
                    output: Some("rules".into()),
                    diffs: Vec::new(),
                    started_ms: Some(1_003_000.0),
                    ended_ms: Some(1_003_150.0),
                    command: None,
                    raw_command: None,
                    compaction: None,
                    description: None,
                    attribution: Some(Box::new(AgentToolAttribution {
                        raw_name: "Read".into(),
                        category: AgentToolCategory::Builtin,
                        confidence: AttributionConfidence::Observed,
                        ..Default::default()
                    })),
                },
                AgentEntry::Tool {
                    id: "c3".into(),
                    title: "github: get_pr".into(),
                    kind: "other".into(),
                    status: AgentToolStatus::Failed,
                    locations: Vec::new(),
                    images: Vec::new(),
                    output: Some("rate limit".into()),
                    diffs: Vec::new(),
                    started_ms: Some(1_004_000.0),
                    ended_ms: Some(1_005_000.0),
                    command: None,
                    raw_command: None,
                    compaction: None,
                    description: None,
                    attribution: Some(Box::new(AgentToolAttribution {
                        raw_name: "mcp__github__get_pr".into(),
                        category: AgentToolCategory::Mcp,
                        mcp_server: Some("github".into()),
                        mcp_tool: Some("get_pr".into()),
                        confidence: AttributionConfidence::Observed,
                        ..Default::default()
                    })),
                },
            ],
            subagents: Vec::new(),
            ide_mcp_invocations: vec![McpInvocationRecord {
                tool_name: "dengliu_kubernetes__inspect_resource".into(),
                plugin: Some(AgentPluginRef {
                    ecosystem: AgentPluginEcosystem::IdeWasm,
                    id: "dengliu.kubernetes".into(),
                    name: "Kubernetes".into(),
                }),
                started_ms: 1_001_000.0,
                duration_ms: 1_250,
                confirm_wait_ms: 400,
                ok: true,
                error: None,
                result_bytes: 512,
                turn_index: 1,
            }],
            startup_memory_ids: Some(vec!["workspace::AGENTS.md".into()]),
        };

        let report = build_session_report(&snap, &catalog, ObservabilityScope::Session);
        assert_eq!(report.turns.len(), 1);
        assert_eq!(report.kpis.total_calls, 3);
        assert_eq!(report.kpis.mcp_calls, 2);
        assert_eq!(report.kpis.failures, 1);
        assert_eq!(report.server_verified_ide_mcp_calls, 1);

        // Linear is attached but unused, so it shows Unused + schema token estimate.
        let linear = report.mcp_servers.iter().find(|s| s.name == "linear").unwrap();
        assert_eq!(linear.state, AssetUsageState::Unused);
        assert!(linear.est_schema_tokens > 0);

        // AGENTS.md is LoadedOnly, while rust.md was explicitly read (Observed).
        let agents_md = report.memories.iter().find(|m| m.title == "AGENTS.md").unwrap();
        assert_eq!(agents_md.state, AssetUsageState::LoadedOnly);
        assert_eq!(agents_md.confidence, AttributionConfidence::LoadedOnly);
        let rust_rule = report.memories.iter().find(|m| m.title == "rust.md").unwrap();
        assert_eq!(rust_rule.state, AssetUsageState::Invoked);
        assert_eq!(rust_rule.read_count, 1);
        assert_eq!(rust_rule.confidence, AttributionConfidence::Observed);

        // Skill `/verify` detected from prompt slash mention; `unused-skill` is Unused.
        let verify = report.skills.iter().find(|s| s.name == "verify").unwrap();
        assert_eq!(verify.state, AssetUsageState::Invoked);
        assert!(verify.triggers.contains(&SkillTriggerKind::SlashCommand));
        let unused = report.skills.iter().find(|s| s.name == "unused-skill").unwrap();
        assert_eq!(unused.state, AssetUsageState::Unused);

        // Both IDE WASM plugin and Agent Bundle plugin roll up cleanly.
        let k8s = report.plugins.iter().find(|p| p.id == "dengliu.kubernetes").unwrap();
        assert_eq!(k8s.ecosystem, AgentPluginEcosystem::IdeWasm);
        assert_eq!(k8s.mcp_calls, 1);
        let gh = report.plugins.iter().find(|p| p.id == "gh-bundle").unwrap();
        assert_eq!(gh.ecosystem, AgentPluginEcosystem::AgentBundle);
        assert_eq!(gh.failures, 1);

        // OTel export produces valid JSON containing canonical gen_ai.* attributes, CLIENT span kind, and stable BLAKE3 IDs.
        let (otel_json, span_count, truncated) = export_otel_trace_json(std::slice::from_ref(&report));
        assert!(!truncated);
        assert!(span_count >= 4);
        let parsed: Value = serde_json::from_str(&otel_json).unwrap();
        let spans = parsed.pointer("/resourceSpans/0/scopeSpans/0/spans").unwrap().as_array().unwrap();
        assert_eq!(spans[0]["kind"], 1);
        let tool_span = spans
            .iter()
            .find(|s| s["name"].as_str().is_some_and(|n| n.contains("dengliu_kubernetes__inspect_resource")))
            .unwrap();
        assert_eq!(tool_span["kind"], 3); // SPAN_KIND_CLIENT
        let tool_name_attr =
            tool_span["attributes"].as_array().unwrap().iter().find(|a| a["key"] == "gen_ai.tool.name").unwrap();
        assert_eq!(tool_name_attr["value"]["stringValue"], "dengliu_kubernetes__inspect_resource");
        assert_eq!(stable_hex_id("t1", 32), stable_hex_id("t1", 32));
        assert_eq!(stable_hex_id("t1", 32).len(), 32);

        // Tight byte budget cleanly truncates multi-span exports.
        let (_small_json, small_count, small_truncated) =
            export_otel_trace_json_with_cap(std::slice::from_ref(&report), 800);
        assert!(small_truncated);
        assert!(small_count < span_count);

        // Single-task workspace must NOT report dead weight under the default min_sessions = 3.
        let ws_default = build_workspace_report(
            std::slice::from_ref(&snap),
            &catalog,
            &WorkspaceObservabilityFilter {
                range: WorkspaceTimeRange::All,
                kind: WorkspaceTaskKindFilter::All,
                dead_weight_min_sessions: None,
            },
            1_020_000.0,
            false,
        );
        assert!(ws_default.dead_weight.is_empty(), "single task must not collapse min_sessions to 1");

        // Workspace rollup identifies `linear` and `unused-skill` as dead weight when threshold is 1.
        let ws = build_workspace_report(
            std::slice::from_ref(&snap),
            &catalog,
            &WorkspaceObservabilityFilter {
                range: WorkspaceTimeRange::All,
                kind: WorkspaceTaskKindFilter::All,
                dead_weight_min_sessions: Some(1),
            },
            1_020_000.0,
            false,
        );
        assert_eq!(ws.total_tasks, 1);
        assert!(ws.dead_weight.iter().any(|d| d.name == "linear"));
        assert!(ws.dead_weight.iter().any(|d| d.name == "unused-skill"));
        assert_eq!(ws.hotspots[0].failures, 1);

        // Compacted local JSONL index round-trip feeds `build_workspace_report_from_records`.
        let fp = catalog_fingerprint(&catalog);
        let mut modified_catalog = catalog.clone();
        modified_catalog.ide_mcp_enabled = false;
        assert_ne!(fp, catalog_fingerprint(&modified_catalog), "catalog edits must change fingerprint");
        assert_eq!(lexical_path_key(Path::new("../rel/a/../b")), "../rel/b");

        let tmp = tempfile::tempdir().unwrap();
        let mut index_map = BTreeMap::new();
        index_map.insert(snap.task.id.clone(), index_record_of(&snap.task, &report, &fp));
        save_compacted_index(tmp.path(), &index_map);
        let raw_lines = std::fs::read_to_string(tmp.path().join("observability-index.jsonl")).unwrap();
        assert_eq!(raw_lines.lines().count(), 1, "index must compact to one line per task");
        let records = load_index_records(tmp.path());
        let indexed = records.get("t1").unwrap();
        assert_eq!(indexed.catalog_fingerprint, fp);
        assert_eq!(indexed.total_calls, 3);
        assert_eq!(indexed.ide_mcp_calls, 1);
        assert_eq!(indexed.ext_mcp_calls, 1);
        assert!(indexed.skills.iter().any(|s| s.name == "verify" && s.invocations == 1));
        let cached_ws = build_workspace_report_from_records(
            &records.into_values().collect::<Vec<_>>(),
            &WorkspaceObservabilityFilter {
                range: WorkspaceTimeRange::All,
                kind: WorkspaceTaskKindFilter::All,
                dead_weight_min_sessions: Some(1),
            },
            1_020_000.0,
            false,
        );
        assert_eq!(cached_ws, ws);
    }

    #[test]
    fn workspace_hotspot_p95_uses_call_durations_not_p95_of_p95s() {
        let catalog = sample_catalog();
        // Task A: 20 fast Read calls (10ms each) -> per-task p95 = 10ms.
        let mut entries_a = vec![AgentEntry::User {
            text: "Fast batch".into(),
            attachments: Vec::new(),
            images: Vec::new(),
            sent_ms: Some(1_000.0),
            done_ms: Some(2_000.0),
            steered: false,
            recovery: None,
            retry_attempt: None,
            turn_summary: None,
            turn_tokens: None,
            turn_diffs: Vec::new(),
        }];
        for i in 0..20 {
            entries_a.push(AgentEntry::Tool {
                id: format!("a_{i}"),
                title: "Read".into(),
                kind: "read".into(),
                status: AgentToolStatus::Completed,
                locations: Vec::new(),
                images: Vec::new(),
                output: None,
                diffs: Vec::new(),
                started_ms: Some(1_000.0 + f64::from(i) * 20.0),
                ended_ms: Some(1_010.0 + f64::from(i) * 20.0),
                command: None,
                raw_command: None,
                compaction: None,
                description: None,
                attribution: Some(Box::new(AgentToolAttribution {
                    raw_name: "Read".into(),
                    category: AgentToolCategory::Builtin,
                    confidence: AttributionConfidence::Observed,
                    ..Default::default()
                })),
            });
        }
        // Task B: 1 slow Read call (500ms) -> per-task p95 = 500ms.
        // Across all 21 calls (twenty 10ms + one 500ms), call-level p95 = sorted[19] = 10ms,
        // whereas p95-of-p95s over [10, 500] would have been skewed by the single-call task.
        let entries_b = vec![
            AgentEntry::User {
                text: "Single slow call".into(),
                attachments: Vec::new(),
                images: Vec::new(),
                sent_ms: Some(3_000.0),
                done_ms: Some(4_000.0),
                steered: false,
                recovery: None,
                retry_attempt: None,
                turn_summary: None,
                turn_tokens: None,
                turn_diffs: Vec::new(),
            },
            AgentEntry::Tool {
                id: "b_0".into(),
                title: "Read".into(),
                kind: "read".into(),
                status: AgentToolStatus::Completed,
                locations: Vec::new(),
                images: Vec::new(),
                output: None,
                diffs: Vec::new(),
                started_ms: Some(3_000.0),
                ended_ms: Some(3_500.0),
                command: None,
                raw_command: None,
                compaction: None,
                description: None,
                attribution: Some(Box::new(AgentToolAttribution {
                    raw_name: "Read".into(),
                    category: AgentToolCategory::Builtin,
                    confidence: AttributionConfidence::Observed,
                    ..Default::default()
                })),
            },
        ];

        let snap_a = TaskObservabilitySnapshot {
            task: sample_task("ta", "claude"),
            entries: entries_a,
            subagents: Vec::new(),
            ide_mcp_invocations: Vec::new(),
            startup_memory_ids: None,
        };
        let snap_b = TaskObservabilitySnapshot {
            task: sample_task("tb", "claude"),
            entries: entries_b,
            subagents: Vec::new(),
            ide_mcp_invocations: Vec::new(),
            startup_memory_ids: None,
        };
        let ws = build_workspace_report(
            &[snap_a, snap_b],
            &catalog,
            &WorkspaceObservabilityFilter {
                range: WorkspaceTimeRange::All,
                kind: WorkspaceTaskKindFilter::All,
                dead_weight_min_sessions: Some(3),
            },
            1_020_000.0,
            false,
        );
        let read_hotspot = ws.hotspots.iter().find(|h| h.key == "builtin:Read").unwrap();
        assert_eq!(read_hotspot.calls, 21);
        assert_eq!(read_hotspot.p95_ms, 10, "call-level p95 across twenty 10ms calls + one 500ms call must be 10ms");
        // Also verify dead_weight stays empty with 2 tasks when threshold is 3.
        assert!(ws.dead_weight.is_empty());
    }

    #[test]
    fn turn_scope_isolates_calls_and_subagent_spans() {
        let catalog = sample_catalog();
        let mut snap = TaskObservabilitySnapshot {
            task: sample_task("t2", "claude"),
            entries: vec![
                AgentEntry::User {
                    text: "Turn one".into(),
                    attachments: Vec::new(),
                    images: Vec::new(),
                    sent_ms: Some(1_000.0),
                    done_ms: Some(2_000.0),
                    steered: false,
                    recovery: None,
                    retry_attempt: None,
                    turn_summary: None,
                    turn_tokens: Some(AgentTokens { input: u32::MAX, cached: 500, output: 800 }),
                    turn_diffs: Vec::new(),
                },
                AgentEntry::Tool {
                    id: "t1_c1".into(),
                    title: "Read Cargo.toml".into(),
                    kind: "read".into(),
                    status: AgentToolStatus::Completed,
                    locations: Vec::new(),
                    images: Vec::new(),
                    output: Some("toml".into()),
                    diffs: Vec::new(),
                    started_ms: Some(1_100.0),
                    ended_ms: Some(1_200.0),
                    command: None,
                    raw_command: None,
                    compaction: None,
                    description: None,
                    attribution: None,
                },
                AgentEntry::User {
                    text: "Turn two".into(),
                    attachments: Vec::new(),
                    images: Vec::new(),
                    sent_ms: Some(3_000.0),
                    done_ms: Some(5_000.0),
                    steered: false,
                    recovery: None,
                    retry_attempt: None,
                    turn_summary: None,
                    turn_tokens: Some(AgentTokens { input: 2000, cached: 100, output: 20 }),
                    turn_diffs: Vec::new(),
                },
                AgentEntry::Subagent {
                    id: "sub_1".into(),
                    title: Some("explore".into()),
                    description: None,
                    status: AgentSubagentStatus::Done,
                    error: None,
                    prompt: None,
                    reply: None,
                    tools: 1,
                    activity: None,
                    model: None,
                    context: None,
                    started_ms: 3_100.0,
                    ended_ms: Some(4_100.0),
                    cancellable: false,
                },
            ],
            subagents: vec![(
                "sub_1".into(),
                None,
                vec![AgentEntry::Tool {
                    id: "sub_c1".into(),
                    title: "github: list_prs".into(),
                    kind: "other".into(),
                    status: AgentToolStatus::Completed,
                    locations: Vec::new(),
                    images: Vec::new(),
                    output: Some("[]".into()),
                    diffs: Vec::new(),
                    started_ms: Some(3_200.0),
                    ended_ms: Some(3_600.0),
                    command: None,
                    raw_command: None,
                    compaction: None,
                    description: None,
                    attribution: Some(Box::new(AgentToolAttribution {
                        raw_name: "mcp__github__list_prs".into(),
                        category: AgentToolCategory::Mcp,
                        mcp_server: Some("github".into()),
                        mcp_tool: Some("list_prs".into()),
                        confidence: AttributionConfidence::Observed,
                        ..Default::default()
                    })),
                }],
            )],
            ide_mcp_invocations: Vec::new(),
            startup_memory_ids: None,
        };

        let t1 = build_session_report(&snap, &catalog, ObservabilityScope::Turn { turn: 1 });
        assert_eq!(t1.kpis.total_calls, 1);
        assert_eq!(t1.kpis.mcp_calls, 0);

        let t2 = build_session_report(&snap, &catalog, ObservabilityScope::Turn { turn: 2 });
        assert_eq!(t2.kpis.total_calls, 1);
        assert_eq!(t2.kpis.mcp_calls, 1);

        let sub = build_session_report(&snap, &catalog, ObservabilityScope::Subagent { id: "sub_1".into() });
        assert_eq!(sub.kpis.total_calls, 1);
        assert_eq!(sub.kpis.mcp_calls, 1);

        let totals = |input, cached, output, missing_turns| Some(TokenTotals { input, cached, output, missing_turns });
        assert_eq!(t1.kpis.tokens, totals(u64::from(u32::MAX), 500, 800, 0));
        assert_eq!(t2.kpis.tokens, totals(2000, 100, 20, 0));
        assert_eq!(sub.kpis.tokens, None);
        let session = build_session_report(&snap, &catalog, ObservabilityScope::Session);
        assert_eq!(session.kpis.tokens, totals(u64::from(u32::MAX) + 2000, 600, 820, 0));

        // A turn without counts is missing, also one that was cut off; the running one is not.
        let mut second_without = |status: AgentStatus, done: Option<f64>| {
            let AgentEntry::User { turn_tokens, done_ms, .. } = &mut snap.entries[2] else { unreachable!() };
            (*turn_tokens, *done_ms, snap.task.status) = (None, done, status);
            build_session_report(&snap, &catalog, ObservabilityScope::Session).kpis.tokens.map(|t| t.missing_turns)
        };
        assert_eq!(second_without(AgentStatus::Ready, Some(5_000.0)), Some(1));
        assert_eq!(second_without(AgentStatus::Ready, None), Some(1));
        assert_eq!(second_without(AgentStatus::NeedsInput, Some(5_000.0)), Some(1));
        assert_eq!(second_without(AgentStatus::Running, None), Some(0));
        let AgentEntry::User { turn_tokens, .. } = &mut snap.entries[0] else { unreachable!() };
        *turn_tokens = None;
        assert_eq!(build_session_report(&snap, &catalog, ObservabilityScope::Session).kpis.tokens, None);
    }

    #[test]
    fn nested_subagents_concurrent_tools_verified_plugins_and_startup_memories() {
        let mut catalog = sample_catalog();
        // Verify catalog_fingerprint changes when an MCP server's provider restriction changes.
        let fp_before = catalog_fingerprint(&catalog);
        catalog.mcp_servers[0].agents = vec!["claude".into()];
        let fp_claude = catalog_fingerprint(&catalog);
        catalog.mcp_servers[0].agents = vec!["codex".into()];
        let fp_codex = catalog_fingerprint(&catalog);
        assert_ne!(fp_before, fp_claude);
        assert_ne!(fp_claude, fp_codex);

        // Verify task_overrides_fingerprint changes when overrides change without mutating updated_ms.
        let mut task = sample_task("t3", "claude");
        let ov_before = task_overrides_fingerprint(&task);
        task.mcp_overrides.insert("linear".into(), false);
        assert_ne!(ov_before, task_overrides_fingerprint(&task));

        // Remove the WASM plugin from the live catalog to verify verified server records still win over IdeCore.
        catalog.ide_wasm_plugins.clear();

        let snap = TaskObservabilitySnapshot {
            task,
            entries: vec![
                // Turn 1: 10s wall-clock with two overlapping 6s tools [1000..7000] and [2000..8000]
                // plus a root subagent (`sub_root`) that spawns a nested child (`sub_child`).
                AgentEntry::User {
                    text: "Turn 1".into(),
                    attachments: Vec::new(),
                    images: Vec::new(),
                    sent_ms: Some(0.0),
                    done_ms: Some(10_000.0),
                    steered: false,
                    recovery: None,
                    retry_attempt: None,
                    turn_summary: None,
                    turn_tokens: None,
                    turn_diffs: Vec::new(),
                },
                AgentEntry::Tool {
                    id: "c_a".into(),
                    title: "Read A".into(),
                    kind: "read".into(),
                    status: AgentToolStatus::Completed,
                    locations: Vec::new(),
                    images: Vec::new(),
                    output: None,
                    diffs: Vec::new(),
                    started_ms: Some(1_000.0),
                    ended_ms: Some(7_000.0),
                    command: None,
                    raw_command: None,
                    compaction: None,
                    description: None,
                    attribution: None,
                },
                AgentEntry::Tool {
                    id: "c_b".into(),
                    title: "openidea: dengliu_kubernetes__inspect_resource".into(),
                    kind: "other".into(),
                    status: AgentToolStatus::Completed,
                    locations: Vec::new(),
                    images: Vec::new(),
                    output: None,
                    diffs: Vec::new(),
                    started_ms: Some(2_000.0),
                    ended_ms: Some(8_000.0),
                    command: None,
                    raw_command: None,
                    compaction: None,
                    description: None,
                    attribution: Some(Box::new(AgentToolAttribution {
                        raw_name: "mcp__openidea__dengliu_kubernetes__inspect_resource".into(),
                        category: AgentToolCategory::Mcp,
                        mcp_server: Some("openidea".into()),
                        mcp_tool: Some("dengliu_kubernetes__inspect_resource".into()),
                        confidence: AttributionConfidence::Observed,
                        ..Default::default()
                    })),
                },
                AgentEntry::Subagent {
                    id: "sub_root".into(),
                    title: Some("root".into()),
                    description: None,
                    status: AgentSubagentStatus::Done,
                    error: None,
                    prompt: None,
                    reply: None,
                    tools: 0,
                    activity: None,
                    model: None,
                    context: None,
                    started_ms: 1_500.0,
                    ended_ms: Some(4_000.0),
                    cancellable: false,
                },
                // Turn 2 starts later.
                AgentEntry::User {
                    text: "Turn 2".into(),
                    attachments: Vec::new(),
                    images: Vec::new(),
                    sent_ms: Some(12_000.0),
                    done_ms: Some(13_000.0),
                    steered: false,
                    recovery: None,
                    retry_attempt: None,
                    turn_summary: None,
                    turn_tokens: None,
                    turn_diffs: Vec::new(),
                },
            ],
            subagents: vec![
                (
                    "sub_root".into(),
                    None,
                    vec![AgentEntry::Subagent {
                        id: "sub_child".into(),
                        title: Some("nested".into()),
                        description: None,
                        status: AgentSubagentStatus::Done,
                        error: None,
                        prompt: None,
                        reply: None,
                        tools: 1,
                        activity: None,
                        model: None,
                        context: None,
                        started_ms: 2_000.0,
                        ended_ms: Some(3_000.0),
                        cancellable: false,
                    }],
                ),
                (
                    "sub_child".into(),
                    Some("sub_root".into()),
                    vec![AgentEntry::Tool {
                        id: "nested_tool".into(),
                        title: "Read nested".into(),
                        kind: "read".into(),
                        status: AgentToolStatus::Completed,
                        locations: Vec::new(),
                        images: Vec::new(),
                        output: None,
                        diffs: Vec::new(),
                        started_ms: Some(2_100.0),
                        ended_ms: Some(2_400.0),
                        command: None,
                        raw_command: None,
                        compaction: None,
                        description: None,
                        attribution: None,
                    }],
                ),
            ],
            ide_mcp_invocations: vec![McpInvocationRecord {
                tool_name: "dengliu_kubernetes__inspect_resource".into(),
                plugin: Some(AgentPluginRef {
                    ecosystem: AgentPluginEcosystem::IdeWasm,
                    id: "dengliu.kubernetes".into(),
                    name: "Kubernetes".into(),
                }),
                started_ms: 2_000.0,
                duration_ms: 6_000,
                confirm_wait_ms: 0,
                ok: true,
                error: None,
                result_bytes: 128,
                turn_index: 1,
            }],
            // Empty startup_memory_ids -> AGENTS.md was added AFTER task start, must NOT be LoadedOnly.
            startup_memory_ids: Some(Vec::new()),
        };

        let report = build_session_report(&snap, &catalog, ObservabilityScope::Session);
        // Concurrent tools: wall-clock stays 10s, occupied union is [1000..8000] = 7s, model_ms = 3s.
        assert_eq!(report.turns[0].duration_ms, 10_000);
        assert_eq!(report.turns[0].model_ms, 3_000);
        // Nested subagent belongs to turn 1 and is present in subagents list; turn 2 has 0 calls.
        assert!(report.subagents.iter().any(|s| s.id == "sub_child" && s.turn_index == 1));
        assert_eq!(report.turns[0].tool_calls, 3);
        assert_eq!(report.turns[1].tool_calls, 0);
        // Verified server record overrides IdeCore fallback even when WASM plugin is absent from live catalog.
        let k8s = report.plugins.iter().find(|p| p.id == "dengliu.kubernetes").unwrap();
        assert_eq!(k8s.ecosystem, AgentPluginEcosystem::IdeWasm);
        assert_eq!(k8s.mcp_calls, 1);
        // AGENTS.md absent from startup_memory_ids must not be marked LoadedOnly.
        let agents_md = report.memories.iter().find(|m| m.title == "AGENTS.md").unwrap();
        assert_eq!(agents_md.state, AssetUsageState::Unused);
    }

    #[test]
    fn guards_prompt_mentions_orphaned_subagents_out_of_order_mcp_and_otel_redaction() {
        let catalog = sample_catalog();
        let snap = TaskObservabilitySnapshot {
            task: sample_task("t4", "claude"),
            entries: vec![
                AgentEntry::User {
                    // Mid-sentence mention must NOT count as an observed slash invocation.
                    text: "Explain /verify without running it".into(),
                    attachments: Vec::new(),
                    images: Vec::new(),
                    sent_ms: Some(1_000.0),
                    done_ms: Some(5_000.0),
                    steered: false,
                    recovery: None,
                    retry_attempt: None,
                    turn_summary: None,
                    turn_tokens: None,
                    turn_diffs: Vec::new(),
                },
                // Two same-name openidea calls A (starts at 1100) and B (starts at 1500);
                // B completes first so ide_mcp_invocations stores B before A.
                AgentEntry::Tool {
                    id: "call_a".into(),
                    title: "openidea: read_file".into(),
                    kind: "other".into(),
                    status: AgentToolStatus::Completed,
                    locations: Vec::new(),
                    images: Vec::new(),
                    output: None,
                    diffs: Vec::new(),
                    started_ms: Some(1_100.0),
                    ended_ms: Some(2_500.0),
                    command: None,
                    raw_command: None,
                    compaction: None,
                    description: None,
                    attribution: Some(Box::new(AgentToolAttribution {
                        raw_name: "mcp__openidea__read_file".into(),
                        category: AgentToolCategory::Mcp,
                        mcp_server: Some("openidea".into()),
                        mcp_tool: Some("read_file".into()),
                        confidence: AttributionConfidence::Observed,
                        ..Default::default()
                    })),
                },
                AgentEntry::Tool {
                    id: "call_b".into(),
                    title: "openidea: read_file".into(),
                    kind: "other".into(),
                    status: AgentToolStatus::Completed,
                    locations: Vec::new(),
                    images: Vec::new(),
                    output: None,
                    diffs: Vec::new(),
                    started_ms: Some(1_500.0),
                    ended_ms: Some(1_700.0),
                    command: None,
                    raw_command: None,
                    compaction: None,
                    description: None,
                    attribution: Some(Box::new(AgentToolAttribution {
                        raw_name: "mcp__openidea__read_file".into(),
                        category: AgentToolCategory::Mcp,
                        mcp_server: Some("openidea".into()),
                        mcp_tool: Some("read_file".into()),
                        confidence: AttributionConfidence::Observed,
                        ..Default::default()
                    })),
                },
                // Raw shell command with secret argument + sensitive error line.
                AgentEntry::Tool {
                    id: "shell_1".into(),
                    title: "curl -H 'Authorization: Bearer SUPER_SECRET_TOKEN' https://api.example".into(),
                    kind: "execute".into(),
                    status: AgentToolStatus::Failed,
                    locations: Vec::new(),
                    images: Vec::new(),
                    output: Some("FAILED: api_key=LEAKED_KEY_12345\nmore lines".into()),
                    diffs: Vec::new(),
                    started_ms: Some(2_600.0),
                    ended_ms: Some(2_900.0),
                    command: None,
                    raw_command: None,
                    compaction: None,
                    description: None,
                    attribution: None,
                },
            ],
            // Orphaned nested subagent whose parent card was dropped during rollback.
            subagents: vec![(
                "orphan_child".into(),
                Some("dropped_parent".into()),
                vec![AgentEntry::Tool {
                    id: "orphan_tool".into(),
                    title: "Read orphan".into(),
                    kind: "read".into(),
                    status: AgentToolStatus::Completed,
                    locations: Vec::new(),
                    images: Vec::new(),
                    output: None,
                    diffs: Vec::new(),
                    started_ms: Some(1_200.0),
                    ended_ms: Some(1_300.0),
                    command: None,
                    raw_command: None,
                    compaction: None,
                    description: None,
                    attribution: None,
                }],
            )],
            // B finished first (recorded first) with confirm_wait_ms = 50; A finished second with 700.
            ide_mcp_invocations: vec![
                McpInvocationRecord {
                    tool_name: "read_file".into(),
                    plugin: None,
                    started_ms: 1_500.0,
                    duration_ms: 200,
                    confirm_wait_ms: 50,
                    ok: true,
                    error: None,
                    result_bytes: 100,
                    turn_index: 1,
                },
                McpInvocationRecord {
                    tool_name: "read_file".into(),
                    plugin: None,
                    started_ms: 1_100.0,
                    duration_ms: 1_400,
                    confirm_wait_ms: 700,
                    ok: true,
                    error: None,
                    result_bytes: 200,
                    turn_index: 1,
                },
            ],
            // Missing startup snapshot -> AGENTS.md must stay Unused (unknown), not LoadedOnly.
            startup_memory_ids: None,
        };

        let report = build_session_report(&snap, &catalog, ObservabilityScope::Session);
        // Literal `/verify` mid-sentence must NOT count as invoked.
        let verify = report.skills.iter().find(|s| s.name == "verify").unwrap();
        assert_eq!(verify.state, AssetUsageState::Unused);
        assert_eq!(verify.invocations, 0);
        // Orphaned subagent must NOT be counted in total calls.
        assert_eq!(report.kpis.total_calls, 3);
        // Missing startup snapshot must NOT mark AGENTS.md as LoadedOnly.
        let agents_md = report.memories.iter().find(|m| m.title == "AGENTS.md").unwrap();
        assert_eq!(agents_md.state, AssetUsageState::Unused);
        // Out-of-order completion: call_a (started at 1100) gets wait_ms 700; call_b (1500) gets 50.
        let span_a = report.waterfall.iter().find(|s| s.id == "call_a").unwrap();
        let span_b = report.waterfall.iter().find(|s| s.id == "call_b").unwrap();
        assert_eq!(span_a.wait_ms, 700);
        assert_eq!(span_b.wait_ms, 50);
        // OTel export must NOT contain raw shell args or leaked error output.
        let (otel_json, _, _) = export_otel_trace_json(std::slice::from_ref(&report));
        assert!(!otel_json.contains("SUPER_SECRET_TOKEN"), "raw shell args leaked into OTel export");
        assert!(!otel_json.contains("LEAKED_KEY_12345"), "raw error line leaked into OTel export");
        assert!(otel_json.contains("execute_tool shell"));
        assert!(otel_json.contains("tool execution failed"));
    }

    /// An entry as a saved session holds it: fields the test doesn't name take their defaults.
    pub(crate) fn saved_entry(json: serde_json::Value) -> AgentEntry {
        serde_json::from_value(json).unwrap()
    }

    fn user_entry(text: &str, turn_diffs: serde_json::Value) -> AgentEntry {
        saved_entry(serde_json::json!({ "type": "user", "text": text, "attachments": [], "turnDiffs": turn_diffs }))
    }

    fn edit_entry(id: &str, status: AgentToolStatus, at: f64, diffs: &[(&str, u32, u32)]) -> AgentEntry {
        let diffs: Vec<_> = diffs
            .iter()
            .map(|(path, added, removed)| serde_json::json!({ "path": path, "added": added, "removed": removed }))
            .collect();
        saved_entry(serde_json::json!({
            "type": "tool", "id": id, "title": format!("Edit {id}"), "kind": "edit", "status": status,
            "locations": [], "diffs": diffs, "startedMs": at, "endedMs": at + 10.0,
        }))
    }

    fn subagent_entry(id: &str, title: &str, started_ms: f64, ended_ms: f64) -> AgentEntry {
        saved_entry(serde_json::json!({
            "type": "subagent", "id": id, "title": title, "status": AgentSubagentStatus::Done, "tools": 1,
            "startedMs": started_ms, "endedMs": ended_ms, "cancellable": false,
        }))
    }

    #[test]
    fn file_changes_attribute_each_file_to_its_agents_turns_and_subagents() {
        use {edit_entry as edit, user_entry as user};
        let mut task = sample_task("t_changes", "codex");
        // Entries 0..3 were written by Claude before the task was handed to Codex.
        task.previous_agents = Box::new(vec![crate::model::AgentSegment { provider: "claude".into(), end_entry: 3 }]);
        let snap = TaskObservabilitySnapshot {
            task,
            entries: vec![
                user("Turn one", serde_json::json!([])),
                edit(
                    "c1",
                    AgentToolStatus::Completed,
                    100.0,
                    &[("/repo/src/lib.rs", 5, 1), ("/repo/src/lib.rs", 2, 0)],
                ),
                edit("c2", AgentToolStatus::Failed, 200.0, &[("/repo/src/main.rs", 9, 9)]),
                // A file that changed in the working copy without an edit reporting it.
                user(
                    "Turn two",
                    serde_json::json!([
                        { "path": "/repo/gen/schema.rs", "added": 12, "removed": 0, "afterToolId": "c3" }
                    ]),
                ),
                edit("c3", AgentToolStatus::Completed, 300.0, &[("src/lib.rs", 1, 1)]),
                subagent_entry("sub_1", "refactor", 400.0, 600.0),
            ],
            subagents: vec![(
                "sub_1".into(),
                None,
                vec![edit(
                    "s1",
                    AgentToolStatus::Completed,
                    500.0,
                    &[("/repo/src/lib.rs", 3, 0), ("/outside/x.rs", 1, 0)],
                )],
            )],
            ide_mcp_invocations: Vec::new(),
            startup_memory_ids: None,
        };
        let catalog = sample_catalog();

        let session = build_session_report(&snap, &catalog, ObservabilityScope::Session);
        let paths: Vec<&str> = session.changes.iter().map(|c| c.display_path.as_str()).collect();
        assert_eq!(
            paths,
            ["/outside/x.rs", "gen/schema.rs", "src/lib.rs"],
            "failed edits are excluded; outside files keep their path"
        );
        let generated = &session.changes[1];
        assert!(generated.outside_edit);
        assert_eq!((generated.added, generated.edits, generated.turns.as_slice()), (12, 0, &[2][..]));
        assert_eq!(generated.providers, ["codex"]);
        assert_eq!(generated.last_entry_index, Some(4), "shown at the tool call after which it changed");
        let lib = &session.changes[2];
        assert!(!lib.outside_edit);
        assert_eq!((lib.added, lib.removed), (11, 2));
        assert_eq!(lib.edits, 3, "two hunks in one call count as one edit");
        assert_eq!(lib.turns, [1, 2]);
        assert_eq!(lib.providers, ["claude", "codex"]);
        assert_eq!(lib.subagent_ids, ["sub_1"]);
        assert_eq!((lib.last_entry_index, lib.last_subagent_id.as_deref()), (None, Some("sub_1")));

        let turn_one = build_session_report(&snap, &catalog, ObservabilityScope::Turn { turn: 1 });
        assert_eq!(turn_one.changes.len(), 1);
        assert_eq!(turn_one.changes[0].providers, ["claude"]);
        assert_eq!(turn_one.changes[0].last_entry_index, Some(1));

        let totals: Vec<(u32, u32)> = session.turns.iter().map(|t| (t.added_lines, t.removed_lines)).collect();
        assert_eq!(
            totals,
            [(5 + 2, 1), (1 + 12 + 3 + 1, 1)],
            "turn totals count what the file list does: no failed edits, but working-copy and subagent changes"
        );

        let sub = build_session_report(&snap, &catalog, ObservabilityScope::Subagent { id: "sub_1".into() });
        assert_eq!(sub.changes.len(), 2);
        assert!(sub.changes.iter().all(|c| c.providers == ["codex"] && c.turns == [2]));
    }

    #[test]
    fn a_file_edited_by_a_subagent_and_after_a_handoff_by_the_parent_credits_both() {
        let edit = |id: &str, at: f64, added: u32| {
            edit_entry(id, AgentToolStatus::Completed, at, &[("/repo/src/probe.rs", added, 0)])
        };
        let user = |text: &str| user_entry(text, serde_json::json!([]));
        let mut task = sample_task("t_handoff", "codex");
        // Claude ran turn one (entries 0..2) and delegated the edit; Codex took over for turn two.
        task.previous_agents = Box::new(vec![crate::model::AgentSegment { provider: "claude".into(), end_entry: 2 }]);
        let snap = TaskObservabilitySnapshot {
            task,
            entries: vec![
                user("Harden the probe"),
                subagent_entry("sub_claude", "probe", 100.0, 300.0),
                user("Add a timeout"),
                edit("parent", 1_000.0, 2),
            ],
            subagents: vec![("sub_claude".into(), None, vec![edit("child", 200.0, 7)])],
            ide_mcp_invocations: Vec::new(),
            startup_memory_ids: None,
        };
        let catalog = sample_catalog();

        let session = build_session_report(&snap, &catalog, ObservabilityScope::Session);
        let [probe] = session.changes.as_slice() else { panic!("one file: {:?}", session.changes) };
        assert_eq!((probe.added, probe.edits, probe.turns.as_slice()), (9, 2, &[1, 2][..]));
        assert_eq!(probe.providers, ["claude", "codex"], "the subagent counts for the agent that started it");
        assert_eq!(probe.subagent_ids, ["sub_claude"]);
        assert_eq!(
            (probe.last_entry_index, probe.last_subagent_id.as_deref()),
            (Some(3), None),
            "Show goes to the parent's later edit, not the subagent"
        );

        let sub = build_session_report(&snap, &catalog, ObservabilityScope::Subagent { id: "sub_claude".into() });
        let [only_sub] = sub.changes.as_slice() else { panic!("{:?}", sub.changes) };
        assert_eq!((only_sub.added, only_sub.providers.as_slice()), (7, &["claude".to_owned()][..]));
        assert_eq!(only_sub.last_subagent_id.as_deref(), Some("sub_claude"));

        let turn_two = build_session_report(&snap, &catalog, ObservabilityScope::Turn { turn: 2 });
        let [only_parent] = turn_two.changes.as_slice() else { panic!("{:?}", turn_two.changes) };
        assert_eq!((only_parent.added, only_parent.providers.as_slice()), (2, &["codex".to_owned()][..]));
        assert!(only_parent.subagent_ids.is_empty());
    }
}
