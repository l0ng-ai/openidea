//! IPC types: tasks, their timeline entries and the events streamed to the UI.

use ide_core::IpcPath;
use serde::{Deserialize, Serialize};
use specta::Type;
use std::collections::BTreeMap;

/// Why a task needs the user's attention (native / in-app notify).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum AgentAttentionReason {
    Finished,
    Input,
    Failed,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum AgentStatus {
    /// Creating the worktree / starting the agent.
    Starting,
    Running,
    /// Waiting for a permission answer.
    NeedsInput,
    /// The turn ended; the result can be reviewed or the conversation continued.
    Ready,
    Failed,
    /// The account's usage limit was reached; the conversation can go on once it resets.
    Limited,
    Archived,
}

/// What a task's agent can do beyond a plain conversation, as it reported when its
/// session started.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase", default)]
pub struct AgentCapabilities {
    /// Images in messages.
    pub images: bool,
    /// The conversation can be copied into a new task (`session/fork`).
    pub fork: bool,
    /// Its latest turns can be dropped.
    pub rollback: bool,
    /// A message can join the running turn instead of waiting for it.
    pub steer: bool,
    /// It reports its background tasks and stops them one by one.
    pub background_tasks: bool,
    /// The connected agent can report a breakdown of its context window.
    pub context_usage: bool,
    /// The live session can report account usage without sending a prompt.
    #[serde(default, skip_serializing_if = "is_false")]
    #[specta(optional)]
    pub usage_limits: bool,
    /// Audio in messages (`promptCapabilities.audio`).
    #[serde(default, skip_serializing_if = "is_false")]
    #[specta(optional)]
    pub audio: bool,
    /// Native document attachments (e.g. PDF document blocks or document blobs).
    #[serde(default, skip_serializing_if = "is_false")]
    #[specta(optional)]
    pub documents: bool,
}

/// Why `AgentManager` is shutting down its live tasks.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum AgentShutdownReason {
    WindowClose,
    #[default]
    Quit,
    Restart,
    BackendUpgrade,
    BackendStop,
}

/// Why an in-flight turn stopped before completing.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum InterruptionReason {
    WindowClose,
    Quit,
    Restart,
    BackendUpgrade,
    BackendStop,
    UnexpectedExit,
    NetworkTimeout,
    CursorCapacity,
}

impl From<AgentShutdownReason> for InterruptionReason {
    fn from(reason: AgentShutdownReason) -> Self {
        match reason {
            AgentShutdownReason::WindowClose => Self::WindowClose,
            AgentShutdownReason::Quit => Self::Quit,
            AgentShutdownReason::Restart => Self::Restart,
            AgentShutdownReason::BackendUpgrade => Self::BackendUpgrade,
            AgentShutdownReason::BackendStop => Self::BackendStop,
        }
    }
}

/// Recovery metadata recorded when an active turn was interrupted before finishing.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentInterrupted {
    pub reason: InterruptionReason,
    pub at_ms: f64,
    #[serde(default, skip_serializing_if = "is_false")]
    pub was_waiting_for_input: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub approval_mode: Option<String>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub auto_resume_once: bool,
}

/// Summary returned when reconciling interrupted tasks for a connected project window.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentRecoveryReport {
    /// Unique identifier of this `AgentManager` process incarnation.
    pub instance_id: String,
    /// `true` on the first reconciliation of this `AgentManager` incarnation.
    pub first_reconcile: bool,
    /// Task IDs automatically resumed during this reconciliation.
    pub auto_resumed: Vec<String>,
    /// Task IDs remaining in `Interrupted` (`Ask to resume`).
    pub interrupted: Vec<String>,
}

fn is_false(b: &bool) -> bool {
    !*b
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum Isolation {
    /// A new git worktree on its own branch.
    Worktree,
    /// The project's own checkout.
    #[default]
    Local,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum AgentBatchRole {
    #[default]
    Attempt,
    Judge,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentTaskBatch {
    pub id: String,
    #[serde(default)]
    pub role: AgentBatchRole,
    /// 0-based index of this run within the parallel batch.
    pub index: u32,
    /// Total number of runs created in this batch.
    pub count: u32,
    /// Disambiguating target label (e.g. `"Claude · Opus 4.6"` or `"Codex · gpt-5.4 #2"`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub label: Option<String>,
}

/// File copies removed by checkpoint retention. Turn indices are zero-based.
#[derive(Clone, Debug, Default, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ExpiredCheckpoints {
    pub baseline: bool,
    /// The number of expired turns at the start of the conversation.
    pub turns: u32,
}

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentTask {
    /// Original project folder; absent in tasks saved before per-task roots.
    #[serde(default)]
    pub project_root: Option<IpcPath>,
    pub id: String,
    pub title: String,
    /// [`AgentProvider::id`].
    pub provider: String,
    /// Previous providers up to their exclusive end index in the IDE conversation.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[specta(optional)]
    pub previous_agents: Box<Vec<AgentSegment>>,
    /// Model the task runs on (its `model` setting), when known.
    pub model: Option<String>,
    pub status: AgentStatus,
    /// The task's own turn has ended; only its subagents work or wait for input.
    #[serde(default, skip_serializing_if = "is_false")]
    #[specta(optional)]
    pub turn_ended: bool,
    /// This task was imported from an external session.
    #[serde(default)]
    #[specta(optional)]
    pub imported: bool,
    pub isolation: Isolation,
    /// Directory the agent works in (the worktree, or the project root).
    pub cwd: IpcPath,
    /// Branch of the task's worktree.
    pub branch: Option<String>,
    /// Branch (or revision) the worktree was created from.
    pub base: Option<String>,
    /// Commit the task's changes are compared against (worktree tasks; local ones use `HEAD`).
    pub base_commit: Option<String>,
    /// Why the task failed, when it did.
    pub error: Option<String>,
    pub created_ms: f64,
    pub updated_ms: f64,
    /// Which file rollback points were removed by checkpoint retention.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub expired_checkpoints: Option<Box<ExpiredCheckpoints>>,
    /// The session's settings (model, mode, thinking effort…) as last reported, with the
    /// user's choices applied.
    pub config: Vec<AgentConfigOption>,
    /// Slash commands the agent offers.
    pub commands: Vec<AgentCommand>,
    /// The subagents its session reported it can start. Until one did, the agent's last ones
    /// ([`AgentProvider::subagent_types`]) apply.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[specta(optional)]
    pub subagent_types: Vec<AgentSubagentType>,
    /// Context window use, when the agent reports it.
    pub usage: Option<AgentUsage>,
    /// Messages waiting for the current turn to end, oldest first.
    pub queue: Vec<AgentQueued>,
    /// Messages sent into the running turn that the agent has not taken yet, oldest first.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[specta(optional)]
    pub steering: Vec<AgentQueued>,
    #[serde(default)]
    pub capabilities: AgentCapabilities,
    /// When a [`AgentStatus::Limited`] task's limit resets (ms since the epoch), if the agent said.
    #[serde(default)]
    pub resets_ms: Option<f64>,
    /// The agent is retrying a failed API request (connection lost, overloaded…); cleared
    /// by its next output or any status change.
    #[serde(default)]
    pub retry: Option<AgentRetry>,
    /// What the agent runs in the background (shells, subagents, monitors), oldest first.
    // Boxed so that `AgentEvent::Task` stays within clippy's `large_enum_variant` bound on Windows.
    #[serde(default)]
    pub background: Box<Vec<AgentBackgroundTask>>,
    /// The subagents it started, oldest first: a projection of its conversation's subagent cards,
    /// so lists show them without loading the conversation.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[specta(optional)]
    pub subagents: Box<Vec<AgentSubagentSummary>>,
    /// Per-session MCP server enable/disable overrides (`server_name` -> `enabled`), including `"openidea"`.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub mcp_overrides: BTreeMap<String, bool>,
    /// Per-session skill modes (`skill name` -> mode), on top of the settings' policies.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub skill_overrides: BTreeMap<String, AgentSkillMode>,
    /// Per-session memory overrides (auto-memory mode and per-entry modes), boxed to keep `AgentEvent::Task` small.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub memory_overrides: Option<Box<AgentMemoryOverrides>>,
    /// Token counts of the last turn and context compressions, when the agent reports them.
    // Boxed so that `AgentEvent::Task` stays within clippy's `large_enum_variant` bound on Windows.
    #[serde(default)]
    pub stats: Box<AgentSessionStats>,
    /// Set when the task's last active turn was interrupted (window close, restart, crash, or
    /// expired network retry window) and has not been resumed or dismissed yet.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub interrupted: Option<Box<AgentInterrupted>>,
    /// Persisted unseen reply / input / failure state across window closes and remote reattaches.
    #[serde(default, skip_serializing_if = "is_false")]
    pub unread: bool,
    /// Per-session recovery / network auto-retry window override in minutes (`0` = Off; `None` = inherit global).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recovery_window_mins: Option<u32>,
    /// Provenance metadata when this task was created or continued by an [`crate::automation::AgentAutomation`].
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub automation: Option<Box<crate::automation::AgentTaskAutomation>>,
    /// Parallel comparison batch metadata when this task was launched alongside sibling runs.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub batch: Option<Box<AgentTaskBatch>>,
    /// True while this worktree task's accepted changes are recorded as applied in the local checkout.
    #[serde(default, skip_serializing_if = "is_false")]
    pub applied: bool,
    /// Ephemeral next-prompt suggestions from ACP `prompt_suggestions_update`.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[specta(optional)]
    pub prompt_suggestions: Box<Vec<String>>,
    /// The swarm this task coordinates or works in.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub swarm: Option<Box<crate::swarm::AgentTaskSwarm>>,
    /// The machine the agent runs on when it isn't this computer. `cwd` stays this computer's
    /// copy, which follows the remote one's commits.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub remote: Option<Box<TaskRemote>>,
}

/// Where a task's agent runs on another machine.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct TaskRemote {
    /// The SSH configuration's id.
    pub machine: String,
    /// The machine's name, as the user knows it.
    pub label: String,
    /// The agent's folder there.
    pub cwd: String,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentSessionStats {
    /// The last turn's tokens (`session/prompt` result `usage`).
    #[serde(default)]
    pub tokens: Option<AgentTokens>,
    /// How many times the agent compressed the conversation (Hermes `compressionDepth`).
    #[serde(default)]
    pub compressions: u32,
    /// The running turn's stats (tokens per second, cache hit ratio), when its agent
    /// publishes `usage_update` samples with token counters.
    #[serde(default)]
    pub turn: Option<AgentTurnStats>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentTokens {
    /// Everything the model read, the cached part included.
    pub input: u32,
    pub cached: u32,
    pub output: u32,
}

impl AgentTokens {
    /// `[input, cached, output]`, as agents count them.
    pub(crate) fn of(counts: [u64; 3]) -> Self {
        let [input, cached, output] = counts.map(|n| u32::try_from(n).unwrap_or(u32::MAX));
        Self { input, cached, output }
    }

    /// What the running `total` grew by since it was `seen`; `None` when it started over.
    pub(crate) fn since(total: [u64; 3], seen: [u64; 3]) -> Option<Self> {
        let grown = |i: usize| total[i].checked_sub(seen[i]);
        Some(Self::of([grown(0)?, grown(1)?, grown(2)?]))
    }

    pub(crate) fn add(&mut self, other: &Self) {
        self.input = self.input.saturating_add(other.input);
        self.cached = self.cached.saturating_add(other.cached);
        self.output = self.output.saturating_add(other.output);
    }
}

/// One `usage_update` the agent published: its standard fields plus the token counters
/// an agent that sends them attaches in `_meta` (jcode's `com.jcode/tokenUsage`).
#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentSample {
    /// Tokens in the context window (standard `used`).
    pub used: u32,
    /// Size of the context window (standard `size`).
    pub size: u32,
    #[serde(default)]
    pub input: Option<u32>,
    #[serde(default)]
    pub output: Option<u32>,
    #[serde(default)]
    pub cache_read: Option<u32>,
    #[serde(default)]
    pub cache_creation: Option<u32>,
}

/// A running turn's speed and cache efficiency, derived from its `usage_update` samples.
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentTurnStats {
    /// Context window use of the latest sample (standard `used`/`size`, no `_meta` needed).
    pub context_used: u32,
    pub context_size: u32,
    /// `cache_read / (input + cache_read + cache_creation)` of the latest sample; `None`
    /// when no sample carried a cache counter.
    pub cache_hit: Option<f64>,
    /// Output tokens per second between the two latest samples.
    #[serde(default)]
    pub tokens_per_s: Option<f64>,
    /// Output tokens per second over the whole turn so far.
    #[serde(default)]
    pub average_tps: Option<f64>,
    /// The latest raw sample.
    pub sample: AgentSample,
}

/// A task the agent runs in the background while the conversation goes on.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentBackgroundTask {
    pub id: String,
    /// What it is, as the agent names it (`local_bash`, `local_agent`, `monitor`…).
    pub kind: String,
    pub description: String,
    /// When the client first saw it (ms since the epoch).
    pub started_ms: f64,
    /// The agent writes its output to a file, which `agent_background_output` reads.
    #[serde(default)]
    pub has_output: bool,
}

/// What a background task has printed.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentBackgroundOutput {
    pub text: String,
    /// Where the next read goes on (a byte offset in the output).
    pub end: f64,
    /// `text` is the last part of the output and replaces what was read before.
    pub reset: bool,
}

/// An API request the agent is about to retry.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentRetry {
    pub attempt: u32,
    pub max_retries: Option<u32>,
    /// When the next attempt starts (ms since the epoch).
    pub retry_at_ms: f64,
    pub error: Option<String>,
    /// Set when OpenIDEA holds an active turn in `Waiting for network` until `deadline_ms`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deadline_ms: Option<f64>,
}

/// Token pricing (Credits per 1M tokens) and context window capacity for one tier.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentTokenPricing {
    pub input: f64,
    pub output: f64,
    #[serde(default)]
    #[specta(optional)]
    pub cache_read: Option<f64>,
    #[serde(default)]
    #[specta(optional)]
    pub cache_write: Option<f64>,
    #[serde(default)]
    #[specta(optional)]
    pub context_tokens: Option<u32>,
}

/// Pricing and context-tier metadata attached to a model [`AgentConfigValue`].
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentModelPricing {
    /// `"low"`, `"medium"`, `"high"`, or `"very_high"`.
    #[serde(default)]
    #[specta(optional)]
    pub cost_tier: Option<String>,
    /// Request-based billing multiplier (e.g. `1.0`, `0.33`, `3.0`), when applicable.
    #[serde(default)]
    #[specta(optional)]
    pub multiplier: Option<f64>,
    /// Token pricing keyed by context tier (`"default"`, `"long_context"`).
    #[serde(default)]
    pub tiers: BTreeMap<String, AgentTokenPricing>,
}

/// One value of a select-type session setting.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentConfigValue {
    pub value: String,
    pub name: String,
    pub description: Option<String>,
    /// Relative cost category from ACP `_meta` (`copilotPriceCategory`, e.g. `low`, `medium`, `high`, `very_high`).
    #[serde(default)]
    #[specta(optional)]
    pub cost_category: Option<String>,
    /// Usage multiplier from ACP `_meta` (`copilotUsage`, e.g. `1x`, `0x`, `3x`).
    #[serde(default)]
    #[specta(optional)]
    pub usage_multiplier: Option<String>,
    /// Detailed per-tier token pricing from `_meta.pricing` when available.
    #[serde(default)]
    #[specta(optional)]
    pub pricing: Option<Box<AgentModelPricing>>,
}

/// How a setting is changed.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum AgentConfigVia {
    /// `session/set_config_option`.
    #[default]
    Option,
    /// `session/set_mode` (agents that report `modes` instead of a mode config option).
    Mode,
    /// `session/set_model` (agents that report `models` instead of a model config option).
    Model,
}

/// A session setting: an ACP select or boolean config option, or the older `modes` / `models`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentConfigOption {
    pub id: String,
    pub name: String,
    pub description: Option<String>,
    /// ACP category: `model`, `mode`, `thought_level`, or agent-specific.
    pub category: Option<String>,
    pub current: Option<String>,
    /// Initial default value reported by the agent, preserved across session updates for Reset.
    #[serde(default)]
    #[specta(optional)]
    pub default_value: Option<String>,
    pub values: Vec<AgentConfigValue>,
    pub via: AgentConfigVia,
    /// An ACP `type: "boolean"` option: `values` are its two states (`"false"`, `"true"`) and
    /// the setter sends a JSON bool rather than a string.
    #[serde(default)]
    #[specta(optional)]
    pub boolean: Option<bool>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum AgentCommandSource {
    #[default]
    Command,
    Skill,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentCommandChoice {
    pub name: String,
    #[serde(default)]
    pub description: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentCommand {
    /// Without the leading `/`.
    pub name: String,
    pub description: String,
    /// What to type after the command, when it takes input.
    pub hint: Option<String>,
    #[serde(default)]
    pub source: AgentCommandSource,
    /// Fixed subcommand/argument choices advertised by the agent (e.g. `list`, `info` for `/skills`).
    #[serde(default)]
    pub choices: Vec<AgentCommandChoice>,
}

/// A subagent the agent can start, which a message can name.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentSubagentType {
    /// A plugin's is scoped ("my-plugin:code-reviewer"); it can hold spaces.
    pub name: String,
    #[serde(default)]
    pub description: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentUsage {
    /// Tokens in the context window.
    pub used: u32,
    /// Size of the context window.
    pub size: u32,
    /// What the session has cost so far (ACP `usage_update.cost`), when the agent reports it.
    // Boxed so that `AgentEvent::Task` stays within clippy's `large_enum_variant` bound on Windows.
    #[serde(default)]
    pub cost: Option<Box<AgentCost>>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentContextUsage {
    pub categories: Vec<AgentContextCategory>,
    pub total_tokens: u32,
    pub max_tokens: u32,
    pub model: String,
    pub is_auto_compact_enabled: Option<bool>,
    pub auto_compact_threshold: Option<u32>,
    /// Tokens reserved for model response / output buffer, when the agent reports it.
    #[serde(default)]
    pub reserved_tokens: Option<u32>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
pub struct AgentContextCategory {
    pub name: String,
    pub tokens: u32,
    pub kind: Option<String>,
    /// Visual section group (e.g. `"System"`, `"User Context"`).
    #[serde(default)]
    pub group: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentCost {
    pub amount: f64,
    /// ISO 4217 code (e.g. `USD`), or `"credits"` for AI-credit billing.
    pub currency: String,
}

/// One usage-limit window of an agent's account.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentLimit {
    /// The window as the agent names it: `five_hour`, `seven_day`, `seven_day_opus`…
    pub window: String,
    /// Share of the window used, 0–100.
    pub used_percent: f64,
    /// When the window resets (ms since the epoch), if the agent said.
    pub resets_ms: Option<f64>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentImage {
    pub mime_type: String,
    /// Base64, without a `data:` prefix.
    pub data: String,
    pub name: Option<String>,
    /// The `[Image #n]` label in the prompt text for an inline attachment.
    #[specta(optional)]
    pub inline_number: Option<u32>,
}

impl AgentImage {
    /// The type the bytes are in. Agents reject an image whose declared type doesn't match its
    /// bytes, and a pasted image's declared type can be wrong (a browser's JPEG or WebP copied as
    /// `image/png`). Falls back to `mime_type` for formats not recognised here.
    pub fn media_type(&self) -> &str {
        let head = crate::acp::normalize_base64(&self.data[..self.data.len().min(16)]);
        match head.as_slice() {
            [0x89, b'P', b'N', b'G', ..] => "image/png",
            [0xFF, 0xD8, 0xFF, ..] => "image/jpeg",
            [b'G', b'I', b'F', b'8', ..] => "image/gif",
            [b'R', b'I', b'F', b'F', _, _, _, _, b'W', b'E', b'B', b'P', ..] => "image/webp",
            _ => &self.mime_type,
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentSegment {
    pub provider: String,
    pub end_entry: u32,
}

/// A file staged as a read-only copy in the task's host attachment directory.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentStagedAttachment {
    pub path: IpcPath,
    pub name: String,
    pub size: u64,
    pub mime_type: Option<String>,
}

/// A message to the agent: text, plus files to look at and images.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentPrompt {
    /// Continue this task with the selected provider when the message is dispatched.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub target_provider: Option<String>,
    /// Settings to apply to the recipient before dispatching this message.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[specta(optional)]
    pub target_config: Vec<AgentConfigChoice>,
    /// Promote this task to a swarm coordinator before dispatching this message.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[specta(optional)]
    pub swarm: bool,
    pub text: String,
    pub files: Vec<IpcPath>,
    pub images: Vec<AgentImage>,
    /// The file open in the editor when the message was sent. Only a hint of where the user
    /// is looking; unlike `files`, its text is never embedded.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub editor: Option<EditorContext>,
}

/// The editor state the user's message was sent from.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct EditorContext {
    pub path: IpcPath,
    /// The file's tab was shown; `false` while another tab (this chat) was.
    pub visible: bool,
    /// The editor holds changes that are not saved to the file.
    pub dirty: bool,
}

/// Provenance carried with a scheduled turn (`SameTask`, `Send Later`, or `/loop`), including
/// while queued behind a busy turn, so trust and approval ceilings are re-checked at dispatch.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduledTurnMeta {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub permissions: Option<crate::automation::AutomationPermissionMode>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub extra_choices: Vec<AgentConfigChoice>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub automation_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_schedule_id: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentQueued {
    pub id: String,
    pub prompt: AgentPrompt,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(skip)]
    pub scheduled: Option<ScheduledTurnMeta>,
}

/// A setting chosen for a new task, by [`AgentConfigOption::id`].
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentConfigChoice {
    pub id: String,
    pub value: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum AgentToolStatus {
    Pending,
    Running,
    Completed,
    Failed,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentToolDiff {
    pub path: IpcPath,
    pub added: u32,
    pub removed: u32,
    #[serde(default)]
    #[specta(optional)]
    pub preview: Option<AgentDiffPreview>,
    /// Display position for an observed workspace change, not attribution to a tool.
    #[serde(default)]
    #[specta(optional)]
    pub after_tool_id: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentDiffPreview {
    /// Unified hunks from this call, independent of subsequent edits.
    pub patch: String,
    /// Fragment comparisons have no reliable file coordinates.
    pub numbered: bool,
    pub truncated: bool,
}

/// What a subagent is doing, as its parent reports it.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum AgentSubagentStatus {
    Running,
    /// One of its requests (a permission) waits for an answer.
    NeedsInput,
    Done,
    Cancelled,
    Failed,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentPlanItem {
    pub content: String,
    /// `pending`, `in_progress` or `completed`.
    pub status: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentPermissionOption {
    pub id: String,
    pub name: String,
    /// `allow_once`, `allow_always`, `reject_once` or `reject_always`.
    pub kind: String,
}

/// A question the agent asks with `AskUserQuestion`, answered by picking options or typing.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentQuestion {
    /// Stable answer identity when the provider supplies question ids.
    #[serde(default)]
    pub answer_key: Option<String>,
    #[serde(default)]
    pub header: String,
    pub question: String,
    #[serde(default)]
    pub multi_select: bool,
    pub options: Vec<AgentQuestionOption>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentQuestionOption {
    pub label: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub preview: Option<String>,
}

/// A form the agent asks the user to fill in (ACP `elicitation/create`, form mode).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentForm {
    pub fields: Vec<AgentFormField>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentFormField {
    /// The property name the answer is keyed by.
    pub name: String,
    pub title: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub required: bool,
    pub kind: AgentFormFieldKind,
    /// The choices of a `choice` or `choices` field.
    #[serde(default)]
    pub options: Vec<AgentFormOption>,
    /// The initial answer: option values, a text, a number, or `true` / `false`.
    #[serde(default)]
    pub default: Vec<String>,
    /// Bounds: the number of a `number` / `integer`, the length of a `text`, the count of `choices`.
    #[serde(default)]
    pub min: Option<f64>,
    #[serde(default)]
    pub max: Option<f64>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum AgentFormFieldKind {
    Text,
    Number,
    Integer,
    Boolean,
    /// One of `options`.
    Choice,
    /// Any of `options`.
    Choices,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentFormOption {
    pub value: String,
    pub label: String,
    #[serde(default)]
    pub description: String,
}

/// A URL the agent asks the user to open out of band (ACP `elicitation/create`, URL mode).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentUrlElicitation {
    pub elicitation_id: String,
    pub url: String,
}

/// High-level semantic category of an agent tool call for observability attribution.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum AgentToolCategory {
    Builtin,
    Mcp,
    Skill,
    Memory,
    Subagent,
    #[default]
    Other,
}

/// Epistemic confidence of an observability attribution record.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum AttributionConfidence {
    /// Directly observed via protocol metadata, explicit tool name, canonical file op, or IDE MCP server.
    #[default]
    Observed,
    /// Inferred from display title or heuristic matching on a generic ACP adapter.
    Inferred,
    /// Injected at session startup (e.g., `AGENTS.md` / `CLAUDE.md`); actual model attention cannot be proven.
    LoadedOnly,
}

/// Kind of operation performed on a memory or instruction file.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum AgentMemoryOp {
    Read,
    Write,
    List,
    Reset,
    Loaded,
}

/// Ecosystem that owns a plugin contributing tools, skills, or memory entries.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum AgentPluginEcosystem {
    AgentBundle,
    IdeWasm,
    IdeCore,
}

/// Reference attributing an MCP tool, skill, or memory file to its originating plugin.
#[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentPluginRef {
    pub ecosystem: AgentPluginEcosystem,
    pub id: String,
    pub name: String,
}

/// Structured provenance attached to an [`AgentEntry::Tool`] call so MCP, tool, skill, memory,
/// and plugin usage is preserved without reparsing human-readable display titles.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct AgentToolAttribution {
    pub raw_name: String,
    pub category: AgentToolCategory,
    pub mcp_server: Option<String>,
    pub mcp_tool: Option<String>,
    pub skill_name: Option<String>,
    pub memory_entry_id: Option<String>,
    pub memory_op: Option<AgentMemoryOp>,
    pub plugin: Option<AgentPluginRef>,
    pub confidence: AttributionConfidence,
    /// Time spent blocked awaiting user approval for this call (ms).
    pub permission_wait_ms: Option<u32>,
    /// Output payload byte length (context footprint proxy).
    pub result_bytes: Option<u32>,
}

/// What an [`AgentEntry::Tool`] call that compacted the conversation reported.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct AgentCompaction {
    /// Tokens in the context before and after, when the agent reported them.
    pub pre_tokens: Option<u32>,
    pub post_tokens: Option<u32>,
    /// It was cancelled or cut off (the call's status is `Failed`), rather than failing itself.
    pub stopped: bool,
}

/// Authoritative server-side record emitted by OpenIDEA's built-in `ide-mcp` server when an
/// agent session invokes a built-in IDE tool or IDE WASM plugin MCP tool.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct McpInvocationRecord {
    pub tool_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub plugin: Option<AgentPluginRef>,
    pub started_ms: f64,
    pub duration_ms: u32,
    #[serde(default)]
    pub confirm_wait_ms: u32,
    pub ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub error: Option<String>,
    pub result_bytes: u32,
    /// 1-based turn number active when the server received this invocation (0 if before turn 1).
    #[serde(default)]
    pub turn_index: u32,
}

/// How full a subagent's context window is, as its agent reports it.
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentSubagentContext {
    /// Tokens in its context window, as its latest request counted them.
    pub used: u32,
    /// Size of its model's context window, when known.
    #[serde(default)]
    #[specta(optional)]
    pub size: Option<u32>,
}

/// What deleting a task did with the agent's own session records.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase", tag = "kind")]
pub enum AgentDeleteHistory {
    /// The agent keeps no session records OpenIDEA knows about.
    NotApplicable,
    /// Removed the task's session and its subagents'.
    Removed {
        /// Sessions removed, the task's own included when it had one.
        sessions: u32,
    },
    /// Removed what it could; what is left, and why (an agent that refuses, is gone, or does not
    /// advertise `session/delete`).
    Left { reason: String, sessions: u32 },
}

/// What [`crate::AgentManager::delete`] did, so the caller can say it instead of guessing.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentDeleteOutcome {
    pub history: AgentDeleteHistory,
}

/// A subagent a task started, for lists that must not load its conversation (the task tree).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentSubagentSummary {
    /// The subagent's session id.
    pub id: String,
    /// The session it belongs to: another subagent's id, or `None` for the task's own session.
    pub parent: Option<String>,
    pub title: Option<String>,
    pub description: Option<String>,
    pub status: AgentSubagentStatus,
    pub error: Option<String>,
    /// Title of its latest tool call.
    pub activity: Option<String>,
    /// The model it runs on, as its agent reports it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub model: Option<String>,
    pub started_ms: f64,
    /// When it last stopped working; `None` while it works.
    pub ended_ms: Option<f64>,
    /// Its turn has not ended: it can still be stopped.
    pub cancellable: bool,
}

/// One item of a task's conversation.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(tag = "type", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum AgentEntry {
    User {
        text: String,
        /// Names of the files and images sent with it.
        attachments: Vec<String>,
        /// The images sent with it, shown in the conversation.
        #[serde(default)]
        images: Vec<AgentImage>,
        /// When it was sent (ms since the epoch); `None` in tasks saved before this was kept.
        #[serde(default)]
        sent_ms: Option<f64>,
        /// When the turn it started ended; `None` while it runs or when it was cut off.
        #[serde(default)]
        done_ms: Option<f64>,
        /// Sent into a running turn rather than starting one.
        #[serde(default)]
        steered: bool,
        /// Set when this turn was started automatically or via 1-click Resume to recover an interrupted turn.
        #[serde(default)]
        recovery: Option<InterruptionReason>,
        /// One-based automatic retry number for this continuation.
        #[serde(default)]
        retry_attempt: Option<u32>,
        /// Token counts reported for the turn this message started, when available.
        #[serde(default)]
        turn_tokens: Option<AgentTokens>,
        /// Checkout changes without an edit event, relative to this prompt's checkpoint.
        #[serde(default)]
        #[specta(optional)]
        turn_diffs: Vec<AgentToolDiff>,
        /// What the turn this message started changed; recorded when it ended, `None` when
        /// it touched no files (and in tasks saved before this was kept).
        #[serde(default)]
        turn_summary: Option<AgentTurnSummary>,
    },
    Agent {
        text: String,
        /// When the agent started this message (ms since the epoch); `None` in tasks saved before or replayed history.
        #[serde(default)]
        sent_ms: Option<f64>,
    },
    /// A question that can be answered while the agent keeps working, or after the turn ends.
    Question {
        id: String,
        title: String,
        questions: Vec<AgentQuestion>,
        /// The submitted answers, or `Skipped`; `None` while unanswered.
        chosen: Option<String>,
    },
    Thought {
        text: String,
        /// When the reasoning started (ms since the epoch); `None` in tasks saved before.
        #[serde(default)]
        started_ms: Option<f64>,
    },
    Tool {
        id: String,
        title: String,
        /// ACP tool kind: `read`, `edit`, `execute`, `search`, `fetch`, `think`…
        kind: String,
        status: AgentToolStatus,
        locations: Vec<IpcPath>,
        /// Images returned by the tool, kept separately from its truncated text.
        #[serde(default)]
        images: Vec<AgentImage>,
        /// Text the tool reported (command output…), truncated.
        output: Option<String>,
        diffs: Vec<AgentToolDiff>,
        /// When the call started and ended (ms since the epoch); `None` in tasks saved before.
        #[serde(default)]
        started_ms: Option<f64>,
        #[serde(default)]
        ended_ms: Option<f64>,
        /// The command an `execute` call runs, from its structured input with a shell wrapper
        /// (`sh -c`, `pwsh -Command`) unwrapped; `None` when the agent gave none.
        #[serde(default)]
        command: Option<String>,
        /// The command line from the structured input before that unwrapping, for Copy Command
        /// and the tooltip; `None` when the agent gave no command or it was saved before this was kept.
        #[serde(default)]
        raw_command: Option<Box<String>>,
        /// The purpose the agent supplied for this command.
        #[serde(default)]
        description: Option<String>,
        /// Structured provenance (MCP server/tool, skill, memory, plugin, confidence, permission wait).
        #[serde(default)]
        attribution: Option<Box<AgentToolAttribution>>,
        /// Set on the call that stands for a compaction of the conversation.
        #[serde(default)]
        #[specta(optional)]
        compaction: Option<Box<AgentCompaction>>,
    },
    Plan {
        items: Vec<AgentPlanItem>,
        /// What the plan works toward, when the agent states it (Codex's plan explanation).
        #[serde(default)]
        explanation: Option<String>,
    },
    /// A subagent the agent started: its own session, whose entries are listed separately.
    Subagent {
        /// The subagent's session id.
        id: String,
        title: Option<String>,
        description: Option<String>,
        status: AgentSubagentStatus,
        error: Option<String>,
        /// What it was asked to do, last.
        prompt: Option<String>,
        /// Its answer.
        reply: Option<String>,
        /// Tool calls it made.
        tools: u32,
        /// Title of its latest tool call.
        activity: Option<String>,
        /// The model it runs on, as its agent reports it.
        #[serde(default)]
        #[specta(optional)]
        model: Option<String>,
        /// Its context use, as its agent reports it.
        #[serde(default)]
        #[specta(optional)]
        context: Option<AgentSubagentContext>,
        started_ms: f64,
        /// When it last stopped working; `None` while it works.
        ended_ms: Option<f64>,
        /// Whether it can be stopped on its own.
        cancellable: bool,
    },
    /// A message between sessions in a subagent's conversation: its task (`incoming`) or its report.
    Message { incoming: bool, text: String },
    Permission {
        id: u32,
        title: String,
        /// The shell command the request asks to run, from its structured input; `None` for
        /// any other request, whatever its title says.
        #[serde(default)]
        command: Option<String>,
        /// Why the user's own agent settings ask about this one, as their hook words it.
        #[serde(default)]
        reason: Option<String>,
        options: Vec<AgentPermissionOption>,
        /// Set when the request asks `AskUserQuestion`'s questions; answered with a JSON object
        /// of question to answer instead of an option.
        #[serde(default)]
        questions: Vec<AgentQuestion>,
        /// Set when the agent asks for a form (ACP elicitation); answered with a JSON object of
        /// field name to its values, `decline`, or nothing to cancel.
        #[serde(default)]
        form: Option<AgentForm>,
        /// Set when the agent asks the user to open an external URL out of band (ACP URL elicitation);
        /// answered with `accept`, `decline`, or nothing to cancel.
        #[serde(default)]
        url_elicitation: Option<AgentUrlElicitation>,
        /// Name of the chosen option, or `None` while pending. Cancelled requests read "Cancelled".
        chosen: Option<String>,
    },
    /// An informational notice from the agent (ACP `notice` update), shown as a muted row.
    Notice {
        title: String,
        description: String,
        /// `info` today; `warning`/`error` if an agent sends them.
        severity: String,
        /// Extension payloads the agent attached (e.g. jcode's cache and memory notices).
        #[serde(default)]
        #[specta(optional, type = Option<specta_typescript::Unknown>)]
        meta: Option<serde_json::Value>,
    },
    Error {
        message: String,
        /// A notice the agent reported (a config warning) rather than a failure.
        #[serde(default)]
        #[specta(optional)]
        warning: bool,
    },
}

/// How the agent keeps the sessions OpenIDEA lists, so the UI knows what deleting can remove.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum SessionHistory {
    /// Nothing to delete.
    #[default]
    None,
    /// Transcripts on disk, moved to the Trash.
    Files,
    /// Sessions the agent owns, deleted over ACP `session/delete` when it advertises it.
    Protocol,
}

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentProvider {
    pub id: String,
    pub name: String,
    /// The command line that starts its ACP server.
    pub command: String,
    /// Executable and arguments actually launched, without flattening paths containing spaces.
    pub program: String,
    pub args: Vec<String>,
    /// Settings-managed suffix of `args`; absent for launches that cannot be edited.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub additional_args: Option<Vec<String>>,
    pub default_program: Option<String>,
    pub default_args: Vec<String>,
    pub login_hint: Option<String>,
    pub command_overridden: bool,
    pub command_editable: bool,
    pub command_read_only_reason: Option<AgentCommandReadOnlyReason>,
    /// Whether the command was found (on `PATH`).
    pub installed: bool,
    /// Command the project host can run to install this missing built-in CLI.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cli_install_command: Option<String>,
    /// Whether OpenIDEA can run this agent's sign-in flow directly in an embedded terminal.
    #[serde(default)]
    pub can_sign_in: bool,
    /// The built-in command can be owned by a global npm package.
    #[serde(default)]
    pub can_check_cli_update: bool,
    /// The built-in agent this one is an instance of.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base: Option<String>,
    /// The logo its agent file or the ACP Registry gives it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon: Option<AgentIcon>,
    /// A built-in agent, of which another instance can be added.
    #[serde(default)]
    pub can_duplicate: bool,
    /// It takes model IDs it doesn't list, so one can be typed in.
    #[serde(default)]
    pub accepts_any_model: bool,
    /// Environment variables it starts with (from its agent file).
    pub env: BTreeMap<String, String>,
    /// Settings (models, modes…) the agent offered last time it ran; empty before its first session.
    pub config: Vec<AgentConfigOption>,
    /// Thinking-level options by model value; absent models have not reported their levels.
    #[serde(default)]
    pub thought_levels: BTreeMap<String, Vec<AgentConfigOption>>,
    /// Slash commands it offered last time.
    pub commands: Vec<AgentCommand>,
    /// The subagents it could start last time, when the agent reports them.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[specta(optional)]
    pub subagent_types: Vec<AgentSubagentType>,
    pub source: AgentSource,
    /// What deleting a task can do to the sessions OpenIDEA lists for it.
    #[serde(default)]
    pub session_history: SessionHistory,
}

/// An agent's own logo. Images are `data:` or HTTPS URLs, to be shown only as an `<img>`.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentIcon {
    /// The files its own agent file names (`icon`, `iconDark`).
    pub file: Option<String>,
    pub file_dark: Option<String>,
    /// The images in those files; `None` for one that cannot be used.
    pub url: Option<String>,
    pub url_dark: Option<String>,
    /// The ACP Registry's single-colour icon, drawn in black.
    pub registry_url: Option<String>,
}

/// The installs of a built-in agent's CLI that its Executable setting offers, and how to
/// sign in to the one it launches from a terminal.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentExecutables {
    /// The managed install first, then the ones on `PATH` in `PATH` order.
    pub installs: Vec<AgentExecutable>,
    /// The executable used for sign-in. Environment values stay with the backend launch.
    pub login_program: Option<String>,
    /// Qoder's own sign-in state. Omitted when unavailable or the CLI cannot report it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub signed_in: Option<bool>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentExecutable {
    pub path: String,
    /// `x.y.z` from `--version`; `None` when it did not answer.
    pub version: Option<String>,
    /// The copy OpenIDEA installed and updates.
    pub managed: bool,
    /// The one an empty setting (auto-detection) launches.
    pub auto: bool,
}

/// Why the executable cannot be changed in built-in agent settings.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum AgentCommandReadOnlyReason {
    PackageRunner,
    Registry,
    CustomAgent,
}

/// An authenticated `github.com` account stored in GitHub CLI (`gh`).
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct GhAuthAccount {
    pub login: String,
    pub active: bool,
}

/// GitHub Copilot's default sign-in status alongside the accounts available through `gh`.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct CopilotAuthStatus {
    pub authenticated: bool,
    pub login: Option<String>,
    pub auth_type: Option<String>,
    pub status_message: Option<String>,
    pub gh_installed: bool,
    pub gh_accounts: Vec<GhAuthAccount>,
}

/// The account Claude Code is signed in to. Not `Debug`, so account details stay out of logs.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ClaudeAuthStatus {
    pub signed_in: bool,
    /// Absent when signed in with an API key or a cloud provider.
    pub email: Option<String>,
    pub organization: Option<String>,
}

/// Output and completion of an interactive sign-in PTY started by the IDE.
#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum AgentLoginEvent {
    Output { data: String },
    Exited { code: Option<i32> },
}

/// Where an agent comes from.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum AgentSource {
    Builtin,
    /// Defined by the user in `<config>/agents/<id>.toml`.
    Custom,
    /// Installed from the ACP Registry.
    Registry {
        version: String,
        /// A newer version the registry offers.
        update: Option<String>,
    },
}

/// What an agent says about itself when it starts (`initialize` only: no session, so no
/// MCP servers, hooks or sign-in run).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentProbe {
    pub provider: String,
    /// The agent's own name and version, when it reports them.
    pub name: Option<String>,
    pub version: Option<String>,
    /// How it is driven: `ACP v1`, `ACP v2` or `native`.
    pub protocol: String,
    pub capabilities: AgentCapabilities,
    /// Ways to sign in it offers.
    pub auth_methods: Vec<String>,
    /// Why it could not be started.
    pub error: Option<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct NewAgentTask {
    /// Validated by the host; defaults to the window project root.
    #[serde(default)]
    pub project_root: Option<IpcPath>,
    pub prompt: AgentPrompt,
    pub provider: String,
    /// Settings for the new session (model, mode…).
    pub config: Vec<AgentConfigChoice>,
    pub isolation: Isolation,
    /// Branch to start the worktree from; the current branch when `None`.
    pub base: Option<String>,
    /// Reuse an existing managed worktree directory instead of creating a new one (`Isolation::Worktree` only).
    #[serde(default)]
    #[specta(optional)]
    pub worktree_path: Option<IpcPath>,
    /// Per-session MCP server enable/disable overrides (`server_name` -> `enabled`).
    #[serde(default)]
    pub mcp_overrides: BTreeMap<String, bool>,
    /// Per-session skill modes (`skill name` -> mode).
    #[serde(default)]
    pub skill_overrides: BTreeMap<String, AgentSkillMode>,
    /// Per-session memory overrides (auto-memory mode and per-entry modes).
    #[serde(default)]
    #[specta(optional)]
    pub memory_overrides: Option<AgentMemoryOverrides>,
    /// Creates the task without sending `prompt` (it only names the task): the composer's
    /// `!` command runs in it first.
    #[serde(default)]
    pub idle: bool,
    /// A throwaway task (Generate Commit Message): it isn't saved, so it doesn't outlive a
    /// restart, and the agent keeps no session history of its own for it.
    #[serde(default)]
    pub ephemeral: bool,
    /// Restrict this ephemeral task to rewriting a draft with a verified model and read-only mode.
    #[serde(default)]
    #[specta(optional)]
    pub prompt_optimization: bool,
    /// Starts a swarm: the task becomes its coordinator.
    #[serde(default)]
    #[specta(optional)]
    pub swarm: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct NewAgentBatchTarget {
    pub provider: String,
    pub config: Vec<AgentConfigChoice>,
    #[serde(default)]
    pub mcp_overrides: BTreeMap<String, bool>,
    #[serde(default)]
    pub skill_overrides: BTreeMap<String, AgentSkillMode>,
    #[serde(default)]
    #[specta(optional)]
    pub memory_overrides: Option<AgentMemoryOverrides>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct NewAgentBatch {
    /// Validated by the host; defaults to the window project root.
    #[serde(default)]
    pub project_root: Option<IpcPath>,
    pub prompt: AgentPrompt,
    pub isolation: Isolation,
    /// Branch to start each worktree from; the current branch when `None`.
    pub base: Option<String>,
    pub targets: Vec<NewAgentBatchTarget>,
    /// Optional Judge model/provider to automatically evaluate attempts once all finish.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub judge: Option<NewAgentBatchTarget>,
    #[serde(default)]
    pub idle: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentBatchFailure {
    pub index: u32,
    pub provider: String,
    pub error: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentBatchCreated {
    pub batch_id: String,
    pub tasks: Vec<AgentTask>,
    pub failures: Vec<AgentBatchFailure>,
}

/// A file the task changed: against [`AgentTask::base_commit`], or against `HEAD` in the
/// grouped view. A file already changed as the task started is compared with how it was then.
#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentChange {
    pub path: IpcPath,
    pub rel_path: String,
    pub kind: ide_vcs::ChangeKind,
    pub added: u32,
    pub removed: u32,
    /// Path before a rename; the left side of its diff reads this path.
    pub old_path: Option<String>,
    /// The repository the file is in, when the task's project holds nested repositories.
    pub repo: Option<IpcPath>,
    /// True when this change is shown for inspection only (for example, pre-existing or branch
    /// changes in an external linked worktree) and cannot be rolled back by this task.
    #[serde(default, skip_serializing_if = "is_false")]
    #[specta(optional)]
    pub read_only: bool,
    /// Of a worktree task, what accepting this copies: nothing when the file is as the task found it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub accept: Option<AgentAcceptState>,
}

/// The version of a file that a row of the list shows.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentAcceptState {
    /// Digest of its bytes; empty: it is deleted.
    pub version: String,
    /// Whether the local checkout has that version already.
    pub accepted: bool,
    /// Whether the row's diff shows all that accepting it copies: no earlier commit or turn of the
    /// task changed the file, and it had no uncommitted changes when the task started.
    pub whole: bool,
}

/// A commit made while the task ran, with the files it changed against its first parent.
#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentCommit {
    pub id: String,
    pub short_id: String,
    pub summary: String,
    pub message: String,
    pub time_ms: f64,
    /// First parent, or `None` for a root commit.
    pub parent: Option<String>,
    pub files: Vec<AgentChange>,
}

/// What one turn changed, recorded when it ends: how many files, and the lines it added
/// and removed among them.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentTurnSummary {
    pub files: u32,
    pub added: u32,
    pub removed: u32,
}

/// Which comparison a rollback of the task's changes uses.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum AgentChangesView {
    /// Everything since the task started: against the commit then, or the user's uncommitted
    /// version of the file.
    #[default]
    SinceStart,
    /// The uncommitted files, as [`AgentChanges`] compares them; commits made since the start stay.
    Group,
    /// What the last turn changed, against the checkout as that turn started.
    LastTurn,
}

/// A task's uncommitted files and the commits made since it started.
#[derive(Clone, Debug, Default, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentChanges {
    /// Files changed against `HEAD`, less those changed before the task started and untouched since.
    pub uncommitted: Vec<AgentChange>,
    /// The `rel_path`s among `uncommitted` that are compared with, and roll back to, how the task
    /// found them: they had uncommitted edits then, and no commit made since changed them.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[specta(optional)]
    pub from_start: Vec<String>,
    /// The `rel_path`s among `uncommitted` whose rollback to `HEAD` also drops edits from before
    /// the task: they are still in the file, and the commits made since left them out.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[specta(optional)]
    pub drops_earlier_edits: Vec<String>,
    /// Commits from the task's start (exclusive) to `HEAD` (inclusive), newest first. Empty
    /// for tasks working in the project's own checkout.
    pub commits: Vec<AgentCommit>,
}

/// A file recorded as edited by a task from its own history, independent of Git status or checkpoint expiry.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentRecordedChange {
    pub path: IpcPath,
    pub rel_path: String,
    pub added: u32,
    pub removed: u32,
    /// True when the file's pre-task content is still available to view or diff.
    pub has_before: bool,
}

/// Authoritative choices for new tasks, independent of any running session's settings.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentModelCatalog {
    pub provider: String,
    pub config: Vec<AgentConfigOption>,
    pub thought_levels: BTreeMap<String, Vec<AgentConfigOption>>,
    pub refreshing: bool,
    pub refreshed_at_ms: Option<f64>,
    pub retry_at_ms: Option<f64>,
    pub error: Option<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentTaskOrganization {
    pub groups: Vec<AgentTaskGroup>,
    pub group_of: BTreeMap<String, String>,
    pub pinned: Vec<String>,
    pub order: BTreeMap<String, Vec<String>>,
}

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
pub struct AgentTaskGroup {
    pub id: String,
    pub name: String,
}

/// Streamed to the window that subscribed (`AgentManager::subscribe_as`).
#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(tag = "type", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum AgentEvent {
    Review {
        files: Vec<crate::review::AgentReviewFile>,
        /// The queue is full: from here on files the agent changes are left out of it. Said once
        /// until the turns under way end.
        #[serde(default, skip_serializing_if = "is_false")]
        #[specta(optional)]
        left_out: bool,
    },
    TaskOrganization {
        revision: u32,
        organization: Box<AgentTaskOrganization>,
    },
    /// A task was created or its metadata changed.
    Task {
        task: Box<AgentTask>,
    },
    Removed {
        id: String,
    },
    /// The task's conversation was cut to its first `length` entries (turns rolled back).
    Truncated {
        task: String,
        length: u32,
    },
    /// Entry `index` of `task` (of its subagent `subagent`) was added or replaced.
    Entry {
        task: String,
        subagent: Option<String>,
        index: u32,
        entry: AgentEntry,
    },
    /// Text was appended to entry `index` (an agent message or a thought): it read the first
    /// `from` UTF-16 units of its text when the previous event for it was sent.
    Append {
        task: String,
        subagent: Option<String>,
        index: u32,
        from: u32,
        text: String,
    },
    /// Text was appended to the output of tool entry `index`: it read the first `from` UTF-16
    /// units of its output when the previous event for it was sent. Any other change of the
    /// tool (status, title, diffs…) arrives as an `Entry`.
    ToolOutput {
        task: String,
        subagent: Option<String>,
        index: u32,
        from: u32,
        text: String,
    },
    /// An agent reported the usage limits of its account (shared by every task of `provider`).
    Limits {
        provider: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        task: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        model: Option<String>,
        limits: Vec<AgentLimit>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        plan: Option<String>,
    },
    /// A model lookup started or completed, including unsuccessful lookups.
    ModelCatalog {
        catalog: AgentModelCatalog,
    },
    /// The installed or configured agent providers changed.
    Providers,
    /// A swarm was created or its roster, plan or state changed.
    Swarm {
        swarm: Box<crate::swarm::AgentSwarm>,
    },
    /// A post was added to swarm `swarm`'s board.
    SwarmPost {
        swarm: String,
        post: crate::swarm::SwarmPost,
    },
    /// Swarm `swarm` was deleted with its coordinator.
    SwarmRemoved {
        swarm: String,
    },
    /// The task needs attention once (finished turn, explicit input, or failure).
    Attention {
        task: String,
        event_id: String,
        reason: AgentAttentionReason,
    },
    /// A transient notice from the agent (`session/update` with `sessionUpdate: "notice"`).
    Notice {
        task: String,
        severity: String,
        title: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[specta(optional)]
        description: Option<String>,
    },
    /// A subagent session's running turn stats (tokens per second, cache hit, context
    /// usage), each time its `usage_update` samples move. The task's own session reports
    /// them inside its `Task` event instead.
    TurnStats {
        task: String,
        session: Option<String>,
        stats: Box<AgentTurnStats>,
    },
}

pub use ide_core::settings::{AgentMcpServer, McpTransport};

/// Where an MCP server configuration is stored (`settings.toml` vs `.openidea/settings.toml`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum McpScope {
    User,
    Workspace,
}

/// A named environment variable or HTTP header for an MCP server.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct McpKeyValue {
    pub name: String,
    pub value: String,
}

/// One configured Model Context Protocol (MCP) server.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct McpServer {
    pub id: String,
    pub name: String,
    pub scope: McpScope,
    pub transport: McpTransport,
    pub enabled: bool,
    pub command: Option<String>,
    pub args: Vec<String>,
    pub env: Vec<McpKeyValue>,
    pub url: Option<String>,
    pub headers: Vec<McpKeyValue>,
    /// Agent provider ids this server is enabled for; empty means enabled for all agents.
    #[serde(default)]
    pub agents: Vec<String>,
    /// True when this Workspace server was added outside OpenIDEA and has not been approved yet.
    #[serde(default)]
    pub unapproved: bool,
    /// Parent agent plugin ID when this server is live-projected from an enabled agent plugin bundle.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub plugin_id: Option<String>,
    /// Display name of the parent agent plugin.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub plugin_name: Option<String>,
    /// Canonical MCP registry server identifier when installed from an MCP registry.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub registry_name: Option<String>,
    /// Normalized MCP registry base URL when installed from an MCP registry.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub registry_url: Option<String>,
}

/// Payload for creating or updating a user or workspace MCP server.
#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct McpServerInput {
    #[serde(default)]
    pub id: Option<String>,
    pub name: String,
    pub scope: McpScope,
    pub transport: McpTransport,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default)]
    pub command: Option<String>,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub env: Vec<McpKeyValue>,
    #[serde(default)]
    pub url: Option<String>,
    #[serde(default)]
    pub headers: Vec<McpKeyValue>,
    /// Agent provider ids this server is enabled for; empty means enabled for all agents.
    #[serde(default)]
    pub agents: Vec<String>,
    /// Canonical MCP registry server identifier when installed from an MCP registry.
    #[serde(default)]
    #[specta(optional)]
    pub registry_name: Option<String>,
    /// Normalized MCP registry base URL when installed from an MCP registry.
    #[serde(default)]
    #[specta(optional)]
    pub registry_url: Option<String>,
}

fn default_true() -> bool {
    true
}

pub use ide_core::settings::{
    AgentMemorySettings, AgentPluginEntryPolicy, AgentPluginSettings, AgentProviderMemoryPolicy, AgentSkillMode,
    AgentSkillPolicy, AutoMemoryMode,
};

/// Kind of discovered agent memory entry.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum AgentMemoryKind {
    /// Always-loaded instruction document (`AGENTS.md`, `CLAUDE.md`, `copilot-instructions.md`, `GEMINI.md`).
    #[default]
    Instruction,
    /// Path-scoped or conditional rule (`.claude/rules/*.md`, `*.instructions.md`, `.cursor/rules/*.mdc`).
    Rule,
    /// Agent-authored cross-session memory note (`MEMORY.md`, Claude topic files, Codex summaries, Hermes `USER.md`).
    AutoNote,
}

/// Which workspace, user, or CLI store a memory entry was discovered in.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum AgentMemorySource {
    /// Portable workspace instructions: `AGENTS.md`, `AGENTS.override.md`.
    #[default]
    Workspace,
    /// `CLAUDE.md`, `.claude/CLAUDE.md`, `CLAUDE.local.md`, `.claude/rules/**`.
    ClaudeWorkspace,
    /// `~/.claude/CLAUDE.md`, `~/.claude/rules/**`.
    ClaudeUser,
    /// `~/.claude/projects/<repo>/memory/**` (or custom `autoMemoryDirectory`).
    ClaudeAuto,
    /// `.github/copilot-instructions.md`, `.github/instructions/**/*.instructions.md`.
    GithubWorkspace,
    /// `~/.copilot/copilot-instructions.md`, `~/.copilot/instructions/**/*.instructions.md`.
    CopilotUser,
    /// `~/.codex/AGENTS.md`, `~/.codex/AGENTS.override.md`.
    CodexUser,
    /// `~/.codex/memories/**` / `~/.codex/memories_v2/**`.
    CodexAuto,
    /// `.cursor/rules/**/*.mdc`, `.cursorrules`.
    CursorWorkspace,
    /// `GEMINI.md`.
    GeminiWorkspace,
    /// `~/.gemini/GEMINI.md`.
    GeminiUser,
    /// `<hermes_profile>/memories/{MEMORY.md,USER.md}`.
    HermesAuto,
}

impl AgentMemorySource {
    /// True when the entry lives inside the current workspace and requires Workspace Trust.
    pub fn is_workspace(self) -> bool {
        matches!(
            self,
            Self::Workspace
                | Self::ClaudeWorkspace
                | Self::GithubWorkspace
                | Self::CursorWorkspace
                | Self::GeminiWorkspace
        )
    }

    /// True when the entry is an agent's learned cross-session auto-memory store.
    pub fn is_auto(self) -> bool {
        matches!(self, Self::ClaudeAuto | Self::CodexAuto | Self::HermesAuto)
    }
}

/// Which layer decided a provider's effective [`AutoMemoryMode`].
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum AgentMemoryOrigin {
    #[default]
    None,
    Session,
    Workspace,
    User,
    /// Configured directly in the agent's own native config file (e.g. `~/.hermes/config.yaml`).
    Native,
}

/// One discovered instruction file, rule file, or learned auto-memory note.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentMemoryEntry {
    /// Stable identifier (`"<source>::<rel_key>"`).
    pub id: String,
    pub title: String,
    pub description: String,
    pub kind: AgentMemoryKind,
    pub source: AgentMemorySource,
    /// Secondary sources whose symlink or `@AGENTS.md` import resolved to this same canonical file.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub also_in: Vec<AgentMemorySource>,
    /// Canonical file path on disk.
    pub path: IpcPath,
    /// Normalized path-scoping globs (`paths:` in Claude, `applyTo:` in Copilot, `globs:` in Cursor).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub paths: Vec<String>,
    /// Optional memory category (`user`, `feedback`, `project`, `reference`, `profile`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub category: Option<String>,
    /// Approximate prompt token cost (~4 chars/token).
    pub approx_tokens: u32,
    pub line_count: u32,
    pub byte_len: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub modified_ms: Option<f64>,
    /// True when OpenIDEA allows deleting or promoting-and-removing this file (auto-memory notes).
    pub writable: bool,
    pub valid: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub warnings: Vec<String>,
    /// Parent agent plugin ID when this rule/instruction is live-projected from an enabled agent plugin bundle.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub plugin_id: Option<String>,
    /// Display name of the parent agent plugin.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub plugin_name: Option<String>,
}

/// Live auto-memory status and capability summary for one agent family.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentAutoMemoryStatus {
    pub provider: String,
    pub label: String,
    pub mode: AutoMemoryMode,
    pub origin: AgentMemoryOrigin,
    /// Auto-memory modes this provider enforces (empty when the agent manages auto-memory itself).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub supported_modes: Vec<AutoMemoryMode>,
    /// True when changing the mode edits the agent's own global config (e.g. `~/.hermes/config.yaml`)
    /// rather than a project or per-session override.
    #[serde(default)]
    pub native_config_only: bool,
    pub note_count: u32,
    pub rollout_count: u32,
    pub approx_tokens: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub storage_path: Option<IpcPath>,
    pub supports_reset: bool,
}

/// Full catalog returned to Settings › Agents › Rules & Memory and the Composer `MemoryPicker`.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentMemoryCatalog {
    pub entries: Vec<AgentMemoryEntry>,
    pub providers: Vec<AgentAutoMemoryStatus>,
    pub workspace_trusted: bool,
}

/// Per-session auto-memory override stored on an [`AgentTask`] or automation.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(default, rename_all = "camelCase")]
pub struct AgentMemoryOverrides {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub auto_memory: Option<AutoMemoryMode>,
}

impl AgentMemoryOverrides {
    pub fn is_empty(&self) -> bool {
        self.auto_memory.is_none()
    }
}

/// Target format when creating a new memory or instruction file from Settings › Agents › Memory.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum AgentMemoryCreateTarget {
    /// `<workspace>/AGENTS.md` (or `~/.codex/AGENTS.md` in User scope).
    #[default]
    AgentsMd,
    /// `<workspace>/.claude/rules/<slug>.md` or `~/.claude/rules/<slug>.md`.
    ClaudeRule,
    /// `<workspace>/.github/instructions/<slug>.instructions.md` or `~/.copilot/instructions/<slug>.instructions.md`.
    CopilotInstruction,
    /// `<workspace>/.cursor/rules/<slug>.mdc`.
    CursorRule,
}

/// Payload for creating a new instruction or rule file.
#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct CreateAgentMemoryInput {
    pub scope: McpScope,
    pub target: AgentMemoryCreateTarget,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    #[specta(optional)]
    pub description: Option<String>,
    #[serde(default)]
    pub paths: Vec<String>,
    pub content: String,
}

/// Payload for promoting an auto-memory note into `AGENTS.md`.
#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct PromoteAgentMemoryInput {
    pub source_id: String,
    #[serde(default)]
    #[specta(optional)]
    pub heading: Option<String>,
    #[serde(default)]
    pub remove_source: bool,
}

/// Which CLI's own folders a skill was discovered in (Settings › Agents › Skills groups by it).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum AgentSkillSource {
    /// The project's `.agents/skills` and `.openidea/skills`.
    #[default]
    Workspace,
    /// The user's `~/.agents/skills` (what `npx skills add` fills).
    User,
    /// Contributed by an enabled OpenIDEA plugin (`[[contributes.skills]]`).
    Plugin,
    /// The project's `.claude/skills`.
    ClaudeWorkspace,
    /// `~/.claude/skills`.
    ClaudeUser,
    /// The project's `.github/skills` (Copilot's repository skills).
    GithubWorkspace,
    /// `~/.copilot/skills` and `~/.copilot/installed-plugins/*`.
    CopilotUser,
    /// The project's `.codex/skills`.
    CodexWorkspace,
    /// `~/.codex/skills`.
    CodexUser,
    /// The project's `.cursor/skills`.
    CursorWorkspace,
    /// `~/.cursor/skills`.
    CursorUser,
}

impl AgentSkillSource {
    /// Whether skills of this source are only read, never delivered by OpenIDEA: the CLI
    /// discovers them itself, so "off" holds only where the CLI supports a native disable.
    pub fn discovered(&self) -> bool {
        !matches!(self, Self::Workspace | Self::User | Self::Plugin)
    }
}

/// One discovered skill: a folder with a `SKILL.md`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentSkill {
    /// The frontmatter `name`, else the folder's name.
    pub name: String,
    pub description: String,
    /// Optional `argument-hint` from frontmatter, completed in the `/` menu.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hint: Option<String>,
    /// Canonical folder holding `SKILL.md` (symlinks resolved, so duplicates collapse).
    pub path: IpcPath,
    pub source: AgentSkillSource,
    /// Other skill roots whose symlinked entry resolved to this same canonical `path`.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub also_in: Vec<AgentSkillSource>,
    /// False when frontmatter sets `user-invocable: false` (omitted from `/` completion).
    #[serde(default = "default_true")]
    pub user_invocable: bool,
    /// True when frontmatter sets `disable-model-invocation: true` (defaults to `slashOnly`).
    #[serde(default)]
    pub disable_model_invocation: bool,
    /// True when frontmatter sets `context: fork` (passed through natively to supporting CLIs).
    #[serde(default)]
    pub context_fork: bool,
    /// Optional `paths` / `globs` patterns from frontmatter (passed through natively to supporting CLIs).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub paths: Vec<String>,
    /// The `SKILL.md` passes validation (`name` matches its folder, `description` present).
    pub valid: bool,
    /// What validation found (`name` mismatch, missing or over-long description…).
    pub warnings: Vec<String>,
    /// Parent agent plugin ID when this skill comes from an agent plugin bundle.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub plugin_id: Option<String>,
    /// Display name of the parent agent plugin.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub plugin_name: Option<String>,
}

/// A skill as Settings › Agents › Skills shows it: discovery plus the effective mode and
/// which layer decided it.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentSkillState {
    pub skill: AgentSkill,
    pub mode: AgentSkillMode,
    /// What set `mode`: a session override, the workspace, the user's settings, workspace
    /// trust, or nothing (the default `auto`).
    pub origin: AgentSkillOrigin,
}

/// Which layer decided a skill's [`AgentSkillState::mode`].
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum AgentSkillOrigin {
    #[default]
    None,
    Session,
    Workspace,
    User,
    /// An untrusted workspace's skills and policies may only turn skills off.
    Trust,
}

/// An external MCP configuration file discovered on disk (user CLI config or workspace file).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct McpExternalSource {
    /// Stable source identifier (e.g. `"copilot-cli"`, `"jetbrains-air"`, `"claude-code"`, `"cursor"`, `"workspace-mcp"`, `"vscode-mcp"`).
    pub id: String,
    /// Human-readable source label (e.g. `"GitHub Copilot CLI"`).
    pub label: String,
    /// Absolute path of the discovered configuration file.
    pub path: IpcPath,
    /// Suggested target scope when importing this source into OpenIDEA settings.
    pub suggested_scope: McpScope,
    /// Agent provider ID this external CLI reads natively (`Some("copilot")`, `Some("claude")`, `Some("cursor")`, or `None`).
    pub native_provider: Option<String>,
    /// Servers found inside this external configuration file (values omitted for safety; imported directly on the host).
    pub servers: Vec<McpDiscoveredServer>,
}

/// Summary of one server discovered inside an external MCP configuration file.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct McpDiscoveredServer {
    pub name: String,
    pub transport: McpTransport,
    pub enabled: bool,
    pub command: Option<String>,
    pub args: Vec<String>,
    pub url: Option<String>,
    /// Environment variable names declared on this server (values stay on the host).
    pub env_keys: Vec<String>,
    /// HTTP header names declared on this server (values stay on the host).
    pub header_keys: Vec<String>,
}

/// Which workspace, user, or CLI store an agent plugin bundle was discovered in.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum AgentPluginSource {
    /// `~/.copilot/installed-plugins/{<marketplace>,_direct}/*`.
    #[default]
    CopilotUser,
    /// `~/.claude/plugins/installed_plugins.json` & `~/.claude/plugins/cache/*`.
    ClaudeUser,
    /// `~/.codex/plugins/cache/*`.
    CodexUser,
    /// `~/.gemini/extensions/*`.
    GeminiUser,
}

/// Manifest format(s) recognized inside an agent plugin directory.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum AgentPluginFormat {
    /// Vendor-neutral Agent Plugins 1.0 / 1.1 (`plugin.json` with `$schema`).
    #[default]
    AgentPluginsV1,
    /// `.openidea/plugin.json`.
    OpenIdea,
    /// `.claude-plugin/plugin.json`.
    Claude,
    /// `.plugin/plugin.json`, `.github/plugin/plugin.json`, or legacy root `plugin.json`.
    Copilot,
    /// `.codex-plugin/plugin.json`.
    Codex,
    /// `gemini-extension.json`.
    GeminiExtension,
}

/// Which policy layer decided an [`AgentPluginState::enabled`] status.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum AgentPluginOrigin {
    /// Native harness configuration owns the enabled state.
    #[default]
    None,
    /// Locked `Off` because the workspace is untrusted.
    Trust,
    /// Locked `Off` until executable capabilities (stdio MCP / lifecycle hooks) are approved.
    Consent,
}

/// Data type of a plugin `userConfig` / `variables` / `settings` option.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum AgentPluginConfigFieldKind {
    #[default]
    String,
    Number,
    Boolean,
    Secret,
}

/// One configurable option declared by an agent plugin (`userConfig`, `variables`, or Gemini `settings`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentPluginConfigField {
    pub key: String,
    pub title: String,
    #[serde(default)]
    pub description: String,
    pub kind: AgentPluginConfigFieldKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub default_value: Option<String>,
    #[serde(default)]
    pub required: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub env_var: Option<String>,
    /// Current non-sensitive value (always empty when `kind == Secret`).
    #[serde(default)]
    pub value: String,
    /// True when a secret is stored in OS Keychain for this field.
    #[serde(default)]
    pub has_secret: bool,
}

/// Summary of components and executable capabilities bundled inside an agent plugin.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentPluginCapabilities {
    pub skill_count: u32,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub skill_names: Vec<String>,
    pub mcp_count: u32,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub mcp_names: Vec<String>,
    pub rule_count: u32,
    pub subagent_count: u32,
    pub command_count: u32,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub hook_files: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub stdio_commands: Vec<String>,
    /// Language server commands (`.lsp.json`, `lsp.json`, a manifest's `lspServers`) the agent starts.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub lsp_commands: Vec<String>,
    /// Commands the agent keeps running in the background (`monitors/monitors.json`, a manifest's `monitors`).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub monitor_commands: Vec<String>,
    /// Copilot extensions (JavaScript modules Copilot CLI runs with Node.js), by path in the plugin.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub extensions: Vec<String>,
    #[serde(default)]
    pub has_lsp: bool,
    #[serde(default)]
    pub has_canvas_or_app: bool,
    /// Harnesses that have native non-portable components (hooks, subagents, canvases/apps, LSP) in this bundle.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub native_harnesses: Vec<String>,
    /// Deterministic BLAKE3 hex digest of executable capabilities (`stdio_commands`, `lsp_commands`, `monitor_commands`, `extensions` and `hook_files` contents).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub capability_hash: Option<String>,
    #[serde(default)]
    pub requires_consent: bool,
}

/// One discovered agent plugin bundle on disk (or built-in).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentPlugin {
    pub id: String,
    pub name: String,
    pub display_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub version: Option<String>,
    pub description: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub author: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub homepage: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub repository: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub license: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub marketplace: Option<String>,
    pub source: AgentPluginSource,
    /// Scope this bundle is installed in. Native plugin folders and enablement config are
    /// resolved relative to this scope.
    pub scope: McpScope,
    /// Workspace whose native configuration owns this row's enablement (workspace scope only).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub workspace_root: Option<IpcPath>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub also_in: Vec<AgentPluginSource>,
    pub formats: Vec<AgentPluginFormat>,
    pub root_path: IpcPath,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub manifest_path: Option<IpcPath>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub readme_path: Option<IpcPath>,
    pub default_enabled: bool,
    pub approx_tokens: u32,
    pub capabilities: AgentPluginCapabilities,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub config_fields: Vec<AgentPluginConfigField>,
    pub valid: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub warnings: Vec<String>,
}

/// Resolved agent plugin state paired with its policy origin and consent status.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentPluginState {
    pub plugin: AgentPlugin,
    pub enabled: bool,
    pub origin: AgentPluginOrigin,
    /// True when executable stdio MCP / hook capabilities require user approval before enabling.
    pub consent_required: bool,
}

/// Summary of a configured or repository-discovered plugin marketplace.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentMarketplaceInfo {
    pub id: String,
    pub name: String,
    pub source: String,
    pub scope: McpScope,
    /// True when discovered from a harness-native marketplace/configuration file.
    pub discovered: bool,
}

/// Full catalog returned to Settings › Agents › Plugins.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentPluginCatalog {
    pub plugins: Vec<AgentPluginState>,
    pub marketplaces: Vec<AgentMarketplaceInfo>,
    pub projected_skills: u32,
    pub projected_mcp_servers: u32,
    pub projected_rules: u32,
}

/// One installable plugin entry listed inside a marketplace or repository.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentMarketplaceCandidate {
    pub name: String,
    pub display_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub version: Option<String>,
    pub description: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub author: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub marketplace: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub icon_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub icon_dark_url: Option<String>,
    /// Source spec to pass to preview (`"owner/repo[/subpath][@ref]"` or local directory path).
    pub source_spec: String,
    pub subpath: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub keywords: Vec<String>,
    pub already_installed_user: bool,
    pub already_installed_workspace: bool,
}

/// Result of browsing a marketplace (`owner/repo`, local marketplace path, or direct plugin repo).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentMarketplaceBrowseResult {
    pub source: String,
    pub marketplace_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub owner: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub repo: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub git_ref: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub tree_sha: Option<String>,
    pub candidates: Vec<AgentMarketplaceCandidate>,
}

/// Whether a previewed plugin can be installed for one harness, and where it is already installed.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentPluginInstallTarget {
    pub harness: String,
    pub supported: bool,
    /// Why the harness cannot install this plugin.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub reason: Option<String>,
    /// Whether this harness can enable the plugin for just one workspace.
    pub workspace_supported: bool,
    /// This harness already records the plugin for the user / for the current workspace.
    pub installed_user: bool,
    pub installed_workspace: bool,
    /// The harness store already holds this plugin version's folder, so installing replaces it.
    pub overwrite_required: bool,
}

/// Security and capability preview of an agent plugin bundle before installation.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentPluginPreview {
    /// `"github"` or `"local"`.
    pub source_kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub owner: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub repo: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub git_ref: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub tree_sha: Option<String>,
    /// Pinned commit SHA from preview when `source_kind == "github"`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub commit_sha: Option<String>,
    #[serde(default)]
    pub subpath: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub local_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub marketplace: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub marketplace_source: Option<String>,
    pub name: String,
    pub display_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub version: Option<String>,
    pub description: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub icon_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub icon_dark_url: Option<String>,
    pub formats: Vec<AgentPluginFormat>,
    pub capabilities: AgentPluginCapabilities,
    pub files: Vec<crate::skill_installer::RemoteSkillFile>,
    pub scan_warnings: Vec<crate::skill_installer::SkillScanWarning>,
    /// Per-harness install eligibility and existing installs for this plugin and marketplace.
    pub targets: Vec<AgentPluginInstallTarget>,
}

/// Request payload to install a previewed agent plugin into a selected harness's native plugin directory.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct InstallAgentPluginRequest {
    /// `"github"` or `"local"`.
    pub source_kind: String,
    #[serde(default)]
    #[specta(optional)]
    pub owner: Option<String>,
    #[serde(default)]
    #[specta(optional)]
    pub repo: Option<String>,
    #[serde(default)]
    #[specta(optional)]
    pub git_ref: Option<String>,
    /// Pinned root tree SHA from preview when `source_kind == "github"`.
    #[serde(default)]
    #[specta(optional)]
    pub tree_sha: Option<String>,
    /// Pinned commit SHA from preview when `source_kind == "github"`.
    #[serde(default)]
    #[specta(optional)]
    pub commit_sha: Option<String>,
    #[serde(default)]
    pub subpath: String,
    #[serde(default)]
    #[specta(optional)]
    pub local_path: Option<String>,
    #[serde(default)]
    #[specta(optional)]
    pub marketplace: Option<String>,
    #[serde(default)]
    #[specta(optional)]
    pub marketplace_source: Option<String>,
    pub scope: McpScope,
    /// Native harness the plugin is installed for (`claude`, `copilot`, `codex`, or `gemini`).
    pub harness: String,
    #[serde(default)]
    pub approve_capabilities: bool,
    /// The preview's `capabilityHash` the user approved; the install is refused if the installed
    /// folder resolves to different executable capabilities.
    #[serde(default)]
    #[specta(optional)]
    pub approved_capability_hash: Option<String>,
    #[serde(default)]
    pub confirm_warnings: bool,
    #[serde(default)]
    pub overwrite: bool,
}

/// Selection of one server from an external MCP configuration source to import.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct McpImportSelection {
    pub source_id: String,
    pub name: String,
}

/// One tool advertised by an MCP server during `tools/list`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct McpToolSummary {
    pub name: String,
    pub description: Option<String>,
    /// The group the IDE's own server lists the tool under (Settings › Exposed IDE Tools).
    #[serde(default)]
    pub category: Option<String>,
    /// Turned off in the IDE's own server's settings: not listed to clients.
    #[serde(default)]
    pub disabled: bool,
}

/// Result of testing/probing an MCP server (`initialize` + `tools/list`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct McpProbeResult {
    pub ok: bool,
    pub server_name: Option<String>,
    pub server_version: Option<String>,
    pub protocol_version: Option<String>,
    pub tools: Vec<McpToolSummary>,
    pub duration_ms: u32,
    pub error: Option<String>,
}

/// Payload for creating a custom ACP agent, or an instance of built-in `base` (which
/// launches as its base does when `command` is empty); the id becomes the
/// `<config>/agents/<id>.toml` file name.
#[derive(Clone, Debug, Deserialize, Type)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CustomAgentInput {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub base: Option<String>,
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub env: BTreeMap<String, String>,
    /// SVG or PNG files on the machine that runs the agent, shown as its logo.
    #[serde(default)]
    #[specta(optional)]
    pub icon: Option<String>,
    #[serde(default)]
    #[specta(optional)]
    pub icon_dark: Option<String>,
}

/// What importing one entry of a JetBrains `acp.json` file did.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AcpImportOutcome {
    /// The `agent_servers` key the entry was imported from.
    pub name: String,
    /// The id its agent file would get (also when skipped).
    pub id: String,
    pub saved: bool,
    /// Why the entry was skipped; empty when it was saved.
    #[serde(default)]
    pub reason: String,
}

/// What accepting a worktree task's changes copied into the local checkout.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentAcceptOutcome {
    /// Relative paths copied into the checkout (uncommitted), including ones already identical.
    pub accepted: Vec<String>,
    /// Files left alone because the checkout has its own edits to them.
    pub skipped: Vec<AgentAcceptSkipped>,
}

/// A file accept left alone, with why.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct AgentAcceptSkipped {
    pub path: String,
    pub reason: String,
}
