//! Coding agents (Claude Code, Codex, Gemini CLI…) driven over the Agent Client Protocol.
//!
//! A task is one agent conversation, working in its own git worktree or in the project
//! checkout. Each task runs its agent's ACP server as a child process (newline-delimited
//! JSON-RPC over stdio), folds `session/update` notifications into a timeline, and streams
//! timeline and status changes to the subscribed window. Tasks are saved under the
//! project's store directory and survive restarts; the agent session is reloaded on the
//! next prompt when the agent supports `session/load`.

mod acp;
mod async_questions;
mod attachments;
pub mod automation;
mod backend_changes;
mod background;
mod catalogs;
mod checkpoint_retention;
mod cli_update;
mod config;
mod conversation;
mod elicitation;
mod external;
mod frontmatter;
mod handoff;
pub mod hermes;
mod images;
pub mod machines;
pub mod mcp;
pub mod mcp_registry;
pub mod memory;
mod model;
mod model_services;
mod native;
mod node_runtime;
pub mod observability;
pub mod plugins;
mod provider;
mod quota;
pub mod registry;
pub mod review;
mod search;
pub mod security;
mod shell;
pub mod skill_installer;
pub mod skills;
pub mod statusline;
pub mod swarm;
mod swarm_mcp;
mod timeline;
mod tool_diff;
mod turn_stats;
mod worktree;

pub use automation::*;
pub use catalogs::AgentCatalogs;
pub use cli_update::{AgentCliInstallResult, AgentCliOffer, AgentCliUpdateResult};
pub use external::{ExternalSession, SessionScope, SessionWorktree};
pub use mcp_registry::{
    DEFAULT_MCP_REGISTRY_URL, McpRegistryInputField, McpRegistryInputKind, McpRegistryInstallOption, McpRegistryPage,
    McpRegistryServer, OFFICIAL_MCP_REGISTRY_URL,
};
pub use model::*;
pub use observability::*;
pub use provider::{LoginLaunch, gh_authenticated_accounts, gh_login_launch};
pub use search::{
    AgentHistorySearchResult, AgentSearchHighlight, AgentSearchHit, AgentSearchHitKind, AgentSearchTaskResult,
};
pub use skill_installer::{
    InstallRemoteSkillRequest, RemoteSkillBrowseResult, RemoteSkillCandidate, RemoteSkillFile, RemoteSkillPreview,
    SkillScanWarning, SkillScanWarningKind,
};
pub use worktree::{canonical_repo_root, file_version};

use conversation::{Conversation, SavedSubagent, Session};
use ide_core::{IdeError, IdeResult, IpcPath, error::ErrorKind};
use ide_jsonrpc::{Framing, Handler, Peer, RpcError, codes};
use ide_vcs::Repo;
use parking_lot::{Mutex, RwLock};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::borrow::Cow;
use std::collections::hash_map::DefaultHasher;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet, VecDeque};
use std::hash::Hasher;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Weak};
use std::time::Duration;

/// Resolves agent `id`'s interactive sign-in command without an open project.
pub fn login_launch_without_project(
    custom_agents_dir: Option<&Path>,
    secrets: Option<&dyn EnvSecrets>,
    cwd: &Path,
    id: &str,
) -> IdeResult<LoginLaunch> {
    login_launch_without_project_and_host(custom_agents_dir, secrets, cwd, id, None)
}

/// Resolves agent `id`'s interactive sign-in command without an open project, optionally
/// targeting a GitHub Enterprise host.
pub fn login_launch_without_project_and_host(
    custom_agents_dir: Option<&Path>,
    secrets: Option<&dyn EnvSecrets>,
    cwd: &Path,
    id: &str,
    enterprise_host: Option<&str>,
) -> IdeResult<LoginLaunch> {
    let spec = provider::load(custom_agents_dir, secrets)
        .into_iter()
        .find(|p| p.id == id)
        .ok_or_else(|| IdeError::not_found(format!("unknown agent '{id}'")))?;
    spec.login_launch_with_host(cwd, None, enterprise_host)
}

/// The account Claude Code agent `id` is signed in to, without an open project; `None` when unknown.
pub fn claude_auth_status_without_project(
    custom_agents_dir: Option<&Path>,
    secrets: Option<&dyn EnvSecrets>,
    cwd: &Path,
    id: &str,
) -> Option<ClaudeAuthStatus> {
    let mut specs = provider::load(custom_agents_dir, secrets);
    if let Some(store) = secrets {
        model_services::attach(store, &mut specs);
    }
    specs.into_iter().find(|p| p.id == id)?.claude_auth_status(cwd)
}

/// The built-in agent `id` is an instance of, or `id` itself, outside a project.
pub fn base_provider_id_without_project(custom_agents_dir: Option<&Path>, id: &str) -> String {
    let specs = provider::load(custom_agents_dir, None);
    specs.iter().find(|p| p.id == id).map_or(id, |p| p.base_id()).to_owned()
}

/// Queries Copilot's default CLI sign-in status alongside authenticated `gh` accounts.
pub async fn copilot_auth_status_with(
    custom_agents_dir: Option<&Path>,
    secrets: Option<&dyn EnvSecrets>,
    cwd: &Path,
) -> CopilotAuthStatus {
    let copilot_spec = provider::load(custom_agents_dir, secrets).into_iter().find(|p| p.id == "copilot");
    copilot_auth_status_for(copilot_spec, cwd).await
}

async fn copilot_auth_status_for(copilot_spec: Option<provider::ProviderSpec>, cwd: &Path) -> CopilotAuthStatus {
    let cwd_buf = cwd.to_path_buf();
    let cli_fut = async move {
        let spec = copilot_spec?;
        native::copilot::probe_auth_status(spec, cwd_buf).await
    };
    let gh_fut = tokio::task::spawn_blocking(provider::gh_authenticated_accounts);
    let (cli, gh) = tokio::join!(cli_fut, gh_fut);
    let (gh_installed, gh_accounts) = gh.unwrap_or((false, Vec::new()));
    match cli {
        Some(cli) => CopilotAuthStatus {
            authenticated: cli.authenticated,
            login: cli.login,
            auth_type: cli.auth_type,
            status_message: cli.status_message,
            gh_installed,
            gh_accounts,
        },
        None => CopilotAuthStatus { gh_installed, gh_accounts, ..CopilotAuthStatus::default() },
    }
}

/// Receives the events of one project's tasks.
pub type AgentSink = Arc<dyn Fn(AgentEvent) + Send + Sync>;

/// Returns the active command execution security policy for the project.
pub type SecurityHook = Arc<dyn Fn() -> ide_core::settings::AgentSecuritySettings + Send + Sync>;

/// Returns the user's choice of the approvals new tasks start with.
pub type NewTaskApprovalsHook = Arc<dyn Fn() -> ide_core::settings::NewTaskApprovals + Send + Sync>;

/// Checks whether a canonical Git repository root is trusted before creating a worktree in it.
pub type RepoTrustHook = Arc<dyn Fn(&Path) -> bool + Send + Sync>;

/// Re-checks persisted workspace/repo trust right before a scheduled turn dispatches (including
/// when popped from `AgentTask::queue` after waiting behind an active turn).
pub type DispatchTrustHook = Arc<dyn Fn(&Path, Isolation) -> Result<(), String> + Send + Sync>;

/// Notified when a queued scheduled turn is blocked at dispatch time (e.g. Restricted Mode or
/// unconfirmed approval ceiling) so the host can pause the owning schedule and surface why.
pub type ScheduledBlockedHook = Arc<dyn Fn(&ScheduledTurnMeta, &str) + Send + Sync>;

/// Returns the roots of the project's workspace an agent may work in: the project and the
/// attached projects the user trusts.
pub type WorkspaceRootsHook = Arc<dyn Fn() -> Vec<PathBuf> + Send + Sync>;

/// Returns the project's git executable (`None`: the default), which the tasks' git runs.
pub type GitExecutableHook = Arc<dyn Fn() -> Option<PathBuf> + Send + Sync>;
/// Whether the project's Git integration is on (Settings › Version Control › Git).
pub type GitEnabledHook = Arc<dyn Fn() -> bool + Send + Sync>;
/// Returns the project's already-discovered Git repositories (with project exclusions and VCS
/// Directory Mappings applied) when `cwd` matches the project root and initial discovery has
/// finished; `None` lets `ide-agent` fall back to filesystem discovery.
pub type ReposHook = Arc<dyn Fn(&Path) -> Option<ide_vcs::Repos> + Send + Sync>;
pub use backend_changes::WorkingCopyHook;

/// Returns the user's transient network retry window and cold-reopen recovery policy.
pub type RecoverySettingsHook = Arc<
    dyn Fn() -> (ide_core::settings::NetworkRetryWindow, ide_core::settings::ResumeInterruptedPolicy) + Send + Sync,
>;

/// Returns how long an idle resumable agent stays alive after its turn (`None`: never release on idle).
pub type IdleReleaseHook = Arc<dyn Fn() -> Option<Duration> + Send + Sync>;

type NetworkProbeFn = dyn Fn(&str) -> bool + Send + Sync;

const NETWORK_PROBE_INITIAL_MS: u64 = 5_000;
const NETWORK_PROBE_MAX_MS: u64 = 60_000;
const MAX_NETWORK_RESUMES_PER_TURN: u32 = 2;
const MAX_AUTO_RESUMES_PER_WINDOW: usize = 3;
const AUTO_RESUME_SLIDING_WINDOW_MS: f64 = 5.0 * 60_000.0;
const MAX_CONCURRENT_AUTO_RESUMES: usize = 3;

/// Entry changes are batched for this long before they are sent.
const FLUSH_DELAY: Duration = Duration::from_millis(40);
/// A save asked for with `persist_soon` waits this long for others to join it.
const SAVE_DELAY: Duration = Duration::from_millis(250);
/// Updates that arrive this late after `session/load` returns are still replayed history.
const REPLAY_GRACE: Duration = Duration::from_millis(300);
/// Upper bound on waiting for `session/close` before stopping the agent process.
const SESSION_CLOSE_TIMEOUT: Duration = if cfg!(test) { Duration::from_millis(500) } else { Duration::from_secs(2) };
/// Agents whose recorded sessions can become tasks (import, fork).
const RECORDED_SESSION_AGENTS: [&str; 4] = ["claude", "codex", "copilot", "jcode"];
/// Agents that open a sign-in page in the browser as soon as they start signed out: listing
/// sessions starts them only once this project used or probed them.
const SIGN_IN_ON_START_AGENTS: [&str; 1] = ["gemini"];
/// Notifications are delivered on their own thread: the last `session/update`s of a turn
/// can trail its `session/prompt` response by this much.
const TURN_GRACE: Duration = Duration::from_millis(100);

/// Cursor ACP streams a failed model request as the turn's last reply line and ends the turn
/// normally: `Error: RetriableError: [resource_exhausted] Error`, `… Connection stalled`, ….
const CURSOR_RETRIABLE_ERROR: &str = "Error: RetriableError:";
const CURSOR_RETRY_DELAYS: [Duration; 3] = [Duration::from_secs(5), Duration::from_secs(15), Duration::from_secs(30)];
/// A session open can arrive before the agent finishes activating its plugins and MCP
/// servers (OpenCode: "Location plugins did not finish activating"). That is a transient
/// startup race. The window bounds the session-open requests and the waits between them.
const WARMUP_WINDOW: Duration = Duration::from_secs(30);
/// First wait before retrying a session open the agent answered with "still starting up".
const WARMUP_DELAY: Duration = Duration::from_millis(500);
/// Backoff cap between those startup retries.
const WARMUP_MAX_DELAY: Duration = Duration::from_secs(4);
/// Backoff delays before retrying a Codex `session/load` that failed with
/// `already has an active writer` (for example while a previous `codex app-server`
/// is still shutting down or another idle local task just released the thread).
const WRITER_CONFLICT_RETRY_DELAYS: [Duration; 3] =
    [Duration::from_millis(150), Duration::from_millis(300), Duration::from_millis(600)];
const STDERR_LINES: usize = 20;
/// An agent idle this long after its turn is stopped when it can reload its session
/// (`session/load`): the next message starts it again where it left off.
const IDLE_RELEASE: Duration = Duration::from_secs(5 * 60);
/// Updates of a session's state rather than its conversation.
const SESSION_STATE: [&str; 6] = [
    "session_info_update",
    "config_option_update",
    "current_mode_update",
    "available_commands_update",
    "usage_update",
    "prompt_suggestions_update",
];
/// A native agent's own update: it is about to retry a failed API request (see [`AgentRetry`]).
pub(crate) const RETRY_UPDATE: &str = "openidea_retry";
/// A native agent's own update: the usage limits of its account (see [`AgentLimit`]).
pub(crate) const LIMITS_UPDATE: &str = "openidea_limits";
/// A native agent's own update: the background tasks its session runs
/// (see [`TaskState::background_tasks`]).
pub(crate) const BACKGROUND_TASKS_UPDATE: &str = "openidea_background_tasks";
/// Marks a background task that keeps its task `Running`: a subagent whose end is always reported.
pub(crate) const CHILD_SESSION: &str = "childSession";
/// The file a background task's output goes to; null until the agent reports it.
pub(crate) const OUTPUT_PATH: &str = "outputPath";
/// A native agent's own update: the `tokens` (see [`AgentTokens`]) used since its last one.
pub(crate) const TOKENS_UPDATE: &str = "openidea_tokens";
/// A native agent's own update: the `subagentTypes` its session can start (see [`AgentSubagentType`]).
pub(crate) const SUBAGENT_TYPES_UPDATE: &str = "openidea_subagent_types";
/// A turn the agent started on its own (for example, on a background wake) began or ended.
pub(crate) const SESSION_STATE_UPDATE: &str = "openidea_session_state";
/// A native agent's diagnostic, including warnings emitted before a session exists.
pub(crate) const WARNING_NOTIFICATION: &str = "_openidea/warning";
/// The agent took a steered message (`{ sessionId, id }`) that waited for it into its turn.
pub(crate) const STEER_TAKEN_NOTIFICATION: &str = "_openidea/steer_taken";
/// The agent dropped a steered message (`{ sessionId, id }`) that waited for it.
pub(crate) const STEER_DROPPED_NOTIFICATION: &str = "_openidea/steer_dropped";
/// Asks the agent to take the steered message `id` that waits for it at once.
const STEER_NOW_METHOD: &str = "_openidea/steer_now";
/// Small UTF-8 referenced files up to this size are embedded in the prompt when the agent
/// requests `embeddedContext`. Larger files (CSVs, Markdown, logs, large sources) are sent as
/// `resource_link` references with `mimeType` and `size` so coding agents inspect them on demand.
const MAX_EMBED: u64 = 32 * 1024;
/// Maximum audio file size inlined as an ACP `audio` block when `promptCapabilities.audio` is advertised.
const MAX_AUDIO_INLINE_BYTES: u64 = 10 * 1024 * 1024;
/// Maximum PDF size inlined as an ACP `resource` blob when native document support is advertised;
/// larger PDFs stay `resource_link` so agent tools can paginate them on disk.
const MAX_DOCUMENT_INLINE_BYTES: u64 = 10 * 1024 * 1024;
/// How long a probe waits for the agent to answer `initialize`.
const PROBE_TIMEOUT: Duration = Duration::from_secs(30);
/// How long the session import waits for an ACP agent to start and list its sessions.
const SESSION_LIST_TIMEOUT: Duration = Duration::from_secs(10);
/// Upper bound on one ACP `session/delete`.
const SESSION_DELETE_TIMEOUT: Duration = if cfg!(test) { Duration::from_millis(500) } else { Duration::from_secs(5) };
/// How long a scheduled turn waits for the agent to apply a setting. A Send Later or `/loop`
/// message stays claimed until its settings are in place, and Send Now refuses while it is.
const SCHEDULED_CONFIG_TIMEOUT: Duration =
    if cfg!(test) { Duration::from_millis(500) } else { Duration::from_secs(30) };
/// Pages of `session/list` read from one agent.
const SESSION_LIST_PAGES: usize = 10;
/// How long deleting a task waits for its agent to exit before removing the worktree.
const EXIT_WAIT: Duration = Duration::from_secs(5);
/// How long a background or pre-idle-release `_openidea/context_usage` snapshot may wait before
/// giving up so closing an idle agent can never stall indefinitely.
const CONTEXT_USAGE_SNAPSHOT_TIMEOUT: Duration = Duration::from_secs(3);
/// Change lists can each open several Git pipes; leave room for interactive VCS operations.
const MAX_CHANGE_READS: usize = 4;
const MAX_BATCH_TARGETS: usize = 8;
/// Bounded ring of watched filesystem/VCS events retained for incremental live turn previews.
const MAX_TRACKED_FS_EVENTS: usize = 512;
/// Above this many dirty paths since the last preview refresh, fall back to a full turn scan.
const SCOPED_PREVIEW_PATH_LIMIT: usize = 128;

#[derive(Clone, Debug)]
enum WatchedChange {
    Paths(Vec<PathBuf>),
    RepoRoot(PathBuf),
    FullRescan,
}

#[derive(Debug, Default)]
struct FsChangeLog {
    attached: bool,
    seq: u64,
    base_seq: u64,
    events: VecDeque<(u64, WatchedChange)>,
}

#[derive(Debug, PartialEq, Eq)]
enum WatchedDelta {
    Unwatched,
    Clean,
    Scoped { seq: u64, paths: Vec<PathBuf>, repo_roots: Vec<PathBuf> },
    FullRescan { seq: u64 },
}

impl FsChangeLog {
    fn set_attached(&mut self, attached: bool) {
        if self.attached != attached {
            self.attached = attached;
            self.seq = self.seq.wrapping_add(1);
            self.base_seq = self.seq;
            self.events.clear();
        }
    }

    fn record(&mut self, change: WatchedChange) -> u64 {
        self.seq = self.seq.wrapping_add(1);
        self.events.push_back((self.seq, change));
        while self.events.len() > MAX_TRACKED_FS_EVENTS {
            self.events.pop_front();
            self.base_seq = self.events.front().map_or(self.seq, |(s, _)| *s);
        }
        self.seq
    }

    fn since(&self, last_seq: u64) -> WatchedDelta {
        if !self.attached {
            return WatchedDelta::Unwatched;
        }
        if last_seq >= self.seq {
            return WatchedDelta::Clean;
        }
        if last_seq < self.base_seq {
            return WatchedDelta::FullRescan { seq: self.seq };
        }
        let mut paths = Vec::new();
        let mut seen_paths = HashSet::new();
        let mut repo_roots = Vec::new();
        let mut seen_roots = HashSet::new();
        for (seq, ev) in &self.events {
            if *seq <= last_seq {
                continue;
            }
            match ev {
                WatchedChange::FullRescan => return WatchedDelta::FullRescan { seq: self.seq },
                WatchedChange::RepoRoot(root) => {
                    if seen_roots.insert(root.clone()) {
                        repo_roots.push(root.clone());
                    }
                }
                WatchedChange::Paths(batch) => {
                    for path in batch {
                        if seen_paths.insert(path.clone()) {
                            paths.push(path.clone());
                            if paths.len() > SCOPED_PREVIEW_PATH_LIMIT {
                                return WatchedDelta::FullRescan { seq: self.seq };
                            }
                        }
                    }
                }
            }
        }
        if paths.is_empty() && repo_roots.is_empty() {
            return WatchedDelta::Clean;
        }
        WatchedDelta::Scoped { seq: self.seq, paths, repo_roots }
    }
}

/// Whether `path` can alter Git ignore rules or repository metadata beyond a single worktree file.
fn is_git_or_ignore_path(path: &Path) -> bool {
    path.components().any(|c| c.as_os_str() == ".git")
        || path
            .file_name()
            .and_then(|n| n.to_str())
            .is_some_and(|name| matches!(name, ".gitignore" | ".gitmodules" | ".gitattributes" | ".ignore"))
}

/// How turn-end change detection (`review_turn(false)` / `record_turn_changes`) can scan a Git checkout.
pub(crate) enum TurnEndScanPlan {
    /// Watched local checkout with no unreported writers, no watched changes, and an unchanged cursor.
    CleanEmpty,
    /// Watched local checkout where only `paths` and `repo_roots` need incremental Git status.
    Scoped {
        live_end: BTreeMap<String, worktree::Stamp>,
        committed: BTreeMap<String, BTreeSet<String>>,
        paths: Vec<PathBuf>,
        repo_roots: Vec<PathBuf>,
    },
    /// Fall back to a full checkout scan across all repositories.
    Full,
}

/// Incremental working-tree snapshot state for the currently running turn's live previews.
struct PreviewCursor {
    turn: Arc<worktree::TurnStart>,
    last_fs_seq: u64,
    live_end: BTreeMap<String, worktree::Stamp>,
    committed: BTreeMap<String, BTreeSet<String>>,
}

/// Whether `cwd` is the watched project root and not a subdirectory inside a larger outer Git
/// repository (whose sibling directories sit outside the project watcher).
fn is_watched_local_root(project_root: &Path, cwd: &Path) -> bool {
    let canon_proj = ide_core::canonicalize(project_root).unwrap_or_else(|_| project_root.to_path_buf());
    let canon_cwd = ide_core::canonicalize(cwd).unwrap_or_else(|_| cwd.to_path_buf());
    if canon_cwd != canon_proj {
        return false;
    }
    !canon_proj.ancestors().skip(1).any(|dir| dir.join(".git").exists())
}

/// The agent tasks of one project.
pub struct AgentManager {
    shared: Arc<Shared>,
    tasks: Arc<RwLock<HashMap<String, Arc<Task>>>>,
    swarms: swarm::Swarms,
    catalog_generation: AtomicU64,
    organization: Mutex<()>,
}

/// A live local OS process owned by a task in an [`AgentManager`].
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AgentProcess {
    pub pid: u32,
    pub task_id: String,
    pub provider_id: String,
    pub provider_name: String,
    pub title: String,
    pub project_root: Option<PathBuf>,
}

pub struct AgentPaths {
    pub project_root: PathBuf,
    /// One `<task id>.json` per task.
    pub store_dir: PathBuf,
    /// Parent of the tasks' worktrees.
    pub worktrees_dir: PathBuf,
    /// Settings each agent offered last time (shared by all projects), and its commands per project.
    pub models_file: PathBuf,
    /// Host-local npm prefixes for the IDE's built-in agent CLI installs.
    pub cli_dir: PathBuf,
    /// Shared by every project/window on this backend.
    pub catalogs: Arc<AgentCatalogs>,
    /// User-defined agents, one `<id>.toml` each (`name`, `command`, `args`, `env`).
    pub custom_agents_dir: Option<PathBuf>,
    /// The user's home: its `.claude` holds their own skills and commands.
    pub home_dir: Option<PathBuf>,
    /// Where the values of the agent files' environment variables are kept; without it they stay in the files.
    pub env_secrets: Option<Arc<dyn EnvSecrets>>,
}

impl AgentPaths {
    pub(crate) fn provider_specs(&self) -> Vec<provider::ProviderSpec> {
        self.specs_with_env(self.env_secrets.as_deref())
    }

    fn specs_with_env(&self, secrets: Option<&dyn EnvSecrets>) -> Vec<provider::ProviderSpec> {
        let mut specs = provider::load(self.custom_agents_dir.as_deref(), secrets);
        if let Some(store) = secrets {
            model_services::attach(store, &mut specs);
        }
        for spec in &mut specs {
            // An instance launching its base's command shares the base's managed install.
            let base = spec.base_id().to_owned();
            if (spec.source == AgentSource::Builtin || spec.base.is_some())
                && let Some(pkg) = cli_update::package(&base)
                && let Some(builtin) = provider::builtin_spec(&base)
                && spec.command == builtin.command
                && let Some(link) = cli_update::managed_cli(&self.cli_dir.join(&base), pkg, &spec.command)
            {
                spec.managed_cli = link.to_str().map(str::to_owned);
            }
        }
        specs
    }
}

pub use ide_ai::SecretStore as EnvSecrets;

/// Starts the ACP server of a provider in a directory, speaking to `client`.
type Connector = Arc<
    dyn Fn(&provider::ProviderSpec, &Path, Arc<dyn Handler>, Box<dyn Fn(String) + Send + Sync>) -> std::io::Result<Peer>
        + Send
        + Sync,
>;

/// Returns the configured MCP servers (User and Workspace) for this project.
pub type McpServersFn = dyn Fn() -> Vec<McpServer> + Send + Sync;

/// Gets the MCP servers ready for a session about to start, such as their sign-ins.
pub type McpPrepareFn = dyn Fn() -> std::pin::Pin<Box<dyn Future<Output = ()> + Send>> + Send + Sync;

/// Returns the executable of the running built-in MCP server, if any.
pub type McpExecutableFn = dyn Fn() -> Option<PathBuf> + Send + Sync;

/// The `[agents.skills.<name>]` policies a session resolves against: the user's (global
/// `settings.toml`), the workspace's (`.openidea/settings.toml`), and whether the workspace
/// is trusted (an untrusted one can only turn skills off).
#[derive(Clone, Debug)]
pub struct SkillsPolicy {
    pub user: BTreeMap<String, AgentSkillPolicy>,
    pub workspace: BTreeMap<String, AgentSkillPolicy>,
    pub workspace_trusted: bool,
    /// All workspace folders (the project root plus any multi-repo workspace members).
    pub workspace_roots: Vec<PathBuf>,
    /// Validated `<dir>` folders contributed by live OpenIDEA plugins (`[[contributes.skills]]`).
    pub plugin_dirs: Vec<PathBuf>,
    /// Non-ignored `SKILL.md` file paths surfaced by the project file index, enabling discovery
    /// of deeply nested workspace skills beyond the 2-level direct directory walk.
    pub indexed_skill_files: Vec<PathBuf>,
}

impl Default for SkillsPolicy {
    fn default() -> Self {
        Self {
            user: BTreeMap::new(),
            workspace: BTreeMap::new(),
            workspace_trusted: true,
            workspace_roots: Vec::new(),
            plugin_dirs: Vec::new(),
            indexed_skill_files: Vec::new(),
        }
    }
}

/// Returns the skill policies for this project.
pub type SkillsPolicyFn = dyn Fn() -> SkillsPolicy + Send + Sync;

/// Returns the memory policies for this project.
pub type MemoryPolicyFn = dyn Fn() -> memory::MemoryPolicy + Send + Sync;

/// Returns the agent plugin policies for this project.
pub type PluginsPolicyFn = dyn Fn() -> plugins::PluginsPolicy + Send + Sync;

/// Invoked when a provider's cached usage limits change or are cleared.
pub type LimitsChangedHook = Arc<dyn Fn(&str) + Send + Sync>;

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct CopilotBinaryKey {
    command: String,
    github_account: Option<String>,
    modified: Option<std::time::SystemTime>,
    len: Option<u64>,
}

type TaskRegistry = RwLock<HashMap<String, Arc<Task>>>;

/// A [`AgentManager::providers`] listing in progress, which later callers wait for.
type ProvidersFlight = Arc<(Mutex<Option<Vec<AgentProvider>>>, parking_lot::Condvar)>;

#[derive(Default)]
struct ProviderLimits {
    revision: u64,
    last_read: Option<std::time::Instant>,
    generation: u64,
    windows: Vec<AgentLimit>,
    /// Task/model-scoped reports were sent; clearing must reach them too.
    scoped: bool,
}

struct Shared {
    review: review::Queue,
    _checkpoint_store: Option<checkpoint_retention::StoreLease>,
    providers_flight: Mutex<Option<ProvidersFlight>>,
    paths: AgentPaths,
    runtime: tokio::runtime::Handle,
    connector: Connector,
    sinks: RwLock<HashMap<String, AgentSink>>,
    security: RwLock<Option<SecurityHook>>,
    new_task_approvals: RwLock<Option<NewTaskApprovalsHook>>,
    repo_trust: RwLock<Option<RepoTrustHook>>,
    dispatch_trust: RwLock<Option<DispatchTrustHook>>,
    scheduled_blocked: RwLock<Option<ScheduledBlockedHook>>,
    externally_live_tasks: Mutex<HashSet<String>>,
    /// Per-session capability nonces (`nonce -> task_id`) minted for built-in MCP stdio entries;
    /// each entry is automatically dropped when its owning [`Live`] session closes.
    mcp_session_nonces: Arc<Mutex<HashMap<String, McpNonceOwner>>>,
    swarm_mcp: swarm_mcp::SwarmMcp,
    recovery_settings: RwLock<Option<RecoverySettingsHook>>,
    network_probe_hook: RwLock<Option<Arc<NetworkProbeFn>>>,
    network_probe_initial_ms: AtomicU64,
    network_probe_max_ms: AtomicU64,
    instance_id: String,
    reconciled: AtomicBool,
    workspace_roots: RwLock<Option<WorkspaceRootsHook>>,
    git_executable: RwLock<Option<GitExecutableHook>>,
    git_enabled: RwLock<Option<GitEnabledHook>>,
    repos: RwLock<Option<ReposHook>>,
    working_copy: RwLock<Option<WorkingCopyHook>>,
    fs_changes: Mutex<FsChangeLog>,
    change_reads: Arc<tokio::sync::Semaphore>,
    /// Change reads of the same task and view in progress: one runs at a time, and the
    /// requests that wait for it share the next one (`ReadFlights`).
    change_flights: ReadFlights<Vec<AgentChange>>,
    grouped_flights: ReadFlights<AgentChanges>,
    turn_flights: ReadFlights<Vec<AgentChange>>,
    known: Arc<Mutex<HashMap<String, Known>>>,
    providers: RwLock<Vec<provider::ProviderSpec>>,
    provider_env_pending: Mutex<bool>,
    /// Last probe of each provider.
    probes: Mutex<HashMap<String, AgentProbe>>,
    /// Latest usage-limit windows reported by each provider for the configured account.
    limits: RwLock<HashMap<String, ProviderLimits>>,
    limits_changed_hook: RwLock<Option<LimitsChangedHook>>,
    /// ACP agents that answered `initialize` without `session/list` + `session/load`: the session
    /// import doesn't start them again.
    no_session_list: Mutex<HashSet<String>>,
    /// ACP agents that failed to list their sessions (signed out, no answer in time): not started
    /// again for a listing until this project used or probed them.
    failed_session_list: Mutex<HashSet<String>>,
    /// What the ACP agents listed last (`session/list`), which an import picks from.
    listed_sessions: Mutex<Vec<ExternalSession>>,
    history_loads: Arc<HistoryLoads>,
    /// `type: "terminal"` login arguments reported during `initialize`, by provider id.
    terminal_auth_args: RwLock<HashMap<String, Vec<String>>>,
    /// Copilot CLI installs where `--headless` failed and fell back to `--acp`.
    copilot_acp_fallback: Mutex<HashSet<CopilotBinaryKey>>,
    /// Configured idle-release delay (`None` hook defaults to [`IDLE_RELEASE`]; hook returning
    /// `None` disables idle release).
    idle_release_hook: RwLock<Option<IdleReleaseHook>>,
    mcp_servers_hook: RwLock<Option<Arc<McpServersFn>>>,
    mcp_prepare_hook: RwLock<Option<Arc<McpPrepareFn>>>,
    mcp_executable_hook: RwLock<Option<Arc<McpExecutableFn>>>,
    /// Other machines swarm members can run on.
    machines: RwLock<Option<Arc<dyn machines::Machines>>>,
    skills_policy_hook: RwLock<Option<Arc<SkillsPolicyFn>>>,
    memory_policy_hook: RwLock<Option<Arc<MemoryPolicyFn>>>,
    plugins_policy_hook: RwLock<Option<Arc<PluginsPolicyFn>>>,
    /// Monotonic id for [`AgentEvent::Attention`] episodes.
    attention_seq: AtomicU64,
    /// Weak reference back to [`AgentManager::tasks`] so background turns can coordinate
    /// batch-level follow-ups (such as spawning a pre-configured Judge once all attempts finish).
    all_tasks: std::sync::OnceLock<Weak<TaskRegistry>>,
    /// Serializes claiming `pending_judge` across concurrent attempt completions or deletions.
    judge_claim_lock: Mutex<()>,
    /// Bumped as turns start and finish, to tell whether two local turns overlapped.
    turn_seq: AtomicU64,
    /// Files claimed by local turns (`canonical path -> claim`), so overlapping tasks sharing a
    /// checkout don't attribute each other's work.
    local_change_claims: Mutex<HashMap<PathBuf, LocalChangeClaim>>,
    /// Files saved by the user while each local turn runs, even when editor review is off.
    local_ide_writes: Mutex<HashMap<u64, HashSet<PathBuf>>>,
    /// Bumped on every [`AgentManager::shutdown`]: in-flight turns, session opens,
    /// permissions, notifications and delayed saves started before a shutdown check
    /// their captured epoch and exit quietly instead of failing the task or overwriting
    /// what shutdown persisted.
    shutdown_epoch: AtomicU64,
    /// Behind the search in past conversations.
    search: Arc<search::HistoryIndex>,
}

struct LocalChangeClaim {
    task: String,
    seq: u64,
}

struct LocalTurn<'a> {
    shared: &'a Shared,
    seq: u64,
}

impl Drop for LocalTurn<'_> {
    fn drop(&mut self) {
        self.shared.local_ide_writes.lock().remove(&self.seq);
    }
}

#[derive(Default)]
struct TurnToolActivity {
    reported_keys: HashSet<PathBuf>,
    has_unreported_writer: bool,
}

impl TurnToolActivity {
    fn may_attribute_unreported(&self, sibling_has_unreported_writer: bool) -> bool {
        self.has_unreported_writer || (self.reported_keys.is_empty() && !sibling_has_unreported_writer)
    }
}

#[derive(Default)]
struct SiblingCheckoutActivity {
    reported_keys: HashSet<PathBuf>,
    ide_writes: HashSet<PathBuf>,
    claimed_keys: HashSet<PathBuf>,
    has_unreported_writer: bool,
}

/// What an agent offered, for the New Task page.
#[derive(Clone, Default, Serialize, Deserialize)]
struct Known {
    /// By project root: skills and custom commands differ per project.
    #[serde(default, rename = "projectCommands")]
    commands: HashMap<String, Vec<AgentCommand>>,
    /// By project root too: `.claude/agents` differs per project.
    #[serde(default, rename = "projectSubagentTypes", skip_serializing_if = "HashMap::is_empty")]
    subagent_types: HashMap<String, Vec<AgentSubagentType>>,
    /// Model catalogs by project root, valid for the launch context they were read with.
    #[serde(default, rename = "projectCatalogs")]
    catalogs: HashMap<String, catalogs::SavedCatalog>,
}

impl Known {
    /// Keeps the subagents the agent reported for the project at `root`; whether they changed.
    /// An empty report keeps the last ones, as it does for the commands.
    fn keep_subagent_types(&mut self, root: String, types: Vec<AgentSubagentType>) -> bool {
        if types.is_empty() || self.subagent_types.get(&root) == Some(&types) {
            return false;
        }
        self.subagent_types.insert(root, types);
        true
    }
}

impl Shared {
    fn next_turn_seq(&self) -> u64 {
        self.turn_seq.fetch_add(1, Ordering::AcqRel) + 1
    }

    /// The project, then the trusted projects attached to it.
    fn project_folders(&self) -> Vec<PathBuf> {
        let mut folders = vec![self.paths.project_root.clone()];
        let hook = self.workspace_roots.read().clone();
        folders.extend(hook.iter().flat_map(|hook| hook()).filter(|r| *r != self.paths.project_root));
        folders
    }

    /// The project a session that ran in `cwd` belongs to: the innermost one holding `cwd`, or the
    /// main checkout of the worktree it is in. The window's project when none does.
    fn project_of(&self, cwd: &Path, linked: Option<&worktree::LinkedWorktree>) -> PathBuf {
        let canonical = |p: &Path| ide_core::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
        let folders: Vec<(PathBuf, PathBuf)> = self.project_folders().into_iter().map(|f| (canonical(&f), f)).collect();
        let holding = |at: &Path| {
            let at = canonical(at);
            let holding = folders.iter().filter(|(f, _)| at.starts_with(f));
            holding.max_by_key(|(f, _)| f.components().count()).map(|(_, f)| f.clone())
        };
        holding(cwd)
            .or_else(|| holding(linked?.main_root.as_deref()?))
            .unwrap_or_else(|| self.paths.project_root.clone())
    }

    /// The workspace roots offered to a session besides its own directory and project, for an
    /// agent that takes them (`sessionCapabilities.additionalDirectories`).
    fn additional_directories(&self, init: &acp::Negotiated, cwd: &Path, project_root: Option<&Path>) -> Vec<String> {
        let Some(hook) = self.workspace_roots.read().clone().filter(|_| init.session("additionalDirectories")) else {
            return Vec::new();
        };
        let canonical = |p: &Path| ide_core::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
        let own: Vec<PathBuf> = std::iter::once(cwd).chain(project_root).map(canonical).collect();
        let mut roots = Vec::new();
        for root in hook().iter().map(|r| canonical(r)) {
            let root = root.to_string_lossy().into_owned();
            if !own.iter().any(|o| o.to_string_lossy() == root) && !roots.contains(&root) {
                roots.push(root);
            }
        }
        roots
    }

    // Restoring task headers needs the driver and base, never the launch environment.
    fn provider_metadata(&self, id: &str) -> Option<provider::ProviderSpec> {
        self.providers.read().iter().find(|p| p.id == id).cloned()
    }

    fn usage_limits(&self, provider: &str) -> Vec<AgentLimit> {
        self.limits.read().get(provider).map(|p| p.windows.clone()).unwrap_or_default()
    }

    fn limits_generation(&self, provider: &str) -> u64 {
        self.limits.read().get(provider).map_or(0, |p| p.generation)
    }

    async fn read_limits(&self, live: &Live, scope: Option<(&str, Option<&str>)>) -> IdeResult<()> {
        let revision = {
            let mut cache = self.limits.write();
            let entry = cache.entry(live.provider.clone()).or_default();
            if entry.generation != live.limits_generation
                || (scope.is_none() && entry.last_read.is_some_and(|t| t.elapsed() < Duration::from_secs(300)))
            {
                return Ok(());
            }
            entry.last_read = Some(std::time::Instant::now());
            entry.revision
        };
        let request = async {
            match live.quota.as_deref()? {
                quota::Source::Native => live
                    .peer
                    .request::<_, Value>("_openidea/usage_limits", json!({"sessionId":live.session}), None)
                    .await
                    .ok(),
                source => source.read(scope?.1).await,
            }
        };
        let update = tokio::time::timeout(Duration::from_secs(20), request)
            .await
            .ok()
            .flatten()
            .filter(|u| u["limits"].as_array().is_some_and(|v| !v.is_empty()))
            .ok_or_else(|| IdeError::unavailable("usage limits unavailable"))?;
        let scope = scope.filter(|_| !matches!(live.quota.as_deref(), Some(quota::Source::Native)));
        // Reads from different task/model pairs may complete independently.
        self.record_limits(
            live.provider.clone(),
            &update,
            live.limits_generation,
            scope.is_none().then_some(revision),
            scope,
        );
        Ok(())
    }

    fn record_limits(
        &self,
        provider: String,
        update: &Value,
        generation: u64,
        revision: Option<u64>,
        scope: Option<(&str, Option<&str>)>,
    ) {
        let mut limits = config::limits_of(update);
        let changed = {
            let mut cache = self.limits.write();
            let entry = cache.entry(provider.clone()).or_default();
            // A notification received during an account read wins over that older response.
            if entry.generation != generation || revision.is_some_and(|r| r != entry.revision) {
                return;
            }
            // A task/model-scoped read may come from another account than the provider's
            // shared report: only that task hears of it.
            if scope.is_some() {
                entry.scoped = true;
                false
            } else {
                entry.revision += 1;
                if update["partial"] == true {
                    for old in &entry.windows {
                        if let Some(next) = limits.iter_mut().find(|w| w.window == old.window) {
                            next.resets_ms = next.resets_ms.or(old.resets_ms.filter(|t| *t > now_ms()));
                        } else if old.resets_ms.is_none_or(|t| t > now_ms()) {
                            limits.push(old.clone());
                        }
                    }
                }
                let changed = entry.windows != limits;
                if changed {
                    entry.windows.clone_from(&limits);
                }
                changed
            }
        };
        let plan = update["plan"].as_str().map(str::to_owned);
        self.emit(AgentEvent::Limits {
            provider: provider.clone(),
            limits,
            plan,
            task: scope.map(|(task, _)| task.to_owned()),
            model: scope.and_then(|(_, model)| model.map(str::to_owned)),
        });
        if changed && let Some(hook) = self.limits_changed_hook.read().clone() {
            hook(&provider);
        }
    }

    fn clear_limits(&self, provider: &str) {
        self.clear_limits_if_current(provider, None);
    }

    fn clear_limits_if_current(&self, provider: &str, generation: Option<u64>) -> bool {
        let removed = {
            let mut cache = self.limits.write();
            let entry = cache.entry(provider.to_owned()).or_default();
            if generation.is_some_and(|g| g != entry.generation) {
                return false;
            }
            let generation = entry.generation + 1;
            let old = std::mem::replace(entry, ProviderLimits { generation, ..Default::default() });
            (!old.windows.is_empty(), old.scoped)
        };
        if removed.0 || removed.1 {
            self.emit(AgentEvent::Limits {
                provider: provider.to_owned(),
                limits: Vec::new(),
                plan: None,
                task: None,
                model: None,
            });
        }
        if removed.0
            && let Some(hook) = self.limits_changed_hook.read().clone()
        {
            hook(provider);
        }
        true
    }

    fn resolve_provider_env(&self) {
        let mut pending = self.provider_env_pending.lock();
        if *pending {
            // A Keychain prompt must not hold the lock used by metadata readers.
            let specs = self.paths.provider_specs();
            *self.providers.write() = specs;
            *pending = false;
        }
    }

    fn replace_providers(&self, specs: Vec<provider::ProviderSpec>) -> Vec<provider::ProviderSpec> {
        let mut pending = self.provider_env_pending.lock();
        *pending = false;
        std::mem::replace(&mut *self.providers.write(), specs)
    }

    fn spec(&self, id: &str) -> Option<provider::ProviderSpec> {
        self.resolve_provider_env();
        self.provider_metadata(id)
    }

    /// The built-in id agent `id` is an instance of, or else `id` itself.
    fn base_id(&self, id: &str) -> String {
        self.providers.read().iter().find(|p| p.id == id).map_or(id, |p| p.base_id()).to_owned()
    }

    fn env_secrets(&self) -> Option<&dyn EnvSecrets> {
        self.paths.env_secrets.as_deref()
    }

    fn shutdown_epoch(&self) -> u64 {
        self.shutdown_epoch.load(Ordering::Acquire)
    }

    fn shut_down_since(&self, epoch: u64) -> bool {
        self.shutdown_epoch.load(Ordering::Acquire) != epoch
    }

    fn recovery_settings(
        &self,
    ) -> (ide_core::settings::NetworkRetryWindow, ide_core::settings::ResumeInterruptedPolicy) {
        self.recovery_settings.read().as_ref().map(|hook| hook()).unwrap_or((
            ide_core::settings::NetworkRetryWindow::Hour1,
            ide_core::settings::ResumeInterruptedPolicy::Ask,
        ))
    }

    fn idle_release_delay(&self) -> Option<Duration> {
        let hook = self.idle_release_hook.read().clone();
        match hook {
            Some(hook) => hook().filter(|d| !d.is_zero()),
            None => Some(IDLE_RELEASE),
        }
    }

    async fn probe_network(&self, provider: &str) -> bool {
        let hook = self.network_probe_hook.read().clone();
        let provider = self.base_id(provider);
        tokio::task::spawn_blocking(move || match hook {
            Some(hook) => hook(&provider),
            None => default_network_probe(&provider),
        })
        .await
        .unwrap_or(false)
    }

    fn copilot_binary_key(&self, spec: &provider::ProviderSpec) -> CopilotBinaryKey {
        let resolved = spec.clone().resolve_for_launch(&self.paths.project_root);
        let executable = ide_core::canonicalize(&resolved.command).unwrap_or_else(|_| PathBuf::from(&resolved.command));
        let metadata = std::fs::metadata(&executable).ok();
        CopilotBinaryKey {
            command: executable.to_string_lossy().into_owned(),
            github_account: provider::copilot_github_account(&spec.env),
            modified: metadata.as_ref().and_then(|m| m.modified().ok()),
            len: metadata.as_ref().map(std::fs::Metadata::len),
        }
    }

    pub(crate) fn uses_copilot_acp_fallback(&self, spec: &provider::ProviderSpec) -> bool {
        let key = self.copilot_binary_key(spec);
        self.copilot_acp_fallback.lock().contains(&key)
    }

    pub(crate) fn mark_copilot_acp_fallback(&self, spec: &provider::ProviderSpec) {
        let key = self.copilot_binary_key(spec);
        if self.copilot_acp_fallback.lock().insert(key) {
            self.paths.catalogs.evict_if_idle(self, &spec.id);
        }
    }

    fn emit(&self, event: AgentEvent) {
        let mut sinks: Vec<_> = self.sinks.read().values().cloned().collect();
        let Some(last) = sinks.pop() else { return };
        for sink in sinks {
            sink(event.clone());
        }
        last(event);
    }

    /// The MCP servers passed to a session, and the names of the ones off for it.
    fn mcp_servers_for_session(
        &self,
        provider: &str,
        init: &acp::Negotiated,
        overrides: &BTreeMap<String, bool>,
        session_nonce: Option<&str>,
    ) -> McpForSession {
        let builtin_off = overrides.get(mcp::BUILTIN_MCP_NAME) == Some(&false);
        let mut servers = if builtin_off {
            Vec::new()
        } else {
            let exe = self.mcp_executable_hook.read().as_ref().and_then(|hook| hook());
            stdio_mcp_servers(exe.as_deref(), init.mcp_stdio(), &self.paths.project_root, session_nonce)
        };
        let configured = self.effective_mcp_servers();
        servers.extend(mcp::acp_mcp_servers(&configured, provider, init, overrides));
        let off = Self::mcp_off(&configured, provider, overrides);
        McpForSession { servers, off }
    }

    async fn prepare_mcp_servers(&self) {
        let ready = self.mcp_prepare_hook.read().as_ref().map(|hook| hook());
        if let Some(ready) = ready {
            ready.await;
        }
    }

    fn mcp_servers_off_for_session(&self, provider: &str, overrides: &BTreeMap<String, bool>) -> Vec<String> {
        let configured = self.effective_mcp_servers();
        Self::mcp_off(&configured, provider, overrides)
    }

    fn effective_mcp_servers(&self) -> Vec<McpServer> {
        self.mcp_servers_hook.read().as_ref().map(|hook| hook()).unwrap_or_default()
    }

    fn mcp_off(configured: &[McpServer], provider: &str, overrides: &BTreeMap<String, bool>) -> Vec<String> {
        let mut off = mcp::servers_off(configured, provider, overrides);
        if overrides.get(mcp::BUILTIN_MCP_NAME) == Some(&false) {
            off.push(BUILTIN_SERVER.to_owned());
            off.push(mcp::BUILTIN_MCP_NAME.to_owned());
            off.sort();
            off.dedup();
        }
        off
    }

    fn known_config(&self, provider: &str) -> Vec<AgentConfigOption> {
        let config = self.paths.catalogs.cached(self, provider).config;
        self.config_for_new_task(config, provider)
    }

    fn accepts_any_model(&self, provider: &str) -> bool {
        self.spec(provider).is_some_and(|spec| spec.driver.accepts_any_model())
    }

    fn session_config(&self, provider: &str, wanted: &[AgentConfigChoice]) -> Vec<AgentConfigOption> {
        let catalog = self.paths.catalogs.cached(self, provider);
        let mut levels = self.thought_levels_for_new_task(catalog.thought_levels, provider);
        let mut config = self.config_for_new_task(catalog.config, provider);
        for choice in wanted {
            if let Some(o) = config.iter_mut().find(|o| o.id == choice.id) {
                if o.category.as_deref() == Some("model")
                    && !o.values.iter().any(|v| v.value == choice.value)
                    && self.accepts_any_model(provider)
                {
                    o.values.push(config::unlisted_model(&choice.value));
                }
                o.current = Some(choice.value.clone());
            }
        }
        if let Some(model) = model_of(&config)
            && let Some(levels) = levels.remove(&model)
        {
            config.extend(levels.into_iter().map(|mut o| {
                if let Some(choice) =
                    wanted.iter().find(|c| c.id == o.id && o.values.iter().any(|v| v.value == c.value))
                {
                    o.current = Some(choice.value.clone());
                }
                o
            }));
        }
        config
    }

    fn config_for_new_task(&self, mut config: Vec<AgentConfigOption>, provider: &str) -> Vec<AgentConfigOption> {
        // Model-specific options are offered separately, never as provider-wide defaults.
        config.retain(|o| !config::is_per_model_option(o));
        if let Some(spec) = self.spec(provider) {
            config::add_client_options(&spec, &mut config);
        }
        let hook = self.new_task_approvals.read().clone();
        if hook.is_some_and(|ask| ask() == ide_core::settings::NewTaskApprovals::Ask) {
            config::ask_for_approvals(&mut config);
        } else {
            config::apply_bypass_approvals(&mut config);
        }
        config
    }

    pub(crate) fn thought_levels_for_new_task(
        &self,
        mut levels: BTreeMap<String, Vec<AgentConfigOption>>,
        provider: &str,
    ) -> BTreeMap<String, Vec<AgentConfigOption>> {
        let base = self.base_id(provider);
        for options in levels.values_mut() {
            config::apply_model_defaults(&base, options);
        }
        levels
    }

    /// The commands the agent offered last time in this project.
    fn known_commands(&self, provider: &str) -> Vec<AgentCommand> {
        let cache = self.known.lock();
        cache.get(provider).and_then(|k| k.commands.get(&self.root_key())).cloned().unwrap_or_default()
    }

    fn root_key(&self) -> String {
        self.paths.project_root.to_string_lossy().into_owned()
    }

    /// Keeps the commands a session offered and the effort levels it reported for `model`, the
    /// only model whose levels it describes.
    fn remember(
        &self,
        provider: &str,
        config: Option<&[AgentConfigOption]>,
        commands: Option<&[AgentCommand]>,
        model: Option<&str>,
    ) {
        let acp = self.spec(provider).is_some_and(|spec| spec.driver == provider::Driver::Acp);
        let mut changed = false;
        if let Some(commands) = commands.filter(|c| !c.is_empty()) {
            let mut cache = self.known.lock();
            let known = cache.entry(provider.to_owned()).or_default();
            if known.commands.get(&self.root_key()).map(Vec::as_slice) != Some(commands) {
                known.commands.insert(self.root_key(), commands.to_vec());
                self.persist_known(&cache);
                changed = true;
            }
        }
        // Discovery reads one model's options; a session on another model reports that model's.
        // Restore each option's agent default so a session's manual overrides never pollute the catalog.
        if acp && let Some((model, config)) = model.zip(config) {
            let levels: Vec<_> = config
                .iter()
                .filter(|o| config::is_per_model_option(o))
                .cloned()
                .map(|mut o| {
                    if let Some(def) = o.default_value.clone().filter(|d| o.values.iter().any(|v| v.value == *d)) {
                        o.current = Some(def);
                    }
                    o
                })
                .collect();
            if !levels.is_empty() {
                self.paths.catalogs.learn_levels(self, provider, model, levels);
            }
        }
        if changed {
            self.emit(AgentEvent::Providers);
        }
    }

    /// Keeps the subagents a session reported, for the next task's composer.
    fn remember_subagent_types(&self, provider: &str, types: &[AgentSubagentType]) {
        let mut cache = self.known.lock();
        if !cache.entry(provider.to_owned()).or_default().keep_subagent_types(self.root_key(), types.to_vec()) {
            return;
        }
        self.persist_known(&cache);
        drop(cache);
        self.emit(AgentEvent::Providers);
    }

    /// The subagents the agent reported last time in this project.
    fn known_subagent_types(&self, provider: &str) -> Vec<AgentSubagentType> {
        let cache = self.known.lock();
        cache.get(provider).and_then(|k| k.subagent_types.get(&self.root_key())).cloned().unwrap_or_default()
    }

    fn persist_known(&self, cache: &HashMap<String, Known>) {
        if let Err(e) = self.write_known(cache) {
            tracing::warn!("saving agent settings: {e}");
        }
    }

    fn write_known(&self, cache: &HashMap<String, Known>) -> Result<(), String> {
        let bytes = serde_json::to_vec_pretty(cache).map_err(|e| e.to_string())?;
        write_file(&self.paths.models_file, &bytes).map_err(|e| e.to_string())
    }
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TaskFile {
    task: AgentTask,
    session_id: Option<String>,
    entries: Vec<AgentEntry>,
    /// Settings the user chose, re-applied to every new or reloaded session.
    #[serde(default)]
    wanted: Vec<AgentConfigChoice>,
    /// Pending model option id in task files saved before pending settings were stored separately.
    #[serde(default, skip_serializing)]
    pending_model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pending_switch: Option<PendingModel>,
    /// In the project's own checkout: files already changed when the task started.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    before: BTreeMap<String, worktree::Stamp>,
    /// The folder (in the task store) with copies of the `before` files, for rolling back.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    saved: Option<String>,
    /// In the project's own checkout, where the user and other tasks change files too: the
    /// files that changed while one of this task's turns ran, the only ones its changes list.
    /// `None` for a worktree task, and a task saved before these were recorded.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    touched: Option<BTreeSet<String>>,
    /// One-based turn of the last save the IDE made for the user on each path. A rollback
    /// crossing that save needs an explicit single-file selection.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    ide_saves: BTreeMap<String, usize>,
    /// Read-only nested `.claude/worktrees/` paths observed in this task's conversation (tool
    /// diffs, edit locations, and `EnterWorktree` roots). Stored separately from `touched` so
    /// Roll Back and turn restore never write to external worktrees while `changes()` can still
    /// read nested worktree status after restart or idle history eviction.
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    claude_worktree_paths: BTreeSet<String>,
    /// The checkout as the last turn started, in task files saved before every turn's was kept.
    #[serde(default, skip_serializing)]
    turn: Option<worktree::TurnStart>,
    /// The checkout as each turn of the conversation started (by turn, `None` where it wasn't
    /// recorded), the copies in the store's `<id>.turn` folder.
    #[serde(default, skip_serializing_if = "Vec::is_empty", with = "worktree::saved_turns")]
    turns: Vec<Option<worktree::TurnStart>>,
    /// Zero-based turn indices whose prompt never reached `session/prompt` (cancelled or failed
    /// before dispatch), so they changed no files and never entered the agent's history.
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    unsent_turns: BTreeSet<u32>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    subagents: Vec<SavedSubagent>,
    /// Turns to drop from the session once it is loaded (a fork of an earlier point).
    #[serde(default, skip_serializing_if = "is_zero")]
    pending_rollback: u32,
    /// The user named the task: its agent's own title updates no longer replace it.
    #[serde(default, skip_serializing_if = "is_false")]
    title_renamed: bool,
    /// Title showing before the user named the task, so a blank rename can restore it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    auto_title: Option<String>,
    /// [`NewAgentTask::ephemeral`]: the task file is never written, and new sessions ask the
    /// agent not to save their history.
    #[serde(default, skip_serializing_if = "is_false")]
    ephemeral: bool,
    /// Start the first session as a fork of a recorded native one (once).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pending_native_fork: Option<ForkStart>,
    #[serde(default, skip_serializing_if = "is_false")]
    needs_handoff: bool,
    /// Repo-relative paths actually written/deleted on disk by `accept_changes`, mapped to their
    /// written digest and pre-accept backup blob under `{id}.applied/`.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    applied_files: BTreeMap<String, worktree::AppliedFileRecord>,
    /// Pre-configured Judge target waiting for all parallel attempts in this batch to finish.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pending_judge: Option<NewAgentBatchTarget>,
    /// Authoritative built-in `ide-mcp` invocations recorded server-side for this task.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    ide_mcp_invocations: Vec<McpInvocationRecord>,
    /// Instruction memory entry IDs discovered when the task first launched a session, so files
    /// created after a historical task finished are never falsely labeled `LoadedOnly`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    startup_memory_ids: Option<Vec<String>>,
    /// Deferred task baseline capture: the first turn captures both `.before` and `.turn` in a
    /// single VCS pass concurrently with agent startup instead of scanning twice.
    #[serde(default, skip_serializing_if = "is_false")]
    baseline_pending: bool,
    /// Last context-window breakdown reported by the agent, served when the session is idle or
    /// offline after idle release / restart.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    context_usage: Option<AgentContextUsage>,
}

/// A task file with its history left unread: what is decoded for every task at startup.
#[derive(Deserialize)]
struct SavedHead {
    entries: Counted,
    #[serde(default, rename = "subagents")]
    _subagents: serde::de::IgnoredAny,
    #[serde(default, rename = "turn")]
    _turn: serde::de::IgnoredAny,
    #[serde(default, rename = "turns")]
    _turns: serde::de::IgnoredAny,
    #[serde(default, rename = "unsentTurns")]
    _unsent_turns: serde::de::IgnoredAny,
    #[serde(flatten)]
    rest: serde_json::Map<String, Value>,
}

/// The history in a task file, the rest left unread.
#[derive(Deserialize)]
struct SavedBody {
    entries: Vec<Value>,
    #[serde(default)]
    subagents: Vec<SavedSubagent>,
    #[serde(default)]
    turn: Option<worktree::TurnStart>,
    #[serde(default, with = "worktree::saved_turns")]
    turns: Vec<Option<worktree::TurnStart>>,
    #[serde(default, rename = "unsentTurns")]
    unsent_turns: BTreeSet<u32>,
}

/// The length of a JSON array, its items skipped.
struct Counted(usize);

impl<'de> Deserialize<'de> for Counted {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct Visitor;
        impl<'de> serde::de::Visitor<'de> for Visitor {
            type Value = Counted;

            fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
                f.write_str("an array")
            }

            fn visit_seq<A: serde::de::SeqAccess<'de>>(self, mut seq: A) -> Result<Counted, A::Error> {
                let mut n = 0;
                while seq.next_element::<serde::de::IgnoredAny>()?.is_some() {
                    n += 1;
                }
                Ok(Counted(n))
            }
        }
        deserializer.deserialize_seq(Visitor)
    }
}

/// A task file without its history (empty in the result), and how many entries its
/// conversation has.
fn read_head(bytes: &[u8]) -> Result<(TaskFile, usize), String> {
    let head: SavedHead = serde_json::from_slice(bytes).map_err(|e| e.to_string())?;
    let mut rest = head.rest;
    let legacy = rest.get("task").and_then(|task| task.get("imported")).is_none();
    rest.insert("entries".into(), json!([]));
    let mut file = serde_json::from_value::<TaskFile>(upgrade(Value::Object(rest))).map_err(|e| e.to_string())?;
    if legacy && file.task.imported {
        // Only possible legacy imports need a second pass. Skip message bodies and snapshots.
        #[derive(Deserialize)]
        struct EntryHead<'a> {
            #[serde(rename = "type")]
            kind: &'a str,
            #[serde(rename = "sentMs")]
            sent: Option<f64>,
        }
        #[derive(Deserialize)]
        struct LocalHistory<'a> {
            #[serde(borrow)]
            entries: Vec<EntryHead<'a>>,
            turns: Option<Counted>,
            turn: Option<serde::de::IgnoredAny>,
        }
        file.task.imported = serde_json::from_slice::<LocalHistory>(bytes).is_ok_and(|h| {
            h.turn.is_none()
                && h.turns.is_none_or(|turns| turns.0 == 0)
                && !h.entries.iter().any(|e| e.kind == "user" && e.sent.is_some())
        });
    }
    Ok((file, head.entries.0))
}

/// The history saved in the task file at `path`.
fn read_body(path: &Path) -> Result<History, String> {
    let bytes = std::fs::read(path).map_err(|e| e.to_string())?;
    let body: SavedBody = serde_json::from_slice(&bytes).map_err(|e| e.to_string())?;
    drop(bytes);
    let entries = body
        .entries
        .into_iter()
        .map(|mut entry| {
            upgrade_entry(&mut entry);
            serde_json::from_value::<AgentEntry>(entry)
        })
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;
    Ok(History::new(entries, body.subagents, body.turn, body.turns, body.unsent_turns))
}

/// A session to start as a fork of the recorded one: its source, and the id the host
/// chooses for the fork (claude); codex assigns its own.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ForkStart {
    source: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    target: Option<String>,
    /// The source's turns the fork keeps; the agent drops the rest as it forks.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    turns: Option<u32>,
}

/// A canonical lowercase UUID, the only session id shape either native agent writes.
fn canonical_uuid(value: &str) -> bool {
    value.len() == 36
        && value.bytes().enumerate().all(|(index, byte)| {
            if matches!(index, 8 | 13 | 18 | 23) {
                byte == b'-'
            } else {
                byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte)
            }
        })
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
struct PendingModel {
    /// Native Codex intent, including when this model cannot expose a Fast control.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    retained_service_tier: Option<AgentConfigChoice>,
    model: AgentConfigChoice,
    candidate: Option<AgentConfigValue>,
    options: Vec<AgentConfigOption>,
    choices: Vec<AgentConfigChoice>,
}

impl PendingModel {
    fn apply(&self, wanted: &mut Vec<AgentConfigChoice>, confirmed: &[AgentConfigOption]) {
        wanted.retain(|choice| {
            choice.id != self.model.id
                && !self.options.iter().any(|o| o.id == choice.id)
                && !confirmed.iter().any(|o| o.id == choice.id && config::is_per_model_option(o))
        });
        wanted.push(self.model.clone());
        wanted.extend(self.choices.iter().cloned());
        if let Some(choice) = &self.retained_service_tier
            && !wanted.iter().any(|c| c.id == choice.id)
        {
            wanted.push(choice.clone());
        }
    }
}

/// The changed files of a checkout, stamped.
type Snapshot = BTreeMap<String, worktree::Stamp>;

/// Holds `TaskState::busy` for the duration of an operation so concurrent prompts or rollbacks
/// wait until it finishes.
struct BusyGuard(Arc<Task>);

impl Drop for BusyGuard {
    fn drop(&mut self) {
        let (status, finished) = {
            let mut s = self.0.state.lock();
            s.busy = false;
            let status = s.task.status;
            // A request answered during rollback or checkout can leave the task marked running.
            let finished = status == AgentStatus::Running && self.0.rest(&mut s, None);
            (status, finished)
        };
        if status == AgentStatus::Running {
            self.0.persist();
        }
        if matches!(status, AgentStatus::Running | AgentStatus::NeedsInput) {
            self.0.emit_task();
        }
        if finished {
            self.0.emit_turn_finished();
        }
    }
}

/// A task's conversation and the checkout as each of its turns started.
#[derive(Default)]
struct History {
    conversation: Conversation,
    /// See `TaskFile::turns`.
    turns: Vec<Option<Arc<worktree::TurnStart>>>,
    /// See `TaskFile::unsent_turns`.
    unsent_turns: BTreeSet<u32>,
    /// The task file's conversation couldn't be read: the task shows an empty one, and saving
    /// it is refused so the file keeps what it has.
    unreadable: bool,
}

impl History {
    fn new(
        entries: Vec<AgentEntry>,
        subagents: Vec<SavedSubagent>,
        turn: Option<worktree::TurnStart>,
        turns: Vec<Option<worktree::TurnStart>>,
        unsent_turns: BTreeSet<u32>,
    ) -> Self {
        let conversation = Conversation::restore(entries, subagents);
        let mut turns: Vec<_> = turns.into_iter().map(|t| t.map(Arc::new)).collect();
        // Saved with the last turn's only: the turns before it have none.
        if turns.is_empty()
            && let Some(last) = turn
        {
            turns.resize(turn_starts(&conversation.main.entries).len().saturating_sub(1), None);
            turns.push(Some(Arc::new(last)));
        }
        Self { conversation, turns, unsent_turns, unreadable: false }
    }

    /// The history saved in the task file at `path`, settled: the agent that was running
    /// when it was saved did not survive the restart.
    fn read(path: &Path) -> Self {
        match read_body(path) {
            Ok(mut history) => {
                overlay_subagent_sidecar(&mut history, path);
                history.conversation.settle(now_ms());
                history
            }
            Err(e) => {
                tracing::warn!("reading the conversation of agent task {}: {e}", path.display());
                Self { unreadable: true, ..Self::default() }
            }
        }
    }
}

/// How many conversations of idle tasks stay in memory once read; the least recently read are
/// written out and read again from the task file on their next use.
const MAX_LOADED_IDLE_HISTORIES: usize = 8;
/// Below the time the UI gives a conversation to load.
const HISTORY_LOAD_WAIT: Duration = Duration::from_secs(15);
/// Reads this soon after a failed load get its error instead of starting the agent again.
const HISTORY_RETRY_AFTER: Duration = Duration::from_secs(1);

static NEXT_HISTORY_ACCESS: AtomicU64 = AtomicU64::new(1);

/// How many times a save cloned the whole task, in test builds.
#[cfg(test)]
static TASK_FILE_COPIES: std::sync::LazyLock<Mutex<HashMap<String, u32>>> = std::sync::LazyLock::new(Mutex::default);

/// What the task file holds of `s`.
fn task_file(s: &TaskState) -> TaskFile {
    #[cfg(test)]
    {
        *TASK_FILE_COPIES.lock().entry(s.task.id.clone()).or_default() += 1;
    }
    // The header carries what the task tree lists without reading a conversation.
    let mut task = s.task.clone();
    task.subagents = Box::new(s.history.conversation.subagent_summaries());
    TaskFile {
        task,
        session_id: s.session_id.clone(),
        entries: s.history.conversation.main.entries.clone(),
        wanted: s.wanted.clone(),
        pending_model: None,
        pending_switch: s.pending_model.clone(),
        before: (*s.before).clone(),
        saved: s.saved.clone(),
        touched: s.touched.as_deref().cloned(),
        ide_saves: s.ide_saves.clone(),
        claude_worktree_paths: s.claude_worktree_paths.clone(),
        turn: None,
        turns: s.history.turns.iter().map(|t| t.as_deref().cloned()).collect(),
        unsent_turns: s.history.unsent_turns.clone(),
        subagents: s.history.conversation.saved_subagents(),
        pending_rollback: s.pending_rollback,
        title_renamed: s.title_renamed,
        auto_title: s.auto_title.clone(),
        ephemeral: s.ephemeral,
        pending_native_fork: s.pending_native_fork.clone(),
        needs_handoff: s.needs_handoff,
        applied_files: s.applied_files.clone(),
        pending_judge: s.pending_judge.clone(),
        ide_mcp_invocations: s.ide_mcp_invocations.clone(),
        startup_memory_ids: s.startup_memory_ids.clone(),
        baseline_pending: s.baseline_pending,
        context_usage: s.context_usage.clone(),
    }
}

/// Unloads the least recently read conversations beyond `keep` of tasks
/// that are idle; returns how many were unloaded. One read again after it was picked stays: it is
/// no longer among the least recently read.
fn evict_idle_histories(tasks: Vec<Arc<Task>>, keep: usize) -> usize {
    let mut loaded: Vec<(u64, Arc<Task>)> = tasks
        .into_iter()
        .filter(|t| t.state.lock().history.is_loaded())
        .map(|t| (t.history_access.load(Ordering::Relaxed), t))
        .collect();
    if loaded.len() <= keep {
        return 0;
    }
    loaded.sort_by_key(|(access, _)| *access);
    let to_evict = loaded.len() - keep;
    let evicted =
        loaded.into_iter().take(to_evict).filter(|(access, task)| task.unload_history_if_idle(Some(*access))).count();
    if evicted > 0 {
        ide_core::memory::release_free_pages_soon();
    }
    evicted
}

/// A task's [`History`], read from its file the first time anything needs it: most tasks of
/// a project aren't opened between two starts, and their conversations are most of what the
/// task store holds.
struct StoredHistory {
    /// The task file, for a history not read yet or eligible to unload back to disk.
    file: Option<PathBuf>,
    history: std::cell::OnceCell<History>,
}

impl StoredHistory {
    fn loaded(history: History) -> Self {
        Self { file: None, history: std::cell::OnceCell::from(history) }
    }

    fn on_disk(file: PathBuf) -> Self {
        Self { file: Some(file), history: std::cell::OnceCell::new() }
    }

    fn set_file(&mut self, file: PathBuf) {
        self.file = Some(file);
    }

    /// Whether the history is already loaded in memory.
    fn is_loaded(&self) -> bool {
        self.history.get().is_some()
    }

    /// Drops the in-memory conversation so it will be reloaded from `self.file` on next access.
    /// Refuses to drop when no backing file is known or the file previously failed to parse.
    fn unload(&mut self) -> bool {
        if self.file.is_none() || self.history.get().is_none_or(|h| h.unreadable) {
            return false;
        }
        self.history.take().is_some()
    }
}

impl std::ops::Deref for StoredHistory {
    type Target = History;

    fn deref(&self) -> &History {
        self.history.get_or_init(|| self.file.as_deref().map(History::read).unwrap_or_default())
    }
}

impl std::ops::DerefMut for StoredHistory {
    fn deref_mut(&mut self) -> &mut History {
        let _ = &**self;
        self.history.get_mut().expect("the history was just read")
    }
}

#[derive(Clone, Copy)]
struct ContextUsageTicket {
    provider_gen: u64,
    turns_before: u64,
    ctx_epoch: u64,
    usage_rev: u64,
    request_seq: u64,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum AutonomousTurn {
    Idle,
    /// The agent woke before the prompt that preceded it finished settling.
    Pending,
    Running,
}

struct TaskState {
    task: AgentTask,
    session_id: Option<String>,
    /// The conversation and its turns' checkouts, read from the task file on first use.
    history: StoredHistory,
    wanted: Vec<AgentConfigChoice>,
    pending_model: Option<PendingModel>,
    model_choice: u64,
    discovering_model: Option<u64>,
    before: Arc<BTreeMap<String, worktree::Stamp>>,
    saved: Option<String>,
    /// See `TaskFile::touched`.
    touched: Option<Arc<BTreeSet<String>>>,
    ide_saves: BTreeMap<String, usize>,
    /// See `TaskFile::claude_worktree_paths`.
    claude_worktree_paths: BTreeSet<String>,
    pending_rollback: u32,
    /// The user named the task; see `TaskFile::title_renamed`.
    title_renamed: bool,
    /// See `TaskFile::auto_title`.
    auto_title: Option<String>,
    /// [`NewAgentTask::ephemeral`].
    ephemeral: bool,
    /// The original selection for a draft rewrite. These tasks are never restored.
    prompt_optimization: Option<Vec<AgentConfigChoice>>,
    /// See `TaskFile::pending_native_fork`: cleared once a session is established.
    pending_native_fork: Option<ForkStart>,
    needs_handoff: bool,
    /// See `TaskFile::applied_files`.
    applied_files: BTreeMap<String, worktree::AppliedFileRecord>,
    /// See `TaskFile::pending_judge`.
    pending_judge: Option<NewAgentBatchTarget>,
    /// See `TaskFile::ide_mcp_invocations`.
    ide_mcp_invocations: Vec<McpInvocationRecord>,
    /// See `TaskFile::startup_memory_ids`.
    startup_memory_ids: Option<Vec<String>>,
    /// See `TaskFile::baseline_pending`.
    baseline_pending: bool,
    /// See `TaskFile::context_usage`.
    context_usage: Option<AgentContextUsage>,
    /// Incremented on every explicit invalidation (rollback, handoff, move_to, session swap,
    /// live model / context-tier switch) so in-flight pre-invalidation RPCs cannot overwrite or
    /// resurrect cached context usage.
    context_usage_epoch: u64,
    /// Incremented whenever the session's context may have changed since the last breakdown read.
    usage_revision: u64,
    /// `usage_revision` covered by `context_usage`.
    context_usage_revision: u64,
    /// Monotonic sequence assigned to each outbound `_openidea/context_usage` request.
    context_usage_request_seq: u64,
    /// Highest `context_usage_request_seq` already applied to `context_usage`.
    context_usage_applied_seq: u64,
    /// A turn is running or about to (prompts arriving now are queued).
    busy: bool,
    autonomous: AutonomousTurn,
    /// Prompt handed to a spawned `run()` before `show_prompt` has appended it to `entries`,
    /// so a shutdown landing in between still preserves it.
    pending_prompt: Option<AgentPrompt>,
    /// Scheduled-turn provenance active during the current turn (checked on `open_session` too).
    active_scheduled_turn: Option<ScheduledTurnMeta>,
    /// Background tasks the agent reported as running (`run_in_background` commands and
    /// the like), as it sent them: unlike a turn they outlive it, so an idle release
    /// waits for the last one. A (re)started process runs nothing yet.
    background_tasks: Vec<Value>,
    /// The output files the agent reported for its background tasks, by task id; finished ones stay readable.
    background_outputs: HashMap<String, PathBuf>,
    /// Set while subagents outlive the turn (see [`Task::rest`]): whether their end finishes the task.
    waits: Option<bool>,
    /// Shell commands the user ran with `!` since the last prompt, as the text block that
    /// goes ahead of the next one.
    shell_context: Vec<String>,
    /// When the live session entered idle with no background tasks running, so live changes
    /// to the idle-release timeout measure elapsed idle time accurately.
    idle_since: Option<std::time::Instant>,
    /// Steered messages the agent dropped this turn, now first in the queue: that turn's end
    /// leaves them for the user.
    steers_requeued: Vec<String>,
    /// Steered messages whose request the agent has not answered yet: that call settles them.
    steers_unconfirmed: HashSet<String>,
    /// The waiting message the user asked to send now when the agent couldn't take it at once.
    steer_sent_now: Option<String>,
    /// Turn stats (tokens per second, cache hit ratio, context usage) per session, from
    /// the `usage_update`s of the running turn.
    turn_stats: HashMap<String, turn_stats::TurnStats>,
    /// Turn sequence when the current or last turn started (`0` if restored).
    turn_start_seq: u64,
    /// Turn sequence for which the last `history.turns` checkpoint was recorded (`0` if none).
    turn_checkpoint_seq: u64,
    /// Turn sequence when the last turn finished (`None` while a turn runs).
    turn_end_seq: Option<u64>,
}

impl TaskState {
    fn protected_saves(&self, from: usize, selection: Option<&[String]>) -> BTreeSet<String> {
        if matches!(selection, Some([_])) {
            return BTreeSet::new();
        }
        self.ide_saves
            .iter()
            .filter(|(rel, at)| **at >= from && selection.is_none_or(|paths| paths.contains(rel)))
            .map(|(rel, _)| rel.clone())
            .collect()
    }

    /// Clears cached context usage and invalidates any in-flight `_openidea/context_usage` RPC.
    pub(crate) fn invalidate_context_usage(&mut self) {
        self.context_usage = None;
        self.context_usage_epoch = self.context_usage_epoch.wrapping_add(1);
        self.usage_revision = self.usage_revision.wrapping_add(1);
    }

    /// Invalidates pre-change in-flight `_openidea/context_usage` RPCs and marks the cache stale
    /// after a live model / context-tier change without dropping the last snapshot.
    fn bump_context_usage_epoch(&mut self) {
        self.context_usage_epoch = self.context_usage_epoch.wrapping_add(1);
        self.usage_revision = self.usage_revision.wrapping_add(1);
    }

    /// Moves waiting message `index` to the queue, after those moved before it this turn.
    fn requeue_steered(&mut self, index: usize) {
        let item = self.task.steering.remove(index);
        let at = self.task.queue.iter().take_while(|q| self.steers_requeued.contains(&q.id)).count();
        self.steers_requeued.push(item.id.clone());
        self.task.queue.insert(at, item);
    }

    /// Moves the messages still waiting to the queue at the turn's end. Whether the queue
    /// must wait for the user: it holds messages the agent dropped, unless the user asked to
    /// send one now (it goes first), or that one was taken meanwhile.
    fn requeue_steering(&mut self) -> bool {
        let mut index = 0;
        while index < self.task.steering.len() {
            if self.steers_unconfirmed.contains(&self.task.steering[index].id) {
                index += 1;
            } else {
                self.requeue_steered(index);
            }
        }
        let requeued = std::mem::take(&mut self.steers_requeued);
        let Some(sent_now) = self.steer_sent_now.take() else {
            return self.task.queue.iter().any(|q| requeued.contains(&q.id));
        };
        let Some(index) = self.task.queue.iter().position(|q| q.id == sent_now) else { return true };
        let item = self.task.queue.remove(index);
        self.task.queue.insert(0, item);
        false
    }

    fn require_interactive(&self) -> IdeResult<()> {
        if self.prompt_optimization.is_some() {
            return Err(IdeError::invalid("Prompt optimization does not accept interactive changes."));
        }
        Ok(())
    }

    fn has_child_sessions(&self) -> bool {
        self.background_tasks.iter().any(|task| task[CHILD_SESSION] == true)
    }

    fn settle_stopped_work(&mut self) -> Vec<(Session, usize)> {
        let dirty = self.history.conversation.settle(now_ms());
        self.task.background.clear();
        self.background_tasks.clear();
        // A cancelled permission can resume the task while rollback still holds it busy.
        if matches!(self.task.status, AgentStatus::NeedsInput | AgentStatus::Running) {
            self.change_status(AgentStatus::Ready, None);
        }
        dirty
    }

    fn change_status(&mut self, status: AgentStatus, error: Option<String>) {
        self.task.retry = None;
        if matches!(status, AgentStatus::Starting | AgentStatus::Running | AgentStatus::Archived) {
            self.task.interrupted = None;
            self.task.unread = false;
        } else if matches!(status, AgentStatus::Failed | AgentStatus::Limited | AgentStatus::NeedsInput) {
            self.task.interrupted = None;
        }
        self.task.status = status;
        self.task.error = error;
        self.task.updated_ms = now_ms();
    }

    fn check_refresh(&self, shared: &Shared) -> Result<(), String> {
        if self.busy
            || self.task.status != AgentStatus::Ready
            || !self.background_tasks.is_empty()
            || !self.task.queue.is_empty()
            || self.pending_prompt.is_some()
            || self.autonomous != AutonomousTurn::Idle
        {
            return Err("Wait for the task to finish before refreshing.".into());
        }
        if self.session_id.is_none()
            || self.pending_native_fork.is_some()
            || self.pending_model.is_some()
            || self.pending_rollback != 0
            || self.history.unreadable
            || !self.task.previous_agents.is_empty()
        {
            return Err("This session can't be refreshed.".into());
        }
        if self.task.imported {
            if !self.history.turns.is_empty()
                || self
                    .history
                    .conversation
                    .main
                    .entries
                    .iter()
                    .any(|e| matches!(e, AgentEntry::User { sent_ms: Some(_), .. }))
            {
                return Err("Only imported sessions without local changes can be refreshed.".into());
            }
            return Ok(());
        }
        if shared.base_id(&self.task.provider) == "opencode" {
            return Ok(());
        }
        Err("Only imported sessions without local changes can be refreshed.".into())
    }

    /// Session ids of its subagents, parents first, also while its conversation isn't loaded.
    fn subagent_session_ids(&self) -> Vec<String> {
        if self.history.is_loaded() {
            self.history.conversation.subagent_session_ids()
        } else {
            self.task.subagents.iter().map(|sub| sub.id.clone()).collect()
        }
    }

    fn snapshot(&self) -> AgentTask {
        let mut task = self.task.clone();
        task.turn_ended = !self.busy
            && (task.status == AgentStatus::NeedsInput || task.status == AgentStatus::Running && self.waits.is_some());
        // A projection of the conversation's subagent cards, so the task tree lists them without
        // loading a conversation: recomputed while one is loaded, else the saved projection the
        // restore read from the task file, which must stay unread until something asks for it.
        if self.history.is_loaded() {
            task.subagents = Box::new(self.history.conversation.subagent_summaries());
        }
        if let Some(pending) = &self.pending_model
            && let Some(model) = task.config.iter_mut().find(|o| o.id == pending.model.id)
        {
            model.current = Some(pending.model.value.clone());
            if let Some(candidate) = &pending.candidate
                && !model.values.iter().any(|v| v.value == candidate.value)
            {
                model.values.push(candidate.clone());
            }
            task.config.retain(|o| !config::is_per_model_option(o));
            task.config.extend(pending.options.iter().cloned().map(|mut option| {
                if let Some(choice) = pending
                    .choices
                    .iter()
                    .chain(pending.retained_service_tier.iter())
                    .find(|choice| choice.id == option.id)
                {
                    option.current = Some(choice.value.clone());
                }
                option
            }));
        }
        task
    }
}

struct DiscoveringModel<'a> {
    state: &'a Mutex<TaskState>,
    generation: u64,
}

impl Drop for DiscoveringModel<'_> {
    fn drop(&mut self) {
        let mut s = self.state.lock();
        if s.discovering_model == Some(self.generation) {
            s.discovering_model = None;
        }
    }
}

/// Verified caller identity resolved from a live per-session MCP capability nonce.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct McpCallerSession {
    /// Task id of the live agent session owning this capability nonce.
    pub task_id: String,
    pub is_automation_session: bool,
    /// Automation id owning this task when it was created for an [`AgentAutomation`], regardless
    /// of whether a scheduled turn is currently active (used for session-start `tools/list` gating).
    pub task_automation_id: Option<String>,
    /// `true` while the task is actively executing an unattended scheduled turn
    /// (`AgentAutomation`, `Send Later`, or `/loop`).
    pub in_scheduled_turn: bool,
    /// Set ONLY while the task is actively executing a scheduled turn of an [`AgentAutomation`].
    /// `None` during interactive user turns, idle sessions, forks, or `Send Later` / `/loop` turns.
    pub active_automation_id: Option<String>,
}

struct McpNonceOwner {
    task_id: String,
    peer: Peer,
}

struct McpSessionNonceGuard {
    nonces: Arc<Mutex<HashMap<String, McpNonceOwner>>>,
    nonce: String,
}

impl McpSessionNonceGuard {
    fn issue(
        nonces: &Arc<Mutex<HashMap<String, McpNonceOwner>>>,
        task: &str,
        peer: &Peer,
    ) -> std::io::Result<Arc<Self>> {
        let nonce = ide_mcp::mint_session_nonce()?;
        nonces.lock().insert(nonce.clone(), McpNonceOwner { task_id: task.into(), peer: peer.clone() });
        Ok(Arc::new(Self { nonces: nonces.clone(), nonce }))
    }
}

impl Drop for McpSessionNonceGuard {
    fn drop(&mut self) {
        self.nonces.lock().remove(&self.nonce);
    }
}

/// A running agent and its session.
#[derive(Clone)]
struct Live {
    quota: Option<Arc<quota::Source>>,
    limits_generation: u64,
    provider: String,
    driver: provider::Driver,
    sign_in_message: String,
    peer: acp::Conn,
    session: String,
    capabilities: AgentCapabilities,
    /// `promptCapabilities.embeddedContext`: referenced files are sent with their text.
    embedded: bool,
    /// `session/load`: the process can be stopped between turns and the session reloaded.
    resumable: bool,
    init: acp::Negotiated,
    mcp_nonce: Option<Arc<McpSessionNonceGuard>>,
    _swarm_session: Option<Arc<swarm_mcp::SwarmSession>>,
}

static NEXT_TASK_INSTANCE: AtomicU64 = AtomicU64::new(1);

enum BatchBaselineState {
    Pending,
    Ready(Option<Arc<worktree::TurnSnapshot>>),
    Unread,
}

/// Shared initial checkout snapshot for local `create_batch` attempts so parallel attempts run
/// at most one workspace status scan before Turn 0.
struct BatchBaseline {
    slot: tokio::sync::Mutex<BatchBaselineState>,
}

impl BatchBaseline {
    fn new() -> Self {
        Self { slot: tokio::sync::Mutex::new(BatchBaselineState::Pending) }
    }

    async fn get_or_capture(
        &self,
        shared: &Shared,
        cwd: &Path,
        cancel: &ide_core::CancellationToken,
    ) -> IdeResult<InitialCapture> {
        let mut guard = tokio::select! {
            guard = self.slot.lock() => guard,
            () = cancel.cancelled() => return Err(IdeError::cancelled()),
        };
        match &*guard {
            BatchBaselineState::Ready(snap) => return Ok(InitialCapture::Snapshot(snap.clone())),
            BatchBaselineState::Unread => return Ok(InitialCapture::Unread),
            BatchBaselineState::Pending => {}
        }
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        let hook = shared.working_copy.read().clone();
        let enabled = git_enabled(shared);
        let git = shared.git_executable.read().as_ref().and_then(|hook| hook());
        let known = known_repos(shared, cwd);
        let cwd = cwd.to_path_buf();
        let captured = blocking(move || capture_initial_snapshot(hook, enabled, git, known, &cwd, None)).await?;
        match captured {
            InitialCapture::Snapshot(snap) => {
                *guard = BatchBaselineState::Ready(snap.clone());
                Ok(InitialCapture::Snapshot(snap))
            }
            InitialCapture::Unread => {
                *guard = BatchBaselineState::Unread;
                Ok(InitialCapture::Unread)
            }
        }
    }
}

struct Task {
    id: String,
    instance_id: u64,
    history_access: AtomicU64,
    shared: Arc<Shared>,
    state: Mutex<TaskState>,
    live: Mutex<Option<Live>>,
    /// Peer currently running `open_session` before it is published to `live`, so `kill()`
    /// can terminate it immediately during shutdown, archive or delete.
    connecting_peer: Mutex<Option<Peer>>,
    /// Active pre-turn checkout checkpoint token, cancelled immediately on stop or shutdown.
    checkpoint_cancel: Mutex<Option<ide_core::CancellationToken>>,
    /// Shared initial snapshot for local `create_batch` attempts (consumed on Turn 0).
    shared_baseline: Mutex<Option<Arc<BatchBaseline>>>,
    /// Rejects late messages from the previous provider after a handoff.
    provider_generation: AtomicU64,
    /// Serializes starting the agent.
    connecting: tokio::sync::Mutex<()>,
    /// Coalesces background and pre-idle-release `_openidea/context_usage` snapshots.
    context_usage_flight: tokio::sync::Mutex<()>,
    /// Serializes replies from multiple windows to the same async question.
    answering_questions: tokio::sync::Mutex<()>,
    /// Unanswered permission requests and forms, by the `id` of their `AgentEntry::Permission`.
    permissions: Mutex<HashMap<u32, PendingRequest>>,
    next_permission: AtomicU32,
    /// Set while `session/load` replays the session's history.
    replaying: AtomicBool,
    /// Set once an ACP v2 agent sends `replay_complete` during a resumed session replay.
    replay_complete: AtomicBool,
    replay_notify: tokio::sync::Notify,
    /// During replay the new peer hasn't been published to `live` yet.
    loading_session: Mutex<Option<String>>,
    /// The task has a session but none of its history (an imported session): the next load's
    /// replay becomes the task's history instead of being dropped.
    adopting_replay: AtomicBool,
    /// The background load of the recorded session in this run (see `load_recorded_session`).
    recorded_load: tokio::sync::watch::Sender<RecordedLoad>,
    /// A shared OpenCode session was refreshed from the agent once in this run.
    external_sync_started: AtomicBool,
    /// The saved session failed to load and the user was told: the next start opens a new one.
    start_fresh: AtomicBool,
    /// The current turn is being cancelled to send the first queued message right away.
    send_now: AtomicBool,
    /// The user stopped the current turn. A stop that reaches the agent before it took the
    /// prompt can be ignored, so it is sent again once the turn shows signs of life.
    cancel_pending: AtomicBool,
    /// Set when the user explicitly clicked Stop (rather than steering/shutting down), so an
    /// active turn or network retry wait settles to plain `Ready` instead of `Failed`/`Interrupted`.
    explicit_stop: AtomicBool,
    /// One-shot flag armed from the Close/Quit guard dialog so `finish_shutdown` records
    /// `auto_resume_once: true` on the interrupted task.
    auto_resume_on_close: AtomicBool,
    /// Wakes `wait_for_network` immediately for an explicit user "Resume Now".
    force_resume_now: AtomicBool,
    /// Notified on browser `online`, explicit Stop, Resume Now, or recovery window edits.
    network_poke: tokio::sync::Notify,
    preview_requested: tokio::sync::Notify,
    /// Incremental live-preview snapshot state for the active turn, keyed by `TurnStart` identity.
    preview_cursor: Mutex<Option<PreviewCursor>>,
    /// Sliding-window timestamps of automatic resumes to guard against crash/retry loops.
    auto_resume_times: Mutex<VecDeque<f64>>,
    /// The agent reported something for the current turn.
    turn_started: AtomicBool,
    /// `session/prompt` has been dispatched for the current turn (clears while opening a session).
    prompt_sent: AtomicBool,
    /// Turns sent so far: an idle release scheduled before the latest one is void.
    turns: AtomicU64,
    /// Bumped whenever timeline entries (including late subagent updates) change in-memory so
    /// workspace observability invalidates cached rows without mutating `task.updated_ms`.
    observability_rev: AtomicU64,
    /// Value of `observability_rev` last captured by `task_observability_snapshots_for`.
    last_indexed_rev: AtomicU64,
    /// Bumped when the agent's last background task finishes: an idle release scheduled
    /// before that is void, the usual delay starts over from the report.
    idle_epoch: AtomicU64,
    /// Turned on when per-session MCP overrides changed while a turn was busy; dropped once idle.
    mcp_reload_pending: AtomicBool,
    /// Turned on when per-session skill overrides changed while a turn was busy; dropped once idle.
    skills_reload_pending: AtomicBool,
    /// Turned on when per-session memory overrides changed while a turn was busy; dropped once idle.
    memory_reload_pending: AtomicBool,
    /// Settings already sent this session (`(option, value)`), so a refusal is not retried.
    config_sent: Mutex<HashSet<(String, String)>>,
    dirty: Mutex<BTreeSet<(Session, usize)>>,
    /// What was last sent of the entries that stream, so the next flush sends the rest.
    streamed: Mutex<Streamed>,
    flush_scheduled: AtomicBool,
    stderr: Mutex<VecDeque<String>>,
    /// Saves asked for (see `persist`); the file holds those up to `file.saved`.
    saves_asked: AtomicU64,
    save_scheduled: AtomicBool,
    /// A coalesced save must rewrite the whole task file, not only the subagent sidecar.
    save_full: AtomicBool,
    /// Held while the file is written, so saves land in order and none follows a delete.
    file: Mutex<SavedFile>,
}

/// A request of the agent that waits for the user.
struct PendingRequest {
    /// The session it was asked for: the task's own (`None`) or a subagent's.
    session: Session,
    /// Its JSON-RPC id, which the agent names to withdraw it.
    rpc_id: Option<Value>,
    /// The `elicitationId` of a URL-mode elicitation, matched by `elicitation/complete`.
    elicitation_id: Option<String>,
    /// Only the user may answer it, whatever mode the task is in (see [`security::EXPLICIT_ASK`]).
    explicit: bool,
    /// Where to send the chosen option id; `None` cancels the request.
    reply: std::sync::mpsc::Sender<Option<String>>,
}

/// What the task's file on disk holds.
#[derive(Default)]
struct SavedFile {
    /// Set by `delete`: nothing is written any more.
    deleted: bool,
    /// The saves asked for that the file holds.
    saved: u64,
}

impl AgentManager {
    #[cfg(test)]
    fn set_idle_release(&self, delay: Duration) {
        self.set_idle_release_hook(Arc::new(move || Some(delay)));
        self.notify_idle_release_changed();
    }

    #[cfg(test)]
    fn set_network_probe(&self, probe: impl Fn(&str) -> bool + Send + Sync + 'static) {
        *self.shared.network_probe_hook.write() = Some(Arc::new(probe));
    }

    #[cfg(test)]
    fn set_network_probe_delays(&self, initial_ms: u64, max_ms: u64) {
        self.shared.network_probe_initial_ms.store(initial_ms, Ordering::Relaxed);
        self.shared.network_probe_max_ms.store(max_ms, Ordering::Relaxed);
    }

    /// Loads the project's saved tasks. Spawned work runs on `runtime`.
    pub fn new(paths: AgentPaths, runtime: tokio::runtime::Handle) -> Self {
        Self::new_with_live_tasks(paths, runtime, &HashSet::new())
    }

    /// Loads the project's saved tasks, leaving `externally_live` tasks (currently running in
    /// another OpenIDEA worker process) untouched instead of marking them interrupted.
    pub fn new_with_live_tasks(
        paths: AgentPaths,
        runtime: tokio::runtime::Handle,
        externally_live: &HashSet<String>,
    ) -> Self {
        let copilot_catalogs = paths.catalogs.copilot_catalogs().clone();
        let connector: Connector = Arc::new(move |spec, cwd, client, on_stderr| match spec.driver {
            provider::Driver::Acp => {
                Peer::spawn_framed(spec.executable(), &spec.args, cwd, &spec.env, client, on_stderr, Framing::Lines)
            }
            provider::Driver::Codex => native::codex::connect(spec, cwd, client, on_stderr),
            provider::Driver::Claude => native::claude::connect(spec, cwd, client, on_stderr),
            provider::Driver::Copilot => {
                native::copilot::connect(spec, cwd, client, on_stderr, copilot_catalogs.clone())
            }
        });
        Self::with_connector_and_live(paths, runtime, connector, externally_live)
    }

    #[cfg(test)]
    fn with_connector(paths: AgentPaths, runtime: tokio::runtime::Handle, connector: Connector) -> Self {
        Self::with_connector_and_live(paths, runtime, connector, &HashSet::new())
    }

    fn with_connector_and_live(
        paths: AgentPaths,
        runtime: tokio::runtime::Handle,
        connector: Connector,
        externally_live: &HashSet<String>,
    ) -> Self {
        // Project open runs on a blocking worker. Sweep before sharing the task registry.
        let mut checkpoint_store = checkpoint_retention::StoreLease::open(&paths.store_dir)
            .map_err(|error| tracing::warn!("opening agent checkpoint store: {error}"))
            .ok();
        let mut saved = Vec::new();
        let mut all_readable = true;
        for entry in std::fs::read_dir(&paths.store_dir).into_iter().flatten() {
            let Ok(entry) = entry else {
                all_readable = false;
                continue;
            };
            let path = entry.path();
            if path.extension().is_none_or(|ext| ext != "json") {
                continue;
            }
            // Only the task header: its conversation is read on first use.
            match std::fs::read(&path).map_err(|e| e.to_string()).and_then(|bytes| read_head(&bytes)) {
                Ok((mut file, entries)) => {
                    file.task.normalize_after_restart(externally_live.contains(&file.task.id));
                    saved.push(checkpoint_retention::SavedTask { path, file, entries });
                }
                Err(error) => {
                    all_readable = false;
                    tracing::warn!("skipping agent task {}: {error}", path.display());
                }
            }
        }
        if let Some(lease) = &mut checkpoint_store
            && lease.can_sweep()
        {
            checkpoint_retention::sweep(&paths.store_dir, &mut saved, all_readable, externally_live, now_ms());
            if let Err(error) = lease.finish_sweep() {
                tracing::warn!("finishing agent checkpoint sweep: {error}");
                checkpoint_store = None;
            }
        }
        let search = Arc::new(search::HistoryIndex::new(paths.store_dir.clone()));
        let known = paths.catalogs.store(&paths.models_file);
        let providers = paths.specs_with_env(None);
        let pending = paths.env_secrets.is_some() && providers.iter().any(|p| !p.env.is_empty());
        let shared = Arc::new(Shared {
            _checkpoint_store: checkpoint_store,
            providers_flight: Mutex::new(None),
            paths,
            runtime,
            connector,
            sinks: RwLock::new(HashMap::new()),
            security: RwLock::new(None),
            new_task_approvals: RwLock::new(None),
            repo_trust: RwLock::new(None),
            dispatch_trust: RwLock::new(None),
            scheduled_blocked: RwLock::new(None),
            externally_live_tasks: Mutex::new(externally_live.clone()),
            mcp_session_nonces: Arc::new(Mutex::new(HashMap::new())),
            swarm_mcp: Default::default(),
            recovery_settings: RwLock::new(None),
            network_probe_hook: RwLock::new(None),
            network_probe_initial_ms: AtomicU64::new(NETWORK_PROBE_INITIAL_MS),
            network_probe_max_ms: AtomicU64::new(NETWORK_PROBE_MAX_MS),
            instance_id: uuid::Uuid::new_v4().simple().to_string(),
            reconciled: AtomicBool::new(false),
            workspace_roots: RwLock::new(None),
            git_executable: RwLock::new(None),
            git_enabled: RwLock::new(None),
            repos: RwLock::new(None),
            working_copy: RwLock::new(None),
            review: review::Queue::default(),
            fs_changes: Mutex::new(FsChangeLog::default()),
            change_reads: Arc::new(tokio::sync::Semaphore::new(MAX_CHANGE_READS)),
            change_flights: ReadFlights::default(),
            grouped_flights: ReadFlights::default(),
            turn_flights: ReadFlights::default(),
            known,
            providers: RwLock::new(providers),
            provider_env_pending: Mutex::new(pending),
            probes: Mutex::new(HashMap::new()),
            limits: RwLock::new(HashMap::new()),
            limits_changed_hook: RwLock::new(None),
            no_session_list: Mutex::default(),
            failed_session_list: Mutex::default(),
            listed_sessions: Mutex::default(),
            history_loads: Arc::default(),
            terminal_auth_args: RwLock::new(HashMap::new()),
            copilot_acp_fallback: Mutex::new(HashSet::new()),
            idle_release_hook: RwLock::new(None),
            mcp_servers_hook: RwLock::new(None),
            mcp_prepare_hook: RwLock::new(None),
            mcp_executable_hook: RwLock::new(None),
            machines: RwLock::new(None),
            skills_policy_hook: RwLock::new(None),
            memory_policy_hook: RwLock::new(None),
            plugins_policy_hook: RwLock::new(None),
            attention_seq: AtomicU64::new(0),
            all_tasks: std::sync::OnceLock::new(),
            judge_claim_lock: Mutex::new(()),
            turn_seq: AtomicU64::new(0),
            local_change_claims: Mutex::new(HashMap::new()),
            local_ide_writes: Mutex::new(HashMap::new()),
            shutdown_epoch: AtomicU64::new(0),
            search,
        });
        shared.paths.catalogs.subscribe(&shared);
        let mut tasks = HashMap::new();
        for checkpoint_retention::SavedTask { path, file, entries } in saved {
            let task = Task::restore_saved(file, entries, path, shared.clone());
            tasks.insert(task.id.clone(), task);
        }
        let swarms = swarm::Swarms::load(swarm::dir_for(&shared.paths.store_dir));
        let tasks = Arc::new(RwLock::new(tasks));
        let _ = shared.all_tasks.set(Arc::downgrade(&tasks));
        shared.load_review();
        Self { shared, tasks, swarms, catalog_generation: AtomicU64::new(0), organization: Mutex::new(()) }
    }

    /// Routes events to `sink`, replacing only the sink `subscriber` (a view of the project) had;
    /// returns every task.
    pub fn subscribe_as(&self, subscriber: &str, sink: AgentSink) -> Vec<AgentTask> {
        self.shared.sinks.write().insert(subscriber.to_owned(), sink);
        let mut tasks: Vec<AgentTask> = self.tasks.read().values().map(|t| t.state.lock().snapshot()).collect();
        tasks.sort_by(|a, b| b.updated_ms.total_cmp(&a.updated_ms));
        tasks
    }

    /// Read the shared task list or replace it at the expected revision.
    pub fn organize(
        &self,
        revision: u32,
        organization: Option<AgentTaskOrganization>,
    ) -> IdeResult<(bool, u32, AgentTaskOrganization)> {
        let guard = self.organization.lock();
        // Top-level JSON files in the store are task records.
        let dir = self.shared.paths.store_dir.join("list");
        let path = dir.join("organization.json");
        let (current, saved): (u32, AgentTaskOrganization) = match std::fs::read(&path) {
            Ok(bytes) => serde_json::from_slice(&bytes).map_err(std::io::Error::other)?,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Default::default(),
            Err(e) => return Err(e.into()),
        };
        let Some(next) = organization.filter(|_| current == revision) else {
            return Ok((false, current, saved));
        };
        let revision = current.checked_add(1).ok_or_else(|| IdeError::internal("too many task list changes"))?;
        std::fs::create_dir_all(&dir)?;
        let bytes = serde_json::to_vec(&(revision, &next)).map_err(std::io::Error::other)?;
        ide_vfs::write_atomic(&path, &bytes)?;
        drop(guard);
        self.shared.emit(AgentEvent::TaskOrganization { revision, organization: Box::new(next.clone()) });
        Ok((true, revision, next))
    }

    /// A closed view releases its sink, never the task or its agent process.
    pub fn unsubscribe(&self, subscriber: &str) {
        self.shared.sinks.write().remove(subscriber);
    }

    /// Who [`Self::subscribe_as`] subscribed.
    pub fn subscribers(&self) -> Vec<String> {
        self.shared.sinks.read().keys().cloned().collect()
    }

    pub fn has_live_work(&self) -> bool {
        self.tasks.read().values().any(|task| {
            let state = task.state.lock();
            state.busy
                || !state.background_tasks.is_empty()
                || matches!(state.task.status, AgentStatus::Starting | AgentStatus::Running | AgentStatus::NeedsInput)
        })
    }

    /// Live local OS processes currently owned by tasks in this manager.
    pub fn running_processes(&self) -> Vec<AgentProcess> {
        let tasks: Vec<Arc<Task>> = self.tasks.read().values().cloned().collect();
        let mut out = Vec::new();
        for task in tasks {
            let pid =
                task.live.lock().as_ref().and_then(|l| (!l.peer.is_closed()).then(|| l.peer.pid()).flatten()).or_else(
                    || task.connecting_peer.lock().as_ref().and_then(|p| (!p.is_closed()).then(|| p.pid()).flatten()),
                );
            let Some(pid) = pid else { continue };
            let (provider_id, title, project_root) = {
                let state = task.state.lock();
                (
                    state.task.provider.clone(),
                    state.task.title.clone(),
                    state.task.project_root.as_ref().map(|p| p.to_path_buf()),
                )
            };
            let provider_name =
                self.shared.provider_metadata(&provider_id).map(|p| p.name).unwrap_or_else(|| provider_id.clone());
            out.push(AgentProcess { pid, task_id: task.id.clone(), provider_id, provider_name, title, project_root });
        }
        out.sort_by_key(|p| p.pid);
        out
    }

    /// Sets the callback used to read the active command execution security policy.
    pub fn set_security_hook(&self, hook: SecurityHook) {
        *self.shared.security.write() = Some(hook);
    }

    /// Sets the callback invoked when a provider's cached usage limits change or are cleared.
    pub fn set_limits_changed_hook(&self, hook: LimitsChangedHook) {
        *self.shared.limits_changed_hook.write() = Some(hook);
    }

    /// Returns the latest usage-limit windows reported by `provider` for the configured account.
    pub fn usage_limits(&self, provider: &str) -> Vec<AgentLimit> {
        self.shared.usage_limits(provider)
    }

    /// Replaces the cached usage-limit windows for `provider`, notifying listeners when they change.
    pub fn set_usage_limits(&self, provider: &str, limits: Vec<AgentLimit>) {
        self.shared.record_limits(
            provider.to_owned(),
            &json!({"limits": limits}),
            self.shared.limits_generation(provider),
            None,
            None,
        );
    }

    /// Clears cached usage-limit windows for `provider`, notifying listeners when any were cached.
    pub fn clear_usage_limits(&self, provider: &str) {
        self.shared.clear_limits(provider);
    }

    /// Sets the callback that reads which approvals new tasks start with.
    pub fn set_new_task_approvals_hook(&self, hook: NewTaskApprovalsHook) {
        *self.shared.new_task_approvals.write() = Some(hook);
    }

    /// Sets the callback that verifies whether a canonical Git repository root is trusted
    /// before creating a worktree in it.
    pub fn set_repo_trust_hook(&self, hook: RepoTrustHook) {
        *self.shared.repo_trust.write() = Some(hook);
    }

    /// Sets the callback that re-checks persisted trust right before dispatching a scheduled turn.
    pub fn set_dispatch_trust_hook(&self, hook: DispatchTrustHook) {
        *self.shared.dispatch_trust.write() = Some(hook);
    }

    /// Sets the callback invoked when a queued scheduled turn is blocked at dispatch time.
    pub fn set_scheduled_blocked_hook(&self, hook: ScheduledBlockedHook) {
        *self.shared.scheduled_blocked.write() = Some(hook);
    }

    /// Sets the callback that reads session recovery and transient network retry settings.
    pub fn set_recovery_settings_hook(&self, hook: RecoverySettingsHook) {
        *self.shared.recovery_settings.write() = Some(hook);
    }

    /// Sets the callback that reads how long an idle resumable agent stays alive (`None`: never).
    pub fn set_idle_release_hook(&self, hook: IdleReleaseHook) {
        *self.shared.idle_release_hook.write() = Some(hook);
    }

    /// Returns the currently configured idle-release delay (`None`: disabled).
    pub fn idle_release_delay(&self) -> Option<Duration> {
        self.shared.idle_release_delay()
    }

    /// Unique identifier for this `AgentManager` process incarnation.
    pub fn instance_id(&self) -> &str {
        &self.shared.instance_id
    }

    /// Sets the callback that lists the workspace roots offered to agents besides a task's own.
    pub fn set_workspace_roots_hook(&self, hook: WorkspaceRootsHook) {
        *self.shared.workspace_roots.write() = Some(hook);
    }

    /// Sets the callback that reads the project's git executable.
    pub fn set_git_executable_hook(&self, hook: GitExecutableHook) {
        *self.shared.git_executable.write() = Some(hook);
    }

    /// Sets the callback that tells whether Git integration is on; off, tasks run no git.
    pub fn set_git_enabled_hook(&self, hook: GitEnabledHook) {
        *self.shared.git_enabled.write() = Some(hook);
    }

    /// Sets the callback that supplies the project's discovered Git repositories for a folder,
    /// avoiding repeated directory walks and respecting project exclusions and Directory Mappings.
    pub fn set_repos_hook(&self, hook: ReposHook) {
        *self.shared.repos.write() = Some(hook);
    }

    /// Sets the callback that finds the working copy of another version control system a task's
    /// folder is in, whose changes the task then lists.
    pub fn set_working_copy_hook(&self, hook: WorkingCopyHook) {
        *self.shared.working_copy.write() = Some(hook);
    }

    /// Marks whether the host's native filesystem watcher is actively reporting worktree changes
    /// for `project_root`. When attached, live turn preview refreshes gate on and scope to
    /// watched changes instead of re-walking every repository after every tool call.
    pub fn set_fs_watcher_attached(&self, attached: bool) {
        self.shared.fs_changes.lock().set_attached(attached);
    }

    /// Records worktree paths reported by the project's filesystem watcher and wakes active local
    /// turns whose live previews may have been affected.
    pub fn notify_fs_changes(&self, paths: &[PathBuf], full_rescan: bool) {
        if !full_rescan && paths.is_empty() {
            return;
        }
        {
            let mut log = self.shared.fs_changes.lock();
            if full_rescan {
                log.record(WatchedChange::FullRescan);
            } else {
                log.record(WatchedChange::Paths(paths.to_vec()));
            }
        }
        self.shared.review_changed(paths, full_rescan);
        self.wake_local_turn_previews();
    }

    /// Records Git metadata changes (`.git/HEAD`, `.git/index`, refs) for `roots` (or a full
    /// rescan when `full_rescan` is true) and wakes active local turns for preview updates.
    pub fn notify_vcs_changes(&self, roots: &[PathBuf], full_rescan: bool) {
        if !full_rescan && roots.is_empty() {
            return;
        }
        {
            let mut log = self.shared.fs_changes.lock();
            if full_rescan {
                log.record(WatchedChange::FullRescan);
            } else {
                for root in roots {
                    log.record(WatchedChange::RepoRoot(root.clone()));
                }
            }
        }
        self.shared.review_changed(&[], true);
        self.wake_local_turn_previews();
    }

    fn wake_local_turn_previews(&self) {
        let project_root = &self.shared.paths.project_root;
        let tasks: Vec<Arc<Task>> = self.tasks.read().values().cloned().collect();
        for task in tasks {
            let needs_wake = {
                let s = task.state.lock();
                if !s.busy || !is_watched_local_root(project_root, &s.task.cwd.0) {
                    false
                } else {
                    let entries = &s.history.conversation.main.entries;
                    running_turn(entries).is_some_and(|index| {
                        entries[index..].iter().any(|entry| {
                            matches!(
                                entry,
                                AgentEntry::Tool { kind, diffs, status, .. }
                                    if may_write_files(kind)
                                        && diffs.is_empty()
                                        && matches!(status, AgentToolStatus::Completed | AgentToolStatus::Failed)
                            )
                        })
                    })
                }
            };
            if needs_wake {
                task.preview_requested.notify_one();
            }
        }
    }

    /// Directory holding linked Git worktrees created for agent tasks of this project.
    pub fn worktrees_dir(&self) -> &Path {
        &self.shared.paths.worktrees_dir
    }

    /// The agents (custom ones re-read), whether each is installed, and what they offered last time.
    /// Callers that ask while a listing runs share it: each one resolves every agent's
    /// programs on `PATH`, and windows ask together (a project opening, a phone joining).
    pub fn providers(&self) -> Vec<AgentProvider> {
        let (flight, leader) = {
            let mut running = self.shared.providers_flight.lock();
            match running.as_ref() {
                Some(flight) => (flight.clone(), false),
                None => {
                    let flight: ProvidersFlight = Arc::default();
                    *running = Some(flight.clone());
                    (flight, true)
                }
            }
        };
        let (result, done) = &*flight;
        if !leader {
            let mut result = result.lock();
            while result.is_none() {
                done.wait(&mut result);
            }
            return result.clone().unwrap_or_default();
        }
        struct Finish<'a>(&'a Shared, &'a ProvidersFlight);
        impl Drop for Finish<'_> {
            fn drop(&mut self) {
                let mut result = self.1.0.lock();
                // A listing that panicked leaves the waiters an empty list rather than waiting forever.
                result.get_or_insert_with(Vec::new);
                self.1.1.notify_all();
                drop(result);
                self.0.providers_flight.lock().take();
            }
        }
        let finish = Finish(&self.shared, &flight);
        let providers = ide_core::process::with_lookup_cache(|| self.list_providers());
        *result.lock() = Some(providers.clone());
        drop(finish);
        providers
    }

    fn list_providers(&self) -> Vec<AgentProvider> {
        let specs = self.shared.paths.provider_specs();
        {
            let prev = self.shared.replace_providers(specs.clone());
            let mut probes = self.shared.probes.lock();
            probes.retain(|id, _| {
                let old = prev.iter().find(|p| &p.id == id);
                let new = specs.iter().find(|p| &p.id == id);
                matches!((old, new), (Some(a), Some(b)) if a.executable() == b.executable() && a.args == b.args && a.env == b.env && a.service == b.service)
            });
        }
        let in_use: std::collections::HashSet<String> =
            self.tasks.read().values().map(|t| t.state.lock().task.provider.clone()).collect();
        let terminal_auth = self.shared.terminal_auth_args.read();
        specs
            .iter()
            .filter(|p| !provider::is_unlisted(p) || in_use.contains(&p.id))
            .map(|p| {
                let mut info = provider::describe_with_login(
                    p,
                    &self.shared.paths.project_root,
                    terminal_auth.get(&p.id).map(Vec::as_slice),
                );
                if !info.installed
                    && !info.command_overridden
                    && info.can_check_cli_update
                    && let Some(pkg) = cli_update::package(&p.id)
                {
                    info.cli_install_command = cli_update::install_command(&self.shared.paths.cli_dir.join(&p.id), pkg);
                }
                let catalog = self.shared.paths.catalogs.cached(&self.shared, &p.id);
                info.config = self.shared.config_for_new_task(catalog.config, &p.id);
                info.thought_levels = self.shared.thought_levels_for_new_task(catalog.thought_levels, &p.id);
                info.commands = self.shared.known_commands(&p.id);
                info.subagent_types = self.shared.known_subagent_types(&p.id);
                info
            })
            .collect()
    }

    /// The built-in id agent `id` is an instance of, or else `id` itself.
    pub fn base_provider_id(&self, id: &str) -> String {
        self.shared.base_id(id)
    }

    /// Resolves the interactive sign-in command for agent `id`.
    pub fn login_launch(&self, id: &str) -> IdeResult<LoginLaunch> {
        self.login_launch_with_host(id, None)
    }

    /// Resolves the interactive sign-in command for agent `id`, optionally targeting a
    /// GitHub Enterprise host.
    pub fn login_launch_with_host(&self, id: &str, enterprise_host: Option<&str>) -> IdeResult<LoginLaunch> {
        let specs = self.shared.paths.provider_specs();
        let spec = specs
            .into_iter()
            .find(|p| p.id == id)
            .ok_or_else(|| IdeError::not_found(format!("unknown agent '{id}'")))?;
        let terminal_args = self.shared.terminal_auth_args.read().get(id).cloned();
        let launch = match enterprise_host {
            Some(host) => {
                spec.login_launch_with_host(&self.shared.paths.project_root, terminal_args.as_deref(), Some(host))?
            }
            None => spec.login_launch(&self.shared.paths.project_root, terminal_args.as_deref())?,
        };
        self.shared.paths.catalogs.clear_failed_cooldown(&self.shared, id);
        self.shared.clear_limits(id);
        Ok(launch)
    }

    /// The account Claude Code agent `id` is signed in to; `None` when unknown. Runs its CLI.
    pub fn claude_auth_status(&self, id: &str) -> Option<ClaudeAuthStatus> {
        let spec = self.shared.paths.provider_specs().into_iter().find(|p| p.id == id)?;
        spec.claude_auth_status(&self.shared.paths.project_root)
    }

    /// The installs agent `id`'s Executable setting can choose (each with its `--version`,
    /// so this spawns them) and the executable used for sign-in.
    pub fn executables(&self, id: &str) -> IdeResult<AgentExecutables> {
        let spec = self
            .shared
            .paths
            .provider_specs()
            .into_iter()
            .find(|p| p.id == id)
            .ok_or_else(|| IdeError::not_found(format!("unknown agent '{id}'")))?;
        let base = spec.base_id().to_owned();
        let managed = provider::builtin_spec(&base).zip(cli_update::package(&base)).and_then(|(builtin, pkg)| {
            cli_update::managed_cli(&self.shared.paths.cli_dir.join(&base), pkg, &builtin.command)
        });
        let terminal_args = self.shared.terminal_auth_args.read().get(id).cloned();
        let executables = spec.executables(managed, &self.shared.paths.project_root, terminal_args.as_deref());
        if executables.signed_in == Some(true) {
            // Sign-in may have completed in a terminal outside the IDE.
            self.shared.paths.catalogs.clear_failed_cooldown(&self.shared, id);
        }
        Ok(executables)
    }

    /// Queries Copilot's default CLI sign-in status alongside authenticated `gh` accounts.
    pub async fn copilot_auth_status(&self) -> CopilotAuthStatus {
        let spec = self.shared.paths.provider_specs().into_iter().find(|p| p.id == "copilot");
        let status = copilot_auth_status_for(spec, &self.shared.paths.project_root).await;
        if status.authenticated || !status.gh_accounts.is_empty() {
            self.shared.paths.catalogs.clear_failed_cooldown(&self.shared, "copilot");
        }
        status
    }

    /// Overrides built-in `id`'s command with `command` (the driver and arguments stay
    /// the built-in's) through its agent file, or returns it to auto-detection with `None`.
    pub fn set_builtin_command(&self, id: &str, command: Option<String>) -> IdeResult<()> {
        let Some(dir) = self.shared.paths.custom_agents_dir.clone() else {
            return Err(IdeError::unavailable("there is no custom agents directory"));
        };
        provider::set_builtin_command(&dir, self.shared.env_secrets(), id, command.as_deref())?;
        self.shared.clear_limits(id);
        Ok(())
    }

    /// Sets the extra arguments of a directly launched built-in ACP agent; empty resets them.
    pub fn set_builtin_additional_args(&self, id: &str, args: Vec<String>) -> IdeResult<()> {
        let Some(dir) = self.shared.paths.custom_agents_dir.as_deref() else {
            return Err(IdeError::unavailable("there is no custom agents directory"));
        };
        provider::set_builtin_additional_args(dir, self.shared.env_secrets(), id, args)
    }

    /// Sets the environment variables built-in `id` (or an instance of one) starts with; empty clears them.
    pub fn set_builtin_env(&self, id: &str, env: std::collections::BTreeMap<String, String>) -> IdeResult<()> {
        let Some(dir) = self.shared.paths.custom_agents_dir.clone() else {
            return Err(IdeError::unavailable("there is no custom agents directory"));
        };
        provider::set_builtin_env(&dir, self.shared.env_secrets(), id, env)?;
        self.shared.paths.catalogs.evict_if_idle(&self.shared, id);
        self.shared.paths.catalogs.copilot_catalogs().clear();
        self.shared.clear_limits(id);
        Ok(())
    }

    /// Saves a new custom ACP agent, or an instance of a built-in agent, through its agent file.
    pub fn save_custom_agent(&self, input: CustomAgentInput) -> IdeResult<()> {
        let Some(dir) = self.shared.paths.custom_agents_dir.clone() else {
            return Err(IdeError::unavailable("there is no custom agents directory"));
        };
        provider::save_custom(&dir, self.shared.env_secrets(), &input)?;
        self.shared.replace_providers(self.shared.paths.provider_specs());
        self.shared.clear_limits(&input.id);
        Ok(())
    }

    /// Sets or clears a custom agent's icon file (`dark`: the one for dark themes).
    pub fn set_custom_agent_icon(&self, id: &str, dark: bool, icon: Option<&str>) -> IdeResult<()> {
        let Some(dir) = self.shared.paths.custom_agents_dir.as_deref() else {
            return Err(IdeError::unavailable("there is no custom agents directory"));
        };
        provider::set_custom_icon(dir, id, dark, icon)
    }

    /// Removes a custom agent's file (registry installs go through `registry_remove`).
    pub fn remove_custom_agent(&self, id: &str) -> IdeResult<()> {
        let Some(dir) = self.shared.paths.custom_agents_dir.clone() else {
            return Err(IdeError::unavailable("there is no custom agents directory"));
        };
        provider::remove_custom(&dir, self.shared.env_secrets(), id)?;
        self.shared.replace_providers(self.shared.paths.provider_specs());
        self.shared.paths.catalogs.evict_if_idle(&self.shared, id);
        self.shared.clear_limits(id);
        Ok(())
    }

    /// Imports a JetBrains `acp.json` file's `agent_servers` entries as custom agents.
    pub fn import_acp_agents(&self, text: &str) -> IdeResult<Vec<AcpImportOutcome>> {
        let Some(dir) = self.shared.paths.custom_agents_dir.clone() else {
            return Err(IdeError::unavailable("there is no custom agents directory"));
        };
        provider::import_acp(&dir, self.shared.env_secrets(), text)
    }

    /// Re-reads configured/installed agents, drops cached probes, and notifies subscribers.
    pub fn reload_providers(&self) {
        let specs = self.shared.paths.provider_specs();
        self.shared.replace_providers(specs);
        self.shared.probes.lock().clear();
        self.shared.copilot_acp_fallback.lock().clear();
        self.shared.paths.catalogs.copilot_catalogs().clear();
        self.shared.emit(AgentEvent::Providers);
    }

    /// Provides the user and workspace MCP servers configured in settings.
    pub fn set_mcp_servers_hook(&self, hook: Box<McpServersFn>) {
        *self.shared.mcp_servers_hook.write() = Some(Arc::from(hook));
    }

    /// Provides what is awaited before a session is given the configured MCP servers.
    pub fn set_mcp_prepare_hook(&self, hook: Box<McpPrepareFn>) {
        *self.shared.mcp_prepare_hook.write() = Some(Arc::from(hook));
    }

    /// Provides the executable of the running built-in MCP server for this host.
    pub fn set_mcp_executable_hook(&self, hook: Box<McpExecutableFn>) {
        *self.shared.mcp_executable_hook.write() = Some(Arc::from(hook));
    }

    /// Lets swarm members run on other machines.
    pub fn set_machines(&self, machines: Arc<dyn machines::Machines>) {
        *self.shared.machines.write() = Some(machines);
    }

    /// Provides the user and workspace skill policies and the workspace's trust.
    pub fn set_skills_policy_hook(&self, hook: Box<SkillsPolicyFn>) {
        *self.shared.skills_policy_hook.write() = Some(Arc::from(hook));
    }

    /// Provides the user and workspace memory policies and the workspace's trust.
    pub fn set_memory_policy_hook(&self, hook: Box<MemoryPolicyFn>) {
        *self.shared.memory_policy_hook.write() = Some(Arc::from(hook));
    }

    /// Provides the user and workspace agent plugin policies and the workspace's trust.
    pub fn set_plugins_policy_hook(&self, hook: Box<PluginsPolicyFn>) {
        *self.shared.plugins_policy_hook.write() = Some(Arc::from(hook));
    }

    /// The slash commands to complete for `provider`, in `task`'s directory or (without one)
    /// in the project: what the agent offered last time there, unadvertised builtins,
    /// for Claude Code the skills and custom commands on disk it has not listed (for
    /// Hermes, its profile's skills), and the skills hub's active skills for every agent.
    pub async fn commands(&self, provider: &str, task: Option<&str>) -> IdeResult<Vec<AgentCommand>> {
        let (provider, offered, cwd) = match task {
            Some(id) => {
                let task = self.task(id)?;
                let s = task.state.lock();
                // A task without a session's list yet (archived, or just unarchived) offers
                // what its agent offered last time in the project.
                let offered = if s.task.commands.is_empty() {
                    self.shared.known_commands(&s.task.provider)
                } else {
                    s.task.commands.clone()
                };
                (s.task.provider.clone(), offered, s.task.cwd.0.clone())
            }
            None => (provider.to_owned(), self.shared.known_commands(provider), self.shared.paths.project_root.clone()),
        };
        // Commands the agent implements itself and never lists (its CLI builtins):
        // merged without duplicating what `availableCommands` or the disk offer.
        let mut offered = offered;
        if task.is_none() {
            let shared = self.shared.clone();
            let provider_id = provider.clone();
            let flight = blocking(move || {
                Ok(shared
                    .paths
                    .provider_specs()
                    .into_iter()
                    .find(|spec| spec.id == provider_id)
                    .and_then(|spec| shared.paths.catalogs.request(&shared, spec, false, None).1))
            })
            .await?;
            if let Some(mut ready) = flight {
                while !*ready.borrow_and_update() {
                    if ready.changed().await.is_err() {
                        break;
                    }
                }
            }
            offered = self.shared.known_commands(&provider);
        }
        let base_id = self.shared.base_id(&provider);
        for command in builtin_commands(&base_id) {
            if !offered.iter().any(|c| c.name == command.name) {
                offered.push(command);
            }
        }
        let home = self.shared.paths.home_dir.clone();
        if base_id == "hermes" || provider.starts_with("hermes-") {
            let hermes_home = home.clone();
            let hermes_provider = provider.clone();
            let hermes_base = base_id.clone();
            let found = blocking(move || {
                let profile = hermes::root(hermes_home.as_deref()).and_then(|root| {
                    hermes::profile_home(&root, &hermes_provider).or_else(|| hermes::profile_home(&root, &hermes_base))
                });
                Ok(profile.map(|p| skills::hermes(&p)).unwrap_or_default())
            })
            .await?;
            offered = skills::merge(offered, found);
        } else if base_id == "claude" || base_id == "claude-acp" {
            let claude_cwd = cwd.clone();
            let found = blocking(move || Ok(skills::discover(&claude_cwd, home.as_deref()))).await?;
            offered = skills::merge(offered, found);
        }
        // The hub's active skills complete on every agent; its `off` ones drop out here
        // (including entries `offered` already held), which is all the enforcement an ACP agent gets.
        let holder = self.task_for_commands(&provider, task);
        let states = match holder {
            Some(holder) => holder.skill_states().await,
            None => {
                let (skills_hook, plugins_hook, root, home) = {
                    let shared = &self.shared;
                    (
                        shared.skills_policy_hook.read().clone(),
                        shared.plugins_policy_hook.read().clone(),
                        shared.paths.project_root.clone(),
                        shared.paths.home_dir.clone(),
                    )
                };
                let cmd_provider = base_id.clone();
                blocking(move || {
                    let policy = skills_hook.as_ref().map(|hook| hook()).unwrap_or_default();
                    let mut p_pol = plugins_hook.as_ref().map(|hook| hook()).unwrap_or_default();
                    let roots = if policy.workspace_roots.is_empty() { vec![root] } else { policy.workspace_roots };
                    if p_pol.workspace_roots.is_empty() {
                        p_pol.workspace_roots = roots.clone();
                    }
                    let p_states =
                        plugins::resolve_plugins(plugins::discover_plugins(&roots, home.as_deref()), &p_pol, None);
                    let projected = plugins::projected_skill_roots(&p_states, Some(&cmd_provider));
                    Ok(skills::resolve(
                        skills::discover_skills_with_indexed_files(
                            &roots,
                            home.as_deref(),
                            &policy.plugin_dirs,
                            &projected,
                            &policy.indexed_skill_files,
                        ),
                        None,
                        &policy.workspace,
                        &policy.user,
                        policy.workspace_trusted,
                    ))
                })
                .await
                .unwrap_or_default()
            }
        };
        Ok(skills::menu_commands(offered, &states))
    }

    /// The task to resolve skills for, when the commands are for one and its provider matches.
    fn task_for_commands(&self, provider: &str, task: Option<&str>) -> Option<Arc<Task>> {
        let task = self.task(task?).ok()?;
        let matches = task.state.lock().task.provider == provider;
        matches.then_some(task)
    }

    fn task(&self, id: &str) -> IdeResult<Arc<Task>> {
        self.tasks.read().get(id).cloned().ok_or_else(|| IdeError::not_found(format!("no agent task {id}")))
    }

    /// The entries of the task's conversation, or of its subagent `subagent`'s. A task that
    /// holds a recorded session without its history starts loading it; an idle OpenCode task
    /// refreshes from its shared session once per run.
    pub fn entries(&self, id: &str, subagent: Option<String>) -> IdeResult<Vec<AgentEntry>> {
        self.read_entries(id, subagent, <[AgentEntry]>::to_vec)
    }

    /// Loads the history of an imported task being opened, and waits for it a moment; a longer load
    /// shows its entries as they arrive. Fails when the agent couldn't load it; the next call
    /// tries again.
    pub async fn load_history(&self, id: &str) -> IdeResult<()> {
        let task = self.task(id)?;
        let epoch = self.shared.shutdown_epoch();
        task.load_missing_history(epoch, HISTORY_LOAD_WAIT).await.map_err(IdeError::unavailable)
    }

    /// Reopen an imported session (or a shared OpenCode session) and merge a replay extending its
    /// saved history.
    pub async fn refresh_session(&self, id: &str) -> IdeResult<()> {
        let task = self.task(id)?;
        let epoch = self.shared.shutdown_epoch();
        task.ensure_session_for(epoch, OpenFor::Refresh).await.map_err(IdeError::unavailable)?;
        task.release_when_idle();
        Ok(())
    }

    /// Select only what the caller needs (e.g. one attachment). The task is locked during selection.
    pub fn read_entries<T>(
        &self,
        id: &str,
        subagent: Option<String>,
        select: impl FnOnce(&[AgentEntry]) -> T,
    ) -> IdeResult<T> {
        let task = self.task(id)?;
        task.touch_history();
        if subagent.is_none() {
            if task.awaits_recorded_history() {
                task.load_recorded_session(self.shared.shutdown_epoch());
            } else if task.awaits_external_sync() {
                task.load_external_session(self.shared.shutdown_epoch());
            }
        }
        let (was_loaded, result) = {
            let s = task.state.lock();
            let was_loaded = s.history.is_loaded();
            let timeline =
                s.history.conversation.timeline(&subagent).ok_or_else(|| IdeError::not_found("no such subagent"))?;
            (was_loaded, select(&timeline.entries))
        };
        if !was_loaded {
            // Unloading writes the task files: not on the reader's thread.
            let tasks: Vec<Arc<Task>> = self.tasks.read().values().cloned().collect();
            drop(self.shared.runtime.spawn_blocking(move || {
                evict_idle_histories(tasks, MAX_LOADED_IDLE_HISTORIES);
            }));
        }
        Ok(result)
    }

    /// Writes out and drops the conversations of idle tasks; returns how many were dropped.
    pub fn compact(&self) -> usize {
        evict_idle_histories(self.tasks.read().values().cloned().collect(), 0)
    }

    /// Session ids the tasks already hold (native drivers reuse the CLI's own id).
    fn imported_session_ids(&self) -> HashSet<String> {
        self.tasks.read().values().filter_map(|t| t.state.lock().session_id.clone()).collect()
    }

    /// The sessions the tasks besides `id` hold, their subagents' included: a copy of a task keeps
    /// using the subagents of the original.
    fn sessions_held_besides(&self, id: &str) -> HashSet<String> {
        let mut held = HashSet::new();
        for task in self.tasks.read().values().filter(|t| t.id != id) {
            let s = task.state.lock();
            held.extend(s.session_id.clone());
            held.extend(s.subagent_session_ids());
        }
        held
    }

    /// Sessions on this machine that no task holds yet, newest first. Reads transcripts from
    /// disk: call it off the UI and command threads. [`SessionScope::Project`] keeps the ones that
    /// ran in the open project or one attached to it, [`SessionScope::Repository`] those of every
    /// worktree of their repositories; [`SessionScope::All`] lists every project on the machine.
    pub fn external_sessions(&self, scope: SessionScope) -> IdeResult<Vec<ExternalSession>> {
        let mut out = Vec::new();
        let folders = session_folders(&self.shared, scope)?;
        let roots: Option<Vec<PathBuf>> = folders.as_ref().map(|f| f.iter().map(|f| f.path.clone()).collect());
        let roots = roots.as_deref();
        if let Some(spec) = self.shared.spec("claude")
            && let Some(dir) = native::claude::cli::config_dir(&spec.env)
        {
            out.extend(external::claude_sessions(&dir, roots));
        }
        let home = self.shared.paths.home_dir.clone().or_else(home_dir);
        if let Some(home) = home.as_deref() {
            out.extend(external::codex_sessions(&home.join(".codex"), roots));
        }
        if let Some(spec) = self.shared.spec("copilot")
            && let Some(dir) = native::copilot::config_dir(&spec.env, home.as_deref())
        {
            out.extend(external::copilot_sessions(&dir, home.as_deref(), roots));
        }
        if let Some(home) = home.as_deref() {
            out.extend(external::jcode_sessions(&home.join(".jcode"), roots));
        }
        if let Some(folders) = folders.filter(|_| scope == SessionScope::Repository) {
            external::place_sessions(&mut out, &folders);
        }
        let known = self.imported_session_ids();
        external::drop_held(&mut out, |provider, id| {
            known.contains(id) || AgentCatalogs::is_reserved_session(&self.shared, provider, id)
        });
        out.sort_by(|a, b| b.updated_ms.total_cmp(&a.updated_ms));
        Ok(out)
    }

    /// The external session `provider` and `session_id` name, listed by the ACP agents that
    /// reported it or else found by the transcript scanners across every project on this machine:
    /// a session imported from an all-projects list need not have run in the open project.
    fn find_external_session(&self, provider: &str, session_id: &str, listed: bool) -> Option<ExternalSession> {
        let named = |s: &ExternalSession| s.provider == provider && s.session_id == session_id;
        if listed {
            return self.shared.listed_sessions.lock().iter().find(|s| named(s)).cloned();
        }
        self.external_sessions(SessionScope::All).ok()?.into_iter().find(|s| named(s))
    }

    /// Sessions that ACP agents list themselves (`session/list`) and can load again
    /// (`session/load`), for the agents the transcript scanners of [`Self::external_sessions`]
    /// don't cover; none a task holds yet. Starts each such agent for its listing.
    pub async fn listed_sessions(&self, scope: SessionScope) -> IdeResult<Vec<ExternalSession>> {
        let mut out = Vec::new();
        let shared = self.shared.clone();
        let folders = blocking(move || session_folders(&shared, scope)).await?;
        let roots: Option<Vec<PathBuf>> = folders.as_ref().map(|f| f.iter().map(|f| f.path.clone()).collect());
        let agents = self.session_list_agents();
        // At once, so an agent that doesn't answer doesn't hold up the others.
        let listed = agents.iter().map(|spec| self.list_agent_sessions(spec, roots.as_deref())).collect();
        out.extend(swarm::join_all(listed).await.into_iter().flatten());
        if let Some(folders) = folders.filter(|_| scope == SessionScope::Repository) {
            external::place_sessions(&mut out, &folders);
        }
        let known = self.imported_session_ids();
        external::drop_held(&mut out, |provider, id| {
            known.contains(id) || AgentCatalogs::is_reserved_session(&self.shared, provider, id)
        });
        self.shared.listed_sessions.lock().clone_from(&out);
        Ok(out)
    }

    /// The ACP agents [`Self::listed_sessions`] asks: installed, not covered by a transcript
    /// scanner, and not known to lack `session/list`. One launched through a package runner
    /// (`npx`, `uvx`) is asked only once this project used or probed it, so listing never
    /// downloads an agent; so is one that opens its sign-in page or failed the last listing.
    fn session_list_agents(&self) -> Vec<provider::ProviderSpec> {
        self.shared.resolve_provider_env();
        let used: HashSet<String> = self.tasks.read().values().map(|t| t.state.lock().task.provider.clone()).collect();
        let probed: HashSet<String> = self.shared.probes.lock().keys().cloned().collect();
        let unsupported = self.shared.no_session_list.lock().clone();
        let failed = self.shared.failed_session_list.lock().clone();
        self.shared
            .providers
            .read()
            .iter()
            .filter(|p| {
                p.driver == provider::Driver::Acp
                    && !RECORDED_SESSION_AGENTS.contains(&p.base_id())
                    && !unsupported.contains(&p.id)
                    && (used.contains(&p.id)
                        || probed.contains(&p.id)
                        || (!provider::is_unlisted(p)
                            && !failed.contains(&p.id)
                            && !SIGN_IN_ON_START_AGENTS.contains(&p.base_id())
                            && !provider::uses_package_runner(&p.command)
                            && provider::installed_with_env(p.executable(), &p.env)))
            })
            .cloned()
            .collect()
    }

    async fn list_agent_sessions(
        &self,
        spec: &provider::ProviderSpec,
        roots: Option<&[PathBuf]>,
    ) -> Vec<ExternalSession> {
        let root = self.shared.paths.project_root.clone();
        let launch = {
            let (spec, cwd) = (spec.clone(), root.clone());
            match tokio::task::spawn_blocking(move || spec.resolve_for_launch(&cwd).prepare_node(&cwd)).await {
                Ok(Ok(launch)) => launch,
                _ => return Vec::new(),
            }
        };
        let peer = match (self.shared.connector)(&launch, &root, Arc::new(ide_jsonrpc::NoopHandler), Box::new(|_| {})) {
            Ok(peer) => peer,
            Err(e) => {
                tracing::debug!("listing {} sessions: {e}", spec.id);
                return Vec::new();
            }
        };
        let listed = tokio::time::timeout(SESSION_LIST_TIMEOUT, list_sessions(&peer, &spec.id, roots)).await;
        peer.kill();
        let mut sessions = match listed {
            Ok(Ok(Some(sessions))) => sessions,
            Ok(Ok(None)) => {
                self.shared.no_session_list.lock().insert(spec.id.clone());
                Vec::new()
            }
            Ok(Err(e)) => {
                tracing::debug!("listing {} sessions: {e}", spec.id);
                self.shared.failed_session_list.lock().insert(spec.id.clone());
                Vec::new()
            }
            Err(_) => {
                self.shared.failed_session_list.lock().insert(spec.id.clone());
                Vec::new()
            }
        };
        // `session/list` returns OpenCode's subagent sessions flat and without a parent; the
        // database has it. A failure here (no database, locked file) leaves the list flat.
        if spec.base_id() == "opencode"
            && let Some(db) =
                external::opencode_db_path(self.shared.paths.home_dir.clone().or_else(home_dir).as_deref())
        {
            let parents = external::opencode_parents(&db).await;
            if !parents.is_empty() {
                for session in &mut sessions {
                    if let Some(parent) = parents.get(&session.session_id) {
                        session.parent_session_id = Some(parent.clone());
                    }
                }
            }
        }
        sessions
    }

    /// Deletes `sessions` (children first) on a short-lived peer, for a task restored after a
    /// restart: its own connection is gone, but the agent still keeps the sessions.
    async fn delete_sessions_on_new_peer(
        &self,
        spec: &provider::ProviderSpec,
        sessions: &[String],
    ) -> AgentDeleteHistory {
        let root = self.shared.paths.project_root.clone();
        let launch = {
            let (spec, cwd) = (spec.clone(), root.clone());
            match tokio::task::spawn_blocking(move || spec.resolve_for_launch(&cwd).prepare_node(&cwd)).await {
                Ok(Ok(launch)) => launch,
                _ => return sessions_left(sessions, "the agent could not be started"),
            }
        };
        let peer = match (self.shared.connector)(&launch, &root, Arc::new(ide_jsonrpc::NoopHandler), Box::new(|_| {})) {
            Ok(peer) => peer,
            Err(e) => return sessions_left(sessions, format!("the agent could not be started: {e}")),
        };
        let initialize = peer.request::<_, Value>("initialize", acp::initialize_params(&client_info()), None);
        let history = match tokio::time::timeout(SESSION_LIST_TIMEOUT, initialize).await {
            Ok(Ok(reply)) => delete_sessions_over_acp(&peer, &acp::Negotiated::from_initialize(&reply), sessions).await,
            Ok(Err(e)) => sessions_left(sessions, format!("the agent did not answer: {e}")),
            Err(_) => sessions_left(sessions, "the agent did not answer"),
        };
        peer.kill();
        history
    }

    /// The files the CLI of `provider` (or of the built-in agent it is an instance of) keeps of
    /// `session`; none for agents whose sessions live elsewhere.
    fn agent_session_files(&self, provider: &str, session: &str, cwd: &Path) -> Vec<PathBuf> {
        let env = self.shared.spec(provider).map(|s| s.env).unwrap_or_default();
        let home = self.shared.paths.home_dir.clone().or_else(home_dir);
        match self.shared.base_id(provider).as_str() {
            "claude" => native::claude::cli::config_dir(&env)
                .map(|dir| external::claude_session_files(&dir, cwd, session))
                .unwrap_or_default(),
            "codex" => home.map(|h| external::codex_session_files(&h.join(".codex"), session)).unwrap_or_default(),
            "copilot" => native::copilot::config_dir(&env, home.as_deref())
                .map(|dir| external::copilot_session_files(&dir, session))
                .unwrap_or_default(),
            _ => Vec::new(),
        }
    }

    /// Imports an external session as a task. Its history is loaded once the task is opened (see
    /// [`Self::load_history`]): each load starts an agent, and an import can bring in dozens.
    pub fn import_session(&self, provider: &str, session_id: &str) -> IdeResult<AgentTask> {
        if AgentCatalogs::is_reserved_session(&self.shared, provider, session_id) {
            return Err(IdeError::not_found(format!("unknown {provider} session {session_id}")));
        }
        let listed = self.shared.listed_sessions.lock().iter().any(|s| s.provider == provider);
        if !RECORDED_SESSION_AGENTS.contains(&provider) && !listed {
            return Err(IdeError::invalid(format!("cannot import {provider} sessions")));
        }
        let spec = self.shared.spec(provider).ok_or_else(|| IdeError::invalid(format!("unknown agent {provider}")))?;
        if self.imported_session_ids().contains(session_id) {
            return Err(IdeError::invalid("that session is already a task"));
        }
        let found = self.find_external_session(provider, session_id, listed);
        let found = found.ok_or_else(|| IdeError::not_found(format!("unknown {provider} session {session_id}")))?;
        let root = self.shared.paths.project_root.clone();
        let cwd = found.cwd.map(PathBuf::from).filter(|p| p.is_absolute()).unwrap_or_else(|| root.clone());
        let linked = inspect_linked_worktree_safe(&self.shared, &root, &cwd);
        let project = self.shared.project_of(&cwd, linked.as_ref());
        let config = self.shared.known_config(&spec.id);
        let now = now_ms();
        let id = uuid::Uuid::new_v4().simple().to_string();
        let task = AgentTask {
            turn_ended: false,
            imported: true,
            expired_checkpoints: None,
            previous_agents: Box::default(),
            subagents: Box::default(),
            project_root: Some(IpcPath(project)),
            id,
            title: found.title,
            provider: spec.id.clone(),
            model: model_of(&config),
            status: AgentStatus::Ready,
            isolation: Isolation::Local,
            cwd: IpcPath(cwd),
            branch: linked.as_ref().and_then(|w| w.branch.clone()),
            base: linked.as_ref().and_then(|w| w.base.clone()),
            base_commit: None,
            error: None,
            created_ms: now,
            updated_ms: now,
            config,
            commands: self.shared.known_commands(&spec.id),
            subagent_types: Vec::new(),
            usage: None,
            queue: Vec::new(),
            steering: Vec::new(),
            capabilities: self.shared.probes.lock().get(&spec.id).map(|p| p.capabilities).unwrap_or_default(),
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
        };
        let file = TaskFile {
            task: task.clone(),
            session_id: Some(session_id.to_owned()),
            entries: Vec::new(),
            wanted: Vec::new(),
            pending_model: None,
            pending_switch: None,
            before: BTreeMap::new(),
            saved: None,
            touched: Some(BTreeSet::new()),
            ide_saves: BTreeMap::new(),
            claude_worktree_paths: BTreeSet::new(),
            turn: None,
            turns: Vec::new(),
            unsent_turns: BTreeSet::new(),
            subagents: Vec::new(),
            pending_rollback: 0,
            title_renamed: true,
            auto_title: None,
            ephemeral: false,
            pending_native_fork: None,
            needs_handoff: false,
            applied_files: BTreeMap::new(),
            pending_judge: None,
            ide_mcp_invocations: Vec::new(),
            startup_memory_ids: None,
            baseline_pending: false,
            context_usage: None,
        };
        let handle = Task::restore(file, self.shared.clone());
        self.tasks.write().insert(task.id.clone(), handle.clone());
        handle.emit_task();
        handle.persist();
        Ok(task)
    }

    /// Forks a recorded external session into a new task: its first turn continues the
    /// recording as the agent's own fork, under an id the host chooses. The session must
    /// belong to this project and have been recorded in `cwd`.
    pub fn fork_session(&self, provider: &str, session_id: &str, cwd: &Path) -> IdeResult<AgentTask> {
        if !RECORDED_SESSION_AGENTS.contains(&provider) {
            return Err(IdeError::invalid(format!("cannot fork {provider} sessions")));
        }
        if !canonical_uuid(session_id) {
            return Err(IdeError::invalid("the recorded session has no canonical id"));
        }
        let spec = self.shared.spec(provider).ok_or_else(|| IdeError::invalid(format!("unknown agent {provider}")))?;
        if self.imported_session_ids().contains(session_id) {
            return Err(IdeError::invalid("that session is already a task"));
        }
        let found = self
            .find_external_session(provider, session_id, false)
            .ok_or_else(|| IdeError::not_found(format!("unknown {provider} session {session_id}")))?;
        let recorded = found
            .cwd
            .map(PathBuf::from)
            .filter(|p| p.is_absolute())
            .ok_or_else(|| IdeError::invalid("the recorded session has no working directory"))?;
        let canonical = |p: &Path| ide_core::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
        if canonical(cwd) != canonical(&recorded) {
            return Err(IdeError::invalid("the session was recorded in another directory"));
        }
        let root = self.shared.paths.project_root.clone();
        let linked = inspect_linked_worktree_safe(&self.shared, &root, &recorded);
        let project = self.shared.project_of(&recorded, linked.as_ref());
        let config = self.shared.known_config(&spec.id);
        let now = now_ms();
        let id = uuid::Uuid::new_v4().simple().to_string();
        // The host names the fork's session id for claude; codex and Copilot assign their own.
        let target = (provider == "claude").then(|| uuid::Uuid::new_v4().to_string());
        let task = AgentTask {
            turn_ended: false,
            imported: false,
            expired_checkpoints: None,
            previous_agents: Box::default(),
            subagents: Box::default(),
            project_root: Some(IpcPath(project)),
            id,
            title: found.title,
            provider: spec.id.clone(),
            model: model_of(&config),
            status: AgentStatus::Ready,
            isolation: Isolation::Local,
            cwd: IpcPath(recorded),
            branch: linked.as_ref().and_then(|w| w.branch.clone()),
            base: linked.as_ref().and_then(|w| w.base.clone()),
            base_commit: None,
            error: None,
            created_ms: now,
            updated_ms: now,
            config,
            commands: self.shared.known_commands(&spec.id),
            subagent_types: Vec::new(),
            usage: None,
            queue: Vec::new(),
            steering: Vec::new(),
            capabilities: self.shared.probes.lock().get(&spec.id).map(|p| p.capabilities).unwrap_or_default(),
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
        };
        let file = TaskFile {
            task: task.clone(),
            session_id: target.clone(),
            entries: Vec::new(),
            wanted: Vec::new(),
            pending_model: None,
            pending_switch: None,
            before: BTreeMap::new(),
            saved: None,
            touched: Some(BTreeSet::new()),
            ide_saves: BTreeMap::new(),
            claude_worktree_paths: BTreeSet::new(),
            turn: None,
            turns: Vec::new(),
            unsent_turns: BTreeSet::new(),
            subagents: Vec::new(),
            pending_rollback: 0,
            title_renamed: true,
            auto_title: None,
            ephemeral: false,
            pending_native_fork: Some(ForkStart { source: session_id.to_owned(), target, turns: None }),
            needs_handoff: false,
            applied_files: BTreeMap::new(),
            pending_judge: None,
            ide_mcp_invocations: Vec::new(),
            startup_memory_ids: None,
            baseline_pending: false,
            context_usage: None,
        };
        let handle = Task::restore(file, self.shared.clone());
        let epoch = {
            let mut tasks = self.tasks.write();
            let epoch = self.shared.shutdown_epoch();
            tasks.insert(task.id.clone(), handle.clone());
            epoch
        };
        handle.emit_task();
        handle.persist();
        handle.load_recorded_session(epoch);
        Ok(task)
    }

    /// Creates the task (and its worktree) and sends `req.prompt` as its first message, unless
    /// `req.idle`.
    pub async fn create(&self, req: NewAgentTask) -> IdeResult<AgentTask> {
        if req.swarm {
            return self.create_swarm_coordinator(req).await;
        }
        self.create_with_meta(req, None, None, None).await
    }

    /// Creates an automated task with an explicit display title and [`automation::AgentTaskAutomation`] provenance.
    pub async fn create_automated(
        &self,
        req: NewAgentTask,
        title: String,
        automation: automation::AgentTaskAutomation,
    ) -> IdeResult<AgentTask> {
        self.create_with_meta(req, Some(title), Some(automation), None).await
    }

    async fn create_with_meta(
        &self,
        req: NewAgentTask,
        explicit_title: Option<String>,
        automation_meta: Option<automation::AgentTaskAutomation>,
        seat: Option<swarm::Seat>,
    ) -> IdeResult<AgentTask> {
        let spec = self
            .shared
            .spec(&req.provider)
            .ok_or_else(|| IdeError::invalid(format!("unknown agent {}", req.provider)))?;
        if req.prompt_optimization
            && (!req.ephemeral
                || req.idle
                || req.swarm
                || seat.is_some()
                || automation_meta.is_some()
                || req.isolation != Isolation::Local
                || !req.prompt.files.is_empty()
                || !req.prompt.images.is_empty()
                || req.config.len() != 2)
        {
            return Err(IdeError::invalid(
                "Prompt optimization requires an ephemeral text-only task with a model and mode.",
            ));
        }
        let mut prompt = clean(req.prompt).ok_or_else(|| IdeError::invalid("describe the task first"))?;
        prompt.target_config.clear();
        prompt.target_provider = None; // The new task's provider is selected by the create request.
        prompt.swarm = false;
        let custom_title = explicit_title.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(str::to_owned);
        let title_renamed = custom_title.is_some();
        let title = custom_title.unwrap_or_else(|| title_of(&prompt));
        let root = req.project_root.clone().map(|p| p.0).unwrap_or_else(|| self.shared.paths.project_root.clone());
        let project_root = Some(IpcPath(root.clone()));
        let id = uuid::Uuid::new_v4().simple().to_string();
        let scratch = seat.as_ref().is_some_and(|s| s.workspace == swarm::SwarmWorkspace::Scratch);
        let can_defer_baseline = !req.idle && !req.ephemeral;
        let (cwd, branch, base, base_commit, snapshot, baseline_pending) = match req.isolation {
            Isolation::Local if scratch => {
                let cwd = self.shared.paths.store_dir.join("scratch").join(&id);
                tokio::fs::create_dir_all(&cwd).await?;
                (cwd, None, None, None, worktree::CheckoutSnapshot::default(), false)
            }
            Isolation::Worktree => {
                if !git_enabled(&self.shared) {
                    return Err(IdeError::invalid(
                        "worktrees need Git, which is disabled: run the task in the local checkout",
                    ));
                }
                // The UI offers worktrees for git projects only; state it when it isn't one.
                let Some(repo) = Repo::discover(&root)? else {
                    return Err(IdeError::invalid(
                        "worktrees need a git repository: run the task in the local checkout",
                    ));
                };
                let canon_repo = ide_core::canonicalize(repo.root())?;
                if let Some(check) = self.shared.repo_trust.read().clone()
                    && !check(&canon_repo)
                {
                    return Err(IdeError::invalid(format!(
                        "Git repository {} is not trusted: trust the repository root before creating a worktree",
                        canon_repo.display()
                    )));
                }
                let dir = self.shared.paths.worktrees_dir.clone();
                if let Some(wt_path) = req.worktree_path.map(|p| p.0) {
                    if can_defer_baseline {
                        let c = vcs(&self.shared, move || worktree::reuse_for_task(&root, &dir, &wt_path)).await?;
                        (
                            c.cwd,
                            Some(c.branch),
                            Some(c.base),
                            Some(c.base_commit),
                            worktree::CheckoutSnapshot::default(),
                            true,
                        )
                    } else {
                        let ephemeral = req.ephemeral;
                        let (c, before) = vcs(&self.shared, move || {
                            let c = worktree::reuse_for_task(&root, &dir, &wt_path)?;
                            let before = if ephemeral {
                                worktree::CheckoutSnapshot::default()
                            } else {
                                worktree::snapshot_with_untracked(&c.cwd).unwrap_or_default()
                            };
                            Ok((c, before))
                        })
                        .await?;
                        (c.cwd, Some(c.branch), Some(c.base), Some(c.base_commit), before, false)
                    }
                } else {
                    let (t, b, task_id) = (title.clone(), req.base.clone(), id.clone());
                    let c =
                        vcs(&self.shared, move || worktree::create_for_task(&root, &dir, &task_id, &t, b.as_deref()))
                            .await?;
                    (
                        c.cwd,
                        Some(c.branch),
                        Some(c.base),
                        Some(c.base_commit),
                        worktree::CheckoutSnapshot::default(),
                        false,
                    )
                }
            }
            Isolation::Local => {
                if req.ephemeral {
                    let head = local_head(&self.shared, root.clone()).await;
                    let (base, commit) = head.unzip();
                    (root, None, base, commit, worktree::CheckoutSnapshot::default(), false)
                } else if can_defer_baseline {
                    // Defer the full VCS scan and `.before` copy into Turn 0 so the task opens
                    // and launches its agent immediately while capturing `.before` and `.turn`
                    // together in a single pass.
                    let head = local_head(&self.shared, root.clone()).await;
                    let (base, commit) = head.unzip();
                    let pending = git_enabled(&self.shared) || self.shared.working_copy.read().is_some();
                    (root, None, base, commit, worktree::CheckoutSnapshot::default(), pending)
                } else {
                    let (head, before) = local_baseline(&self.shared, root.clone()).await?;
                    let (base, commit) = head.unzip();
                    (root, None, base, commit, before, false)
                }
            }
        };
        // A member on another machine works in a checkout of its branch there.
        let remote = match seat.as_ref().and_then(|seat| seat.machine.clone()) {
            Some(machine) => {
                let machines = self
                    .shared
                    .machines
                    .read()
                    .clone()
                    .ok_or_else(|| IdeError::unavailable("other machines can't be reached from here"))?;
                let remote_cwd = if scratch {
                    match machines.scratch_dir(&machine.id, &id).await {
                        Ok(dir) => dir,
                        Err(e) => {
                            let _ = tokio::fs::remove_dir(&cwd).await;
                            return Err(e);
                        }
                    }
                } else {
                    let branch = branch
                        .clone()
                        .ok_or_else(|| IdeError::invalid("an agent on another machine needs a branch of its own"))?;
                    match machines.checkout(&machine.id, &cwd, &branch).await {
                        Ok(dir) => dir,
                        Err(e) => {
                            // Nothing was done in the worktree made for it: it goes, with its branch.
                            let root = project_root
                                .as_ref()
                                .map_or_else(|| self.shared.paths.project_root.clone(), |p| p.0.clone());
                            let (dir, at) = (self.shared.paths.worktrees_dir.clone(), cwd.clone());
                            let cleaned = vcs(&self.shared, move || {
                                worktree::remove(&root, &dir, &at)?;
                                match Repo::discover(&root)? {
                                    Some(repo) => repo.delete_branch(&branch, true),
                                    None => Ok(()),
                                }
                            })
                            .await;
                            if let Err(cleanup) = cleaned {
                                tracing::warn!("removing the worktree of a member that didn't start: {cleanup}");
                            }
                            return Err(e);
                        }
                    }
                };
                Some(Box::new(TaskRemote { machine: machine.id, label: machine.label, cwd: remote_cwd }))
            }
            None => None,
        };
        // Until the session reports its own, show what the agent offered last time with the choices applied.
        let mut wanted = req.config;
        let mut config = self.shared.session_config(&spec.id, &wanted);
        if let Some(meta) = &automation_meta {
            let interactive = self
                .shared
                .new_task_approvals
                .read()
                .as_ref()
                .map(|h| h())
                .unwrap_or(ide_core::settings::NewTaskApprovals::Bypass);
            let mode = Some(meta.permissions.unwrap_or_default());
            config::clamp_automation_permissions(spec.base_id(), mode, interactive, &mut config, &mut wanted);
        }
        let now = now_ms();
        // Copies of the files the user had changed already, for rolling back the task's changes to them.
        let saved = if snapshot.before.is_empty() {
            None
        } else {
            let name = format!("{id}.before");
            let (dir, at, files) = (self.shared.paths.store_dir.join(&name), cwd.clone(), snapshot.clone());
            match save_before(&self.shared, at, files, dir).await {
                Ok(saved) => saved.then_some(name),
                Err(e) => {
                    tracing::warn!("saving the changed files of agent task {id}: {e}");
                    None
                }
            }
        };
        let before = snapshot.before;
        let task = AgentTask {
            turn_ended: false,
            imported: false,
            expired_checkpoints: None,
            previous_agents: Box::default(),
            subagents: Box::default(),
            project_root,
            id,
            title,
            provider: spec.id.clone(),
            model: model_of(&config),
            status: if req.idle { AgentStatus::Ready } else { AgentStatus::Starting },
            isolation: req.isolation,
            cwd: IpcPath(cwd),
            branch,
            base,
            base_commit,
            error: None,
            created_ms: now,
            updated_ms: now,
            config,
            commands: self.shared.known_commands(&spec.id),
            subagent_types: Vec::new(),
            usage: None,
            queue: Vec::new(),
            steering: Vec::new(),
            capabilities: self.shared.probes.lock().get(&spec.id).map(|p| p.capabilities).unwrap_or_default(),
            resets_ms: None,
            retry: None,
            background: Box::default(),
            mcp_overrides: req.mcp_overrides,
            skill_overrides: req.skill_overrides,
            memory_overrides: req.memory_overrides.filter(|m| !m.is_empty()).map(Box::new),
            stats: Box::default(),
            interrupted: None,
            unread: false,
            recovery_window_mins: None,
            automation: automation_meta.clone().map(Box::new),
            batch: None,
            applied: false,
            prompt_suggestions: Box::default(),
            swarm: seat.as_ref().map(|seat| Box::new(seat.meta.clone())),
            remote,
        };
        let initial_scheduled = automation_meta.as_ref().map(|m| ScheduledTurnMeta {
            permissions: m.permissions,
            extra_choices: wanted.clone(),
            automation_id: Some(m.automation_id.clone()),
            session_schedule_id: None,
        });
        let file = TaskFile {
            task: task.clone(),
            session_id: None,
            entries: Vec::new(),
            wanted,
            pending_model: None,
            pending_switch: None,
            before,
            saved,
            touched: (req.isolation == Isolation::Local).then(BTreeSet::new),
            ide_saves: BTreeMap::new(),
            claude_worktree_paths: BTreeSet::new(),
            turn: None,
            turns: Vec::new(),
            unsent_turns: BTreeSet::new(),
            subagents: Vec::new(),
            pending_rollback: 0,
            title_renamed,
            auto_title: None,
            ephemeral: req.ephemeral,
            pending_native_fork: None,
            needs_handoff: false,
            applied_files: BTreeMap::new(),
            pending_judge: None,
            ide_mcp_invocations: Vec::new(),
            startup_memory_ids: None,
            baseline_pending,
            context_usage: None,
        };
        let handle = Task::restore(file, self.shared.clone());
        {
            let mut s = handle.state.lock();
            if req.prompt_optimization {
                s.prompt_optimization = Some(s.wanted.clone());
            }
            s.busy = !req.idle;
            if !req.idle {
                s.pending_prompt = Some(prompt.clone());
                s.active_scheduled_turn = initial_scheduled.clone();
            }
            if let Some(seat) = seat {
                s.shell_context.push(swarm::fill_branch(&seat.preface, task.branch.as_deref()));
            }
        }
        let epoch = {
            let mut tasks = self.tasks.write();
            let epoch = self.shared.shutdown_epoch();
            tasks.insert(task.id.clone(), handle.clone());
            epoch
        };
        handle.emit_task();
        handle.persist();
        if !req.idle {
            self.shared.runtime.spawn(async move { handle.run_scheduled(prompt, initial_scheduled, epoch).await });
        }
        Ok(task)
    }

    /// Creates a batch of parallel comparison tasks for `req.targets`, pinning a single shared
    /// `base_commit` when `req.isolation == Isolation::Worktree` so each attempt starts from an
    /// identical repository tree in its own disambiguated worktree.
    pub async fn create_batch(&self, req: NewAgentBatch) -> IdeResult<AgentBatchCreated> {
        if req.targets.is_empty() {
            return Err(IdeError::invalid("select at least one agent target"));
        }
        if req.targets.len() > MAX_BATCH_TARGETS {
            return Err(IdeError::invalid(format!(
                "at most {MAX_BATCH_TARGETS} parallel attempts can be started at once"
            )));
        }
        let mut prompt = clean(req.prompt).ok_or_else(|| IdeError::invalid("describe the task first"))?;
        prompt.target_config.clear();
        prompt.target_provider = None;
        prompt.swarm = false;

        // Validate every target provider (and optional Judge provider) up front before touching Git.
        let mut resolved_specs = Vec::with_capacity(req.targets.len());
        for target in &req.targets {
            let spec = self
                .shared
                .spec(&target.provider)
                .ok_or_else(|| IdeError::invalid(format!("unknown agent {}", target.provider)))?;
            resolved_specs.push(spec);
        }
        if let Some(judge) = &req.judge {
            let _ = self
                .shared
                .spec(&judge.provider)
                .ok_or_else(|| IdeError::invalid(format!("unknown judge agent {}", judge.provider)))?;
        }

        let title = title_of(&prompt);
        let root = req.project_root.clone().map(|p| p.0).unwrap_or_else(|| self.shared.paths.project_root.clone());
        let project_root = Some(IpcPath(root.clone()));

        let pinned_worktree_base = match req.isolation {
            Isolation::Worktree => {
                if !git_enabled(&self.shared) {
                    return Err(IdeError::invalid(
                        "worktrees need Git, which is disabled: run the task in the local checkout",
                    ));
                }
                let Some(repo) = Repo::discover(&root)? else {
                    return Err(IdeError::invalid(
                        "worktrees need a git repository: run the task in the local checkout",
                    ));
                };
                let canon_repo = ide_core::canonicalize(repo.root())?;
                if let Some(check) = self.shared.repo_trust.read().clone()
                    && !check(&canon_repo)
                {
                    return Err(IdeError::invalid(format!(
                        "Git repository {} is not trusted: trust the repository root before creating a worktree",
                        canon_repo.display()
                    )));
                }
                let r = root.clone();
                let base_opt = req.base.clone();
                Some(vcs(&self.shared, move || worktree::resolve_base(&r, base_opt.as_deref())).await?)
            }
            Isolation::Local => None,
        };

        let defer_local_baseline = req.isolation == Isolation::Local && !req.idle;
        let local_baseline_pending =
            defer_local_baseline && (git_enabled(&self.shared) || self.shared.working_copy.read().is_some());
        let shared_batch_baseline = local_baseline_pending.then(|| Arc::new(BatchBaseline::new()));
        let local_start = if req.isolation == Isolation::Local {
            if defer_local_baseline {
                let head = local_head(&self.shared, root.clone()).await;
                let (base, commit) = head.unzip();
                Some((base, commit, worktree::CheckoutSnapshot::default()))
            } else {
                let (head, before) = local_baseline(&self.shared, root.clone()).await?;
                let (base, commit) = head.unzip();
                Some((base, commit, before))
            }
        } else {
            None
        };

        let configs: Vec<Vec<AgentConfigOption>> = req
            .targets
            .iter()
            .zip(&resolved_specs)
            .map(|(t, spec)| self.shared.session_config(&spec.id, &t.config))
            .collect();
        let disambiguators = compute_batch_disambiguators(&resolved_specs, &configs);
        let batch_id = uuid::Uuid::new_v4().simple().to_string();
        let is_multi = req.targets.len() > 1 || req.judge.is_some();

        struct PreparedAttempt {
            orig_index: u32,
            id: String,
            spec: provider::ProviderSpec,
            target: NewAgentBatchTarget,
            config: Vec<AgentConfigOption>,
            label: String,
            cwd: PathBuf,
            branch: Option<String>,
            base: Option<String>,
            base_commit: Option<String>,
            before: BTreeMap<String, worktree::Stamp>,
            saved: Option<String>,
        }

        let mut prepared = Vec::with_capacity(req.targets.len());
        let mut failures = Vec::new();

        for (i, ((target, spec), (config, (label, slug_suffix)))) in
            req.targets.into_iter().zip(resolved_specs).zip(configs.into_iter().zip(disambiguators)).enumerate()
        {
            let id = uuid::Uuid::new_v4().simple().to_string();
            let setup = match req.isolation {
                Isolation::Worktree => {
                    let (base_label, commit_sha) = pinned_worktree_base.as_ref().expect("resolved above").clone();
                    let dir = self.shared.paths.worktrees_dir.clone();
                    let r = root.clone();
                    let t = title.clone();
                    let tid = id.clone();
                    let suffix = is_multi.then_some(slug_suffix);
                    vcs(&self.shared, move || {
                        worktree::create_for_task_with_options(
                            &r,
                            &dir,
                            worktree::CreateWorktreeOptions {
                                task_id: &tid,
                                title: &t,
                                slug_suffix: suffix.as_deref(),
                                base: None,
                                resolved_base: Some((&base_label, &commit_sha)),
                            },
                        )
                    })
                    .await
                    .map(|c| {
                        (
                            c.cwd,
                            Some(c.branch),
                            Some(c.base),
                            Some(c.base_commit),
                            worktree::CheckoutSnapshot::default(),
                        )
                    })
                }
                Isolation::Local => {
                    let (base, commit, before) = local_start.as_ref().expect("resolved above").clone();
                    Ok((root.clone(), None, base, commit, before))
                }
            };
            let (cwd, branch, base, base_commit, snapshot) = match setup {
                Ok(v) => v,
                Err(e) => {
                    failures.push(AgentBatchFailure { index: i as u32, provider: spec.id, error: e.to_string() });
                    continue;
                }
            };
            let saved = if snapshot.before.is_empty() {
                None
            } else {
                let name = format!("{id}.before");
                let (dir, at, files) = (self.shared.paths.store_dir.join(&name), cwd.clone(), snapshot.clone());
                match save_before(&self.shared, at, files, dir).await {
                    Ok(ok) => ok.then_some(name),
                    Err(e) => {
                        tracing::warn!("saving the changed files of agent task {id}: {e}");
                        None
                    }
                }
            };
            let before = snapshot.before;
            prepared.push(PreparedAttempt {
                orig_index: i as u32,
                id,
                spec,
                target,
                config,
                label,
                cwd,
                branch,
                base,
                base_commit,
                before,
                saved,
            });
        }

        if prepared.is_empty() {
            let msg = failures.first().map_or_else(|| "could not start parallel tasks".to_owned(), |f| f.error.clone());
            return Err(IdeError::invalid(msg));
        }

        let count = prepared.len() as u32;
        let now = now_ms();
        let mut created_tasks = Vec::with_capacity(prepared.len());
        let mut handles_to_spawn = Vec::with_capacity(prepared.len());
        let pending_judge = req.judge;

        for (slot_idx, item) in prepared.into_iter().enumerate() {
            let _ = item.orig_index;
            let batch_meta = is_multi.then(|| {
                Box::new(AgentTaskBatch {
                    id: batch_id.clone(),
                    role: AgentBatchRole::Attempt,
                    index: slot_idx as u32,
                    count,
                    label: Some(item.label),
                })
            });
            let task = AgentTask {
                turn_ended: false,
                imported: false,
                expired_checkpoints: None,
                previous_agents: Box::default(),
                subagents: Box::default(),
                project_root: project_root.clone(),
                id: item.id,
                title: title.clone(),
                provider: item.spec.id.clone(),
                model: model_of(&item.config),
                status: if req.idle { AgentStatus::Ready } else { AgentStatus::Starting },
                isolation: req.isolation,
                cwd: IpcPath(item.cwd),
                branch: item.branch,
                base: item.base,
                base_commit: item.base_commit,
                error: None,
                created_ms: now,
                updated_ms: now,
                config: item.config,
                commands: self.shared.known_commands(&item.spec.id),
                subagent_types: Vec::new(),
                usage: None,
                queue: Vec::new(),
                steering: Vec::new(),
                capabilities: self.shared.probes.lock().get(&item.spec.id).map(|p| p.capabilities).unwrap_or_default(),
                resets_ms: None,
                retry: None,
                background: Box::default(),
                mcp_overrides: item.target.mcp_overrides,
                skill_overrides: item.target.skill_overrides,
                memory_overrides: item.target.memory_overrides.filter(|m| !m.is_empty()).map(Box::new),
                stats: Box::default(),
                interrupted: None,
                unread: false,
                recovery_window_mins: None,
                automation: None,
                batch: batch_meta,
                applied: false,
                prompt_suggestions: Box::default(),
                swarm: None,
                remote: None,
            };
            let file = TaskFile {
                task: task.clone(),
                session_id: None,
                entries: Vec::new(),
                wanted: item.target.config,
                pending_model: None,
                pending_switch: None,
                before: item.before,
                saved: item.saved,
                touched: (req.isolation == Isolation::Local).then(BTreeSet::new),
                ide_saves: BTreeMap::new(),
                claude_worktree_paths: BTreeSet::new(),
                turn: None,
                turns: Vec::new(),
                unsent_turns: BTreeSet::new(),
                subagents: Vec::new(),
                pending_rollback: 0,
                // Keep a stable shared title across every attempt in the comparison batch.
                title_renamed: is_multi,
                auto_title: None,
                ephemeral: false,
                pending_native_fork: None,
                needs_handoff: false,
                applied_files: BTreeMap::new(),
                pending_judge: pending_judge.clone(),
                ide_mcp_invocations: Vec::new(),
                startup_memory_ids: None,
                baseline_pending: local_baseline_pending,
                context_usage: None,
            };
            let handle = Task::restore(file, self.shared.clone());
            if let Some(batch_baseline) = &shared_batch_baseline {
                *handle.shared_baseline.lock() = Some(batch_baseline.clone());
            }
            {
                let mut s = handle.state.lock();
                s.busy = !req.idle;
                if !req.idle {
                    s.pending_prompt = Some(prompt.clone());
                }
            }
            created_tasks.push(task);
            handles_to_spawn.push(handle);
        }

        let epoch = {
            let mut tasks = self.tasks.write();
            let epoch = self.shared.shutdown_epoch();
            for handle in &handles_to_spawn {
                tasks.insert(handle.id.clone(), handle.clone());
            }
            epoch
        };

        for handle in handles_to_spawn {
            handle.emit_task();
            handle.persist();
            if !req.idle {
                let p = prompt.clone();
                self.shared.runtime.spawn(async move { handle.run_scheduled(p, None, epoch).await });
            }
        }

        Ok(AgentBatchCreated { batch_id, tasks: created_tasks, failures })
    }

    /// Sends a message. While the agent works it is queued, or with `now` the current turn
    /// is cancelled and the message goes next.
    pub async fn prompt(&self, id: &str, prompt: AgentPrompt, now: bool) -> IdeResult<()> {
        self.prompt_inner(id, prompt, now, None).await
    }

    /// Sends or queues a scheduled turn (`SameTask`, `Send Later`, or `/loop`), carrying its
    /// provenance through `AgentTask::queue` so trust, worktree confinement, and the interactive
    /// approval ceiling are re-verified right before dispatch.
    pub async fn prompt_scheduled(
        &self,
        id: &str,
        mut prompt: AgentPrompt,
        mut meta: ScheduledTurnMeta,
    ) -> IdeResult<()> {
        let task = self.task(id)?;
        task.state.lock().require_interactive()?;
        task.verify_worktree_cwd_confined()?;
        prompt.swarm = false;
        if prompt.target_provider.is_some() {
            meta.extra_choices.extend(prompt.target_config.iter().cloned());
        }
        let check_current = {
            let s = task.state.lock();
            !s.busy && prompt.target_provider.as_ref().is_none_or(|target| target == &s.task.provider)
        };
        if check_current {
            self.enforce_scheduled_turn_permissions(id, meta.permissions, &meta.extra_choices).await?;
        }
        self.prompt_inner(id, prompt, false, Some(meta)).await
    }

    async fn prompt_inner(
        &self,
        id: &str,
        prompt: AgentPrompt,
        now: bool,
        scheduled: Option<ScheduledTurnMeta>,
    ) -> IdeResult<()> {
        let task = self.task(id)?;
        task.state.lock().require_interactive()?;
        task.verify_worktree_cwd_confined()?;
        let mut prompt = clean(prompt).ok_or_else(|| IdeError::invalid("empty message"))?;
        if let Some(provider) = &prompt.target_provider
            && self.shared.spec(provider).is_none()
        {
            return Err(IdeError::invalid(format!("unknown agent {provider}")));
        }
        if prompt.swarm {
            let s = task.state.lock();
            if s.task.swarm.as_ref().is_some_and(|seat| seat.is_coordinator()) {
                prompt.swarm = false;
            } else {
                if !self.swarm_available() {
                    return Err(IdeError::unavailable("Swarm is unavailable for this project"));
                }
                if s.ephemeral {
                    return Err(IdeError::invalid("this task can't start a swarm"));
                }
                if s.task.remote.is_some() {
                    return Err(IdeError::invalid("a remote task can't coordinate a swarm"));
                }
                if s.task.swarm.is_some() {
                    return Err(IdeError::invalid("a swarm member can't start a swarm of its own"));
                }
            }
        }
        // An agent that takes messages mid-turn gets it right away (never for scheduled turns,
        // which must run their own dispatch trust and permission checks).
        let prompt = match now && scheduled.is_none() {
            true => {
                // If a turn is busy preparing (`ensure_session` / `checkout_before_turn`) and
                // hasn't sent `session/prompt` yet, the composer still shows "Steer" whenever the
                // live session supports steering. Sending `_openidea/steer` would fail with
                // "no turn running to steer" and fall through to `task.cancel()`, silently
                // aborting the turn the user intended to steer. Queue it instead.
                let prompt = {
                    let mut s = task.state.lock();
                    if s.task.status == AgentStatus::Archived {
                        return Err(IdeError::invalid("the task is archived"));
                    }
                    if s.discovering_model.is_some() {
                        return Err(IdeError::unavailable("Model settings are still loading"));
                    }
                    let turn_preparing = s.busy
                        && !task.prompt_sent.load(Ordering::Acquire)
                        && s.autonomous != AutonomousTurn::Running
                        && s.task.retry.is_none();
                    if turn_preparing && task.can_steer_prompt(&s, &prompt) {
                        let mut prompt = prompt;
                        prompt.target_provider.get_or_insert_with(|| s.task.provider.clone());
                        s.task.queue.push(AgentQueued {
                            id: uuid::Uuid::new_v4().simple().to_string(),
                            prompt,
                            scheduled: None,
                        });
                        None
                    } else {
                        Some(prompt)
                    }
                };
                let Some(prompt) = prompt else {
                    task.persist();
                    task.emit_task();
                    return Ok(());
                };
                match task.steer(prompt, false).await {
                    Ok(()) => return Ok(()),
                    Err(prompt) => *prompt,
                }
            }
            false => prompt,
        };
        let mut queued_id = None;
        let start = {
            let mut s = task.state.lock();
            if s.task.status == AgentStatus::Archived {
                return Err(IdeError::invalid("the task is archived"));
            }
            if s.discovering_model.is_some() {
                return Err(IdeError::unavailable("Model settings are still loading"));
            }
            if s.busy {
                let mut prompt = prompt;
                prompt.target_provider.get_or_insert_with(|| s.task.provider.clone());
                let item = AgentQueued { id: uuid::Uuid::new_v4().simple().to_string(), prompt, scheduled };
                queued_id = Some(item.id.clone());
                if now {
                    s.task.queue.insert(0, item);
                    // Mark before releasing the lock so a turn finishing during `persist()` still dispatches it.
                    task.send_now.store(true, Ordering::Release);
                } else {
                    s.task.queue.push(item);
                }
                None
            } else {
                let epoch = self.shared.shutdown_epoch();
                s.busy = true;
                s.task.prompt_suggestions.clear();
                s.pending_prompt = Some(prompt.clone());
                s.active_scheduled_turn = scheduled.clone();
                // A run watcher reads the status before the spawned turn shows its prompt, and
                // would take the previous turn's `Ready` for the end of this one.
                if scheduled.is_some() {
                    s.change_status(AgentStatus::Starting, None);
                }
                Some((prompt, scheduled, epoch))
            }
        };
        match start {
            Some((prompt, sched, epoch)) => {
                self.shared.runtime.spawn(async move { task.run_scheduled(prompt, sched, epoch).await });
            }
            None => {
                task.persist();
                task.emit_task();
                // The turn may have ended meanwhile, and the message be the one that runs now.
                if now && task.state.lock().task.queue.iter().any(|item| Some(&item.id) == queued_id.as_ref()) {
                    task.cancel();
                }
            }
        }
        Ok(())
    }

    /// Runs `command` (a composer line starting with `!`) in the task's folder with the user's
    /// shell, without starting a turn: it shows as one entry with its output and exit code,
    /// and goes to the agent with the next message.
    pub async fn run_shell(&self, id: &str, command: &str, cancel: ide_core::CancellationToken) -> IdeResult<()> {
        let task = self.task(id)?;
        let command = command.trim();
        if command.is_empty() {
            return Err(IdeError::invalid("empty command"));
        }
        let cwd = {
            let s = task.state.lock();
            s.require_interactive()?;
            if s.task.status == AgentStatus::Archived {
                return Err(IdeError::invalid("the task is archived"));
            }
            s.task.cwd.0.clone()
        };
        task.shell(command, &cwd, &cancel).await;
        Ok(())
    }

    /// Drops a queued message.
    pub fn unqueue(&self, id: &str, queued: &str) -> IdeResult<AgentQueued> {
        self.task(id)?.take_queued(queued, false).map(|(item, _, _)| item)
    }

    /// Sends queued message `queued` now: into the running turn when the agent takes
    /// messages mid-turn, else next, cancelling the current turn if there is one.
    pub async fn send_queued_now(&self, id: &str, queued: &str) -> IdeResult<()> {
        let task = self.task(id)?;
        if task.state.lock().task.steering.iter().any(|item| item.id == queued) {
            task.steer_now(queued).await;
            return Ok(());
        }
        let (item, busy, epoch) = task.take_queued(queued, true)?;
        let scheduled = item.scheduled;
        if !busy {
            task.state.lock().active_scheduled_turn = scheduled.clone();
            self.shared.runtime.spawn(async move { task.run_scheduled(item.prompt, scheduled, epoch).await });
            return Ok(());
        }
        // Out of the queue while it is steered, so the turn ending meanwhile doesn't send it twice.
        // Scheduled items never steer mid-turn so their dispatch trust & ceiling checks run first.
        let prompt = if scheduled.is_none() {
            match task.steer(item.prompt, true).await {
                Ok(()) => return Ok(()),
                Err(prompt) => *prompt,
            }
        } else {
            item.prompt
        };
        let start = {
            let mut s = task.state.lock();
            if s.busy {
                s.task.queue.insert(0, AgentQueued { id: item.id, prompt, scheduled });
                // Mark before releasing the lock so a turn finishing during `persist()` still dispatches it.
                task.send_now.store(true, Ordering::Release);
                None
            } else {
                // The turn ended while steering was tried: nothing is left to interrupt.
                let epoch = self.shared.shutdown_epoch();
                s.busy = true;
                s.active_scheduled_turn = scheduled.clone();
                Some((prompt, scheduled, epoch))
            }
        };
        match start {
            Some((prompt, sched, epoch)) => {
                self.shared.runtime.spawn(async move { task.run_scheduled(prompt, sched, epoch).await });
            }
            None => {
                task.persist();
                task.emit_task();
                // The turn may have ended meanwhile, and the message be the one that runs now.
                if task.state.lock().task.queue.iter().any(|item| item.id == queued) {
                    task.cancel();
                }
            }
        }
        Ok(())
    }

    /// Changes a session setting (model, mode…): right away when the agent runs, else when it next starts.
    pub async fn set_config(&self, id: &str, option: &str, value: String) -> IdeResult<()> {
        Self::set_task_config(self.task(id)?, option, value).await
    }

    async fn set_task_config(task: Arc<Task>, option: &str, value: String) -> IdeResult<()> {
        let provider = task.state.lock().task.provider.clone();
        let discovered = task
            .shared
            .paths
            .catalogs
            .cached(&task.shared, &provider)
            .config
            .iter()
            .find(|o| o.id == option && o.category.as_deref() == Some("model"))
            .cloned();
        let (target, change) = {
            let mut s = task.state.lock();
            s.require_interactive()?;
            let busy = s.busy;
            let archived = s.task.status == AgentStatus::Archived;
            if let Some(pending) = &mut s.pending_model
                && let Some(target) = pending.options.iter().find(|o| o.id == option)
            {
                if archived || busy {
                    return Err(IdeError::invalid("The pending model settings cannot be changed now"));
                }
                if !target.values.iter().any(|v| v.value == value) {
                    return Err(IdeError::invalid(format!("{} has no value {value}", target.name)));
                }
                pending.choices.retain(|c| c.id != option);
                pending.choices.push(AgentConfigChoice { id: option.to_owned(), value });
                drop(s);
                task.persist();
                task.emit_task();
                return Ok(());
            }
            let session_target = s.task.config.iter().find(|o| o.id == option).cloned();
            let recovered_model = session_target.is_none();
            let target = match session_target {
                Some(target) => target,
                None if discovered.is_some() => discovered.unwrap(),
                None if option == "model" && task.shared.accepts_any_model(&provider) => config::unreported_model(),
                None => return Err(IdeError::not_found("no such setting")),
            };
            if s.pending_model.is_some() && config::is_per_model_option(&target) {
                return Err(IdeError::invalid("This setting is not available on the selected model"));
            }
            if recovered_model {
                (target, None)
            } else if !target.values.iter().any(|v| v.value == value) {
                if target.category.as_deref() != Some("model") {
                    return Err(IdeError::invalid(format!("{} has no value {value}", target.name)));
                }
                (target, None)
            } else {
                let switching_model = target.category.as_deref() == Some("model");
                if switching_model {
                    if s.pending_model.is_some() && s.busy {
                        return Err(IdeError::invalid("The pending model settings cannot be changed now"));
                    }
                    s.model_choice += 1;
                    s.pending_model = None;
                    s.discovering_model = None;
                }
                let previous_levels = (switching_model && target.current.as_deref() != Some(value.as_str()))
                    .then(|| s.task.config.extract_if(.., |o| config::is_per_model_option(o)).collect::<Vec<_>>());
                s.wanted.retain(|c| c.id != option);
                s.wanted.push(AgentConfigChoice { id: option.to_owned(), value: value.clone() });
                s.task.config.iter_mut().find(|o| o.id == option).expect("selected setting").current =
                    Some(value.clone());
                s.task.model = model_of(&s.task.config).or(s.task.model.take());
                (target, Some((s.model_choice, previous_levels)))
            }
        };
        let Some((model_choice, previous_levels)) = change else {
            return task.switch_discovered_model(target, value).await;
        };
        let previous = target.current.clone();
        let approvals = config::is_approval_option(&target) || target.id == "collaboration_mode";
        if approvals {
            task.sync_review_mode().await?;
        }
        // Cursor's `session/set_config_option` (Fast, effort) can take seconds. Show the
        // choice first so the switch and slider move immediately.
        task.persist();
        task.emit_task();

        let live = task.live.lock().clone().filter(|l| !l.peer.is_closed());
        // The task's copy holds its model's per-model options unless a model switch the agent
        // never reported dropped them: caching that copy would erase the model's known levels.
        let mut model_options = (target.category.as_deref() != Some("model")
            || previous.as_deref() == Some(value.as_str()))
            && task.state.lock().task.config.iter().any(config::is_per_model_option);
        if live.is_none()
            && target.category.as_deref() == Some("model")
            && (previous.as_deref() != Some(value.as_str()) || !model_options)
        {
            let provider = task.state.lock().task.provider.clone();
            let levels = task.shared.paths.catalogs.load_levels(&task.shared, &provider, &value).await;
            // Another selection may have superseded this discovery while it was waiting.
            if task.state.lock().model_choice != model_choice {
                return Ok(());
            }
            let levels = match levels {
                Ok(levels) => levels,
                Err(error) => {
                    restore_config_choice(&task, &target, &value, previous.as_deref(), model_choice, previous_levels);
                    task.persist();
                    task.emit_task();
                    return Err(IdeError::unavailable(error));
                }
            };
            let mut s = task.state.lock();
            if s.model_choice != model_choice {
                return Ok(());
            }
            s.task.config.retain(|o| !config::is_per_model_option(o));
            s.task.config.extend(levels);
            model_options = true;
        }
        let mut fresh_reported = false;
        if let Some(live) = live.filter(|_| !config::is_client_approval(option)) {
            let (method, mut params) = config::set_request(&target, &value);
            params["sessionId"] = json!(live.session);
            let reply: Value = match live.peer.request(method, params, None).await {
                Ok(reply) => reply,
                Err(e) => {
                    restore_config_choice(&task, &target, &value, previous.as_deref(), model_choice, previous_levels);
                    if approvals {
                        task.sync_review_mode().await?;
                    }
                    task.persist();
                    task.emit_task();
                    return Err(IdeError::internal(task.describe(e)));
                }
            };
            if task.state.lock().task.provider != provider
                || (target.category.as_deref() == Some("model") && task.state.lock().model_choice != model_choice)
            {
                return Ok(());
            }
            if let Some(options) = reply.get("configOptions") {
                task.merge_session_config(&mut task.state.lock(), options, Some(live.driver));
                model_options = true;
                fresh_reported = true;
            } else if target.category.as_deref() == Some("model") {
                // Old model controls were removed above, so these came from an update
                // that preceded the response.
                model_options = task.state.lock().task.config.iter().any(config::is_per_model_option);
            }
        }
        let changes_context = target.category.as_deref() == Some("model") || config::is_context_option(&target.id);
        let mut context_changed = false;
        {
            let mut s = task.state.lock();
            if s.task.provider != provider
                || (target.category.as_deref() == Some("model") && s.model_choice != model_choice)
            {
                return Ok(());
            }
            if !model_options && target.category.as_deref() == Some("model") {
                s.task.config.retain(|o| !config::is_per_model_option(o));
            }
            if !fresh_reported && let Some(o) = s.task.config.iter_mut().find(|o| o.id == option) {
                o.current = Some(value.clone());
            }
            s.task.model = model_of(&s.task.config).or(s.task.model.take());
            sync_usage_context_size(&mut s.task);
            if changes_context && previous.as_deref() != Some(value.as_str()) {
                s.bump_context_usage_epoch();
                context_changed = true;
            }
            let provider = s.task.provider.clone();
            let config = s.task.config.clone();
            let model = s.task.model.clone().filter(|_| model_options);
            drop(s);
            task.shared.remember(&provider, Some(&config), None, model.as_deref());
        }
        if approvals || fresh_reported {
            task.sync_review_mode().await?;
        }
        task.approve_pending();
        task.persist();
        task.emit_task();
        if context_changed {
            let epoch = task.shared.shutdown_epoch();
            task.refresh_context_usage(epoch);
        }
        Ok(())
    }

    /// Copies the task's conversation into a new task in the same directory, up to its
    /// first `turns` turns (all of them when `None`). The copy loads its own session on
    /// its first message.
    pub async fn fork(&self, id: &str, turns: Option<u32>) -> IdeResult<AgentTask> {
        let source = self.task(id)?;
        // While a turn runs, the copy stops before it.
        let running = {
            let s = source.state.lock();
            let turn_runs =
                matches!(s.task.status, AgentStatus::Starting | AgentStatus::Running | AgentStatus::NeedsInput)
                    && running_turn(&s.history.conversation.main.entries).is_some();
            if s.busy && !turn_runs {
                return Err(IdeError::invalid("wait until the agent is done"));
            }
            s.busy
        };
        let epoch = self.shared.shutdown_epoch();
        // A Codex fork must be opened by its own task: the creating app-server owns its writer.
        // It can also fork a recorded thread whose writer is held by another process.
        let (source_provider, source_session, portable) = {
            let s = source.state.lock();
            (s.task.provider.clone(), s.session_id.clone(), !s.task.previous_agents.is_empty())
        };
        let codex_source = source
            .shared
            .spec(&source_provider)
            .is_some_and(|spec| spec.driver == provider::Driver::Codex)
            .then_some(source_session.clone())
            .flatten();
        let needs_replay = source.adopts_replay();
        let skip_native = if portable || codex_source.is_some() || (!needs_replay && source_session.is_none()) {
            true
        } else if needs_replay {
            false
        } else {
            let (pre_sent_keep, pre_sent_total) = {
                let s = source.state.lock();
                let starts = turn_starts(&s.history.conversation.main.entries);
                let pre_total = starts.len() as u32;
                let pre_done = pre_total - u32::from(running);
                let pre_keep = turns.unwrap_or(pre_done).min(pre_done);
                let sent_keep = (0..pre_keep as usize).filter(|&t| !turn_never_ran(&s, &starts, t)).count() as u32;
                let sent_total = (0..pre_total as usize).filter(|&t| !turn_never_ran(&s, &starts, t)).count() as u32;
                (sent_keep, sent_total)
            };
            let known_native = source
                .live
                .lock()
                .as_ref()
                .map(|l| l.capabilities)
                .or_else(|| self.shared.probes.lock().get(&source_provider).map(|p| p.capabilities));
            known_native.is_some_and(|c| !c.fork || (pre_sent_keep < pre_sent_total && !c.rollback))
                || pre_sent_keep == 0
        };
        let live =
            if !skip_native { Some(source.ensure_session(epoch).await.map_err(IdeError::internal)?) } else { None };
        let (keep, sent_keep, sent_total) = {
            let s = source.state.lock();
            let starts = turn_starts(&s.history.conversation.main.entries);
            let total = starts.len() as u32;
            let done = total - u32::from(running);
            let keep = turns.unwrap_or(done).min(done);
            let sent_keep = (0..keep as usize).filter(|&t| !turn_never_ran(&s, &starts, t)).count() as u32;
            let sent_total = (0..total as usize).filter(|&t| !turn_never_ran(&s, &starts, t)).count() as u32;
            (keep, sent_keep, sent_total)
        };
        if (keep == 0 || sent_keep == 0) && running {
            if live.is_some() {
                source.release_when_idle();
            }
            return Err(IdeError::invalid("wait until the agent finishes its first turn"));
        }
        let use_handoff = portable
            || sent_keep == 0
            || (codex_source.is_none()
                && live
                    .as_ref()
                    .is_none_or(|l| !l.capabilities.fork || (sent_keep < sent_total && !l.capabilities.rollback)));
        let session = if !use_handoff && let Some(live) = &live {
            let (cwd, provider_id, mcp_overrides, project_root) = {
                let s = source.state.lock();
                let t = &s.task;
                (t.cwd.0.clone(), t.provider.clone(), t.mcp_overrides.clone(), t.project_root.clone().map(|p| p.0))
            };
            let base_id = source.shared.base_id(&provider_id);
            source.shared.prepare_mcp_servers().await;
            let mcp_servers = source.shared.mcp_servers_for_session(&base_id, &live.init, &mcp_overrides, None);
            let roots = source.shared.additional_directories(&live.init, &cwd, project_root.as_deref());
            let skills_delivery = source.stage_skills(stage_key(live.driver), &cwd).await;
            let memory_delivery = source.memory_delivery(live.driver, &base_id);
            let cwd_s = ide_core::canonicalize(&cwd).unwrap_or(cwd).to_string_lossy().into_owned();
            let reply: Value = live
                .peer
                .request(
                    "session/fork",
                    {
                        let mut params = session_params(
                            &cwd_s,
                            &mcp_servers,
                            skills_delivery.as_ref(),
                            memory_delivery.as_ref(),
                            &roots,
                        );
                        params["sessionId"] = json!(live.session);
                        set_openidea_meta(&mut params, "forkTurns", json!(sent_keep));
                        params
                    },
                    None,
                )
                .await
                .map_err(|e| IdeError::internal(source.describe(e)))?;
            let id = reply
                .get("sessionId")
                .and_then(Value::as_str)
                .ok_or_else(|| IdeError::internal("the agent returned no session"))?
                .to_owned();
            Some((id, forked_turns(&reply) == Some(sent_keep)))
        } else {
            None
        };
        let file = {
            let s = source.state.lock();
            let mut entries = s.history.conversation.main.entries.clone();
            if let Some(&cut) = turn_starts(&entries).get(keep as usize) {
                entries.truncate(cut);
            }
            let now = now_ms();
            let mut previous_agents = s.task.previous_agents.clone();
            if portable {
                handoff::retain_history(&mut previous_agents, &s.task.provider, entries.len());
            }
            let mut task = AgentTask {
                turn_ended: false,
                imported: false,
                expired_checkpoints: s.task.expired_checkpoints.as_deref().cloned().map(|mut expired| {
                    expired.turns = expired.turns.min(keep);
                    Box::new(expired)
                }),
                previous_agents,
                id: uuid::Uuid::new_v4().simple().to_string(),
                status: AgentStatus::Ready,
                error: None,
                created_ms: now,
                updated_ms: now,
                usage: None,
                queue: Vec::new(),
                steering: Vec::new(),
                resets_ms: None,
                retry: None,
                background: Box::default(),
                stats: Box::default(),
                interrupted: None,
                unread: false,
                automation: None,
                batch: None,
                applied: false,
                prompt_suggestions: Box::default(),
                swarm: None,
                remote: None,
                ..s.task.clone()
            };
            // Client approval bypass is granted to one task ID.
            if let Some(approval) = task.config.iter_mut().find(|option| option.id == config::CLIENT_APPROVAL) {
                approval.current = Some("ask".into());
            }
            let mut wanted = s.wanted.clone();
            wanted.retain(|choice| choice.id != config::CLIENT_APPROVAL);
            let (session, cut) = match session {
                Some((id, cut)) => (Some(id), cut),
                None => (None, false),
            };
            TaskFile {
                task,
                session_id: session,
                entries,
                wanted,
                pending_model: None,
                pending_switch: None,
                before: (*s.before).clone(),
                saved: s.saved.clone(),
                touched: s.touched.as_deref().cloned(),
                ide_saves: s.ide_saves.clone(),
                claude_worktree_paths: s.claude_worktree_paths.clone(),
                // The copies are the source's: the fork's turns are recorded as it runs them.
                turn: None,
                turns: Vec::new(),
                unsent_turns: s.history.unsent_turns.iter().copied().filter(|&t| t < keep).collect(),
                subagents: s.history.conversation.saved_subagents(),
                pending_rollback: if cut || use_handoff { 0 } else { sent_total.saturating_sub(sent_keep) },
                title_renamed: s.title_renamed,
                auto_title: s.auto_title.clone(),
                ephemeral: s.ephemeral,
                needs_handoff: use_handoff && sent_keep > 0,
                pending_native_fork: codex_source.filter(|_| !use_handoff).map(|source| ForkStart {
                    source,
                    target: None,
                    turns: Some(sent_keep),
                }),
                applied_files: BTreeMap::new(),
                pending_judge: None,
                ide_mcp_invocations: Vec::new(),
                startup_memory_ids: None,
                baseline_pending: s.baseline_pending,
                context_usage: None,
            }
        };
        // Copying may have started the source's agent: it stops again once idle.
        if live.is_some() {
            source.release_when_idle();
        }
        let task = Task::restore(file, self.shared.clone());
        // The source's agent goes on with what it still works on.
        task.state.lock().history.conversation.settle(now_ms());
        if use_handoff {
            task.state.lock().history.conversation.archive_session();
        } else if live.is_none() {
            // Establish the fork before returning so its snapshot cannot drift while the source continues.
            task.ensure_session(epoch).await.map_err(IdeError::internal)?;
            task.release_when_idle();
        }
        {
            let mut tasks = self.tasks.write();
            if self.shared.shut_down_since(epoch) {
                drop(tasks);
                task.kill();
                return Err(IdeError::invalid("The agent manager shut down."));
            }
            tasks.insert(task.id.clone(), task.clone());
        }
        task.persist();
        task.emit_task();
        let copy = task.state.lock().task.clone();
        Ok(copy)
    }

    /// Drops the task's turns after its first `turns`, in the agent's session and in the
    /// conversation; returns the message that started the first dropped turn. With `files`,
    /// the files the dropped turns changed go back as they were when the first of them
    /// started; otherwise they stay as they are.
    pub async fn rollback(&self, id: &str, turns: u32, files: bool) -> IdeResult<Option<AgentPrompt>> {
        let task = self.task(id)?;
        let (starts, cut, sent_dropped) = {
            let mut s = task.state.lock();
            if s.busy {
                return Err(IdeError::invalid("wait until the agent is done"));
            }
            let starts = turn_starts(&s.history.conversation.main.entries);
            let Some(&cut) = starts.get(turns as usize) else { return Ok(None) };
            let sent_dropped =
                (turns as usize..starts.len()).filter(|&t| !turn_never_ran(&s, &starts, t)).count() as u32;
            s.busy = true;
            (starts, cut, sent_dropped)
        };
        let guard = BusyGuard(task.clone());
        // Read and checked before anything changes: a file that can't go back stops it all.
        let (planned, skipped) =
            if files { self.plan_rewind(&task, turns as usize, starts.len()).await? } else { Default::default() };
        let (had_previous_agents, has_session, provider) = {
            let s = task.state.lock();
            (!s.task.previous_agents.is_empty(), s.session_id.is_some(), s.task.provider.clone())
        };
        // Every dropped turn was cancelled or failed before `session/prompt`, so the agent's
        // session never saw them: truncate locally without rewinding or resetting the session.
        if turns > 0 && sent_dropped == 0 && !had_previous_agents {
            let restamped = self.write_rewind(&task, planned).await?;
            self.notify_kept_saves(id, skipped);
            let (first, dir, kept) = {
                let mut s = task.state.lock();
                let first = match s.history.conversation.main.entries.get(cut) {
                    Some(AgentEntry::User { text, .. }) => {
                        Some(AgentPrompt { text: text.clone(), ..Default::default() })
                    }
                    _ => None,
                };
                s.history.conversation.truncate(cut);
                s.ide_mcp_invocations.retain(|r| r.turn_index > 0 && r.turn_index <= turns);
                s.task.prompt_suggestions.clear();
                s.task.updated_ms = now_ms();
                Self::finish_rewind(&mut s, turns as usize, restamped);
                (first, task.turn_dir(), s.history.turns.clone())
            };
            drop(guard);
            task.streamed.lock().clear();
            task.persist();
            self.shared.emit(AgentEvent::Truncated { task: id.to_owned(), length: cut as u32 });
            task.emit_task();
            self.prune_turn_copies(dir, kept).await;
            return Ok(first);
        }
        let known_no_rollback = task
            .live
            .lock()
            .as_ref()
            .map(|l| !l.capabilities.rollback)
            .or_else(|| self.shared.probes.lock().get(&provider).map(|p| !p.capabilities.rollback))
            .unwrap_or(false);
        let native_live = if turns > 0 && !had_previous_agents && has_session && !known_no_rollback {
            let epoch = self.shared.shutdown_epoch();
            let live = task.ensure_session(epoch).await.map_err(IdeError::internal)?;
            live.capabilities.rollback.then_some(live)
        } else {
            None
        };
        if let Some(live) = native_live {
            let drop_turns = sent_dropped;
            let mut params = json!({ "sessionId": live.session, "turns": drop_turns });
            task.add_subagent_links(&mut params, cut);
            if live.driver == provider::Driver::Codex {
                let mut s = task.state.lock();
                let (dropped, resumed) = task.cancel_dropped_requests(&mut s, cut);
                if !dropped.is_empty() {
                    set_openidea_meta(&mut params, "droppedSubagents", json!(dropped));
                }
                if resumed {
                    drop(s);
                    task.emit_task();
                }
            }
            let _: Value = live
                .peer
                .request("_openidea/rollback", params, None)
                .await
                .map_err(|e| IdeError::internal(task.describe(e)))?;
            let restamped = self.write_rewind(&task, planned).await?;
            self.notify_kept_saves(id, skipped);
            // Claude replaces its process on rollback; Codex keeps its subagents running.
            let stopped_work = live.driver == provider::Driver::Claude;
            if stopped_work {
                task.cancel_permissions();
            }
            let (first, dir, kept, dirty) = {
                let mut s = task.state.lock();
                let first = match s.history.conversation.main.entries.get(cut) {
                    Some(AgentEntry::User { text, .. }) => {
                        Some(AgentPrompt { text: text.clone(), ..Default::default() })
                    }
                    _ => None,
                };
                if live.driver == provider::Driver::Codex {
                    // A request can arrive while the driver waits for the interrupted turns.
                    task.cancel_dropped_requests(&mut s, cut);
                }
                let open: Vec<_> = {
                    let pending = task.permissions.lock();
                    s.history.conversation.main.entries[cut..].iter().filter(|entry| {
                        matches!(entry, AgentEntry::Permission { id, chosen: None, .. } if pending.contains_key(id))
                    }).cloned().collect()
                };
                s.history.conversation.truncate(cut);
                let mut dirty = if stopped_work { s.settle_stopped_work() } else { Vec::new() };
                for card in open {
                    dirty.push((None, s.history.conversation.main.push(card)));
                }
                s.ide_mcp_invocations.retain(|r| r.turn_index > 0 && r.turn_index <= turns);
                s.invalidate_context_usage();
                s.task.prompt_suggestions.clear();
                s.task.updated_ms = now_ms();
                Self::finish_rewind(&mut s, turns as usize, restamped);
                (first, task.turn_dir(), s.history.turns.clone(), dirty)
            };
            drop(guard);
            task.streamed.lock().clear();
            task.persist();
            self.shared.emit(AgentEvent::Truncated { task: id.to_owned(), length: cut as u32 });
            if !dirty.is_empty() {
                task.mark_dirty(dirty);
            }
            task.emit_task();
            self.prune_turn_copies(dir, kept).await;
            let epoch = self.shared.shutdown_epoch();
            task.refresh_context_usage(epoch);
            // Undoing may have started the agent: it stops again once idle.
            task.release_when_idle();
            return Ok(first);
        }
        // Dropping every turn, rewinding across an agent switch, or rolling back an agent without
        // native rollback starts a fresh session (seeded with handoff context when turns remain).
        if let Some(live) = task.take_live_for_close() {
            if live.driver == provider::Driver::Claude {
                // Commands beyond the reach of close_live could rewrite the files we're about to restore.
                let stop = live.peer.request::<_, Value>(
                    "_openidea/stop_with_commands",
                    json!({ "sessionId": live.session }),
                    None,
                );
                match tokio::time::timeout(Duration::from_secs(10), stop).await {
                    Ok(Ok(_)) => {}
                    Ok(Err(e)) => tracing::warn!("stopping Claude commands before rollback: {e}"),
                    Err(_) => tracing::warn!("timed out stopping Claude commands before rollback"),
                }
            }
            close_live(live).await;
        }
        let restamped = self.write_rewind(&task, planned).await?;
        self.notify_kept_saves(id, skipped);
        let (first, dir, kept, dirty) = {
            let mut s = task.state.lock();
            let first = match s.history.conversation.main.entries.get(cut) {
                Some(AgentEntry::User { text, .. }) => Some(AgentPrompt { text: text.clone(), ..Default::default() }),
                _ => None,
            };
            s.session_id = None;
            s.pending_model = None;
            s.model_choice += 1;
            s.discovering_model = None;
            let mut dirty = if turns == 0 {
                s.history.conversation = Conversation::default();
                s.ide_mcp_invocations.clear();
                s.task.previous_agents.clear();
                Vec::new()
            } else {
                s.history.conversation.truncate(cut);
                s.ide_mcp_invocations.retain(|r| r.turn_index > 0 && r.turn_index <= turns);
                if !s.task.previous_agents.is_empty() {
                    let current = s.task.provider.clone();
                    handoff::retain_history(&mut s.task.previous_agents, &current, cut);
                }
                s.history.conversation.archive_session()
            };
            dirty.extend(s.settle_stopped_work());
            s.needs_handoff = turns != 0;
            // The fresh session reports its own usage; nothing carries over.
            s.task.usage = None;
            s.invalidate_context_usage();
            s.task.prompt_suggestions.clear();
            s.pending_rollback = 0;
            s.task.updated_ms = now_ms();
            Self::finish_rewind(&mut s, turns as usize, restamped);
            (first, task.turn_dir(), s.history.turns.clone(), dirty)
        };
        drop(guard);
        task.streamed.lock().clear();
        task.persist();
        self.shared
            .emit(AgentEvent::Truncated { task: id.to_owned(), length: if turns == 0 { 0 } else { cut as u32 } });
        task.mark_dirty(dirty);
        task.emit_task();
        self.prune_turn_copies(dir, kept).await;
        Ok(first)
    }

    /// What `provider` reports about itself, from `initialize` alone: no session is opened,
    /// so no MCP server, hook or sign-in runs. A successful answer is remembered until
    /// `refresh`; a failed one is not, so a transient startup failure (a CLI updating itself,
    /// a busy machine) is retried on the next call instead of being shown for the rest of
    /// the session.
    pub async fn probe(&self, provider: &str, refresh: bool) -> IdeResult<AgentProbe> {
        if !refresh && let Some(p) = self.shared.probes.lock().get(provider) {
            return Ok(p.clone());
        }
        let raw_spec =
            self.shared.spec(provider).ok_or_else(|| IdeError::invalid(format!("unknown agent {provider}")))?;
        let can_fallback =
            raw_spec.driver == provider::Driver::Copilot && !self.shared.uses_copilot_acp_fallback(&raw_spec);
        let mut active_spec = if raw_spec.driver == provider::Driver::Copilot && !can_fallback {
            native::copilot::acp_fallback_spec(&raw_spec)
        } else {
            raw_spec.clone()
        };
        let reply = match self.probe_once(&active_spec).await {
            Ok(reply) => Ok(reply),
            Err((err, fallback)) if can_fallback && fallback != native::copilot::AcpFallback::None => {
                tracing::warn!("Copilot headless probe failed ({err}); falling back to `copilot --acp`");
                active_spec = native::copilot::acp_fallback_spec(&raw_spec);
                let reply = self.probe_once(&active_spec).await.map_err(|(e, _)| e);
                if reply.is_ok() && fallback == native::copilot::AcpFallback::Sticky {
                    self.shared.mark_copilot_acp_fallback(&raw_spec);
                }
                reply
            }
            Err((err, _)) => Err(err),
        };
        let mut probe = AgentProbe {
            provider: active_spec.id.clone(),
            name: None,
            version: None,
            protocol: match active_spec.driver {
                provider::Driver::Acp => "ACP".into(),
                _ => "native".into(),
            },
            capabilities: AgentCapabilities::default(),
            auth_methods: Vec::new(),
            error: None,
        };
        match reply {
            Ok(reply) => {
                let init = acp::Negotiated::from_initialize(&reply);
                let info = init.agent_info.clone().unwrap_or_default();
                let text = |k: &str| info.get(k).and_then(Value::as_str).map(str::to_owned);
                probe.name = text("title").or_else(|| text("name"));
                probe.version = text("version");
                if active_spec.driver == provider::Driver::Acp {
                    probe.protocol = format!("ACP v{}", init.generation);
                }
                probe.capabilities = capabilities_of(&init).0;
                probe.auth_methods = init
                    .auth_methods
                    .iter()
                    .filter_map(|m| m.get("name").or_else(|| m.get("id")).and_then(Value::as_str).map(str::to_owned))
                    .collect();
            }
            Err(e) => probe.error = Some(e),
        }
        if probe.error.is_none() {
            self.shared.probes.lock().insert(active_spec.id, probe.clone());
        }
        Ok(probe)
    }

    async fn probe_once(&self, spec: &provider::ProviderSpec) -> Result<Value, (String, native::copilot::AcpFallback)> {
        let spec = {
            let spec = spec.clone();
            let cwd = self.shared.paths.project_root.clone();
            tokio::task::spawn_blocking(move || spec.resolve_for_launch(&cwd).prepare_node(&cwd))
                .await
                .map_err(|e| (e.to_string(), native::copilot::AcpFallback::None))?
                .map_err(|e| (e.message, native::copilot::AcpFallback::None))?
        };
        let stderr: Arc<Mutex<VecDeque<String>>> = Arc::default();
        let lines = stderr.clone();
        let on_stderr: Box<dyn Fn(String) + Send + Sync> = Box::new(move |l| {
            let mut buf = lines.lock();
            if buf.len() == STDERR_LINES {
                buf.pop_front();
            }
            buf.push_back(l);
        });
        let started = (self.shared.connector)(
            &spec,
            &self.shared.paths.project_root,
            Arc::new(ide_jsonrpc::NoopHandler),
            on_stderr,
        );
        match started {
            Err(e) => Err((
                format!("Couldn't start {} (`{}`): {e}", spec.name, spec.command),
                if native::copilot::is_missing_binary_error(&e) {
                    native::copilot::AcpFallback::None
                } else {
                    native::copilot::AcpFallback::Sticky
                },
            )),
            Ok(peer) => {
                let params = acp::initialize_params(&client_info());
                let r = tokio::time::timeout(PROBE_TIMEOUT, peer.request::<_, Value>("initialize", params, None)).await;
                peer.kill();
                match r {
                    Ok(Ok(v)) => Ok(v),
                    Ok(Err(e)) => {
                        let fallback = native::copilot::fallback_for_rpc_error(&e, false);
                        Err((Self::probe_failure(&e, &spec, &stderr), fallback))
                    }
                    Err(_) => Err(("the agent did not answer".into(), native::copilot::AcpFallback::Once)),
                }
            }
        }
    }

    /// Why a probe failed, as the new-task page reads it: the error, the command that ran (a shim
    /// or a workspace-local toolchain shows up in that path), and every stderr line the process
    /// wrote. Its first line usually names the problem and the last only points at a site
    /// (`mise-shim: failed to execute mise …` / `See https://mise.jdx.dev …`), so a tail says more
    /// than its last line.
    fn probe_failure(e: &RpcError, spec: &provider::ProviderSpec, stderr: &Mutex<VecDeque<String>>) -> String {
        let mut text = format!("{e} (`{}`)", spec.command);
        let buf = stderr.lock();
        let tail: Vec<&str> = buf.iter().map(|l| l.trim()).filter(|l| !l.is_empty()).collect();
        if !tail.is_empty() {
            text.push_str(":\n");
            text.push_str(&tail.join("\n"));
        }
        text
    }

    /// Stops the current turn (`session/cancel`); its pending requests are cancelled.
    /// Queued messages stay queued. With `subagent`, stops only that subagent's work.
    pub fn cancel(&self, id: &str, subagent: Option<String>) -> IdeResult<()> {
        let task = self.task(id)?;
        match subagent {
            None => task.cancel_explicit(),
            Some(sub) => {
                if let Some(live) = task.live.lock().clone() {
                    let _ = live.peer.notify("session/cancel", json!({ "sessionId": sub }));
                }
                task.cancel_requests_of(&Some(sub));
            }
        }
        Ok(())
    }

    /// Resumes an interrupted task with a continuation turn (or immediately wakes a task
    /// waiting in the transient network outage loop).
    pub fn resume(&self, id: &str) -> IdeResult<()> {
        let task = self.task(id)?;
        enum Action {
            WakeNetwork,
            Run { prompt: AgentPrompt, recovery: Option<InterruptionReason>, truncated: bool, epoch: u64 },
        }
        let action = {
            let mut s = task.state.lock();
            if s.task.status == AgentStatus::Archived {
                return Err(IdeError::invalid("the task is archived"));
            }
            if s.discovering_model.is_some() {
                return Err(IdeError::unavailable("Model settings are still loading"));
            }
            if s.busy {
                if s.task.retry.as_ref().is_some_and(|r| r.deadline_ms.is_some()) {
                    Action::WakeNetwork
                } else {
                    return Err(IdeError::invalid("the agent is already running"));
                }
            } else {
                let Some(interrupted) = s.task.interrupted.take() else {
                    return Err(IdeError::invalid("the task is not interrupted"));
                };
                s.task.unread = false;
                let unsent_initial = s.session_id.is_none()
                    && s.history.conversation.main.entries.len() == 1
                    && matches!(&s.history.conversation.main.entries[0], AgentEntry::User { steered: false, .. });
                // A turn that failed (rather than one stopped by a window close or quit) before any
                // output may never have reached the agent's history.
                let failed = matches!(
                    interrupted.reason,
                    InterruptionReason::NetworkTimeout | InterruptionReason::CursorCapacity
                );
                let unanswered = unanswered_prompt(&s.history.conversation.main.entries).filter(|_| failed);
                let (prompt, recovery, truncated) = if unsent_initial {
                    let popped = s.history.conversation.main.entries.pop();
                    s.history.conversation.truncate(0);
                    s.ide_mcp_invocations.clear();
                    Self::finish_rewind(&mut s, 0, Vec::new());
                    match popped {
                        Some(AgentEntry::User { text, images, .. }) => {
                            (AgentPrompt { text, images, ..Default::default() }, None, true)
                        }
                        _ => (continuation_prompt_for(interrupted.reason), Some(interrupted.reason), false),
                    }
                } else if let Some((text, images)) = unanswered {
                    // The agent may never have recorded that prompt: send it again.
                    (AgentPrompt { text, images, ..Default::default() }, Some(interrupted.reason), false)
                } else {
                    (continuation_prompt_for(interrupted.reason), Some(interrupted.reason), false)
                };
                let epoch = self.shared.shutdown_epoch();
                s.busy = true;
                Action::Run { prompt, recovery, truncated, epoch }
            }
        };
        match action {
            Action::WakeNetwork => {
                task.force_resume_now.store(true, Ordering::Release);
                task.network_poke.notify_waiters();
            }
            Action::Run { prompt, recovery, truncated, epoch } => {
                if truncated {
                    task.streamed.lock().clear();
                    self.shared.emit(AgentEvent::Truncated { task: id.to_owned(), length: 0 });
                }
                self.shared.runtime.spawn(async move { task.run_with_recovery(prompt, None, recovery, epoch).await });
            }
        }
        Ok(())
    }

    /// Resumes every currently interrupted task and returns their IDs.
    pub fn resume_all_interrupted(&self) -> IdeResult<Vec<String>> {
        let mut candidates: Vec<(String, f64)> = self
            .tasks
            .read()
            .values()
            .filter_map(|task| {
                let s = task.state.lock();
                if s.task.status == AgentStatus::Archived || s.busy {
                    return None;
                }
                Some((task.id.clone(), s.task.interrupted.as_ref()?.at_ms))
            })
            .collect();
        candidates.sort_by(|a, b| b.1.total_cmp(&a.1));
        let mut resumed = Vec::new();
        for (id, _) in candidates {
            if self.resume(&id).is_ok() {
                resumed.push(id);
            }
        }
        Ok(resumed)
    }

    /// Clears a task's interrupted state without sending a continuation prompt.
    pub fn dismiss_interrupted(&self, id: &str) -> IdeResult<()> {
        let task = self.task(id)?;
        let changed = {
            let mut s = task.state.lock();
            let had_interrupted = s.task.interrupted.take().is_some();
            let had_unread = std::mem::replace(&mut s.task.unread, false);
            had_interrupted || had_unread
        };
        if changed {
            task.persist();
            task.emit_task();
        }
        Ok(())
    }

    /// Marks a task as read (`unread = false`) when the user opens or focuses it.
    pub fn mark_read(&self, id: &str) -> IdeResult<()> {
        self.set_unread(id, false)
    }

    pub fn set_unread(&self, id: &str, unread: bool) -> IdeResult<()> {
        let task = self.task(id)?;
        let changed = {
            let mut s = task.state.lock();
            std::mem::replace(&mut s.task.unread, unread) != unread
        };
        if changed {
            task.persist_soon_for_epoch(self.shared.shutdown_epoch());
            task.emit_task();
        }
        Ok(())
    }

    /// Overrides the recovery / network auto-retry window (`None` = global default,
    /// `Some(0)` = Off / Ask, `Some(m)` = `m` minutes) for task `id`.
    pub fn set_recovery_window(&self, id: &str, minutes: Option<u32>) -> IdeResult<()> {
        if let Some(m) = minutes
            && m > 7 * 24 * 60
        {
            return Err(IdeError::invalid("recovery window exceeds maximum"));
        }
        let task = self.task(id)?;
        let changed = {
            let mut s = task.state.lock();
            if s.task.recovery_window_mins == minutes {
                false
            } else {
                s.task.recovery_window_mins = minutes;
                true
            }
        };
        if changed {
            task.persist();
            task.emit_task();
            task.network_poke.notify_waiters();
        }
        Ok(())
    }

    /// Arms or clears the one-shot auto-resume flag on active/interrupted tasks before
    /// closing the project window or quitting OpenIDEA.
    pub fn set_auto_resume_once(&self, ids: &[String], enabled: bool) {
        for id in ids {
            let Ok(task) = self.task(id) else { continue };
            task.auto_resume_on_close.store(enabled, Ordering::Release);
            let changed = {
                let mut s = task.state.lock();
                if let Some(intr) = s.task.interrupted.as_deref_mut()
                    && intr.auto_resume_once != enabled
                {
                    intr.auto_resume_once = enabled && !intr.was_waiting_for_input;
                    true
                } else {
                    false
                }
            };
            if changed {
                task.persist();
                task.emit_task();
            }
        }
    }

    /// Wakes any task waiting in the transient network outage retry loop (e.g. when the
    /// frontend receives a browser `online` event) so reachability is probed immediately.
    pub fn poke_network(&self) {
        let tasks: Vec<Arc<Task>> = self.tasks.read().values().cloned().collect();
        for task in tasks {
            task.network_poke.notify_waiters();
        }
    }

    /// Reconciles interrupted tasks once per `AgentManager` incarnation according to the
    /// user's recovery policy and safety guardrails, returning what was auto-resumed vs left
    /// waiting for manual confirmation.
    pub fn reconcile_interrupted(&self) -> AgentRecoveryReport {
        let first_reconcile = !self.shared.reconciled.swap(true, Ordering::AcqRel);
        let (default_window, policy) = self.shared.recovery_settings();
        let now = now_ms();

        struct ReconcileCandidate {
            handle: Arc<Task>,
            intr: AgentInterrupted,
            isolation: Isolation,
            cwd: PathBuf,
            override_mins: Option<u32>,
            safe_session: bool,
            current_fp: Option<String>,
        }

        let handles: Vec<Arc<Task>> = self.tasks.read().values().cloned().collect();
        let mut active_local_cwds: HashSet<PathBuf> = HashSet::new();
        let mut interrupted_local_counts: HashMap<PathBuf, usize> = HashMap::new();
        let mut candidates: Vec<ReconcileCandidate> = Vec::new();

        let canon = |p: &Path| ide_core::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
        for handle in &handles {
            let s = handle.state.lock();
            if s.task.status == AgentStatus::Archived {
                continue;
            }
            let cwd = canon(&s.task.cwd.0);
            if s.busy || matches!(s.task.status, AgentStatus::Starting | AgentStatus::Running | AgentStatus::NeedsInput)
            {
                if s.task.isolation == Isolation::Local {
                    active_local_cwds.insert(cwd);
                }
                continue;
            }
            if let Some(intr) = s.task.interrupted.as_deref() {
                if s.task.isolation == Isolation::Local {
                    *interrupted_local_counts.entry(cwd.clone()).or_insert(0) += 1;
                }
                let current_fp = config::approval_fingerprint(&s.task.config);
                let safe_session = !s.ephemeral;
                candidates.push(ReconcileCandidate {
                    handle: handle.clone(),
                    intr: intr.clone(),
                    isolation: s.task.isolation,
                    cwd,
                    override_mins: s.task.recovery_window_mins,
                    safe_session,
                    current_fp,
                });
            }
        }

        candidates.sort_by(|a, b| b.intr.at_ms.total_cmp(&a.intr.at_ms));

        let mut auto_resumed = Vec::new();
        let mut remaining = Vec::new();

        for ReconcileCandidate { handle, intr, isolation, cwd, override_mins, safe_session, current_fp } in candidates {
            let window_mins = override_mins.unwrap_or_else(|| default_window.minutes());
            let within_window = window_mins > 0 && (now - intr.at_ms) <= (window_mins as f64) * 60_000.0;
            let policy_allows = if intr.auto_resume_once {
                true
            } else {
                match policy {
                    ide_core::settings::ResumeInterruptedPolicy::Off
                    | ide_core::settings::ResumeInterruptedPolicy::Ask => false,
                    ide_core::settings::ResumeInterruptedPolicy::Restart => {
                        matches!(intr.reason, InterruptionReason::Restart | InterruptionReason::BackendUpgrade)
                    }
                    ide_core::settings::ResumeInterruptedPolicy::Window => within_window,
                }
            };
            let local_conflict = isolation == Isolation::Local
                && (active_local_cwds.contains(&cwd) || interrupted_local_counts.get(&cwd).copied().unwrap_or(0) > 1);
            let approval_drifted = intr.approval_mode != current_fp;
            let eligible = first_reconcile
                && policy_allows
                && intr.reason != InterruptionReason::CursorCapacity
                && safe_session
                && !intr.was_waiting_for_input
                && !approval_drifted
                && !local_conflict
                && auto_resumed.len() < MAX_CONCURRENT_AUTO_RESUMES
                && handle.record_auto_resume_attempt(now);

            if eligible && self.resume(&handle.id).is_ok() {
                if isolation == Isolation::Local {
                    active_local_cwds.insert(cwd);
                }
                auto_resumed.push(handle.id.clone());
            } else {
                if first_reconcile && intr.auto_resume_once {
                    let cleared = {
                        let mut s = handle.state.lock();
                        if let Some(cur) = s.task.interrupted.as_deref_mut()
                            && cur.auto_resume_once
                        {
                            cur.auto_resume_once = false;
                            true
                        } else {
                            false
                        }
                    };
                    if cleared {
                        handle.persist();
                        handle.emit_task();
                    }
                }
                remaining.push(handle.id.clone());
            }
        }

        AgentRecoveryReport {
            instance_id: self.shared.instance_id.clone(),
            first_reconcile,
            auto_resumed,
            interrupted: remaining,
        }
    }

    /// Refresh limits for a connected agent without opening a session or sending a prompt.
    pub async fn refresh_usage_limits(&self, id: &str) -> IdeResult<()> {
        let task = self.task(id)?;
        let live = task
            .live
            .lock()
            .clone()
            .filter(|l| {
                l.quota.is_some()
                    && !l.peer.is_closed()
                    && l.limits_generation == self.shared.limits_generation(&l.provider)
            })
            .ok_or_else(|| IdeError::unavailable("no connected agent"))?;
        let model = task.state.lock().task.model.clone();
        self.shared.read_limits(&live, Some((id, model.as_deref()))).await
    }

    /// The account the connected agent of task `id` is signed in to; `None` when it reports none,
    /// as with an API key.
    pub async fn account(&self, id: &str) -> IdeResult<Option<String>> {
        let live = self.task(id)?.live.lock().clone().filter(|l| !l.peer.is_closed());
        let Some(live) = live.filter(|l| matches!(l.quota.as_deref(), Some(quota::Source::Native))) else {
            return Ok(None);
        };
        let request =
            live.peer.request::<_, Option<String>>("_openidea/account", json!({ "sessionId": live.session }), None);
        let account = tokio::time::timeout(Duration::from_secs(20), request)
            .await
            .map_err(|_| IdeError::unavailable("the agent did not report its account"))?
            .map_err(|_| IdeError::unavailable("the agent did not report its account"))?;
        Ok(account.filter(|a| !a.trim().is_empty()))
    }

    pub async fn context_usage(&self, id: &str) -> IdeResult<AgentContextUsage> {
        let task = self.task(id)?;
        let live = task.live.lock().clone().filter(|l| !l.peer.is_closed());
        let Some(live) = live else {
            let (cached, supports) = {
                let s = task.state.lock();
                (s.context_usage.clone(), s.task.capabilities.context_usage)
            };
            if supports && let Some(cached) = cached {
                return Ok(cached);
            }
            return Err(IdeError::unavailable("the agent session is offline"));
        };
        if !live.capabilities.context_usage {
            return Err(IdeError::unavailable("this agent does not report context details"));
        }
        let epoch = self.shared.shutdown_epoch();
        let ticket = task.begin_context_usage_request();
        match live
            .peer
            .request::<_, AgentContextUsage>("_openidea/context_usage", json!({ "sessionId": live.session }), None)
            .await
        {
            Ok(usage) => {
                task.record_context_usage(usage.clone(), ticket, &live.session, epoch);
                Ok(usage)
            }
            Err(error) => {
                let disconnected =
                    live.peer.is_closed() || task.live.lock().as_ref().is_none_or(|cur| cur.session != live.session);
                if disconnected && let Some(cached) = task.state.lock().context_usage.clone() {
                    return Ok(cached);
                }
                Err(IdeError::internal(task.describe(error)))
            }
        }
    }

    /// Stops background task `background` of task `id`.
    pub async fn stop_background(&self, id: &str, background: &str) -> IdeResult<()> {
        let task = self.task(id)?;
        let live = task.live.lock().clone().ok_or_else(|| IdeError::invalid("the agent is not running"))?;
        if !live.capabilities.background_tasks {
            return Err(IdeError::invalid("this agent can't stop a background task"));
        }
        let _: Value = live
            .peer
            .request("_openidea/stop_task", json!({ "sessionId": live.session, "taskId": background }), None)
            .await
            .map_err(|error| IdeError::internal(task.describe(error)))?;
        Ok(())
    }

    /// What background task `background` of task `id` printed after byte `from`, or its last part.
    pub async fn background_output(
        &self,
        id: &str,
        background: &str,
        from: Option<u64>,
    ) -> IdeResult<AgentBackgroundOutput> {
        let path = self.task(id)?.state.lock().background_outputs.get(background).cloned();
        let path = path.ok_or_else(|| IdeError::not_found("the agent did not report where the output is"))?;
        tokio::task::spawn_blocking(move || background::read(&path, from))
            .await
            .map_err(|e| IdeError::internal(e.to_string()))?
    }

    /// Answers permission request `permission` with option `option` (`None` cancels it).
    pub fn respond(&self, id: &str, permission: u32, option: Option<String>) -> IdeResult<()> {
        let task = self.task(id)?;
        let pending = task.permissions.lock().remove(&permission);
        match pending {
            Some(request) => {
                if matches!(option.as_deref(), Some("plan-accept-edits" | "plan-default"))
                    && self.shared.review_option()
                {
                    let mut next = task.state.lock().snapshot();
                    if next.provider == "claude" {
                        let mode =
                            if option.as_deref() == Some("plan-accept-edits") { "acceptEdits" } else { "default" };
                        config::set_mode(&mut next.config, mode);
                        self.shared.runtime.spawn_blocking(move || {
                            task.shared.review_mode(&task.id, task.shared.reviewed(&next));
                            config::set_mode(&mut task.state.lock().task.config, mode);
                            let _ = request.reply.send(option);
                        });
                        return Ok(());
                    }
                }
                let _ = request.reply.send(option);
                Ok(())
            }
            None => Err(IdeError::not_found("the request was already answered")),
        }
    }

    /// Replies to a non-blocking question without interrupting the agent's current turn.
    pub async fn answer_question(&self, id: &str, question: &str, answer: Option<String>) -> IdeResult<()> {
        let task = self.task(id)?;
        let _answering = task.answering_questions.lock().await;
        let questions = {
            let s = task.state.lock();
            s.history
                .conversation
                .main
                .entries
                .iter()
                .find_map(|entry| match entry {
                    AgentEntry::Question { id, questions, chosen: None, .. } if id == question => {
                        Some(questions.clone())
                    }
                    _ => None,
                })
                .ok_or_else(|| IdeError::not_found("the question was already answered"))?
        };
        let chosen = match answer {
            None => "Skipped".to_owned(),
            Some(answer) => {
                let (text, record) = async_questions::reply(&questions, &answer)?;
                let prompt = AgentPrompt { text, ..Default::default() };
                if let Err(prompt) = task.steer(prompt, false).await {
                    if task.state.lock().busy {
                        return Err(IdeError::unavailable("the reply could not join the running turn; try again"));
                    }
                    self.prompt(id, *prompt, false).await?;
                }
                record
            }
        };
        let changed = {
            let mut s = task.state.lock();
            s.history.conversation.main.entries.iter_mut().enumerate().find_map(|(index, entry)| match entry {
                AgentEntry::Question { id, chosen: current, .. } if id == question => {
                    *current = Some(chosen.clone());
                    Some((None, index))
                }
                _ => None,
            })
        };
        task.mark_dirty(changed);
        task.persist();
        Ok(())
    }

    /// Stops the agent and moves the task to Archived; its worktree stays.
    pub fn archive(&self, id: &str) -> IdeResult<()> {
        let task = self.task(id)?;
        task.retire_subagents();
        if let Some(live) = task.take_live_for_close() {
            close_live_soon(&self.shared.runtime, live);
        }
        // Not kept while archived; see `AgentManager::new`.
        {
            let mut s = task.state.lock();
            s.task.commands = Vec::new();
            s.task.subagent_types = Vec::new();
            if s.autonomous == AutonomousTurn::Running {
                s.autonomous = AutonomousTurn::Idle;
                s.busy = false;
                task.finish_turn_seq(&mut s);
            }
        }
        task.set_status(AgentStatus::Archived, None);
        Ok(())
    }

    /// Returns an archived task to the active list without starting the agent.
    pub fn unarchive(&self, id: &str) -> IdeResult<()> {
        let task = self.task(id)?;
        {
            let mut s = task.state.lock();
            if s.task.status != AgentStatus::Archived {
                return Ok(());
            }
            if s.busy {
                return Err(IdeError::invalid("the task is still stopping"));
            }
            s.task.status = AgentStatus::Ready;
            s.task.error = None;
            s.task.updated_ms = now_ms();
        }
        task.persist();
        task.emit_task();
        Ok(())
    }

    /// Renames the task. A blank title clears the custom name: the title from before
    /// the user named it comes back, and the agent's own later titles apply again.
    /// The agent's own id for task `id`'s session (what its CLI resumes), once it has one.
    pub fn session_id(&self, id: &str) -> IdeResult<Option<String>> {
        Ok(self.task(id)?.state.lock().session_id.clone())
    }

    pub fn rename(&self, id: &str, title: &str) -> IdeResult<()> {
        let title = title.trim();
        let task = self.task(id)?;
        if title.is_empty() {
            let changed = {
                let mut s = task.state.lock();
                if !s.title_renamed {
                    false
                } else if let Some(restored) = automatic_title(&s) {
                    let changed = s.task.title != restored || s.title_renamed;
                    s.task.title = restored;
                    s.title_renamed = false;
                    s.auto_title = None;
                    changed
                } else {
                    false
                }
            };
            if changed {
                task.persist();
                task.emit_task();
            }
            return Ok(());
        }
        let title: String = title.chars().take(200).collect();
        {
            let mut s = task.state.lock();
            if s.task.title == title && s.title_renamed {
                return Ok(());
            }
            // The title on screen is the automatic one until the user names the task.
            if !s.title_renamed {
                s.auto_title = Some(s.task.title.clone());
            }
            s.task.title = title;
            s.title_renamed = true;
        }
        task.persist();
        task.emit_task();
        Ok(())
    }

    /// Renames every attempt and judge in comparison batch `batch_id`.
    ///
    /// A blank title restores the batch's original automatic title while keeping `title_renamed`
    /// set (matching [`Self::create_batch`], unlike single-task [`Self::rename`]) so individual
    /// providers' later `session_info_update` titles do not drift batch members apart.
    pub fn rename_batch(&self, batch_id: &str, title: &str) -> IdeResult<()> {
        let title = title.trim();
        let (attempts, judges) = {
            let map = self.tasks.read();
            let mut attempts = Vec::new();
            let mut judges = Vec::new();
            for task in map.values() {
                let role =
                    task.state.lock().task.batch.as_ref().filter(|b| b.id == batch_id).map(|b| (b.role, b.index));
                match role {
                    Some((AgentBatchRole::Attempt, idx)) => attempts.push((idx, task.clone())),
                    Some((AgentBatchRole::Judge, _)) => judges.push(task.clone()),
                    None => {}
                }
            }
            attempts.sort_by_key(|(idx, _)| *idx);
            (attempts, judges)
        };
        if attempts.is_empty() && judges.is_empty() {
            return Err(IdeError::not_found(format!("no comparison batch {batch_id}")));
        }

        if title.is_empty() {
            let restored = attempts.iter().find_map(|(_, task)| automatic_title(&task.state.lock())).or_else(|| {
                judges.iter().find_map(|task| {
                    let s = task.state.lock();
                    s.auto_title
                        .as_deref()
                        .map(str::trim)
                        .filter(|t| !t.is_empty())
                        .map(|t| t.strip_prefix("Judge: ").unwrap_or(t).to_owned())
                })
            });
            let Some(restored) = restored else {
                return Ok(());
            };
            for (_, task) in attempts {
                let changed = {
                    let mut s = task.state.lock();
                    let changed = s.task.title != restored || s.auto_title.is_some() || !s.title_renamed;
                    if changed {
                        s.task.title = restored.clone();
                        s.title_renamed = true;
                        s.auto_title = None;
                    }
                    changed
                };
                if changed {
                    task.persist();
                    task.emit_task();
                }
            }
            let judge_title = format!("Judge: {restored}");
            for task in judges {
                let changed = {
                    let mut s = task.state.lock();
                    let changed = s.task.title != judge_title || s.auto_title.is_some() || !s.title_renamed;
                    if changed {
                        s.task.title = judge_title.clone();
                        s.title_renamed = true;
                        s.auto_title = None;
                    }
                    changed
                };
                if changed {
                    task.persist();
                    task.emit_task();
                }
            }
            return Ok(());
        }

        let title: String = title.chars().take(200).collect();
        for (_, task) in attempts {
            let changed = {
                let mut s = task.state.lock();
                if s.task.title == title && s.title_renamed {
                    false
                } else {
                    if s.auto_title.is_none() {
                        s.auto_title = Some(automatic_title(&s).unwrap_or_else(|| s.task.title.clone()));
                    }
                    s.task.title = title.clone();
                    s.title_renamed = true;
                    true
                }
            };
            if changed {
                task.persist();
                task.emit_task();
            }
        }
        let judge_title = format!("Judge: {title}");
        for task in judges {
            let changed = {
                let mut s = task.state.lock();
                if s.task.title == judge_title && s.title_renamed {
                    false
                } else {
                    if s.auto_title.is_none() {
                        let base = s.task.title.strip_prefix("Judge: ").unwrap_or(&s.task.title);
                        s.auto_title = Some(base.to_owned());
                    }
                    s.task.title = judge_title.clone();
                    s.title_renamed = true;
                    true
                }
            };
            if changed {
                task.persist();
                task.emit_task();
            }
        }
        Ok(())
    }

    /// Returns `true` if task `id` is tracked by this `AgentManager`.
    pub fn has_task(&self, id: &str) -> bool {
        self.tasks.read().contains_key(id)
    }

    /// Listed agent provider IDs configured on this host (no subprocess probing).
    pub fn known_provider_ids(&self) -> Vec<String> {
        self.shared.providers.read().iter().filter(|p| !provider::is_unlisted(p)).map(|p| p.id.clone()).collect()
    }

    /// Returns `true` if `id` matches a built-in or custom agent provider (reloading custom agent
    /// definitions on miss so newly added custom agents are recognized).
    pub fn has_provider(&self, id: &str) -> bool {
        if self.shared.providers.read().iter().any(|p| p.id == id) {
            return true;
        }
        self.reload_providers();
        self.shared.providers.read().iter().any(|p| p.id == id)
    }

    /// Resolves a live per-session MCP capability nonce in memory without touching disk.
    /// Returns `None` if the nonce is unknown, spoofed, or its owning [`Live`] session has closed.
    pub fn resolve_mcp_session_nonce(&self, nonce: &str) -> Option<McpCallerSession> {
        let task_id = {
            let nonces = self.shared.mcp_session_nonces.lock();
            let owner = nonces.get(nonce)?;
            if owner.peer.is_closed() {
                return None;
            }
            owner.task_id.clone()
        };
        let task = self.tasks.read().get(&task_id).cloned()?;
        let live = task.live.lock();
        let ready = live
            .as_ref()
            .is_some_and(|l| !l.peer.is_closed() && l.mcp_nonce.as_ref().is_some_and(|guard| guard.nonce == nonce));
        let s = task.state.lock();
        let is_automation_session = s.task.automation.is_some();
        let task_automation_id = s.task.automation.as_ref().map(|a| a.automation_id.clone());
        let in_scheduled_turn = s.active_scheduled_turn.is_some();
        let active_automation_id =
            if ready { s.active_scheduled_turn.as_ref().and_then(|m| m.automation_id.clone()) } else { None };
        Some(McpCallerSession {
            task_id,
            is_automation_session,
            task_automation_id,
            in_scheduled_turn,
            active_automation_id,
        })
    }

    /// Returns the store directory holding persisted task files and local observability summaries.
    pub fn store_dir(&self) -> PathBuf {
        self.shared.paths.store_dir.clone()
    }

    /// Records a server-verified built-in `ide-mcp` tool invocation onto task `task_id`.
    /// Uses debounced persistence and caps retained records per task so high-volume MCP sessions
    /// never block tool return paths or grow task files unboundedly.
    pub fn record_ide_mcp_invocation(&self, task_id: &str, mut record: McpInvocationRecord) -> bool {
        const MAX_IDE_MCP_INVOCATIONS: usize = 1000;
        let Some(task) = self.tasks.read().get(task_id).cloned() else {
            return false;
        };
        {
            let mut s = task.state.lock();
            if record.turn_index == 0 {
                let turns = s
                    .history
                    .conversation
                    .main
                    .entries
                    .iter()
                    .filter(|e| matches!(e, AgentEntry::User { steered: false, .. }))
                    .count() as u32;
                record.turn_index = turns;
            }
            s.ide_mcp_invocations.push(record);
            if s.ide_mcp_invocations.len() > MAX_IDE_MCP_INVOCATIONS {
                let drop_count = s.ide_mcp_invocations.len() - MAX_IDE_MCP_INVOCATIONS;
                s.ide_mcp_invocations.drain(..drop_count);
            }
            s.task.updated_ms = now_ms();
        }
        task.observability_rev.fetch_add(1, Ordering::Release);
        task.persist_soon_for_epoch(self.shared.shutdown_epoch());
        true
    }

    /// Lightweight `(task_id, updated_ms, overrides_fingerprint, dirty_in_memory)` headers for every
    /// task in this project, used by workspace observability to skip cloning full histories for
    /// unchanged tasks while invalidating cached rows immediately whenever per-task MCP/skill
    /// overrides or late subagent tool calls mutate state without changing `updated_ms`.
    pub fn task_observability_headers(&self) -> Vec<(String, f64, String, bool)> {
        let tasks: Vec<Arc<Task>> = self.tasks.read().values().cloned().collect();
        tasks
            .into_iter()
            .map(|t| {
                let dirty_in_memory =
                    t.observability_rev.load(Ordering::Acquire) != t.last_indexed_rev.load(Ordering::Acquire);
                let s = t.state.lock();
                (t.id.clone(), s.task.updated_ms, observability::task_overrides_fingerprint(&s.task), dirty_in_memory)
            })
            .collect()
    }

    /// Builds a complete observability snapshot of task `id` (loading lazy history if needed).
    pub fn task_observability_snapshot(&self, id: &str) -> IdeResult<TaskObservabilitySnapshot> {
        let task = self.task(id)?;
        Ok(snapshot_of_task(&task).0)
    }

    /// Builds observability snapshots only for the requested `ids` (skipping missing tasks),
    /// returning each snapshot paired with `(instance_id, observability_rev)` captured before reading state.
    pub fn task_observability_snapshots_for(&self, ids: &[String]) -> Vec<(TaskObservabilitySnapshot, u64, u64)> {
        let tasks: Vec<Arc<Task>> = {
            let map = self.tasks.read();
            ids.iter().filter_map(|id| map.get(id).cloned()).collect()
        };
        tasks.into_iter().map(|t| snapshot_of_task(&t)).collect()
    }

    /// Acknowledges that `observability-index.jsonl` has durably persisted the given
    /// `(task_id, instance_id, rev)` snapshots, advancing `last_indexed_rev` monotonically
    /// only when the map still holds the exact `Task` instance that was snapshotted.
    pub fn ack_observability_revs(&self, revs: &[(String, u64, u64)]) {
        let map = self.tasks.read();
        for (id, instance_id, rev) in revs {
            if let Some(task) = map.get(id)
                && task.instance_id == *instance_id
            {
                task.last_indexed_rev.fetch_max(*rev, Ordering::AcqRel);
            }
        }
    }

    /// Builds observability snapshots for every task in this project (for workspace analytics).
    pub fn all_task_observability_snapshots(&self) -> Vec<TaskObservabilitySnapshot> {
        let tasks: Vec<Arc<Task>> = self.tasks.read().values().cloned().collect();
        tasks.into_iter().map(|t| snapshot_of_task(&t).0).collect()
    }

    /// Returns `true` if task `id` has an active in-memory turn, live session peer, or pending
    /// permission channel in THIS `AgentManager` process (as opposed to a mirrored external task).
    pub fn has_live_session_or_permission(&self, id: &str) -> bool {
        let Some(task) = self.tasks.read().get(id).cloned() else {
            return false;
        };
        if !task.permissions.lock().is_empty() {
            return true;
        }
        if task.live.lock().as_ref().is_some_and(|l| !l.peer.is_closed()) {
            return true;
        }
        task.state.lock().busy
    }

    /// Mirrors a live task snapshot received from an external worker process into this manager
    /// without persisting over the worker's own task file.
    pub fn sync_external_task(&self, snap: AgentTask) {
        self.shared.externally_live_tasks.lock().insert(snap.id.clone());
        if let Some(existing) = self.tasks.read().get(&snap.id).cloned() {
            existing.state.lock().task = snap;
            existing.emit_task();
            return;
        }
        let path = self.shared.paths.store_dir.join(format!("{}.json", snap.id));
        if let Ok(bytes) = std::fs::read(&path)
            && let Ok((mut f, entries)) = read_head(&bytes)
        {
            f.task = snap;
            let restored = Task::restore_saved(f, entries, path, self.shared.clone());
            let emit = restored.clone();
            self.tasks.write().insert(restored.id.clone(), restored);
            emit.emit_task();
        }
    }

    /// Reloads task `id`'s persisted `TaskFile` from disk after an external worker run finishes
    /// so subsequent interactive turns in this process see the latest `session_id` and history.
    pub fn reload_task_from_disk(&self, id: &str) {
        self.shared.externally_live_tasks.lock().remove(id);
        let path = self.shared.paths.store_dir.join(format!("{id}.json"));
        let Ok(bytes) = std::fs::read(&path) else { return };
        let Ok((f, entries)) = read_head(&bytes) else { return };
        if self.has_live_session_or_permission(id) {
            return;
        }
        let restored = Task::restore_saved(f, entries, path, self.shared.clone());
        let emit = restored.clone();
        self.tasks.write().insert(id.to_owned(), restored);
        emit.emit_task();
    }

    /// Returns a snapshot of task `id` if it exists.
    pub fn task_snapshot(&self, id: &str) -> Option<AgentTask> {
        self.tasks.read().get(id).map(|t| t.state.lock().snapshot())
    }

    /// Re-applies the automation approval policy (`mode`, or interactive ceiling when `None` for
    /// `/loop` / `Send Later`) to an existing session before sending a scheduled turn, failing if
    /// a live session rejects or fails to confirm the required approval ceiling.
    pub async fn enforce_scheduled_turn_permissions(
        &self,
        id: &str,
        mode: Option<automation::AutomationPermissionMode>,
        extra_choices: &[AgentConfigChoice],
    ) -> IdeResult<()> {
        let task = self.task(id)?;
        task.enforce_scheduled_permissions_inner(mode, extra_choices).await
    }

    /// Updates the automation provenance recorded on task `id` (e.g. when `SameTask` starts a new scheduled run).
    pub fn set_task_automation(&self, id: &str, meta: Option<automation::AgentTaskAutomation>) -> IdeResult<()> {
        let task = self.task(id)?;
        {
            let mut s = task.state.lock();
            s.task.automation = meta.map(Box::new);
            s.task.updated_ms = now_ms();
        }
        task.persist();
        task.emit_task();
        Ok(())
    }

    /// Removes an idle automation worktree task's temporary Git worktree directory while
    /// preserving the task and its conversation history.
    ///
    /// Verifies the worktree's private `git_dir` ownership marker first, checks index + working
    /// tree + commit cleanliness right before non-forced `git worktree remove` when `require_clean`
    /// is `true`, and keeps the checkout untouched on any ownership or Git error.
    pub async fn clean_task_worktree(&self, id: &str, require_clean: bool) -> IdeResult<bool> {
        let task = self.task(id)?;
        let (isolation, busy, cwd, root, base_commit) = {
            let s = task.state.lock();
            (
                s.task.isolation,
                s.busy
                    || matches!(s.task.status, AgentStatus::Starting | AgentStatus::Running | AgentStatus::NeedsInput),
                s.task.cwd.0.clone(),
                s.task.project_root.clone().map(|p| p.0).unwrap_or_else(|| self.shared.paths.project_root.clone()),
                s.task.base_commit.clone(),
            )
        };
        if isolation != Isolation::Worktree || busy || !cwd.exists() {
            return Ok(false);
        }
        let target_root = worktree::shared_worktree_root(&self.shared.paths.worktrees_dir, &cwd);
        let shared = self.tasks.read().values().any(|t| {
            t.id != id
                && worktree::shared_worktree_root(&self.shared.paths.worktrees_dir, &t.state.lock().task.cwd.0)
                    == target_root
        });
        if shared {
            return Ok(false);
        }
        let live = task.kill();
        if let Some(peer) = live {
            let _ = tokio::time::timeout(EXIT_WAIT, peer.exited()).await;
        }
        let worktrees = self.shared.paths.worktrees_dir.clone();
        let root_clone = root.clone();
        let cwd_clone = cwd.clone();
        let task_id = id.to_owned();
        let removed = vcs(&self.shared, move || {
            worktree::remove_owned_automation_worktree(
                &root_clone,
                &worktrees,
                &cwd_clone,
                &task_id,
                base_commit.as_deref(),
                require_clean,
            )
        })
        .await?;
        if !removed {
            return Ok(false);
        }
        {
            let mut s = task.state.lock();
            s.task.isolation = Isolation::Local;
            s.task.cwd = IpcPath(root);
        }
        task.persist();
        task.emit_task();
        Ok(true)
    }

    /// Checks out (or creates and checks out) a Git branch in an idle task's working directory.
    /// Rejects archived tasks, untrusted local repos, or checkouts where this task or any sibling
    /// sharing the same worktree/repo is busy. Holds `BusyGuard` across the checkout to prevent
    /// concurrent turns/checkouts, and updates `task.branch` (plus `base`/`base_commit` when
    /// switching to an existing branch) for all worktree tasks sharing the checkout.
    pub async fn checkout_branch(&self, id: &str, branch: &str, create: bool) -> IdeResult<ide_vcs::CheckoutOutcome> {
        if !git_enabled(&self.shared) {
            return Err(IdeError::invalid("Git is disabled for this project"));
        }
        let task = self.task(id)?;
        let (isolation, raw_cwd) = {
            let s = task.state.lock();
            if s.task.status == AgentStatus::Archived {
                return Err(IdeError::invalid("cannot switch branches on an archived task"));
            }
            if s.busy || matches!(s.task.status, AgentStatus::Starting | AgentStatus::Running | AgentStatus::NeedsInput)
            {
                return Err(IdeError::invalid("stop the current turn before switching branches"));
            }
            (s.task.isolation, s.task.cwd.0.clone())
        };
        let cwd = if isolation == Isolation::Worktree {
            task.verify_worktree_cwd_confined()?
        } else {
            ensure_not_external_worktree(&task, "switching branches in an external worktree is not supported").await?;
            if let Some(repo) = Repo::discover(&raw_cwd)? {
                let canon_repo = ide_core::canonicalize(repo.root())?;
                if let Some(check) = self.shared.repo_trust.read().clone()
                    && !check(&canon_repo)
                {
                    return Err(IdeError::invalid(format!(
                        "Git repository {} is not trusted: trust the repository root before switching branches",
                        canon_repo.display()
                    )));
                }
            }
            raw_cwd
        };
        let local_repo_key = if isolation == Isolation::Local {
            Repo::discover(&cwd)?.and_then(|r| ide_core::canonicalize(r.root()).ok()).map(worktree::normalize_path_key)
        } else {
            None
        };
        let wt_root_key = if isolation == Isolation::Worktree {
            Some(worktree::shared_worktree_root(&self.shared.paths.worktrees_dir, &cwd))
        } else {
            None
        };
        // Collect all tasks sharing this checkout in deterministic BTreeMap ID order and acquire
        // BusyGuard on every one so concurrent turns, rollbacks, or checkouts cannot race.
        let (group, guards) = {
            let tasks = self.tasks.read();
            let mut group = Vec::new();
            let mut guards = Vec::new();
            for other in tasks.values() {
                let matches = if other.id == id {
                    true
                } else {
                    let (other_iso, other_cwd) = {
                        let s = other.state.lock();
                        (s.task.isolation, s.task.cwd.0.clone())
                    };
                    if let Some(ref target_wt) = wt_root_key {
                        worktree::shared_worktree_root(&self.shared.paths.worktrees_dir, &other_cwd) == *target_wt
                    } else if other_iso == Isolation::Local
                        && let Some(ref target_repo) = local_repo_key
                    {
                        Repo::discover(&other_cwd)
                            .ok()
                            .flatten()
                            .and_then(|r| ide_core::canonicalize(r.root()).ok())
                            .map(worktree::normalize_path_key)
                            .as_ref()
                            == Some(target_repo)
                    } else {
                        false
                    }
                };
                if !matches {
                    continue;
                }
                let mut s = other.state.lock();
                if other.id == id && s.task.status == AgentStatus::Archived {
                    return Err(IdeError::invalid("cannot switch branches on an archived task"));
                }
                if s.busy
                    || matches!(s.task.status, AgentStatus::Starting | AgentStatus::Running | AgentStatus::NeedsInput)
                {
                    return Err(IdeError::invalid(if other.id == id {
                        "stop the current turn before switching branches"
                    } else {
                        "another task sharing this checkout is currently running"
                    }));
                }
                s.busy = true;
                guards.push(BusyGuard(other.clone()));
                group.push(other.clone());
            }
            (group, guards)
        };
        let branch = branch.to_owned();
        let (current, head_commit, outcome) =
            vcs(&self.shared, move || worktree::checkout_branch(&cwd, &branch, create)).await?;
        let switched = matches!(
            outcome,
            ide_vcs::CheckoutOutcome::Done
                | ide_vcs::CheckoutOutcome::Conflicts { .. }
                | ide_vcs::CheckoutOutcome::RestoreFailed { .. }
        );
        let mut updated = Vec::new();
        if switched && isolation == Isolation::Worktree {
            for member in &group {
                let mut s = member.state.lock();
                if s.task.isolation != Isolation::Worktree {
                    continue;
                }
                s.task.branch = Some(current.clone());
                if !create {
                    s.task.base = Some(current.clone());
                    if let Some(ref commit) = head_commit {
                        s.task.base_commit = Some(commit.clone());
                    }
                }
                updated.push(member.clone());
            }
        }
        drop(guards);
        for member in updated {
            member.persist();
            member.emit_task();
        }
        Ok(outcome)
    }

    /// Forgets the task; with `remove_worktree` also deletes its worktree (the branch stays).
    /// `delete_session`: also delete what the agent keeps of the task's session and of every
    /// subagent's — the recorded agents' transcripts to the trash, an ACP agent's sessions over
    /// `session/delete` — unless another task holds the same session. What happened is reported
    /// back: an agent that refuses, is gone or has nothing to remove never fails the deletion.
    pub async fn delete(&self, id: &str, remove_worktree: bool, delete_session: bool) -> IdeResult<AgentDeleteOutcome> {
        if id.len() != 32 || !id.bytes().all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte)) {
            return Err(IdeError::invalid("invalid agent task id"));
        }
        // A store file `restore` skipped (unreadable, or written by a newer build) leaves its id in
        // the views with no task behind it. Deleting it is the only way out, so it succeeds and drops
        // the record: nothing is left to kill or to unwatch, and there is no worktree to remove.
        let existing = self.tasks.read().get(id).cloned();
        let Some(task) = existing else {
            self.forget(id);
            return Ok(AgentDeleteOutcome { history: AgentDeleteHistory::NotApplicable });
        };
        // Invalidate queued opens before closing the connecting peer. Refresh publication
        // holds this same lock through its task event, so Removed always comes last.
        task.file.lock().deleted = true;
        task.retire_subagents();
        // Captured before the live session goes away: the subagents' ids are what the agent has
        // to forget besides the task's own session.
        let (isolation, cwd, root, provider, session, deleted_batch_id, subagents) = {
            let s = task.state.lock();
            (
                s.task.isolation,
                s.task.cwd.0.clone(),
                s.task.project_root.clone().map(|p| p.0).unwrap_or_else(|| self.shared.paths.project_root.clone()),
                s.task.provider.clone(),
                s.session_id.clone(),
                s.task.batch.as_deref().filter(|b| b.role == AgentBatchRole::Attempt).map(|b| b.id.clone()),
                s.subagent_session_ids(),
            )
        };
        let history_kind = self.shared.spec(&provider).map(|spec| spec.session_history()).unwrap_or_default();
        // Children before the parent: an agent that keeps children as sessions of their own would
        // otherwise leave them behind as parentless sessions.
        let mut sessions: Vec<String> = subagents.into_iter().rev().collect();
        sessions.extend(session);
        // Deleting the record alone is the default: history is only removed when asked for.
        if !delete_session || history_kind == SessionHistory::None {
            sessions.clear();
        }
        // A session another task still holds (a copy of this task, say) must survive it.
        let held = self.sessions_held_besides(id);
        sessions.retain(|session| !held.contains(session));
        let mut history = AgentDeleteHistory::NotApplicable;
        // Its agent stops before the record goes, and deletes its own sessions while it is up.
        let live = match task.take_live_for_close() {
            Some(live) => {
                if history_kind == SessionHistory::Protocol && !sessions.is_empty() {
                    history = delete_sessions_over_acp(&live.peer, &live.init, &sessions).await;
                }
                Some(close_live(live).await)
            }
            None => None,
        };
        // A copy of the task (a fork) or a task reusing the worktree (even from a subdir) may
        // work in the same physical worktree checkout root.
        let target_root = worktree::shared_worktree_root(&self.shared.paths.worktrees_dir, &cwd);
        let shared = self.tasks.read().values().any(|t| {
            t.id != id
                && worktree::shared_worktree_root(&self.shared.paths.worktrees_dir, &t.state.lock().task.cwd.0)
                    == target_root
        });
        self.tasks.write().remove(id);
        let snapshot = task.state.lock().task.clone();
        self.forget_swarm_of(&snapshot);
        let remove_remote = snapshot.remote.as_deref().cloned().filter(|remote| {
            (remove_worktree || isolation == Isolation::Local)
                && !self.tasks.read().values().any(|t| {
                    t.state
                        .lock()
                        .task
                        .remote
                        .as_deref()
                        .is_some_and(|other| other.machine == remote.machine && other.cwd == remote.cwd)
                })
        });
        if let Some(ref bid) = deleted_batch_id {
            let epoch = self.shared.shutdown_epoch();
            let survivor = self
                .tasks
                .read()
                .values()
                .find(|t| {
                    t.state
                        .lock()
                        .task
                        .batch
                        .as_deref()
                        .is_some_and(|b| b.id == *bid && b.role == AgentBatchRole::Attempt)
                })
                .cloned();
            if let Some(survivor) = survivor {
                survivor.maybe_spawn_auto_judge(epoch);
            }
        }
        let saved = task.state.lock().saved.clone();
        if let Some(saved) = saved
            && !self.tasks.read().values().any(|t| t.state.lock().saved.as_ref() == Some(&saved))
            && let Ok(store) = ide_core::canonicalize(&self.shared.paths.store_dir)
        {
            let path = store.join(saved);
            if Self::store_contains(&store, &path) {
                let _ = std::fs::remove_dir_all(path);
            }
        }
        self.forget(id);
        // A task restored after a restart has no peer: a short-lived one can still delete sessions.
        if history_kind == SessionHistory::Protocol
            && !sessions.is_empty()
            && live.is_none()
            && let Some(spec) = self.shared.spec(&provider)
        {
            history = if snapshot.remote.is_some() {
                sessions_left(&sessions, "the agent ran on another computer")
            } else {
                self.delete_sessions_on_new_peer(&spec, &sessions).await
            };
        }
        let remove_worktree = remove_worktree && !shared && isolation == Isolation::Worktree && cwd.exists();
        // On Windows the agent's processes lock the folder (their working directory, open
        // files) until they have exited, and a CLI still running would write its transcript again.
        if (remove_worktree || history_kind == SessionHistory::Files && !sessions.is_empty())
            && let Some(peer) = live
        {
            let _ = tokio::time::timeout(EXIT_WAIT, peer.exited()).await;
        }
        if history_kind == SessionHistory::Files && !sessions.is_empty() {
            let files: Vec<PathBuf> =
                sessions.iter().flat_map(|session| self.agent_session_files(&provider, session, &cwd)).collect();
            // Nothing on disk (a session the CLI already dropped): nothing to report as removed.
            history = if files.is_empty() {
                AgentDeleteHistory::NotApplicable
            } else {
                let removed = u32::try_from(sessions.len()).unwrap_or(u32::MAX);
                let trashed = tokio::task::spawn_blocking(move || {
                    // To the trash: the CLI's history can be brought back from there.
                    let remove = if cfg!(test) { ide_vfs::delete_permanently } else { ide_vfs::delete };
                    files.iter().try_for_each(|file| remove(file))
                })
                .await;
                match trashed {
                    Ok(result) => result?,
                    Err(e) => return Err(IdeError::internal(format!("deleting the agent's session: {e}"))),
                }
                AgentDeleteHistory::Removed { sessions: removed }
            };
        }
        if remove_worktree {
            let worktrees = self.shared.paths.worktrees_dir.clone();
            vcs(&self.shared, move || worktree::remove(&root, &worktrees, &cwd)).await?;
        }
        if let Some(remote) = remove_remote
            && let Some(machines) = self.shared.machines.read().clone()
        {
            self.shared.runtime.spawn(async move {
                if let Err(e) = machines.remove_dir(&remote.machine, &remote.cwd).await {
                    tracing::debug!("removing remote swarm folder on {}: {e}", remote.label);
                }
            });
        }
        Ok(AgentDeleteOutcome { history })
    }

    /// Searches what the user and the agents wrote in the store's saved conversations.
    pub async fn search_history(&self, query: &str, limit: u32) -> IdeResult<AgentHistorySearchResult> {
        self.shared.search.search(query, limit).await
    }

    /// Drops what the store keeps for `id` and tells the views: the record, its turn directory and
    /// the skills farm it was given. Only the id is needed, so it also clears a task that
    /// [`Self::delete`] was handed without a task behind it.
    fn forget(&self, id: &str) {
        if let Ok(store) = ide_core::canonicalize(&self.shared.paths.store_dir) {
            let record = store.join(format!("{id}.json"));
            if Self::store_contains(&store, &record) {
                let _ = std::fs::remove_file(record);
            }
            let subagents = store.join(format!("{id}.subagents"));
            if Self::store_contains(&store, &subagents) {
                let _ = std::fs::remove_file(subagents);
            }
            let turn = store.join(format!("{id}.turn"));
            if Self::store_contains(&store, &turn) {
                let _ = std::fs::remove_dir_all(turn);
            }
            let applied = store.join(format!("{id}.applied"));
            if Self::store_contains(&store, &applied) {
                let _ = std::fs::remove_dir_all(applied);
            }
            let staged = attachments::task_dir(&store, id);
            if Self::store_contains(&store, &staged) {
                attachments::remove_dir(&staged);
            }
            if Self::store_contains(&store, &skills::farm_dir(&store, id)) {
                skills::remove_farm(&store, id);
            }
        }
        let (search, task) = (self.shared.search.clone(), id.to_owned());
        self.shared.runtime.spawn(async move { search.forget(&task).await });
        // The list drops the task now; removing a large worktree's folder can take a while.
        self.shared.emit(AgentEvent::Removed { id: id.to_owned() });
        // Its change claims go with it: a new task may claim the files it left in the checkout.
        self.shared.local_change_claims.lock().retain(|_, claim| claim.task != id);
    }

    fn store_contains(store: &Path, path: &Path) -> bool {
        ide_core::canonicalize(path).is_ok_and(|resolved| resolved != store && resolved.starts_with(store))
    }

    /// Stages client-uploaded attachment bytes (for remote, web, or mobile windows) into a
    /// read-only host folder scoped to `task` (or the draft staging folder before creation).
    pub async fn stage_attachment(
        &self,
        task: Option<&str>,
        name: String,
        data_base64: String,
    ) -> IdeResult<AgentStagedAttachment> {
        let max_b64 = attachments::MAX_UPLOAD_BYTES.div_ceil(3) * 4 + 16;
        if data_base64.len() > max_b64 {
            return Err(IdeError::invalid("attachment exceeds 25 MB upload limit"));
        }
        let dir = match task {
            Some(id) => {
                if !attachments::valid_task_id(id) {
                    return Err(IdeError::invalid("invalid task id"));
                }
                attachments::task_dir(&self.shared.paths.store_dir, id)
            }
            None => attachments::draft_dir(&self.shared.paths.store_dir),
        };
        let staged = tokio::task::spawn_blocking(move || -> IdeResult<attachments::StagedFile> {
            let trimmed: String = data_base64.chars().filter(|c| !c.is_ascii_whitespace()).collect();
            let bytes = base64::Engine::decode(&base64::engine::general_purpose::STANDARD, trimmed.as_bytes())
                .map_err(|_| IdeError::invalid("invalid base64 attachment payload"))?;
            if bytes.len() > attachments::MAX_UPLOAD_BYTES {
                return Err(IdeError::invalid("attachment exceeds 25 MB upload limit"));
            }
            attachments::stage_bytes(&dir, &name, &bytes)
        })
        .await
        .map_err(|e| IdeError::internal(format!("staging task failed: {e}")))??;
        Ok(AgentStagedAttachment {
            path: IpcPath(staged.path),
            name: staged.name,
            size: staged.size,
            mime_type: staged.mime_type.map(str::to_owned),
        })
    }

    /// Files the task changed since it started.
    pub async fn changes(&self, id: &str) -> IdeResult<Vec<AgentChange>> {
        self.shared
            .change_flights
            .read(id, async {
                let task = self.task(id)?;
                let project_root = task.project_root();
                let at = task.base();
                let (before, touched) = task.attribution();
                let raw_wt_paths = task.raw_claude_worktree_paths();
                let saved = task.baseline_dir();
                let trust = self.shared.repo_trust.read().clone();
                let (changes, backfill) = read_changes(&self.shared, at.cwd().to_path_buf(), move |wc| match wc {
                    Some(wc) => {
                        Ok((backend_changes::changes(wc, &before, saved.as_deref(), touched.as_deref())?, None))
                    }
                    None => {
                        let orig_at = at.clone();
                        let orig_touched = touched.clone();
                        match resolve_effective_base(&project_root, at, touched, trust.as_deref()) {
                            EffectiveBase::Untrusted => Ok((Vec::new(), None)),
                            EffectiveBase::Resolved { base: at, touched, linked } => {
                                let touched =
                                    merge_claude_worktree_paths(&project_root, at.cwd(), touched, &raw_wt_paths);
                                let mut listed = at.changes_with_worktrees(
                                    &before,
                                    saved.as_deref(),
                                    touched.as_deref(),
                                    trust.as_deref(),
                                )?;
                                if linked.is_some() {
                                    // Keep branch-wide and pre-existing worktree changes read-only;
                                    // only files `rollback_changes` would accept stay revertable.
                                    let rollbackable: HashSet<String> = match orig_touched.as_deref() {
                                        Some(t) if t.is_empty() => HashSet::new(),
                                        other => orig_at
                                            .changes(&before, saved.as_deref(), other)?
                                            .into_iter()
                                            .map(|c| c.rel_path)
                                            .collect(),
                                    };
                                    for c in &mut listed {
                                        if !rollbackable.contains(&c.rel_path) {
                                            c.read_only = true;
                                        }
                                    }
                                }
                                Ok((listed, linked))
                            }
                        }
                    }
                })
                .await?;
                if let Some(wt) = backfill {
                    task.backfill_external_worktree(wt);
                }
                Ok(changes)
            })
            .await
    }

    /// The task's uncommitted changes and, for a worktree task, the commits made since it
    /// started (newest first). Both are read against the same `HEAD`.
    pub async fn grouped_changes(&self, id: &str) -> IdeResult<AgentChanges> {
        self.shared
            .grouped_flights
            .read(id, async {
                let task = self.task(id)?;
                let project_root = task.project_root();
                let at = task.base();
                let (before, touched) = task.attribution();
                let raw_wt_paths = task.raw_claude_worktree_paths();
                let saved = task.baseline_dir();
                let trust = self.shared.repo_trust.read().clone();
                let (grouped, backfill) = read_changes(&self.shared, at.cwd().to_path_buf(), move |wc| {
                    if let Some(wc) = wc {
                        let uncommitted = backend_changes::changes(wc, &before, saved.as_deref(), touched.as_deref())?;
                        return Ok((AgentChanges { uncommitted, ..Default::default() }, None));
                    }
                    let orig_at = at.clone();
                    let orig_touched = touched.clone();
                    match resolve_effective_base(&project_root, at, touched, trust.as_deref()) {
                        EffectiveBase::Untrusted => Ok((AgentChanges::default(), None)),
                        EffectiveBase::Resolved { base: at, touched, linked } => {
                            let touched = merge_claude_worktree_paths(&project_root, at.cwd(), touched, &raw_wt_paths);
                            let mut grouped = at.grouped_changes(&before, saved.as_deref(), touched.as_deref())?;
                            grouped.uncommitted = worktree::made_by_task(grouped.uncommitted, touched.as_deref());
                            if linked.is_some() {
                                let rollbackable: HashSet<String> = match orig_touched.as_deref() {
                                    Some(t) if t.is_empty() => HashSet::new(),
                                    other => {
                                        if worktree::spans_repos(orig_at.cwd()) {
                                            orig_at
                                                .grouped_changes(&before, saved.as_deref(), other)?
                                                .uncommitted
                                                .into_iter()
                                                .map(|c| c.rel_path)
                                                .collect()
                                        } else {
                                            grouped
                                                .uncommitted
                                                .iter()
                                                .filter(|c| {
                                                    other.is_none_or(|t| {
                                                        t.contains(&c.rel_path)
                                                            || c.old_path.as_ref().is_some_and(|old| t.contains(old))
                                                    })
                                                })
                                                .map(|c| c.rel_path.clone())
                                                .collect()
                                        }
                                    }
                                };
                                for c in &mut grouped.uncommitted {
                                    if !rollbackable.contains(&c.rel_path) {
                                        c.read_only = true;
                                    }
                                }
                            }
                            Ok((grouped, linked))
                        }
                    }
                })
                .await?;
                if let Some(wt) = backfill {
                    task.backfill_external_worktree(wt);
                }
                Ok(grouped)
            })
            .await
    }

    /// The files the task's last turn changed, against the checkout as it started (while a
    /// turn runs: that turn's so far). None before the task's first turn.
    pub async fn turn_changes(&self, id: &str) -> IdeResult<Vec<AgentChange>> {
        self.shared
            .turn_flights
            .read(id, async {
                let task = self.task(id)?;
                let project_root = task.project_root();
                let (cwd, turn, dir) = task.last_turn();
                let Some(turn) = turn else { return Ok(Vec::new()) };
                let (is_local, my_start_seq) = {
                    let s = task.state.lock();
                    (s.task.isolation == Isolation::Local, s.turn_start_seq)
                };
                let trust = self.shared.repo_trust.read().clone();
                read_changes(&self.shared, cwd.clone(), move |wc| {
                    if wc.is_none() && is_external_cwd_untrusted(&project_root, &cwd, trust.as_deref()) {
                        return Ok(Vec::new());
                    }
                    let changed = match &turn.changed {
                        Some(changed) => changed.clone(),
                        None => {
                            let raw = match wc {
                                Some(wc) => backend_changes::changed_in_turn(wc, &turn)?.1,
                                None => worktree::changed_in_turn(&cwd, &turn)?.1,
                            };
                            if is_local { task.filter_live_local_changes(&cwd, wc, my_start_seq, &raw) } else { raw }
                        }
                    };
                    match wc {
                        Some(wc) => backend_changes::turn_changes(wc, &turn, &dir, &changed),
                        None => worktree::turn_changes(&cwd, &turn, &dir, &changed),
                    }
                })
                .await
            })
            .await
    }

    /// Content of `path` (in the task's directory) as `view` compares it: when the task
    /// started, in `HEAD`, or when the last turn started.
    pub async fn base_text(&self, id: &str, path: PathBuf, view: AgentChangesView) -> IdeResult<Option<String>> {
        let task = self.task(id)?;
        let project_root = task.project_root();
        let trust = self.shared.repo_trust.read().clone();
        if view == AgentChangesView::LastTurn {
            let (cwd, turn, dir) = task.last_turn();
            let Some(turn) = turn else { return Ok(None) };
            return checkout(&self.shared, cwd.clone(), move |wc| match wc {
                Some(wc) => backend_changes::turn_text(wc, &path, &turn, &dir),
                None => {
                    if is_external_cwd_untrusted(&project_root, &cwd, trust.as_deref()) {
                        return Ok(None);
                    }
                    worktree::turn_text(&cwd, &path, &turn, &dir)
                }
            })
            .await;
        }
        let at = task.base();
        let (before, saved) = (task.attribution().0, task.baseline_dir());
        checkout(&self.shared, at.cwd().to_path_buf(), move |wc| {
            if let Some(wc) = wc {
                return backend_changes::base_text(wc, &path, &before, saved.as_deref());
            }
            let EffectiveBase::Resolved { base: at, .. } =
                resolve_effective_base(&project_root, at, None, trust.as_deref())
            else {
                return Ok(None);
            };
            let rev = if let Some(wt_root) =
                worktree::nested_linked_worktree_for_path(at.cwd(), &path, trust.as_deref())
            {
                match view {
                    AgentChangesView::Group => worktree::head_commit(&wt_root)?,
                    _ => worktree::inspect_linked_worktree(at.cwd(), &wt_root)
                        .and_then(|info| info.base_commit)
                        .or(worktree::head_commit(&wt_root)?),
                }
            } else if worktree::path_under_claude_worktree(at.cwd(), &path) {
                return Ok(None);
            } else {
                let (rev, before) = match view {
                    AgentChangesView::Group => {
                        let head = worktree::head_commit(at.cwd())?;
                        let before = at.uncommitted_before(&before, head.as_deref())?;
                        (head, before)
                    }
                    _ => (at.rev()?, Cow::Borrowed(&*before)),
                };
                let start = worktree::text_at_task_start(at.cwd(), &path, rev.as_deref(), &before, saved.as_deref())?;
                if let Some(text) = start {
                    return Ok(text);
                }
                rev
            };
            match rev {
                Some(rev) => worktree::file_at_with_trust(at.cwd(), &path, &rev, trust.as_deref()),
                None => Ok(None),
            }
        })
        .await
    }

    /// Files recorded as edited by the task from its own history (`entries` diffs, `turn_diffs`,
    /// edit tool locations, and `touched`), independent of current Git status or checkpoint expiry.
    pub async fn recorded_changes(&self, id: &str) -> IdeResult<Vec<AgentRecordedChange>> {
        let task = self.task(id)?;
        task.touch_history();
        if task.awaits_recorded_history() {
            task.load_recorded_session(self.shared.shutdown_epoch());
        }
        let project_root = task.project_root();
        let cwd = task.state.lock().task.cwd.0.clone();
        let trust = self.shared.repo_trust.read().clone();
        let task_for_read = task.clone();
        let tasks_for_evict: Vec<Arc<Task>> = self.tasks.read().values().cloned().collect();
        let (was_loaded, out) = recorded_checkout(&self.shared, cwd.clone(), move |wc, git_on| {
            let git_on = git_on && (wc.is_some() || !is_external_cwd_untrusted(&project_root, &cwd, trust.as_deref()));
            let base_root = match wc {
                Some(wc) => wc.root().to_path_buf(),
                None if git_on => worktree::baseline_root(&cwd),
                None => cwd.clone(),
            };
            let (was_loaded, stats, before, baseline_unknown, saved, base_commit, first_turn_head, first_turn_heads) = {
                let s = task_for_read.state.lock();
                let was_loaded = s.history.is_loaded();
                let mut stats: BTreeMap<String, (u32, u32)> = BTreeMap::new();
                let mut read_only_locations: BTreeSet<String> = BTreeSet::new();
                let mut turn_changed: BTreeSet<String> = BTreeSet::new();
                let mut any_turn_recorded_changed = false;
                for turn in s.history.turns.iter().flatten() {
                    if let Some(changed) = &turn.changed {
                        any_turn_recorded_changed = true;
                        turn_changed.extend(changed.iter().cloned());
                    }
                }
                let normalize = |raw: &Path| -> Option<String> {
                    let abs = worktree::resolve_tool_path(Some(&project_root), &cwd, raw);
                    let rel = worktree::rel_in(&base_root, &abs).ok()?;
                    (!rel.is_empty()).then_some(rel)
                };

                let mut subagents_by_id: HashMap<&str, &[AgentEntry]> =
                    s.history.conversation.subagent_entries().collect();
                let mut visited_subagents: HashSet<String> = HashSet::new();

                let mut record_tool = |entry: &AgentEntry, turn_tool_diffs: &mut BTreeSet<String>| {
                    let AgentEntry::Tool { kind, status, locations, diffs, .. } = entry else { return };
                    if *status == AgentToolStatus::Failed {
                        return;
                    }
                    for diff in diffs {
                        if let Some(rel) = normalize(&diff.path.0) {
                            turn_tool_diffs.insert(rel.clone());
                            let counts = stats.entry(rel).or_default();
                            counts.0 = counts.0.saturating_add(diff.added);
                            counts.1 = counts.1.saturating_add(diff.removed);
                        }
                    }
                    if is_edit_tool_kind(kind) {
                        for loc in locations {
                            if let Some(rel) = normalize(&loc.0) {
                                stats.entry(rel).or_default();
                            }
                        }
                    } else if diffs.is_empty() {
                        for loc in locations {
                            if let Some(rel) = normalize(&loc.0) {
                                read_only_locations.insert(rel);
                            }
                        }
                    }
                };

                // Walk main entries grouped by turn so `User.turn_diffs` skips files already counted
                // by `Tool.diffs` in the same turn (including edits made by subagents spawned in that turn).
                let main_entries = &s.history.conversation.main.entries;
                let starts = turn_starts(main_entries);
                let mut pending_turn_diffs: Vec<(&[AgentToolDiff], BTreeSet<String>)> = Vec::new();
                let mut slice_ranges: Vec<(usize, usize)> = Vec::new();
                if starts.is_empty() {
                    if !main_entries.is_empty() {
                        slice_ranges.push((0, main_entries.len()));
                    }
                } else {
                    if starts[0] > 0 {
                        slice_ranges.push((0, starts[0]));
                    }
                    for (idx, &start) in starts.iter().enumerate() {
                        let end = starts.get(idx + 1).copied().unwrap_or(main_entries.len());
                        slice_ranges.push((start, end));
                    }
                }

                for (start, end) in slice_ranges {
                    let mut turn_tool_diffs = BTreeSet::new();
                    let mut turn_diffs_slices: Vec<&[AgentToolDiff]> = Vec::new();
                    let mut stack: Vec<&[AgentEntry]> = vec![&main_entries[start..end]];
                    while let Some(entries) = stack.pop() {
                        for entry in entries {
                            match entry {
                                AgentEntry::Tool { .. } => record_tool(entry, &mut turn_tool_diffs),
                                AgentEntry::User { turn_diffs, .. } if !turn_diffs.is_empty() => {
                                    turn_diffs_slices.push(turn_diffs.as_slice());
                                }
                                AgentEntry::Subagent { id, .. } => {
                                    if visited_subagents.insert(id.clone())
                                        && let Some(sub_entries) = subagents_by_id.remove(id.as_str())
                                    {
                                        stack.push(sub_entries);
                                    }
                                }
                                _ => {}
                            }
                        }
                    }
                    for diffs in turn_diffs_slices {
                        pending_turn_diffs.push((diffs, turn_tool_diffs.clone()));
                    }
                }

                // Also walk any subagent timelines whose card was absent from main entries.
                let mut orphan_tool_diffs = BTreeSet::new();
                for (_, sub_entries) in subagents_by_id {
                    for entry in sub_entries {
                        match entry {
                            AgentEntry::Tool { .. } => record_tool(entry, &mut orphan_tool_diffs),
                            AgentEntry::User { turn_diffs, .. } if !turn_diffs.is_empty() => {
                                pending_turn_diffs.push((turn_diffs.as_slice(), BTreeSet::new()));
                            }
                            _ => {}
                        }
                    }
                }

                for (turn_diffs, turn_tool_diffs) in pending_turn_diffs {
                    for diff in turn_diffs {
                        if let Some(rel) = normalize(&diff.path.0) {
                            if turn_tool_diffs.contains(&rel) {
                                continue;
                            }
                            let counts = stats.entry(rel).or_default();
                            counts.0 = counts.0.saturating_add(diff.added);
                            counts.1 = counts.1.saturating_add(diff.removed);
                        }
                    }
                }

                if let Some(touched) = &s.touched {
                    for raw_rel in touched.iter() {
                        if raw_rel.is_empty() || worktree::claude_worktree_rel_root(raw_rel) == Some(raw_rel.as_str()) {
                            continue;
                        }
                        // Legacy tasks in a subdirectory of a Git repo may have recorded cwd-relative
                        // paths in `touched`; conversely, when Git is disabled (`base_root == cwd`),
                        // `touched` may still hold repo-root-relative paths from earlier turns.
                        let rel = if base_root != cwd {
                            let mapped = normalize(Path::new(raw_rel));
                            if let Some(mapped) = mapped.filter(|m| {
                                m != raw_rel
                                    && (stats.contains_key(m)
                                        || read_only_locations.contains(m)
                                        || turn_changed.contains(m)
                                        || (!base_root.join(raw_rel).exists() && cwd.join(raw_rel).exists()))
                            }) {
                                mapped
                            } else {
                                raw_rel.clone()
                            }
                        } else if !git_on {
                            cwd.ancestors()
                                .skip(1)
                                .find_map(|anc| {
                                    normalize(&anc.join(raw_rel)).filter(|m| {
                                        m != raw_rel
                                            && (stats.contains_key(m)
                                                || read_only_locations.contains(m)
                                                || turn_changed.contains(m)
                                                || (!cwd.join(raw_rel).exists() && anc.join(raw_rel).exists()))
                                    })
                                })
                                .unwrap_or_else(|| raw_rel.clone())
                        } else {
                            raw_rel.clone()
                        };
                        if stats.contains_key(&rel) {
                            continue;
                        }
                        if any_turn_recorded_changed
                            && !turn_changed.contains(&rel)
                            && read_only_locations.contains(&rel)
                        {
                            continue;
                        }
                        stats.entry(rel).or_default();
                    }
                } else {
                    for rel in &turn_changed {
                        if !rel.is_empty() {
                            stats.entry(rel.clone()).or_default();
                        }
                    }
                }
                let baseline_expired = s.task.baseline_checkpoint_expired();
                let baseline_unknown = s.baseline_pending || s.before.contains_key("");
                let saved = (!baseline_expired)
                    .then(|| s.saved.as_ref().map(|name| task_for_read.shared.paths.store_dir.join(name)))
                    .flatten();
                let first_turn = s.history.turns.first().and_then(|t| t.as_ref());
                let first_turn_head = first_turn.and_then(|t| t.head.clone());
                let first_turn_heads = first_turn.filter(|t| !t.heads.is_empty()).map(|t| t.heads.clone());
                (
                    was_loaded,
                    stats,
                    s.before.clone(),
                    baseline_unknown,
                    saved,
                    s.task.base_commit.clone(),
                    first_turn_head,
                    first_turn_heads,
                )
            };
            if stats.is_empty() {
                return Ok((was_loaded, Vec::new()));
            }
            let rel_paths: Vec<String> = stats.keys().cloned().collect();
            let availability = match wc {
                Some(_) => backend_changes::before_availability(&rel_paths, &before, saved.as_deref()),
                None => worktree::before_availability(
                    &cwd,
                    git_on,
                    &rel_paths,
                    &before,
                    baseline_unknown,
                    saved.as_deref(),
                    base_commit.as_deref(),
                    first_turn_head.as_deref(),
                    first_turn_heads.as_ref(),
                ),
            };
            let out = stats
                .into_iter()
                .map(|(rel_path, (added, removed))| {
                    let has_before = availability.get(&rel_path).copied().unwrap_or(false);
                    AgentRecordedChange {
                        path: IpcPath(base_root.join(&rel_path)),
                        rel_path,
                        added,
                        removed,
                        has_before,
                    }
                })
                .collect();
            Ok((was_loaded, out))
        })
        .await?;
        if !was_loaded {
            drop(self.shared.runtime.spawn_blocking(move || {
                evict_idle_histories(tasks_for_evict, MAX_LOADED_IDLE_HISTORIES);
            }));
        }
        Ok(out)
    }

    /// Content of `path` as it was when the task started (from `<task>.before/` when dirty at task
    /// start, else from the task's starting commit), independent of later commits.
    pub async fn before_text(&self, id: &str, path: PathBuf) -> IdeResult<Option<String>> {
        let task = self.task(id)?;
        let project_root = task.project_root();
        let cwd = task.state.lock().task.cwd.0.clone();
        let trust = self.shared.repo_trust.read().clone();
        let task_for_read = task.clone();
        let tasks_for_evict: Vec<Arc<Task>> = self.tasks.read().values().cloned().collect();
        let (loaded_now, text) = recorded_checkout(&self.shared, cwd.clone(), move |wc, git_on| {
            if wc.is_none() && git_on && is_external_cwd_untrusted(&project_root, &cwd, trust.as_deref()) {
                return Ok((false, None));
            }
            let nested = wc.is_none() && git_on && worktree::spans_repos(&cwd);
            let (loaded_now, before, baseline_unknown, saved, base_commit, first_turn_head, first_turn_heads) = {
                let s = task_for_read.state.lock();
                let baseline_expired = s.task.baseline_checkpoint_expired();
                let baseline_unknown = s.baseline_pending || s.before.contains_key("");
                let saved = (!baseline_expired)
                    .then(|| s.saved.as_ref().map(|name| task_for_read.shared.paths.store_dir.join(name)))
                    .flatten();
                let base_commit = s.task.base_commit.clone();
                let need_history = wc.is_none() && git_on && (base_commit.is_none() || nested);
                let was_loaded = s.history.is_loaded();
                let first_turn =
                    (was_loaded || need_history).then(|| s.history.turns.first().and_then(|t| t.as_ref())).flatten();
                let first_turn_head = first_turn.and_then(|t| t.head.clone());
                let first_turn_heads = first_turn.filter(|t| !t.heads.is_empty()).map(|t| t.heads.clone());
                (
                    !was_loaded && need_history,
                    s.before.clone(),
                    baseline_unknown,
                    saved,
                    base_commit,
                    first_turn_head,
                    first_turn_heads,
                )
            };
            if loaded_now {
                task_for_read.touch_history();
            }
            let text = match wc {
                Some(wc) => backend_changes::before_text(wc, &path, &before, saved.as_deref())?,
                None => worktree::before_text(
                    &cwd,
                    git_on,
                    &path,
                    &before,
                    baseline_unknown,
                    saved.as_deref(),
                    base_commit.as_deref(),
                    first_turn_head.as_deref(),
                    first_turn_heads.as_ref(),
                )?,
            };
            Ok((loaded_now, text))
        })
        .await?;
        if loaded_now {
            drop(self.shared.runtime.spawn_blocking(move || {
                evict_idle_histories(tasks_for_evict, MAX_LOADED_IDLE_HISTORIES);
            }));
        }
        Ok(text)
    }

    /// What rolling the task's files back to the start of its turn `turn` writes.
    async fn plan_rewind(
        &self,
        task: &Arc<Task>,
        turn: usize,
        total_turns: usize,
    ) -> IdeResult<(Vec<worktree::PutBack>, Vec<String>)> {
        let (cwd, start, before, saved, touched, dropped_changed, protected, noop_rewind) = {
            let s = task.state.lock();
            let starts = turn_starts(&s.history.conversation.main.entries);
            let start = s.history.turns.get(turn).cloned().flatten();
            if s.task.turn_checkpoint_expired(turn)
                || (turn == 0 && start.is_none() && s.task.baseline_checkpoint_expired())
            {
                return Err(IdeError::unavailable(checkpoint_retention::EXPIRED));
            }
            let noop_rewind = (turn..total_turns).all(|i| turn_never_ran(&s, &starts, i));
            let start = if noop_rewind {
                None
            } else if start.is_some() {
                start
            } else {
                // Skip leading turns that never reached `session/prompt` (their checkpoint was
                // cancelled before any agent work ran); the first turn that actually ran holds
                // the checkout state before any dropped changes.
                let mut first_active = turn;
                while first_active < total_turns
                    && s.history.turns.get(first_active).and_then(Option::as_ref).is_none()
                    && turn_never_ran(&s, &starts, first_active)
                {
                    first_active += 1;
                }
                if first_active > turn { s.history.turns.get(first_active).cloned().flatten() } else { None }
            };
            let protected = s.protected_saves(if start.is_none() { 0 } else { turn + 1 }, None);
            let dropped_changed = (turn..total_turns)
                .all(|i| match s.history.turns.get(i).and_then(Option::as_ref) {
                    Some(t) => t.changed.is_some(),
                    None => turn_never_ran(&s, &starts, i),
                })
                .then(|| {
                    (turn..total_turns)
                        .filter_map(|i| s.history.turns.get(i).and_then(Option::as_ref))
                        .filter_map(|t| t.changed.as_ref())
                        .flatten()
                        .cloned()
                        .collect::<BTreeSet<String>>()
                });
            (
                s.task.cwd.0.clone(),
                start,
                s.before.clone(),
                s.saved.as_ref().map(|name| self.shared.paths.store_dir.join(name)),
                s.touched.clone(),
                dropped_changed,
                protected,
                noop_rewind,
            )
        };
        if noop_rewind {
            return Ok((Vec::new(), Vec::new()));
        }
        let project_root = task.project_root();
        let trust = self.shared.repo_trust.read().clone();
        let Some(start) = start else {
            // The task's own start is the first turn's.
            if turn == 0 {
                let at = task.base();
                return checkout(&self.shared, at.cwd().to_path_buf(), move |wc| {
                    let mut plan = match wc {
                        Some(wc) => {
                            backend_changes::plan_restore(wc, &before, saved.as_deref(), touched.as_deref(), None)
                        }
                        None => {
                            if is_external_cwd_untrusted(&project_root, at.cwd(), trust.as_deref()) {
                                return Err(IdeError::invalid("Git repository is not trusted"));
                            }
                            worktree::plan_restore(&at, &before, saved.as_deref(), touched.as_deref())
                        }
                    }?;
                    let skipped: Vec<_> =
                        plan.extract_if(.., |file| protected.contains(&file.rel)).map(|f| f.rel).collect();
                    if !skipped.is_empty() {
                        worktree::check_links(&plan)?;
                    }
                    Ok((plan, skipped))
                })
                .await;
            }
            return Err(IdeError::invalid(
                "the files weren't recorded as this message was sent: roll them back in the Changes view instead",
            ));
        };
        let dir = task.turn_dir();
        if let Some(touched) = &touched {
            let scope = dropped_changed.as_ref().unwrap_or(touched);
            if scope.is_empty() {
                return Ok((Vec::new(), Vec::new()));
            }
        }
        checkout(&self.shared, cwd.clone(), move |wc| {
            if wc.is_none() && is_external_cwd_untrusted(&project_root, &cwd, trust.as_deref()) {
                return Err(IdeError::invalid("Git repository is not trusted"));
            }
            let mut changed = match wc {
                Some(wc) => backend_changes::changed_in_turn(wc, &start)?.1,
                None => match touched.as_ref().map(|t| dropped_changed.as_ref().unwrap_or(t)) {
                    Some(scope) if scope.len() <= SCOPED_PREVIEW_PATH_LIMIT => {
                        worktree::changed_in_turn_for_paths(&cwd, &start, scope)?
                    }
                    _ => worktree::changed_in_turn(&cwd, &start)?.1,
                },
            };
            // In the project's own checkout, only files the rolled-back turns changed are put back.
            if let Some(touched) = &touched {
                let scope = dropped_changed.as_ref().unwrap_or(touched);
                changed.retain(|rel| scope.contains(rel));
            }
            let skipped = protected.into_iter().filter(|rel| changed.remove(rel)).collect();
            let plan = match wc {
                Some(wc) => backend_changes::rewind(wc, &start, &dir, &changed),
                None => worktree::rewind(&cwd, &start, &dir, &changed),
            }?;
            Ok((plan, skipped))
        })
        .await
    }

    /// Writes what `plan_rewind` planned on the blocking VCS pool and computes any `before`
    /// restamps off-lock.
    async fn write_rewind(
        &self,
        task: &Arc<Task>,
        planned: Vec<worktree::PutBack>,
    ) -> IdeResult<Vec<(String, worktree::Stamp)>> {
        if planned.is_empty() {
            return Ok(Vec::new());
        }
        let (cwd, before, saved, is_local) = {
            let s = task.state.lock();
            let saved = s.saved.as_ref().map(|name| self.shared.paths.store_dir.join(name));
            (s.task.cwd.0.clone(), s.before.clone(), saved, s.task.isolation == Isolation::Local)
        };
        let restored: Vec<String> = planned.iter().map(|file| file.rel.clone()).collect();
        let paths: Vec<_> = planned.iter().map(|p| p.path.clone()).collect();
        let review = self.shared.clone();
        let cwd_for_root = cwd.clone();
        let (base_root, restamped) = checkout(&self.shared, cwd, move |wc| {
            let base_root =
                wc.map(|w| w.root().to_path_buf()).unwrap_or_else(|| worktree::baseline_root(&cwd_for_root));
            let restamped = match wc {
                Some(wc) => backend_changes::put_back(wc, planned, &before, saved.as_deref())?,
                None => worktree::put_back(planned, &before, saved.as_deref())?,
            };
            review.review_rollback(&paths);
            Ok((base_root, restamped))
        })
        .await?;
        if is_local {
            self.release_local_claims(&task.id, &base_root, &restored);
        }
        Ok(restamped)
    }

    /// Drops the records of the turns from `turn` on and applies any restamps to `before`.
    fn finish_rewind(s: &mut TaskState, turn: usize, restamped: Vec<(String, worktree::Stamp)>) {
        s.history.turns.truncate(turn);
        s.history.unsent_turns.retain(|&t| (t as usize) < turn);
        // Removed messages no longer count, but the user's files are still in the checkout.
        for at in s.ide_saves.values_mut() {
            *at = (*at).min(turn);
        }
        s.turn_start_seq = 0;
        s.turn_checkpoint_seq = 0;
        s.turn_end_seq = Some(0);
        s.task.stats.tokens = s.history.conversation.main.last_turn_tokens();
        if let Some(expired) = &mut s.task.expired_checkpoints {
            expired.turns = expired.turns.min(turn as u32);
        }
        if !restamped.is_empty() {
            let mut before = (*s.before).clone();
            before.extend(restamped);
            s.before = Arc::new(before);
        }
    }

    async fn prune_turn_copies(&self, dir: PathBuf, kept: Vec<Option<Arc<worktree::TurnStart>>>) {
        let _ = blocking(move || {
            worktree::prune_turn_copies(&dir, kept.iter().flatten().map(|t| &**t));
            Ok(())
        })
        .await;
    }

    fn notify_kept_saves(&self, id: &str, skipped: Vec<String>) {
        if !skipped.is_empty() {
            self.shared.emit(AgentEvent::Notice {
                task: id.to_owned(),
                severity: "warning".into(),
                title: "Files saved in the IDE were kept during rollback".into(),
                description: Some(skipped.join("\n")),
            });
        }
    }

    /// Rollback: puts the task's changed files among `rel_paths` (all with `None`) back as
    /// `view` compares them: as they were when it started, as they are in `HEAD`, or as they
    /// were when its last turn started.
    pub async fn rollback_changes(
        &self,
        id: &str,
        rel_paths: Option<Vec<String>>,
        view: AgentChangesView,
    ) -> IdeResult<()> {
        let task = self.task(id)?;
        if task.state.lock().busy {
            return Err(IdeError::invalid("the agent is working: stop it before rolling back its changes"));
        }
        if view == AgentChangesView::LastTurn {
            return self.rollback_turn(&task, rel_paths).await;
        }
        if task.state.lock().task.baseline_checkpoint_expired() {
            return Err(IdeError::unavailable(checkpoint_retention::EXPIRED));
        }
        let project_root = task.project_root();
        let trust = self.shared.repo_trust.read().clone();
        let at = task.base();
        let (before, saved, touched, is_local, protected) = {
            let s = task.state.lock();
            (
                s.before.clone(),
                s.saved.as_ref().map(|name| self.shared.paths.store_dir.join(name)),
                s.touched.clone(),
                s.task.isolation == Isolation::Local,
                s.protected_saves(0, rel_paths.as_deref()),
            )
        };
        let cwd_for_claims = at.cwd().to_path_buf();
        let review = self.shared.clone();
        let (base_root, restamped, restored, skipped) = checkout(&self.shared, cwd_for_claims.clone(), move |wc| {
            if wc.is_none() && is_external_cwd_untrusted(&project_root, &cwd_for_claims, trust.as_deref()) {
                return Err(IdeError::invalid("Git repository is not trusted"));
            }
            let base_root =
                wc.map(|w| w.root().to_path_buf()).unwrap_or_else(|| worktree::baseline_root(&cwd_for_claims));
            let mut skipped = Vec::new();
            let mut selected = |c: &AgentChange| {
                if rel_paths.as_ref().is_some_and(|p| !p.contains(&c.rel_path)) {
                    return false;
                }
                if protected.contains(&c.rel_path) || c.old_path.as_ref().is_some_and(|p| protected.contains(p)) {
                    skipped.push(c.rel_path.clone());
                    return false;
                }
                true
            };
            if let Some(wc) = wc {
                let touched = touched.as_deref();
                let selected = if protected.is_empty() {
                    rel_paths
                } else {
                    let changes = backend_changes::changes(wc, &before, saved.as_deref(), touched)?;
                    Some(changes.into_iter().filter(selected).map(|c| c.rel_path).collect())
                };
                let (restamped, restored) =
                    backend_changes::roll_back_task(wc, &before, saved.as_deref(), touched, selected.as_deref())?;
                return Ok((base_root, restamped, restored, skipped));
            }
            let (changes, rev, before) = match view {
                AgentChangesView::Group => {
                    // As it is listed: an external worktree has commits of its own too.
                    let at = match resolve_effective_base(&project_root, at.clone(), None, trust.as_deref()) {
                        EffectiveBase::Resolved { base, .. } => base,
                        EffectiveBase::Untrusted => return Err(IdeError::invalid("Git repository is not trusted")),
                    };
                    let changes = at.grouped_changes(&before, saved.as_deref(), touched.as_deref())?.uncommitted;
                    let head = worktree::head_commit(at.cwd())?;
                    let before = at.uncommitted_before(&before, head.as_deref())?;
                    (changes, head, before)
                }
                AgentChangesView::SinceStart | AgentChangesView::LastTurn => {
                    let changes = at.changes(&before, saved.as_deref(), touched.as_deref())?;
                    (changes, at.rev()?, Cow::Borrowed(&*before))
                }
            };
            let changes = worktree::made_by_task(changes, touched.as_deref());
            let selected = changes.iter().filter(|c| selected(c));
            let plan = worktree::plan_selected(at.cwd(), rev.as_deref(), selected, &before, saved.as_deref())?;
            let restored: Vec<_> = plan.iter().map(|file| file.rel.clone()).collect();
            let paths: Vec<_> = plan.iter().map(|p| p.path.clone()).collect();
            let restamped = worktree::put_back(plan, &before, saved.as_deref())?;
            review.review_rollback(&paths);
            Ok((base_root, restamped, restored, skipped))
        })
        .await?;
        self.notify_kept_saves(id, skipped);
        {
            let mut s = task.state.lock();
            for rel in &restored {
                s.ide_saves.remove(rel);
            }
            if !restamped.is_empty() {
                let mut before = (*s.before).clone();
                before.extend(restamped);
                s.before = Arc::new(before);
            }
            // Rolled back further than the last turn: what it changed there is gone, not the turn's to list.
            if let Some(Some(turn)) = s.history.turns.last_mut()
                && let Some(changed) = &turn.changed
                && restored.iter().any(|rel| changed.contains(rel))
            {
                let changed = changed.iter().filter(|rel| !restored.contains(rel)).cloned().collect();
                *turn = Arc::new(worktree::TurnStart { changed: Some(changed), ..(**turn).clone() });
            }
        }
        if is_local {
            self.release_local_claims(id, &base_root, &restored);
        }
        task.persist();
        Ok(())
    }

    fn release_local_claims(&self, id: &str, base_root: &Path, restored: &[String]) {
        if restored.is_empty() {
            return;
        }
        let (_, claim_root) = canonical_claim_root(base_root);
        let mut claims = self.shared.local_change_claims.lock();
        for rel in restored {
            let key = claim_file_key(&claim_root, rel);
            if claims.get(&key).is_some_and(|c| c.task == id) {
                claims.remove(&key);
            }
        }
    }

    /// Puts the last turn's changed files among `rel_paths` (all with `None`) back as they
    /// were when it started.
    async fn rollback_turn(&self, task: &Arc<Task>, rel_paths: Option<Vec<String>>) -> IdeResult<()> {
        let (cwd, turn, before, saved, is_local, my_start_seq, protected) = {
            let s = task.state.lock();
            if s.task.expired_checkpoints.is_some()
                && turn_starts(&s.history.conversation.main.entries)
                    .len()
                    .checked_sub(1)
                    .is_some_and(|index| s.task.turn_checkpoint_expired(index))
            {
                return Err(IdeError::unavailable(checkpoint_retention::EXPIRED));
            }
            let Some(turn) = s.history.turns.last().cloned().flatten() else { return Ok(()) };
            (
                s.task.cwd.0.clone(),
                turn,
                s.before.clone(),
                s.saved.as_ref().map(|name| self.shared.paths.store_dir.join(name)),
                s.task.isolation == Isolation::Local,
                s.turn_start_seq,
                s.protected_saves(s.history.turns.len(), rel_paths.as_deref()),
            )
        };
        let project_root = task.project_root();
        let trust = self.shared.repo_trust.read().clone();
        let dir = task.turn_dir();
        let task_for_read = task.clone();
        let review = self.shared.clone();
        let (base_root, restamped, restored, skipped) = checkout(&self.shared, cwd.clone(), move |wc| {
            if wc.is_none() && is_external_cwd_untrusted(&project_root, &cwd, trust.as_deref()) {
                return Err(IdeError::invalid("Git repository is not trusted"));
            }
            let base_root = wc.map(|w| w.root().to_path_buf()).unwrap_or_else(|| worktree::baseline_root(&cwd));
            let mut changed = match &turn.changed {
                Some(changed) => changed.clone(),
                None => {
                    let raw = match wc {
                        Some(wc) => backend_changes::changed_in_turn(wc, &turn)?.1,
                        None => worktree::changed_in_turn(&cwd, &turn)?.1,
                    };
                    if is_local { task_for_read.filter_live_local_changes(&cwd, wc, my_start_seq, &raw) } else { raw }
                }
            };
            let skipped: Vec<_> = protected.into_iter().filter(|rel| changed.remove(rel)).collect();
            if let Some(wc) = wc {
                let (selected, saved) = (rel_paths.as_deref(), saved.as_deref());
                let restored: Vec<_> = changed
                    .iter()
                    .filter(|rel| selected.is_none_or(|p| p.iter().any(|q| q == *rel)))
                    .cloned()
                    .collect();
                let restamped = backend_changes::roll_back_turn(wc, &turn, &dir, &changed, selected, &before, saved)?;
                return Ok((base_root, restamped, restored, skipped));
            }
            if let Some(rel_paths) = rel_paths {
                changed.retain(|rel| rel_paths.contains(rel));
            }
            let restored: Vec<_> = changed.iter().cloned().collect();
            let plan = worktree::rewind(&cwd, &turn, &dir, &changed)?;
            let paths: Vec<_> = plan.iter().map(|p| p.path.clone()).collect();
            let restamped = worktree::put_back(plan, &before, saved.as_deref())?;
            review.review_rollback(&paths);
            Ok((base_root, restamped, restored, skipped))
        })
        .await?;
        self.notify_kept_saves(&task.id, skipped);
        if !restamped.is_empty() {
            let mut s = task.state.lock();
            let mut before = (*s.before).clone();
            before.extend(restamped);
            s.before = Arc::new(before);
        }
        if is_local {
            self.release_local_claims(&task.id, &base_root, &restored);
        }
        task.persist();
        Ok(())
    }

    fn accept_source(&self, id: &str) -> IdeResult<AcceptSource> {
        let task = self.task(id)?;
        let s = task.state.lock();
        if s.task.batch.as_deref().is_some_and(|b| b.role == AgentBatchRole::Judge) {
            return Err(IdeError::invalid("the judge session is read-only and has no changes to accept"));
        }
        if s.task.isolation != Isolation::Worktree {
            return Err(IdeError::invalid("the task works in the local checkout: there is nothing to accept"));
        }
        let Some(base) = s.task.base_commit.clone() else {
            return Err(IdeError::invalid("the task has no base revision to accept from"));
        };
        let root = s.task.project_root.clone().map(|p| p.0).unwrap_or_else(|| self.shared.paths.project_root.clone());
        Ok((s.task.cwd.0.clone(), base, root, s.before.clone()))
    }

    /// The task's `list` for `view`, each row with the version it shows when that can be accepted.
    pub async fn mark_acceptable(&self, id: &str, list: AgentChanges, view: AgentChangesView) -> AgentChanges {
        let Ok((cwd, base, root, before)) = self.accept_source(id) else { return list };
        let turn = self.task(id).ok().and_then(|task| task.last_turn().1);
        let mut marked = list.clone();
        let mark = move || {
            worktree::mark_acceptable(&mut marked, &root, (&cwd, &base), &before, view, turn.as_deref())?;
            Ok(marked)
        };
        vcs(&self.shared, mark).await.unwrap_or(list)
    }

    /// Accept: copies the task's changed files among `rel_paths` (all with `None`) from its
    /// worktree into the local checkout, uncommitted, for the user to review and commit.
    /// Files the checkout changed itself are left alone and reported, as are those `unsaved` in
    /// an editor and, with `versions`, those that are no longer the version named there.
    pub async fn accept_changes(
        &self,
        id: &str,
        rel_paths: Option<Vec<String>>,
        versions: Option<BTreeMap<String, String>>,
        unsaved: impl Fn(&Path) -> bool + Send + 'static,
    ) -> IdeResult<AgentAcceptOutcome> {
        let task = self.task(id)?;
        if task.state.lock().busy {
            return Err(IdeError::invalid("the agent is working: stop it before accepting its changes"));
        }
        let (cwd, base, root, before) = self.accept_source(id)?;
        let prev_applied = task.state.lock().applied_files.clone();
        let checkout_root = worktree::local_checkout_root(&root);
        let applied_dir = self.shared.paths.store_dir.join(format!("{id}.applied"));
        let (outcome, ledger) =
            vcs(&self.shared, move || {
                let mut wanted = worktree::without_untouched(worktree::changes(&cwd, &base)?, &before);
                wanted.retain(|c| rel_paths.as_ref().is_none_or(|p| p.contains(&c.rel_path)));
                let applied = (Some(applied_dir.as_path()), &prev_applied);
                let (mut outcome, ledger) =
                    worktree::accept_with_ledger(&root, &cwd, &base, &wanted, applied, versions.as_ref(), &unsaved)?;
                let found: HashSet<_> =
                    wanted.into_iter().flat_map(|c| [Some(c.rel_path), c.old_path]).flatten().collect();
                outcome.skipped.extend(rel_paths.into_iter().flatten().filter(|path| !found.contains(path)).map(
                    |path| AgentAcceptSkipped { path, reason: "the task no longer has a change to it".to_owned() },
                ));
                Ok((outcome, ledger))
            })
            .await?;

        if !ledger.is_empty() {
            let overwritten: Vec<String> = ledger.keys().cloned().collect();
            {
                let mut s = task.state.lock();
                for (k, v) in ledger {
                    s.applied_files.insert(k, v);
                }
                s.task.applied = !s.applied_files.is_empty();
            }
            task.persist();
            task.emit_task();

            // Clear any overwritten paths from sibling tasks targeting the same local checkout.
            let siblings: Vec<Arc<Task>> = self.tasks.read().values().filter(|other| other.id != id).cloned().collect();
            for other in siblings {
                let other_root = {
                    let s = other.state.lock();
                    if s.applied_files.is_empty() {
                        continue;
                    }
                    s.task.project_root.clone().map(|p| p.0).unwrap_or_else(|| self.shared.paths.project_root.clone())
                };
                if worktree::local_checkout_root(&other_root) != checkout_root {
                    continue;
                }
                let changed = {
                    let mut s = other.state.lock();
                    let mut removed_any = false;
                    for k in &overwritten {
                        if s.applied_files.remove(k).is_some() {
                            removed_any = true;
                        }
                    }
                    if removed_any {
                        s.task.applied = !s.applied_files.is_empty();
                    }
                    removed_any
                };
                if changed {
                    other.persist();
                    other.emit_task();
                }
            }
        }
        Ok(outcome)
    }

    /// Undo Accept: reverts only the files previously written by [`accept_changes`] back to the
    /// exact bytes they replaced, leaving untouched any file edited afterwards or never written.
    pub async fn unaccept_changes(&self, id: &str) -> IdeResult<AgentAcceptOutcome> {
        let task = self.task(id)?;
        if task.state.lock().busy {
            return Err(IdeError::invalid("the agent is working: stop it before reverting accepted changes"));
        }
        let (isolation, root, applied) = {
            let s = task.state.lock();
            (
                s.task.isolation,
                s.task.project_root.clone().map(|p| p.0).unwrap_or_else(|| self.shared.paths.project_root.clone()),
                s.applied_files.clone(),
            )
        };
        if isolation != Isolation::Worktree {
            return Err(IdeError::invalid("the task works in the local checkout: there is nothing to unaccept"));
        }
        if applied.is_empty() {
            return Ok(AgentAcceptOutcome { accepted: Vec::new(), skipped: Vec::new() });
        };
        let applied_dir = self.shared.paths.store_dir.join(format!("{id}.applied"));
        let applied_dir_for_vcs = applied_dir.clone();
        let outcome = vcs(&self.shared, move || worktree::unaccept(&root, &applied_dir_for_vcs, &applied)).await?;
        {
            let mut s = task.state.lock();
            s.applied_files.clear();
            s.task.applied = false;
        }
        if let Ok(store) = ide_core::canonicalize(&self.shared.paths.store_dir)
            && Self::store_contains(&store, &applied_dir)
        {
            let _ = std::fs::remove_dir_all(&applied_dir);
        }
        task.persist();
        task.emit_task();
        Ok(outcome)
    }

    /// Swaps accepted changes in the local checkout from `from_id` to `to_id`: reverts untouched
    /// files applied from `from_id`, then applies `to_id`'s changes.
    pub async fn swap_accepted_changes(
        &self,
        from_id: &str,
        to_id: &str,
        rel_paths: Option<Vec<String>>,
    ) -> IdeResult<AgentAcceptOutcome> {
        let from_task = self.task(from_id)?;
        let to_task = self.task(to_id)?;
        if from_task.state.lock().busy || to_task.state.lock().busy {
            return Err(IdeError::invalid("stop running tasks before swapping accepted changes"));
        }
        if to_task.state.lock().task.isolation != Isolation::Worktree {
            return Err(IdeError::invalid("the target task does not run in a worktree"));
        }
        let undo = if from_id != to_id && !from_task.state.lock().applied_files.is_empty() {
            Some(self.unaccept_changes(from_id).await?)
        } else {
            None
        };
        let mut out = self.accept_changes(to_id, rel_paths, None, |_| false).await?;
        if let Some(undo) = undo {
            for s in undo.skipped {
                if !out.skipped.iter().any(|existing| existing.path == s.path) {
                    out.skipped.push(s);
                }
            }
        }
        Ok(out)
    }

    /// Evaluates finished parallel attempts in `batch_id` using `target` (or the batch's
    /// pre-configured judge), spawning a dedicated read-only Judge task in `batch_id`.
    pub async fn judge_batch(&self, batch_id: &str, target: Option<NewAgentBatchTarget>) -> IdeResult<AgentTask> {
        let fallback_target = {
            let _guard = self.shared.judge_claim_lock.lock();
            let members: Vec<Arc<Task>> = self
                .tasks
                .read()
                .values()
                .filter(|t| t.state.lock().task.batch.as_deref().is_some_and(|b| b.id == batch_id))
                .cloned()
                .collect();
            let mut found = None;
            for t in members {
                let taken = t.state.lock().pending_judge.take();
                if taken.is_some() {
                    t.persist();
                    found = found.or(taken);
                }
            }
            found
        };
        let chosen = target
            .or(fallback_target)
            .ok_or_else(|| IdeError::invalid("choose a judge model before running evaluation"))?;
        start_judge_task(&self.shared, &self.tasks, batch_id, chosen, self.shared.shutdown_epoch()).await
    }

    /// Updates per-session MCP server enable/disable overrides (`server_name` -> `enabled`).
    /// When the task is idle and holds a resumable live session without running background tasks,
    /// stops the idle process so the next turn reloads the session with the updated MCP servers;
    /// when busy, schedules the reload for as soon as the turn finishes.
    pub fn set_mcp_overrides(&self, id: &str, overrides: BTreeMap<String, bool>) -> IdeResult<AgentTask> {
        let task = self.task(id)?;
        let cleaned: BTreeMap<String, bool> = overrides
            .into_iter()
            .filter_map(|(k, v)| {
                let k = k.trim();
                (!k.is_empty()).then(|| (k.to_owned(), v))
            })
            .collect();
        let (changed, busy, has_bg, out) = {
            let mut s = task.state.lock();
            if s.task.status == AgentStatus::Archived {
                return Err(IdeError::invalid("the task is archived"));
            }
            let changed = s.task.mcp_overrides != cleaned;
            if changed {
                s.task.mcp_overrides = cleaned;
            }
            (changed, s.busy, !s.background_tasks.is_empty(), s.snapshot())
        };
        if changed {
            task.persist();
            task.emit_task();
            if busy || has_bg || !task.permissions.lock().is_empty() {
                task.mcp_reload_pending.store(true, Ordering::Release);
            } else {
                task.recycle_resumable_session();
            }
        }
        Ok(out)
    }

    /// Sets the session's skill modes; like MCP overrides, a change reaches the agent when
    /// its idle session is recycled and the next turn starts fresh.
    pub fn set_skill_overrides(&self, id: &str, overrides: BTreeMap<String, AgentSkillMode>) -> IdeResult<AgentTask> {
        let task = self.task(id)?;
        let cleaned: BTreeMap<String, AgentSkillMode> = overrides
            .into_iter()
            .filter_map(|(k, v)| (!k.trim().is_empty()).then(|| (k.trim().to_owned(), v)))
            .collect();
        let (changed, busy, has_bg, out) = {
            let mut s = task.state.lock();
            if s.task.status == AgentStatus::Archived {
                return Err(IdeError::invalid("the task is archived"));
            }
            let changed = s.task.skill_overrides != cleaned;
            if changed {
                s.task.skill_overrides = cleaned;
            }
            (changed, s.busy, !s.background_tasks.is_empty(), s.snapshot())
        };
        if changed {
            task.persist();
            task.emit_task();
            if busy || has_bg || !task.permissions.lock().is_empty() {
                task.skills_reload_pending.store(true, Ordering::Release);
            } else {
                task.recycle_resumable_session();
            }
        }
        Ok(out)
    }

    /// Sets the session's auto-memory override; like MCP and skill overrides, an idle resumable
    /// session recycles so the next turn starts with the updated delivery.
    pub fn set_memory_overrides(&self, id: &str, overrides: AgentMemoryOverrides) -> IdeResult<AgentTask> {
        let task = self.task(id)?;
        let cleaned = AgentMemoryOverrides { auto_memory: overrides.auto_memory };
        let next_boxed = (!cleaned.is_empty()).then(|| Box::new(cleaned));
        let (changed, busy, has_bg, out) = {
            let mut s = task.state.lock();
            if s.task.status == AgentStatus::Archived {
                return Err(IdeError::invalid("the task is archived"));
            }
            let changed = s.task.memory_overrides != next_boxed;
            if changed {
                s.task.memory_overrides = next_boxed;
            }
            (changed, s.busy, !s.background_tasks.is_empty(), s.snapshot())
        };
        if changed {
            task.persist();
            task.emit_task();
            if busy || has_bg || !task.permissions.lock().is_empty() {
                task.memory_reload_pending.store(true, Ordering::Release);
            } else {
                task.recycle_resumable_session();
            }
        }
        Ok(out)
    }

    /// Monotonically increasing generation bumped whenever MCP servers, skills, memories,
    /// or plugins change so host-side observability catalog caches can invalidate immediately.
    pub fn catalog_generation(&self) -> u64 {
        self.catalog_generation.load(Ordering::Acquire)
    }

    /// Recycles idle resumable live sessions (or schedules reload after the running turn) when
    /// global, workspace, or built-in IDE MCP server settings change.
    pub fn notify_mcp_servers_changed(&self) {
        self.catalog_generation.fetch_add(1, Ordering::Release);
        let tasks: Vec<Arc<Task>> = self.tasks.read().values().cloned().collect();
        for task in tasks {
            let (archived, busy, has_bg) = {
                let s = task.state.lock();
                (s.task.status == AgentStatus::Archived, s.busy, !s.background_tasks.is_empty())
            };
            if archived {
                continue;
            }
            if busy || has_bg || !task.permissions.lock().is_empty() {
                task.mcp_reload_pending.store(true, Ordering::Release);
            } else {
                task.recycle_resumable_session();
            }
        }
    }

    /// Re-evaluates idle release for currently idle tasks after the timeout setting changes.
    pub fn notify_idle_release_changed(&self) {
        let tasks: Vec<Arc<Task>> = self.tasks.read().values().cloned().collect();
        let live_tasks: Vec<Arc<Task>> = tasks
            .into_iter()
            .filter(|task| task.live.lock().as_ref().is_some_and(|l| l.resumable && !l.peer.is_closed()))
            .collect();
        if live_tasks.is_empty() {
            return;
        }
        let delay = self.shared.idle_release_delay();
        for task in live_tasks {
            task.schedule_idle_release_with(delay, true, None);
        }
    }

    /// Stops sending events to UI sinks (project closing).
    pub fn detach_sinks(&self) {
        self.shared.sinks.write().clear();
    }

    /// Stops sending events to UI sinks while keeping internal host subscribers (`__`-prefixed,
    /// such as automation run watchers and peer bridges) attached when retaining an `AgentManager`
    /// headlessly across window close.
    pub fn detach_ui_sinks(&self) {
        self.shared.sinks.write().retain(|key, _| key.starts_with("__"));
    }

    /// Stops every agent (project closed or trust revoked).
    pub fn shutdown(&self) {
        self.shutdown_with(AgentShutdownReason::default());
    }

    /// Stops every agent and records `reason` on any turn that was still in flight.
    pub fn shutdown_with(&self, reason: AgentShutdownReason) {
        let tasks: Vec<_> = {
            let tasks = self.tasks.read();
            self.shared.shutdown_epoch.fetch_add(1, Ordering::AcqRel);
            tasks.values().cloned().collect()
        };
        self.shared.mcp_session_nonces.lock().clear();
        self.shared.swarm_mcp.clear();
        self.detach_sinks();
        self.shared.review_distrust();
        // Read before the agents stop: stopping one forgets its background commands.
        let under_way = self.shared.review_under_way();
        for task in tasks {
            task.network_poke.notify_waiters();
            let was_live = task.kill().is_some();
            task.finish_shutdown(was_live, reason);
        }
        self.shared.review_finish(under_way);
    }
}

impl AgentTask {
    fn normalize_after_restart(&mut self, externally_live: bool) {
        // The agent process did not survive the restart unless another live worker owns it.
        if !externally_live {
            if matches!(self.status, AgentStatus::Running | AgentStatus::NeedsInput | AgentStatus::Starting) {
                let was_waiting_for_input = self.status == AgentStatus::NeedsInput;
                let approval_mode = config::approval_fingerprint(&self.config);
                self.status = AgentStatus::Ready;
                self.error = None;
                self.unread = true;
                self.interrupted = Some(Box::new(AgentInterrupted {
                    reason: InterruptionReason::UnexpectedExit,
                    at_ms: self.updated_ms,
                    was_waiting_for_input,
                    approval_mode,
                    auto_resume_once: false,
                }));
            }
            self.retry = None;
            self.background.clear();
            let waiting = std::mem::take(&mut self.steering);
            self.queue.splice(0..0, waiting);
            // Subagents of a turn that did not survive are as stopped as the turn is.
            for sub in self.subagents.iter_mut() {
                if matches!(sub.status, AgentSubagentStatus::Running | AgentSubagentStatus::NeedsInput) {
                    sub.status = AgentSubagentStatus::Cancelled;
                    sub.ended_ms = Some(now_ms());
                    sub.cancellable = false;
                }
            }
        }
        // Archived tasks' next sessions report their own commands and subagents.
        if self.status == AgentStatus::Archived {
            self.commands = Vec::new();
            self.subagent_types = Vec::new();
        }
    }

    fn turn_checkpoint_expired(&self, turn: usize) -> bool {
        self.expired_checkpoints.as_ref().is_some_and(|expired| turn < expired.turns as usize)
    }

    fn baseline_checkpoint_expired(&self) -> bool {
        self.expired_checkpoints.as_ref().is_some_and(|expired| expired.baseline)
    }

    fn session_mcp_overrides(&self) -> BTreeMap<String, bool> {
        let mut overrides = self.mcp_overrides.clone();
        if self.swarm.is_some() {
            overrides.entry(mcp::BUILTIN_MCP_NAME.to_owned()).or_insert(false);
        }
        overrides
    }
}

impl Task {
    /// The skills offered in this project: every discovery resolved against the policies
    /// and the task's overrides.
    async fn skill_states(&self) -> Vec<AgentSkillState> {
        let (skills_hook, overrides, task_root, project_root, home) = {
            let shared = &self.shared;
            let skills_hook = shared.skills_policy_hook.read().clone();
            let (overrides, task_root) = {
                let s = self.state.lock();
                (s.task.skill_overrides.clone(), s.task.project_root.as_ref().map(|p| p.0.clone()))
            };
            (skills_hook, overrides, task_root, shared.paths.project_root.clone(), shared.paths.home_dir.clone())
        };
        blocking(move || {
            let policy = skills_hook.as_ref().map(|hook| hook()).unwrap_or_default();
            let mut roots = Vec::new();
            if let Some(tr) = task_root {
                roots.push(tr);
            }
            roots.extend(policy.workspace_roots.iter().cloned());
            roots.push(project_root);
            Ok(skills::resolve(
                skills::discover_skills_with_indexed_files(
                    &roots,
                    home.as_deref(),
                    &policy.plugin_dirs,
                    &[],
                    &policy.indexed_skill_files,
                ),
                Some(&overrides),
                &policy.workspace,
                &policy.user,
                policy.workspace_trusted,
            ))
        })
        .await
        .unwrap_or_default()
    }

    /// Stages the session's skills into the task's farm and reports what its CLI takes.
    /// Nothing staged for an ACP agent (its `/` menu is filtered instead), and a failed
    /// stage (locked files, full disk) runs the session without the farm.
    async fn stage_skills(&self, provider: &str, cwd: &Path) -> Option<skills::Delivery> {
        let states = self.skill_states().await;
        let (farm, home, out_cwd) = {
            (
                skills::farm_dir(&self.shared.paths.store_dir, &self.id),
                self.shared.paths.home_dir.clone(),
                cwd.to_path_buf(),
            )
        };
        let provider = provider.to_owned();
        match blocking(move || {
            skills::stage(&farm, &provider, &states, &out_cwd, home.as_deref())
                .map_err(|e| IdeError::internal(e.to_string()))
        })
        .await
        {
            Ok(delivery) => Some(delivery),
            Err(e) => {
                tracing::warn!("agent task {}: staging its skills failed: {e}", self.id);
                None
            }
        }
    }

    /// Resolves the session's auto-memory delivery (`_meta.openidea.memory`) for native drivers
    /// that enforce it (`claude`, `codex`).
    fn memory_delivery(&self, driver: provider::Driver, provider: &str) -> Option<memory::Delivery> {
        let driver_key = stage_key(driver);
        if !matches!(driver_key, "claude" | "codex") {
            return None;
        }
        let policy = self.shared.memory_policy_hook.read().as_ref().map(|hook| hook()).unwrap_or_default();
        let overrides = self.state.lock().task.memory_overrides.as_deref().cloned();
        let (auto_mode, _) = memory::resolve_provider_auto_memory(provider, overrides.as_ref(), &policy);
        memory::build_delivery(driver_key, auto_mode)
    }

    /// A task whose conversation is at hand (a new task, a copy).
    fn restore(mut file: TaskFile, shared: Arc<Shared>) -> Arc<Self> {
        let adopt = file.entries.is_empty() && file.session_id.is_some();
        let history = History::new(
            std::mem::take(&mut file.entries),
            std::mem::take(&mut file.subagents),
            file.turn.take(),
            std::mem::take(&mut file.turns),
            std::mem::take(&mut file.unsent_turns),
        );
        Self::assemble(file, StoredHistory::loaded(history), adopt, shared)
    }

    /// A task read from the store without its conversation (`head`, see [`read_head`]): the
    /// conversation is read from `path` once something needs it.
    fn restore_saved(head: TaskFile, entries: usize, path: PathBuf, shared: Arc<Shared>) -> Arc<Self> {
        let adopt = entries == 0 && head.session_id.is_some();
        Self::assemble(head, StoredHistory::on_disk(path), adopt, shared)
    }

    /// The task from the parts of `file` other than its history, which `history` holds.
    fn assemble(file: TaskFile, history: StoredHistory, adopt: bool, shared: Arc<Shared>) -> Arc<Self> {
        let mut task = file.task;
        let mut recipient = &task.provider;
        for item in &mut task.queue {
            recipient = item.prompt.target_provider.get_or_insert_with(|| recipient.clone());
        }
        task.prompt_suggestions.clear();
        if let Some(spec) = shared.provider_metadata(&task.provider) {
            config::add_client_options(&spec, &mut task.config);
        }
        let mut wanted = file.wanted;
        let mut pending_model = file.pending_switch.or_else(|| {
            let id = file.pending_model?;
            let index = wanted.iter().position(|choice| choice.id == id)?;
            let model = wanted.remove(index);
            if let Some(value) = task.model.clone() {
                wanted.push(AgentConfigChoice { id, value });
            }
            let catalog = shared.paths.catalogs.cached(&shared, &task.provider);
            let candidate = catalog
                .config
                .iter()
                .find(|o| o.category.as_deref() == Some("model"))
                .and_then(|o| o.values.iter().find(|v| v.value == model.value))
                .cloned();
            let options = catalog.thought_levels.get(&model.value).cloned().unwrap_or_default();
            Some(PendingModel { model, candidate, options, choices: Vec::new(), retained_service_tier: None })
        });
        if let Some(pending) = &mut pending_model
            && pending.retained_service_tier.is_none()
            && shared.provider_metadata(&task.provider).is_some_and(|spec| spec.driver == provider::Driver::Codex)
        {
            pending.retained_service_tier = wanted.iter().find(|c| c.id == "service_tier").cloned();
        }
        let applied_files = file.applied_files;
        task.applied = !applied_files.is_empty();
        task.capabilities = task_capabilities(task.capabilities);
        Arc::new(Self {
            id: task.id.clone(),
            instance_id: NEXT_TASK_INSTANCE.fetch_add(1, Ordering::Relaxed),
            history_access: AtomicU64::new(NEXT_HISTORY_ACCESS.fetch_add(1, Ordering::Relaxed)),
            shared,
            state: Mutex::new(TaskState {
                task,
                session_id: file.session_id,
                history,
                wanted,
                pending_model,
                model_choice: 0,
                discovering_model: None,
                before: Arc::new(file.before),
                saved: file.saved,
                touched: file.touched.map(Arc::new),
                ide_saves: file.ide_saves,
                claude_worktree_paths: file.claude_worktree_paths,
                pending_rollback: file.pending_rollback,
                title_renamed: file.title_renamed,
                auto_title: file.auto_title,
                ephemeral: file.ephemeral,
                prompt_optimization: None,
                pending_native_fork: file.pending_native_fork,
                needs_handoff: file.needs_handoff,
                applied_files,
                pending_judge: file.pending_judge,
                ide_mcp_invocations: file.ide_mcp_invocations,
                startup_memory_ids: file.startup_memory_ids,
                baseline_pending: file.baseline_pending,
                context_usage: file.context_usage,
                context_usage_epoch: 0,
                usage_revision: 0,
                context_usage_revision: 0,
                context_usage_request_seq: 0,
                context_usage_applied_seq: 0,
                busy: false,
                autonomous: AutonomousTurn::Idle,
                pending_prompt: None,
                active_scheduled_turn: None,
                background_tasks: Vec::new(),
                background_outputs: HashMap::new(),
                waits: None,
                shell_context: Vec::new(),
                idle_since: None,
                steers_requeued: Vec::new(),
                steers_unconfirmed: HashSet::new(),
                steer_sent_now: None,
                turn_stats: HashMap::new(),
                turn_start_seq: 0,
                turn_checkpoint_seq: 0,
                turn_end_seq: Some(0),
            }),
            live: Mutex::new(None),
            connecting_peer: Mutex::new(None),
            checkpoint_cancel: Mutex::new(None),
            shared_baseline: Mutex::new(None),
            provider_generation: AtomicU64::new(0),
            connecting: tokio::sync::Mutex::new(()),
            context_usage_flight: tokio::sync::Mutex::new(()),
            answering_questions: tokio::sync::Mutex::new(()),
            permissions: Mutex::new(HashMap::new()),
            next_permission: AtomicU32::new(1),
            replaying: AtomicBool::new(false),
            replay_complete: AtomicBool::new(false),
            replay_notify: tokio::sync::Notify::new(),
            loading_session: Mutex::new(None),
            adopting_replay: AtomicBool::new(adopt),
            recorded_load: tokio::sync::watch::Sender::new(RecordedLoad::NotStarted),
            external_sync_started: AtomicBool::new(false),
            start_fresh: AtomicBool::new(false),
            send_now: AtomicBool::new(false),
            cancel_pending: AtomicBool::new(false),
            explicit_stop: AtomicBool::new(false),
            auto_resume_on_close: AtomicBool::new(false),
            force_resume_now: AtomicBool::new(false),
            network_poke: tokio::sync::Notify::new(),
            preview_requested: tokio::sync::Notify::new(),
            preview_cursor: Mutex::new(None),
            auto_resume_times: Mutex::new(VecDeque::new()),
            turn_started: AtomicBool::new(false),
            prompt_sent: AtomicBool::new(false),
            turns: AtomicU64::new(0),
            observability_rev: AtomicU64::new(0),
            last_indexed_rev: AtomicU64::new(0),
            idle_epoch: AtomicU64::new(0),
            mcp_reload_pending: AtomicBool::new(false),
            skills_reload_pending: AtomicBool::new(false),
            memory_reload_pending: AtomicBool::new(false),
            config_sent: Mutex::new(HashSet::new()),
            dirty: Mutex::new(BTreeSet::new()),
            streamed: Mutex::new(Streamed::default()),
            flush_scheduled: AtomicBool::new(false),
            stderr: Mutex::new(VecDeque::new()),
            saves_asked: AtomicU64::new(0),
            save_scheduled: AtomicBool::new(false),
            save_full: AtomicBool::new(false),
            file: Mutex::new(SavedFile::default()),
        })
    }

    fn project_root(&self) -> PathBuf {
        self.state
            .lock()
            .task
            .project_root
            .as_ref()
            .map(|p| p.0.clone())
            .unwrap_or_else(|| self.shared.paths.project_root.clone())
    }

    /// The files already changed when the task started, and the files its turns changed.
    fn attribution(&self) -> (Arc<Snapshot>, Option<Arc<BTreeSet<String>>>) {
        let s = self.state.lock();
        (s.before.clone(), s.touched.clone())
    }

    /// Backfills read-only branch/base metadata onto a previously persisted external linked
    /// worktree task once a gated Git read discovers its linked worktree. Schedules persistence
    /// off-thread only when history is already loaded so `changes()` never blocks Tokio workers,
    /// deserializes unloaded history, or alters write-path attribution (`touched`/`base_commit`).
    fn backfill_external_worktree(self: &Arc<Self>, wt: worktree::LinkedWorktree) {
        let (changed, loaded) = {
            let mut s = self.state.lock();
            if s.task.isolation != Isolation::Local || s.task.branch.is_some() {
                (false, false)
            } else {
                let mut dirty = false;
                if wt.branch.is_some() {
                    s.task.branch = wt.branch;
                    dirty = true;
                }
                if s.task.base.is_none() && wt.base.is_some() {
                    s.task.base = wt.base;
                    dirty = true;
                }
                (dirty, s.history.is_loaded())
            }
        };
        if changed {
            if loaded {
                self.persist_soon_for_epoch(self.shared.shutdown_epoch());
            }
            self.emit_task();
        }
    }

    /// Collects raw tool paths mentioning `.claude/worktrees/` from persisted read-only metadata
    /// and any already-loaded conversation entries without touching the filesystem or
    /// deserializing unloaded history.
    fn raw_claude_worktree_paths(self: &Arc<Self>) -> Vec<PathBuf> {
        let (out, added, loaded) = {
            let mut s = self.state.lock();
            if s.touched.is_none() {
                return Vec::new();
            }
            let added = sync_claude_worktree_paths(&mut s);
            let out = s.claude_worktree_paths.iter().map(PathBuf::from).collect();
            (out, added, s.history.is_loaded())
        };
        if added && loaded {
            self.persist_soon_for_epoch(self.shared.shutdown_epoch());
        }
        out
    }

    /// Where the copies of the files as the task found them are kept, if there are any.
    fn baseline_dir(&self) -> Option<PathBuf> {
        let s = self.state.lock();
        s.saved.as_ref().map(|name| self.shared.paths.store_dir.join(name))
    }

    /// Where the copies of the files already changed as the turns started are kept.
    fn turn_dir(&self) -> PathBuf {
        self.shared.paths.store_dir.join(format!("{}.turn", self.id))
    }

    /// The checkout as the last turn started, with the folder of its copies.
    fn last_turn(&self) -> (PathBuf, Option<Arc<worktree::TurnStart>>, PathBuf) {
        let s = self.state.lock();
        (s.task.cwd.0.clone(), s.history.turns.last().cloned().flatten(), self.turn_dir())
    }

    /// Records the checkout as a turn starts (its message shown): what the turn's changes are
    /// compared with, and what rolling back to its message puts back.
    async fn checkout_before_turn(self: &Arc<Self>, epoch: u64, cancel: ide_core::CancellationToken) {
        let (ephemeral, baseline_pending, cwd, baseline_dir, dir, index, earlier) = {
            let s = self.state.lock();
            if s.ephemeral {
                return;
            }
            let index = turn_starts(&s.history.conversation.main.entries).len().saturating_sub(1);
            let earlier: Vec<_> = s.history.turns.iter().take(index).cloned().collect();
            let baseline_dir = self.shared.paths.store_dir.join(format!("{}.before", self.id));
            (s.ephemeral, s.baseline_pending, s.task.cwd.0.clone(), baseline_dir, self.turn_dir(), index, earlier)
        };
        if ephemeral || cancel.is_cancelled() || self.shared.shut_down_since(epoch) {
            return;
        }
        if baseline_pending {
            self.checkout_initial_baseline_and_turn(epoch, cancel, cwd, baseline_dir, dir, index, earlier).await;
            return;
        }
        let fs_seq_before = self.shared.fs_changes.lock().seq;
        let kept = earlier.clone();
        let cancel_for_work = cancel.clone();
        let turn = match checkout(&self.shared, cwd.clone(), move |wc| {
            let turn = match wc {
                Some(wc) => backend_changes::start_turn(wc, &dir, Some(&cancel_for_work))?,
                None => worktree::start_turn_cancellable(&cwd, &dir, Some(&cancel_for_work))?,
            };
            worktree::prune_turn_copies(&dir, kept.iter().flatten().map(|t| &**t).chain([&turn]));
            Ok(turn)
        })
        .await
        {
            Ok(turn) => Some(Arc::new(turn)),
            Err(e) if e.kind == ide_core::error::ErrorKind::Cancelled || cancel.is_cancelled() => return,
            Err(e) => {
                tracing::warn!("recording the checkout as a turn of agent task {} starts: {e}", self.id);
                None
            }
        };
        let cursor = turn.as_ref().map(|t| PreviewCursor {
            turn: t.clone(),
            last_fs_seq: fs_seq_before,
            live_end: t.before.clone(),
            committed: BTreeMap::new(),
        });
        {
            let mut s = self.state.lock();
            if self.shared.shut_down_since(epoch) || cancel.is_cancelled() {
                return;
            }
            s.history.turns = earlier;
            s.history.turns.resize(index, None);
            if turn.is_some() {
                s.turn_checkpoint_seq = s.turn_start_seq;
            }
            s.history.turns.push(turn);
        }
        *self.preview_cursor.lock() = cursor;
        self.persist_soon_for_epoch(epoch);
    }

    /// Captures both the task's `.before` baseline and its first turn's `.turn` checkpoint from a
    /// single VCS pass and a single copy pass (hard-linking `.before` into `.turn`).
    #[allow(clippy::too_many_arguments)]
    async fn checkout_initial_baseline_and_turn(
        self: &Arc<Self>,
        epoch: u64,
        cancel: ide_core::CancellationToken,
        cwd: PathBuf,
        baseline_dir: PathBuf,
        turn_dir: PathBuf,
        index: usize,
        earlier: Vec<Option<Arc<worktree::TurnStart>>>,
    ) {
        let shared_batch = self.shared_baseline.lock().clone();
        let fs_seq_before = if shared_batch.is_some() { 0 } else { self.shared.fs_changes.lock().seq };
        let captured = match shared_batch {
            Some(batch) => batch.get_or_capture(&self.shared, &cwd, &cancel).await,
            None => {
                let hook = self.shared.working_copy.read().clone();
                let enabled = git_enabled(&self.shared);
                let git = self.shared.git_executable.read().as_ref().and_then(|hook| hook());
                let known = known_repos(&self.shared, &cwd);
                let cancel_scan = cancel.clone();
                let cwd_scan = cwd.clone();
                blocking(move || capture_initial_snapshot(hook, enabled, git, known, &cwd_scan, Some(&cancel_scan)))
                    .await
            }
        };
        let cleanup_partial = || {
            let should_remove_baseline = {
                let s = self.state.lock();
                s.saved.is_none() && s.baseline_pending
            };
            if should_remove_baseline {
                let _ = std::fs::remove_dir_all(&baseline_dir);
            }
            if earlier.is_empty() {
                let _ = std::fs::remove_dir_all(&turn_dir);
            }
        };
        let captured = match captured {
            Ok(c) => c,
            Err(e) if e.kind == ide_core::error::ErrorKind::Cancelled || cancel.is_cancelled() => {
                cleanup_partial();
                return;
            }
            Err(e) => {
                tracing::warn!("recording the baseline of agent task {}: {e}", self.id);
                InitialCapture::Unread
            }
        };
        let (before, saved_baseline, turn) = match captured {
            InitialCapture::Unread => {
                // Keep the task baseline marked unread while still attempting Turn 0's own
                // checkpoint so a transient working-copy failure on task creation does not
                // forfeit per-turn rollback if the working copy is readable now.
                let (cwd_retry, dir_retry, cancel_retry, kept) =
                    (cwd.clone(), turn_dir.clone(), cancel.clone(), earlier.clone());
                let turn = match checkout(&self.shared, cwd_retry.clone(), move |wc| {
                    let turn = match wc {
                        Some(wc) => backend_changes::start_turn(wc, &dir_retry, Some(&cancel_retry))?,
                        None => worktree::start_turn_cancellable(&cwd_retry, &dir_retry, Some(&cancel_retry))?,
                    };
                    worktree::prune_turn_copies(&dir_retry, kept.iter().flatten().map(|t| &**t).chain([&turn]));
                    Ok(turn)
                })
                .await
                {
                    Ok(turn) => Some(Arc::new(turn)),
                    Err(e) if e.kind == ide_core::error::ErrorKind::Cancelled || cancel.is_cancelled() => {
                        cleanup_partial();
                        return;
                    }
                    Err(e) => {
                        tracing::warn!("recording the checkout as a turn of agent task {} starts: {e}", self.id);
                        None
                    }
                };
                (backend_changes::unread(), false, turn)
            }
            InitialCapture::Snapshot(None) => {
                (BTreeMap::new(), false, Some(Arc::new(worktree::TurnStart { stamped: true, ..Default::default() })))
            }
            InitialCapture::Snapshot(Some(snap)) => {
                let (snap_for_save, b_dir, t_dir, cancel_copy) =
                    (snap.clone(), baseline_dir.clone(), turn_dir.clone(), cancel.clone());
                let kept = earlier.clone();
                match blocking(move || {
                    let initial =
                        worktree::save_initial_checkpoint(&snap_for_save, &b_dir, &t_dir, Some(&cancel_copy))?;
                    worktree::prune_turn_copies(&t_dir, kept.iter().flatten().map(|t| &**t).chain([&initial.turn]));
                    Ok(initial)
                })
                .await
                {
                    Ok(initial) => (initial.before, initial.saved_baseline, Some(Arc::new(initial.turn))),
                    Err(e) if e.kind == ide_core::error::ErrorKind::Cancelled || cancel.is_cancelled() => {
                        cleanup_partial();
                        return;
                    }
                    Err(e) => {
                        tracing::warn!("saving the changed files of agent task {}: {e}", self.id);
                        (snap.baseline_before.clone(), false, None)
                    }
                }
            }
        };
        let cursor = turn.as_ref().map(|t| PreviewCursor {
            turn: t.clone(),
            last_fs_seq: fs_seq_before,
            live_end: t.before.clone(),
            committed: BTreeMap::new(),
        });
        {
            let mut s = self.state.lock();
            if self.shared.shut_down_since(epoch) || cancel.is_cancelled() {
                drop(s);
                cleanup_partial();
                return;
            }
            if s.baseline_pending {
                s.before = Arc::new(before);
                s.saved = saved_baseline.then(|| format!("{}.before", self.id));
                s.baseline_pending = false;
            }
            s.history.turns = earlier;
            s.history.turns.resize(index, None);
            if turn.is_some() {
                s.turn_checkpoint_seq = s.turn_start_seq;
            }
            s.history.turns.push(turn);
        }
        *self.preview_cursor.lock() = cursor;
        *self.shared_baseline.lock() = None;
        self.persist_soon_for_epoch(epoch);
    }

    // Commands can write without reporting a patch. Keep the net result on the turn:
    // concurrent commands and the user can all be changing the same checkout.
    async fn refresh_turn_previews(self: &Arc<Self>, epoch: u64) {
        let (cwd, Some(start), dir) = self.last_turn() else { return };
        let (index, reported, anchor, previous, writes, is_local, my_start_seq) = {
            let s = self.state.lock();
            let entries = &s.history.conversation.main.entries;
            let Some(index) = running_turn(entries) else { return };
            let mut anchor = None;
            for entry in &entries[index..] {
                if let AgentEntry::Tool { id, kind, diffs, status, .. } = entry
                    && may_write_files(kind)
                    && diffs.is_empty()
                    && matches!(status, AgentToolStatus::Completed | AgentToolStatus::Failed)
                {
                    anchor = Some(id);
                }
            }
            if anchor.is_none() || start.changed.as_ref().is_some_and(BTreeSet::is_empty) {
                drop(s);
                self.set_turn_previews(index, Vec::new(), None, epoch);
                return;
            }
            let reported = collect_turn_reported_diffs(&s.history.conversation, index, &cwd);
            let AgentEntry::User { turn_diffs, sent_ms, .. } = &entries[index] else { return };
            let previous: Vec<_> = turn_diffs.iter().map(|diff| diff.path.0.clone()).collect();
            (
                index,
                reported,
                anchor.cloned(),
                previous,
                unreported_writes(&entries[index..], *sent_ms),
                s.task.isolation == Isolation::Local,
                s.turn_start_seq,
            )
        };
        // During a live turn on the watched project root, consult the FS/VCS change log so
        // read-only commands do zero `git status` work and small edits only scan the affected
        // repository/paths via `status_paths`.
        enum PreviewPlan {
            Recorded,
            FullUnwatched,
            FullRescan {
                seq: u64,
            },
            Scoped {
                seq: u64,
                paths: Vec<PathBuf>,
                repo_roots: Vec<PathBuf>,
                live_end: BTreeMap<String, worktree::Stamp>,
                committed: BTreeMap<String, BTreeSet<String>>,
            },
        }
        let plan = if start.changed.is_some() {
            PreviewPlan::Recorded
        } else if is_watched_local_root(&self.shared.paths.project_root, &cwd) {
            let cursor_snap = {
                let guard = self.preview_cursor.lock();
                guard
                    .as_ref()
                    .filter(|c| Arc::ptr_eq(&c.turn, &start))
                    .map(|c| (c.last_fs_seq, c.live_end.clone(), c.committed.clone()))
            };
            match cursor_snap {
                Some((last_seq, live_end, committed)) => {
                    let delta = self.shared.fs_changes.lock().since(last_seq);
                    match delta {
                        WatchedDelta::Clean => {
                            if is_local && !previous.is_empty() && self.has_overlapping_local_sibling(my_start_seq) {
                                self.prune_sibling_turn_previews(index, &cwd, &previous, my_start_seq, epoch).await;
                            }
                            return;
                        }
                        WatchedDelta::Unwatched => PreviewPlan::FullUnwatched,
                        WatchedDelta::FullRescan { seq } => PreviewPlan::FullRescan { seq },
                        WatchedDelta::Scoped { seq, paths, repo_roots } => {
                            PreviewPlan::Scoped { seq, paths, repo_roots, live_end, committed }
                        }
                    }
                }
                None => {
                    let log = self.shared.fs_changes.lock();
                    if log.attached { PreviewPlan::FullRescan { seq: log.seq } } else { PreviewPlan::FullUnwatched }
                }
            }
        } else {
            PreviewPlan::FullUnwatched
        };

        struct PreviewCursorUpdate {
            seq: u64,
            live_end: BTreeMap<String, worktree::Stamp>,
            committed: BTreeMap<String, BTreeSet<String>>,
        }
        // Dropping `refresh_turn_previews` (e.g. when `tokio::select!` ends `stream_turn_previews`
        // at turn completion) cancels any in-flight `gix` walk instead of letting it run on top of
        // `record_turn_changes`.
        let cancel = ide_core::CancellationToken::new();
        let _cancel_guard = cancel.clone().drop_guard();
        let cancel_worker = cancel.clone();
        let start_for_cursor = start.clone();
        let task_for_read = self.clone();
        let read = read_changes(&self.shared, cwd.clone(), move |wc| {
            let mut next_cursor: Option<PreviewCursorUpdate> = None;
            let live;
            let changed = match plan {
                PreviewPlan::Recorded => start.changed.as_ref().expect("checked above"),
                PreviewPlan::FullUnwatched => {
                    live = match wc {
                        Some(wc) => backend_changes::changed_in_turn(wc, &start)?.1,
                        None => worktree::changed_in_turn_cancellable(&cwd, &start, Some(&cancel_worker))?.1,
                    };
                    &live
                }
                PreviewPlan::FullRescan { seq } => {
                    live = match wc {
                        Some(wc) => backend_changes::changed_in_turn(wc, &start)?.1,
                        None => {
                            let full = worktree::changed_in_turn_full(&cwd, &start, Some(&cancel_worker))?;
                            next_cursor =
                                Some(PreviewCursorUpdate { seq, live_end: full.end, committed: full.committed });
                            full.all
                        }
                    };
                    &live
                }
                PreviewPlan::Scoped { seq, paths, repo_roots, mut live_end, mut committed } => {
                    live = match wc {
                        Some(wc) => backend_changes::changed_in_turn(wc, &start)?.1,
                        None => {
                            let all = worktree::changed_in_turn_scoped(
                                &cwd,
                                &start,
                                &mut live_end,
                                &mut committed,
                                &paths,
                                &repo_roots,
                                Some(&cancel_worker),
                            )?
                            .1;
                            next_cursor = Some(PreviewCursorUpdate { seq, live_end, committed });
                            all
                        }
                    };
                    &live
                }
            };
            if cancel_worker.is_cancelled() {
                return Err(IdeError::cancelled());
            }
            let filtered;
            let changed = if is_local && start.changed.is_none() && !changed.is_empty() {
                filtered = task_for_read.filter_live_local_changes(&cwd, wc, my_start_seq, changed);
                &filtered
            } else {
                changed
            };
            let diffs =
                worktree::turn_previews(&cwd, wc, &start, &dir, changed, &reported, &previous, writes.as_ref())?;
            Ok((diffs, next_cursor))
        })
        .await;
        if let Ok((diffs, next_cursor)) = read {
            if let Some(PreviewCursorUpdate { seq, live_end, committed }) = next_cursor {
                let mut guard = self.preview_cursor.lock();
                if guard.as_ref().is_none_or(|c| Arc::ptr_eq(&c.turn, &start_for_cursor)) {
                    *guard = Some(PreviewCursor { turn: start_for_cursor, last_fs_seq: seq, live_end, committed });
                }
            }
            self.set_turn_previews(index, diffs, anchor, epoch);
        }
    }

    fn set_turn_previews(
        self: &Arc<Self>,
        index: usize,
        mut diffs: Vec<AgentToolDiff>,
        anchor: Option<String>,
        epoch: u64,
    ) {
        let mut s = self.state.lock();
        if self.shared.shut_down_since(epoch) {
            return;
        }
        let Some(AgentEntry::User { turn_diffs, .. }) = s.history.conversation.main.entries.get_mut(index) else {
            return;
        };
        // Keep each file where it first appeared, even if a later command changes it again.
        for diff in &mut diffs {
            diff.after_tool_id = turn_diffs
                .iter()
                .find(|old| old.path == diff.path)
                .and_then(|old| old.after_tool_id.clone())
                .or_else(|| anchor.clone());
        }
        if *turn_diffs != diffs {
            *turn_diffs = diffs;
            drop(s);
            self.mark_dirty([(None, index)]);
        }
    }

    async fn stream_turn_previews(self: &Arc<Self>, epoch: u64) {
        loop {
            self.preview_requested.notified().await;
            self.refresh_turn_previews(epoch).await;
            tokio::time::sleep(Duration::from_millis(500)).await;
        }
    }

    async fn prune_sibling_turn_previews(
        self: &Arc<Self>,
        index: usize,
        cwd: &Path,
        previous: &[PathBuf],
        my_start_seq: u64,
        epoch: u64,
    ) {
        let task = self.clone();
        let cwd = cwd.to_path_buf();
        let previous = previous.to_vec();
        let excluded = read_changes(&self.shared, cwd.clone(), move |wc| {
            let base_root = wc.map(|w| w.root().to_path_buf()).unwrap_or_else(|| worktree::baseline_root(&cwd));
            let (canon_base, claim_root) = canonical_claim_root(&base_root);
            let self_activity = task.turn_tool_activity(&cwd, &canon_base, &claim_root);
            let sibling = task.sibling_activity(&cwd, &canon_base, &claim_root, my_start_seq, true);
            let dropped: HashSet<PathBuf> = previous
                .into_iter()
                .filter(|path| {
                    let abs = worktree::normalize_lexical(&cwd.join(path));
                    let Ok(rel) = worktree::rel_in(&canon_base, &abs) else { return false };
                    !keeps_live_local_file(&claim_root, &rel, &self_activity, &sibling)
                })
                .collect();
            Ok(dropped)
        })
        .await;
        if let Ok(dropped) = excluded
            && !dropped.is_empty()
        {
            let mut s = self.state.lock();
            if !self.shared.shut_down_since(epoch)
                && let Some(AgentEntry::User { turn_diffs, .. }) = s.history.conversation.main.entries.get_mut(index)
            {
                let before_len = turn_diffs.len();
                turn_diffs.retain(|d| !dropped.contains(&d.path.0));
                if turn_diffs.len() != before_len {
                    drop(s);
                    self.mark_dirty([(None, index)]);
                }
            }
        }
    }

    fn finish_turn_seq(&self, s: &mut TaskState) {
        if s.turn_end_seq.is_none() {
            s.turn_end_seq = Some(self.shared.next_turn_seq());
        }
    }

    fn turn_tool_activity(&self, cwd: &Path, canon_base: &Path, claim_root: &Path) -> TurnToolActivity {
        let s = self.state.lock();
        collect_turn_tool_activity(&s.history.conversation, cwd, canon_base, claim_root)
    }

    fn filter_live_local_changes(
        &self,
        cwd: &Path,
        wc: Option<&dyn ide_vcs::Backend>,
        my_start_seq: u64,
        raw: &BTreeSet<String>,
    ) -> BTreeSet<String> {
        let base_root = wc.map(|w| w.root().to_path_buf()).unwrap_or_else(|| worktree::baseline_root(cwd));
        let (canon_base, claim_root) = canonical_claim_root(&base_root);
        let self_activity = self.turn_tool_activity(cwd, &canon_base, &claim_root);
        let sibling = self.sibling_activity(cwd, &canon_base, &claim_root, my_start_seq, true);
        attribute_live_turn_changes(raw, &claim_root, &self_activity, &sibling)
    }

    fn has_overlapping_local_sibling(&self, my_start_seq: u64) -> bool {
        let Some(tasks_map) = self.shared.all_tasks.get().and_then(Weak::upgrade) else { return false };
        let siblings: Vec<Arc<Task>> = tasks_map.read().values().filter(|t| t.id != self.id).cloned().collect();
        siblings.into_iter().any(|other| overlaps_local_turn(&other.state.lock(), my_start_seq))
    }

    fn sibling_activity(
        &self,
        my_cwd: &Path,
        canon_base: &Path,
        claim_root: &Path,
        my_start_seq: u64,
        include_claims: bool,
    ) -> SiblingCheckoutActivity {
        let mut out = SiblingCheckoutActivity::default();
        // A save is another writer's report. An explicit agent edit still counts, but a
        // command running at the same time cannot claim this path from a checkout diff.
        if let Some(writes) = self.shared.local_ide_writes.lock().get(&my_start_seq) {
            out.ide_writes.clone_from(writes);
        }
        if let Some(tasks_map) = self.shared.all_tasks.get().and_then(Weak::upgrade) {
            let siblings: Vec<Arc<Task>> = tasks_map.read().values().filter(|t| t.id != self.id).cloned().collect();
            for other in siblings {
                let (other_cwd, other_running, other_activity) = {
                    let s = other.state.lock();
                    if !overlaps_local_turn(&s, my_start_seq) {
                        continue;
                    }
                    let other_cwd = s.task.cwd.0.clone();
                    let running = s.task.status != AgentStatus::Archived
                        && (s.turn_end_seq.is_none() || has_active_subagent(&s.history.conversation));
                    let activity =
                        collect_turn_tool_activity(&s.history.conversation, &other_cwd, canon_base, claim_root);
                    (other_cwd, running, activity)
                };
                out.reported_keys.extend(other_activity.reported_keys);
                // Finished siblings already recorded their claims; only live ones can still have
                // unreported writes without claims.
                if other_running && other_activity.has_unreported_writer {
                    let same_checkout = if other_cwd == my_cwd {
                        true
                    } else {
                        let (_, other_root) = canonical_claim_root(&other_cwd);
                        other_root.starts_with(claim_root) || claim_root.starts_with(&other_root)
                    };
                    if same_checkout {
                        out.has_unreported_writer = true;
                    }
                }
            }
        }
        if include_claims {
            let claims = self.shared.local_change_claims.lock();
            for (path, claim) in claims.iter() {
                if claim.task != self.id && claim.seq > my_start_seq && path.starts_with(claim_root) {
                    out.claimed_keys.insert(path.clone());
                }
            }
        }
        out
    }

    fn attribute_recorded_turn_changes(
        &self,
        cwd: &Path,
        base_root: &Path,
        my_start_seq: u64,
        end_seq: u64,
        in_worktree: &[String],
        all: &BTreeSet<String>,
    ) -> (Vec<String>, BTreeSet<String>, Vec<String>) {
        let (canon_base, claim_root) = canonical_claim_root(base_root);
        let self_activity = self.turn_tool_activity(cwd, &canon_base, &claim_root);
        let sibling = self.sibling_activity(cwd, &canon_base, &claim_root, my_start_seq, false);
        let in_worktree_set: HashSet<&str> = in_worktree.iter().map(String::as_str).collect();
        let mut touched_add = Vec::new();
        let mut ide_saves = Vec::new();
        let mut attributed_all = BTreeSet::new();

        let mut claims = self.shared.local_change_claims.lock();
        let may_unreported = self_activity.may_attribute_unreported(sibling.has_unreported_writer);
        for rel in all {
            let key = claim_file_key(&claim_root, rel);
            if sibling.ide_writes.contains(&key) {
                ide_saves.push(rel.clone());
                // Explicit edits still appear in Changes, but bulk rollback must keep the user's part.
                if !self_activity.reported_keys.contains(&key) {
                    continue;
                }
            }
            let keep = self_activity.reported_keys.contains(&key)
                || (may_unreported
                    && !sibling.reported_keys.contains(&key)
                    && !claims.get(&key).is_some_and(|c| c.task != self.id && c.seq > my_start_seq));
            if !keep {
                continue;
            }
            claims.insert(key, LocalChangeClaim { task: self.id.clone(), seq: end_seq });
            attributed_all.insert(rel.clone());
            if in_worktree_set.contains(rel.as_str()) {
                touched_add.push(rel.clone());
            }
        }
        (touched_add, attributed_all, ide_saves)
    }

    /// Decides whether turn-end change detection on `cwd` can reuse the watcher-gated
    /// [`PreviewCursor`] instead of scanning every nested Git repository.
    ///
    /// Only turns that invoked at least one tool and had no unreported writer (`execute`, `other`,
    /// pathless edits, active/opaque subagents, or background tasks) qualify; any turn that could
    /// have written arbitrary files without reporting paths, or touched ignore/Git metadata files,
    /// falls back to [`TurnEndScanPlan::Full`].
    pub(crate) fn turn_end_scan_plan(&self, cwd: &Path, start: &Arc<worktree::TurnStart>) -> TurnEndScanPlan {
        if !is_watched_local_root(&self.shared.paths.project_root, cwd) {
            return TurnEndScanPlan::Full;
        }
        let cursor_snap = {
            let guard = self.preview_cursor.lock();
            guard
                .as_ref()
                .filter(|c| Arc::ptr_eq(&c.turn, start))
                .map(|c| (c.last_fs_seq, c.live_end.clone(), c.committed.clone()))
        };
        let Some((last_seq, live_end, committed)) = cursor_snap else {
            return TurnEndScanPlan::Full;
        };

        let (has_tools, has_unreported_writer, reported_paths, turn_start_seq) = {
            let s = self.state.lock();
            if !s.background_tasks.is_empty() {
                return TurnEndScanPlan::Full;
            }
            let conv = &s.history.conversation;
            let Some(turn_idx) = turn_starts(&conv.main.entries).last().copied() else {
                return TurnEndScanPlan::Full;
            };
            let subagents_by_id: HashMap<&str, &[AgentEntry]> = conv.subagent_entries().collect();
            let mut has_tools = false;
            let mut has_unreported_writer = false;
            let mut reported_paths = Vec::new();
            let mut seen = HashSet::new();
            walk_turn_entries(conv, turn_idx, |entry| match entry {
                AgentEntry::Tool { kind, locations, diffs, .. } => {
                    has_tools = true;
                    if matches!(kind.as_str(), "execute" | "other") && diffs.is_empty() {
                        has_unreported_writer = true;
                    }
                    for diff in diffs {
                        let abs = worktree::normalize_lexical(&cwd.join(&diff.path.0));
                        if seen.insert(abs.clone()) {
                            reported_paths.push(abs);
                        }
                    }
                    if is_edit_tool_kind(kind) {
                        if diffs.is_empty() && locations.is_empty() {
                            has_unreported_writer = true;
                        }
                        for loc in locations {
                            let abs = worktree::normalize_lexical(&cwd.join(&loc.0));
                            if seen.insert(abs.clone()) {
                                reported_paths.push(abs);
                            }
                        }
                    }
                }
                AgentEntry::Subagent { id, ended_ms, .. }
                    if ended_ms.is_none() || subagents_by_id.get(id.as_str()).is_none_or(|e| e.is_empty()) =>
                {
                    has_unreported_writer = true;
                }
                _ => {}
            });
            (has_tools, has_unreported_writer, reported_paths, s.turn_start_seq)
        };

        if !has_tools || has_unreported_writer || reported_paths.iter().any(|p| is_git_or_ignore_path(p)) {
            return TurnEndScanPlan::Full;
        }

        let delta = self.shared.fs_changes.lock().since(last_seq);
        let has_ide_writes =
            self.shared.local_ide_writes.lock().get(&turn_start_seq).is_some_and(|writes| !writes.is_empty());
        match delta {
            WatchedDelta::Unwatched | WatchedDelta::FullRescan { .. } => TurnEndScanPlan::Full,
            WatchedDelta::Clean => {
                // If an IDE save ran during the turn and the watcher hasn't flushed it yet, fall back.
                if has_ide_writes {
                    return TurnEndScanPlan::Full;
                }
                if reported_paths.is_empty() && live_end == start.before && committed.is_empty() {
                    TurnEndScanPlan::CleanEmpty
                } else if reported_paths.len() > SCOPED_PREVIEW_PATH_LIMIT {
                    TurnEndScanPlan::Full
                } else {
                    TurnEndScanPlan::Scoped { live_end, committed, paths: reported_paths, repo_roots: Vec::new() }
                }
            }
            WatchedDelta::Scoped { mut paths, repo_roots, .. } => {
                let mut seen: HashSet<PathBuf> = paths.iter().cloned().collect();
                for path in reported_paths {
                    if seen.insert(path.clone()) {
                        paths.push(path);
                    }
                }
                if paths.len() > SCOPED_PREVIEW_PATH_LIMIT {
                    return TurnEndScanPlan::Full;
                }
                TurnEndScanPlan::Scoped { live_end, committed, paths, repo_roots }
            }
        }
    }

    /// Records the files that changed in the checkout while the turn ran: the turn's, and in
    /// the project's own checkout also the task's.
    async fn record_turn_changes(
        self: &Arc<Self>,
        epoch: u64,
        precomputed_end: Option<(PathBuf, BTreeMap<String, worktree::Stamp>)>,
    ) {
        let (cwd, turn, dir, before, handed, is_local, my_start_seq) = {
            let mut s = self.state.lock();
            let current_turn = (s.turn_checkpoint_seq == s.turn_start_seq)
                .then(|| s.history.turns.last().cloned().flatten())
                .flatten()
                .filter(|t| t.changed.is_none());
            let Some(turn) = current_turn else {
                self.finish_turn_seq(&mut s);
                return;
            };
            (
                s.task.cwd.0.clone(),
                turn,
                self.turn_dir(),
                s.before.clone(),
                s.saved.clone(),
                s.task.isolation == Isolation::Local,
                s.turn_start_seq,
            )
        };
        let start = turn.clone();
        let summary_dir = dir.clone();
        let kept_in = format!("{}.before", self.id);
        let into = self.shared.paths.store_dir.join(&kept_in);
        // A fork reads its source's copies until it has some of its own to add.
        let handed = handed.filter(|name| *name != kept_in).map(|name| self.shared.paths.store_dir.join(name));
        let forked = handed.is_some();
        let scan_plan =
            if precomputed_end.is_some() { TurnEndScanPlan::Full } else { self.turn_end_scan_plan(&cwd, &start) };
        let checkout_cwd = cwd.clone();
        let read = checkout(&self.shared, cwd.clone(), move |wc| {
            let base_root =
                wc.map(|w| w.root().to_path_buf()).unwrap_or_else(|| worktree::baseline_root(&checkout_cwd));
            let Some(wc) = wc else {
                if let Some((snap_base, end)) = &precomputed_end
                    && let Ok(Some(at)) = worktree::TurnRepos::of(&checkout_cwd)
                {
                    let canon_at = ide_core::canonicalize(&at.base).unwrap_or_else(|_| at.base.clone());
                    let canon_snap = ide_core::canonicalize(snap_base).unwrap_or_else(|_| snap_base.clone());
                    if canon_at == canon_snap {
                        let (in_worktree, all) = worktree::changed_in_turn_from_end(&at, &start, end, None)?;
                        return Ok((base_root, in_worktree, all, Vec::new()));
                    }
                }
                let (in_worktree, all) = match scan_plan {
                    TurnEndScanPlan::CleanEmpty => (Vec::new(), BTreeSet::new()),
                    TurnEndScanPlan::Scoped { mut live_end, mut committed, paths, repo_roots } => {
                        worktree::changed_in_turn_scoped(
                            &checkout_cwd,
                            &start,
                            &mut live_end,
                            &mut committed,
                            &paths,
                            &repo_roots,
                            None,
                        )?
                    }
                    TurnEndScanPlan::Full => worktree::changed_in_turn(&checkout_cwd, &start)?,
                };
                return Ok((base_root, in_worktree, all, Vec::new()));
            };
            let (in_worktree, all) = backend_changes::changed_in_turn(wc, &start)?;
            let kept = match &handed {
                Some(handed) => backend_changes::own_copies(handed, &into),
                None => Ok(()),
            }
            .and_then(|()| backend_changes::keep_task_start(wc, &start, &dir, &all, &before, &into));
            // Without them a later `BASE` would pass for the start: there is no baseline then.
            let kept = kept.unwrap_or_else(|e| {
                tracing::warn!("keeping the files as an agent task found them: {e}");
                backend_changes::unread().into_iter().collect()
            });
            Ok((base_root, in_worktree, all, kept))
        });
        let Ok((base_root, in_worktree, all, kept)) = read.await else {
            self.finish_turn_seq(&mut self.state.lock());
            return;
        };
        if self.shared.shut_down_since(epoch) {
            return;
        }
        let end_seq = self.shared.next_turn_seq();
        let (touched_add, attributed_all, ide_saves) = if is_local {
            self.attribute_recorded_turn_changes(&cwd, &base_root, my_start_seq, end_seq, &in_worktree, &all)
        } else {
            (in_worktree.clone(), all, Vec::new())
        };
        // Mark the turn finished before the summary diff so later turns don't overlap it.
        {
            let mut s = self.state.lock();
            if self.shared.shut_down_since(epoch) {
                return;
            }
            s.turn_end_seq = Some(end_seq);
        }
        let summary = if attributed_all.is_empty() {
            None
        } else {
            vcs(&self.shared, {
                let cwd = self.state.lock().task.cwd.0.clone();
                let start = turn.clone();
                let changed = attributed_all.clone();
                let dir = summary_dir.clone();
                move || worktree::turn_changes(&cwd, &start, &dir, &changed)
            })
            .await
            .map_err(|e| {
                tracing::warn!("summarizing what turn of agent task {} changed: {e}", self.id);
                e
            })
            .ok()
            .and_then(|changes| {
                (!changes.is_empty()).then(|| AgentTurnSummary {
                    files: changes.len() as u32,
                    added: changes.iter().map(|c| c.added).sum(),
                    removed: changes.iter().map(|c| c.removed).sum(),
                })
            })
        };
        {
            let mut s = self.state.lock();
            if self.shared.shut_down_since(epoch) {
                return;
            }
            sync_claude_worktree_paths(&mut s);
            let turn_count = s.history.turns.len();
            s.ide_saves.extend(ide_saves.into_iter().map(|rel| (rel, turn_count)));
            if !touched_add.is_empty()
                && let Some(touched) = &s.touched
            {
                let mut touched = (**touched).clone();
                touched.extend(touched_add);
                s.touched = Some(Arc::new(touched));
            }
            if !kept.is_empty() {
                if forked || (s.saved.is_none() && kept.iter().any(|(_, stamp)| stamp.is_some())) {
                    s.saved = Some(kept_in);
                }
                let mut before = (*s.before).clone();
                before.extend(kept);
                s.before = Arc::new(before);
            }
            if let Some(last) = s.history.turns.last_mut() {
                *last = Some(Arc::new(worktree::TurnStart { changed: Some(attributed_all), ..(*turn).clone() }));
            }
            // The turn's message owns its summary: it started the turn, so it ends it.
            let changed = s
                .history
                .conversation
                .main
                .entries
                .iter()
                .rposition(|e| matches!(e, AgentEntry::User { steered: false, turn_summary: None, .. }))
                .map(|i| {
                    if let AgentEntry::User { turn_summary, .. } = &mut s.history.conversation.main.entries[i] {
                        *turn_summary = summary;
                    }
                    (None, i)
                });
            if let Some((session, index)) = changed {
                drop(s);
                self.mark_dirty([(session, index)]);
                return;
            }
        }
        self.persist_soon_for_epoch(epoch);
    }

    fn base(&self) -> worktree::TaskBase {
        let s = self.state.lock();
        let cwd = s.task.cwd.0.clone();
        match s.task.isolation {
            Isolation::Local => worktree::TaskBase::Local { cwd, start: s.task.base_commit.clone() },
            Isolation::Worktree => {
                worktree::TaskBase::Worktree { cwd, base: s.task.base_commit.clone().unwrap_or_else(|| "HEAD".into()) }
            }
        }
    }

    fn emit_task(&self) {
        let task = self.state.lock().snapshot();
        self.shared.emit(AgentEvent::Task { task: Box::new(task) });
    }

    /// Takes the item and, for Send now, claims an idle turn under the same lock.
    fn take_queued(&self, id: &str, for_send: bool) -> IdeResult<(AgentQueued, bool, u64)> {
        let mut s = self.state.lock();
        let Some(index) = s.task.queue.iter().position(|item| item.id == id) else {
            drop(s);
            self.emit_task();
            return Err(IdeError::new(ErrorKind::OutOfSync, "Message is no longer queued"));
        };
        let item = s.task.queue.remove(index);
        s.steers_requeued.retain(|requeued| requeued != id);
        let was_busy = s.busy;
        let epoch = self.shared.shutdown_epoch();
        s.busy |= for_send;
        drop(s);
        self.persist();
        self.emit_task();
        Ok((item, was_busy, epoch))
    }

    /// Shows (or clears) the agent's pending retry; emitted only when it changes.
    fn set_retry(&self, retry: Option<AgentRetry>) {
        {
            let mut s = self.state.lock();
            if s.task.retry == retry {
                return;
            }
            s.task.retry = retry;
        }
        self.emit_task();
    }

    /// Keeps the agent's background tasks that outlive its turn. Returns whether the last
    /// one just finished, so the idle release starts over from this report.
    fn set_background_tasks(&self, tasks: Vec<Value>) -> bool {
        let (emptied, shown) = {
            let mut state = self.state.lock();
            if state.background_tasks == tasks {
                return false;
            }
            let emptied = !state.background_tasks.is_empty() && tasks.is_empty();
            let background = shown_background(&tasks, &state.task.background);
            let shown = background != *state.task.background;
            *state.task.background = background;
            for task in &tasks {
                if let (Some(id), Some(path)) = (task["task_id"].as_str(), task[OUTPUT_PATH].as_str()) {
                    state.background_outputs.insert(id.to_owned(), path.into());
                }
            }
            state.background_tasks = tasks;
            if emptied {
                // Void a release scheduled while the tasks still ran: it would stop the
                // agent sooner than the usual delay after this one.
                self.idle_epoch.fetch_add(1, Ordering::AcqRel);
            }
            (emptied, shown)
        };
        if shown {
            self.review_background();
            self.emit_task();
        }
        emptied
    }

    fn clear_shown_background(&self) {
        let cleared = !std::mem::take(&mut self.state.lock().task.background).is_empty();
        if cleared {
            self.review_background();
            self.emit_task();
        }
    }

    /// Starts or ends an autonomous turn: one the agent began itself, such as when a
    /// background task woke it. It is busy like a prompted turn, so messages sent now queue
    /// and Stop cancels it; the agent's own idle report ends it.
    fn set_autonomous(self: &Arc<Self>, running: bool, epoch: u64) {
        if running {
            {
                let mut s = self.state.lock();
                if self.shared.shut_down_since(epoch) || s.autonomous != AutonomousTurn::Idle {
                    return;
                }
                if s.busy {
                    if s.task.status == AgentStatus::Running {
                        s.autonomous = AutonomousTurn::Pending;
                    }
                    return;
                }
                if !matches!(s.task.status, AgentStatus::Ready | AgentStatus::Running) {
                    return;
                }
                s.autonomous = AutonomousTurn::Running;
                s.busy = true;
                s.idle_since = None;
                s.active_scheduled_turn = None;
                s.bump_context_usage_epoch();
                s.turn_start_seq = self.shared.next_turn_seq();
                s.turn_end_seq = None;
                s.change_status(AgentStatus::Running, None);
            }
            self.persist_for_epoch(epoch);
            self.emit_task();
            return;
        }
        let (dirty, stopped, next) = {
            let mut s = self.state.lock();
            if self.shared.shut_down_since(epoch) {
                return;
            }
            let previous = std::mem::replace(&mut s.autonomous, AutonomousTurn::Idle);
            if previous != AutonomousTurn::Running {
                return;
            }
            if s.task.status == AgentStatus::Archived {
                self.finish_turn_seq(&mut s);
                s.busy = false;
                return;
            }
            let stopped = self.explicit_stop.swap(false, Ordering::AcqRel);
            self.cancel_pending.store(false, Ordering::Release);
            self.send_now.store(false, Ordering::Release);
            let dirty = self.end_turn(&mut s, Some(now_ms()));
            self.finish_turn_seq(&mut s);
            s.busy = false;
            s.active_scheduled_turn = None;
            let held = s.requeue_steering();
            let next = if stopped || held || s.task.queue.is_empty() {
                s.change_status(AgentStatus::Ready, None);
                if !stopped {
                    s.task.unread = true;
                }
                None
            } else {
                let item = s.task.queue.remove(0);
                s.busy = true;
                s.pending_prompt = Some(item.prompt.clone());
                s.active_scheduled_turn = item.scheduled.clone();
                s.change_status(AgentStatus::Running, None);
                Some((item.prompt, item.scheduled))
            };
            (dirty, stopped, next)
        };
        self.mark_dirty(dirty);
        self.persist_for_epoch(epoch);
        self.emit_task();
        if !stopped && next.is_none() {
            self.emit_turn_finished();
        }
        if let Some((prompt, scheduled)) = next {
            let task = self.clone();
            self.shared.runtime.spawn(async move { task.run_scheduled(prompt, scheduled, epoch).await });
        } else {
            self.state.lock().bump_context_usage_epoch();
            self.refresh_context_usage(epoch);
            self.release_when_idle();
        }
    }

    fn set_status(&self, status: AgentStatus, error: Option<String>) {
        self.state.lock().change_status(status, error);
        // Saved first: whoever reacts to the status change finds it on disk.
        self.persist();
        self.emit_task();
    }

    /// The status of a task without a turn: `Ready`, or while subagents of an agent that reports
    /// their end still work, `Running` (`NeedsInput` when one asks). `completed` is how the turn
    /// ended, `None` for the one before. Returns whether that finishes the task.
    fn rest(&self, s: &mut TaskState, completed: Option<bool>) -> bool {
        let completed = completed.or(s.waits).unwrap_or(false);
        let works = s.has_child_sessions();
        let finished = completed && !works;
        let unread = s.task.unread || finished;
        s.waits = works.then_some(completed);
        let status = match works {
            false => AgentStatus::Ready,
            true if self.permissions.lock().is_empty() => AgentStatus::Running,
            true => AgentStatus::NeedsInput,
        };
        s.change_status(status, None);
        s.task.unread = unread;
        finished
    }

    /// Lets the task rest once its turn ended (`completed`: not stopped), or once the subagents
    /// at work changed (`None`). Returns false when a new turn or `shutdown()` since `epoch` took over.
    fn finish_turn(self: &Arc<Self>, completed: Option<bool>, epoch: u64) -> bool {
        let mut file = self.file.lock();
        if self.shared.shut_down_since(epoch) {
            return false;
        }
        let finished = {
            let mut s = self.state.lock();
            if s.busy {
                // A new turn already took over after the previous one released the task.
                return false;
            }
            let completed = match (completed, s.task.status, s.has_child_sessions()) {
                // Stop ended the subagents since the turn released the task.
                (Some(completed), ..) => completed && !self.explicit_stop.swap(false, Ordering::AcqRel),
                (None, AgentStatus::Ready, true) => true,
                (None, AgentStatus::Running | AgentStatus::NeedsInput, false)
                    if s.waits.is_some() && self.permissions.lock().is_empty() =>
                {
                    s.waits == Some(true)
                }
                _ => return true,
            };
            self.rest(&mut s, Some(completed))
        };
        // Saved first: whoever reacts to the status change finds it on disk.
        self.saves_asked.fetch_add(1, Ordering::AcqRel);
        self.save_locked(&mut file);
        drop(file);
        self.emit_task();
        if finished {
            self.emit_turn_finished();
        }
        self.maybe_spawn_auto_judge(epoch);
        true
    }

    /// `Running` again after the agent started or a request was answered: the turn's next stop
    /// saves what changed, and the turn start saved the message that began it.
    fn resume_running(self: &Arc<Self>, epoch: u64) {
        {
            let mut s = self.state.lock();
            if self.shared.shut_down_since(epoch) {
                return;
            }
            s.change_status(AgentStatus::Running, None);
        }
        self.persist_soon_for_epoch(epoch);
        self.emit_task();
    }

    fn emit_attention(&self, reason: AgentAttentionReason) {
        let n = self.shared.attention_seq.fetch_add(1, Ordering::Relaxed);
        let tag = match reason {
            AgentAttentionReason::Finished => "finished",
            AgentAttentionReason::Input => "input",
            AgentAttentionReason::Failed => "failed",
        };
        self.shared.emit(AgentEvent::Attention {
            task: self.id.clone(),
            event_id: format!("{}:{tag}:{n}", self.id),
            reason,
        });
    }

    /// A completed turn asks for the user's answer while a question it asked is still open.
    fn emit_turn_finished(&self) {
        let open_question = self
            .state
            .lock()
            .history
            .conversation
            .main
            .entries
            .iter()
            .rev()
            .take_while(|entry| !matches!(entry, AgentEntry::User { .. }))
            .any(|entry| matches!(entry, AgentEntry::Question { chosen: None, .. }));
        self.emit_attention(if open_question { AgentAttentionReason::Input } else { AgentAttentionReason::Finished });
    }

    /// After NeedsInput + optional auto-approve: notify only when the user must still answer.
    fn emit_attention_if_input_pending(self: &Arc<Self>, epoch: u64) {
        // One lock at a time: `approve_pending` takes state then permissions, so holding the
        // permissions guard (a temporary that lives to the end of the statement) while taking
        // state could deadlock against it.
        let pending = !self.permissions.lock().is_empty();
        let (waiting, marked_unread) = {
            let mut s = self.state.lock();
            let waiting = pending && s.task.status == AgentStatus::NeedsInput;
            let marked_unread = if waiting && !s.task.unread {
                s.task.unread = true;
                true
            } else {
                false
            };
            (waiting, marked_unread)
        };
        if marked_unread {
            self.persist_soon_for_epoch(epoch);
            self.emit_task();
        }
        if waiting {
            self.emit_attention(AgentAttentionReason::Input);
        }
    }

    /// Writes the task file, with everything changed so far, before it returns.
    fn persist(&self) {
        self.saves_asked.fetch_add(1, Ordering::AcqRel);
        self.save();
    }

    fn persist_for_epoch(&self, epoch: u64) {
        let mut file = self.file.lock();
        if self.shared.shut_down_since(epoch) {
            return;
        }
        self.saves_asked.fetch_add(1, Ordering::AcqRel);
        self.save_locked(&mut file);
    }

    /// Has the task file written within `SAVE_DELAY`, once for every change asked for by then:
    /// for what the next `persist` (the turn's next stop, shutdown) saves anyway, and a crash
    /// before it costs at most what changed in this window.
    #[cfg(test)]
    fn persist_soon(self: &Arc<Self>) {
        let epoch = self.shared.shutdown_epoch();
        self.persist_soon_for_epoch(epoch);
    }

    fn persist_soon_for_epoch(self: &Arc<Self>, epoch: u64) {
        if self.shared.shut_down_since(epoch) {
            return;
        }
        self.saves_asked.fetch_add(1, Ordering::AcqRel);
        self.save_full.store(true, Ordering::Release);
        self.schedule_save(epoch);
    }

    /// Like [`Self::persist_soon_for_epoch`], but a save that only has subagent progress
    /// writes the sidecar instead of cloning and rewriting the whole task file.
    fn persist_subagents_soon_for_epoch(self: &Arc<Self>, epoch: u64) {
        if self.shared.shut_down_since(epoch) {
            return;
        }
        self.saves_asked.fetch_add(1, Ordering::AcqRel);
        self.schedule_save(epoch);
    }

    fn schedule_save(self: &Arc<Self>, epoch: u64) {
        if !self.save_scheduled.swap(true, Ordering::AcqRel) {
            let task = self.clone();
            self.shared.runtime.spawn(async move {
                tokio::time::sleep(SAVE_DELAY).await;
                if task.shared.shut_down_since(epoch) {
                    return;
                }
                task.save_scheduled.store(false, Ordering::Release);
                let full = task.save_full.swap(false, Ordering::AcqRel);
                let _ = tokio::task::spawn_blocking(move || {
                    if full {
                        task.save_for_epoch(epoch);
                    } else {
                        task.save_subagents_for_epoch(epoch);
                    }
                })
                .await;
            });
        }
    }

    /// Writes the file unless it holds every save asked for. The state is locked only to copy
    /// it: turning a long transcript into JSON and writing it is no reader's wait.
    fn save(&self) {
        // Held from the copy to the rename, so saves land in order and none follows a delete.
        let mut file = self.file.lock();
        self.save_locked(&mut file);
    }

    fn save_for_epoch(&self, epoch: u64) {
        let mut file = self.file.lock();
        if self.shared.shut_down_since(epoch) {
            return;
        }
        self.save_locked(&mut file);
    }

    fn save_subagents_for_epoch(&self, epoch: u64) {
        let mut file = self.file.lock();
        if self.shared.shut_down_since(epoch) {
            return;
        }
        if self.save_full.load(Ordering::Acquire) {
            self.save_locked(&mut file);
            return;
        }
        self.save_subagents_locked(&mut file);
    }

    fn save_locked(&self, file: &mut SavedFile) {
        // Read before the copy: whatever was asked for up to now is in it.
        let asked = self.saves_asked.load(Ordering::Acquire);
        // A throwaway task is never written: one its caller couldn't delete (a window closed
        // while it ran) is gone after a restart.
        if file.deleted || file.saved >= asked || self.state.lock().ephemeral {
            return;
        }
        let copy = {
            let s = self.state.lock();
            if s.history.unreadable {
                tracing::warn!("not saving agent task {}: its conversation couldn't be read", self.id);
                return;
            }
            task_file(&s)
        };
        let bytes = serde_json::to_vec(&copy);
        drop(copy);
        let path = self.shared.paths.store_dir.join(format!("{}.json", self.id));
        match bytes.map_err(|e| e.to_string()).and_then(|b| write_file(&path, &b)) {
            Ok(()) => {
                file.saved = asked;
                self.state.lock().history.set_file(path.clone());
                remove_subagent_sidecar(&path);
            }
            Err(e) => tracing::warn!("saving agent task {}: {e}", self.id),
        }
    }

    /// Writes only the subagent conversations and cards, so a long transcript is neither
    /// cloned under the state lock nor rewritten while subagents tick.
    fn save_subagents_locked(&self, file: &mut SavedFile) {
        if file.deleted || self.state.lock().ephemeral {
            return;
        }
        let copy = {
            let s = self.state.lock();
            if s.history.unreadable {
                tracing::warn!("not saving agent task {}: its conversation couldn't be read", self.id);
                return;
            }
            SubagentSidecar {
                subagents: s.history.conversation.saved_subagents(),
                cards: s
                    .history
                    .conversation
                    .saved_subagent_cards()
                    .into_iter()
                    .map(|(owner, entry)| SavedSubagentCard { owner, entry })
                    .collect(),
            }
        };
        let path = subagent_sidecar_path(&self.shared.paths.store_dir.join(format!("{}.json", self.id)));
        match serde_json::to_vec(&copy).map_err(|e| e.to_string()).and_then(|b| write_sidecar(&path, &b)) {
            Ok(()) => {}
            Err(e) => tracing::warn!("saving subagents of agent task {}: {e}", self.id),
        }
    }

    fn touch_history(&self) {
        self.history_access.store(NEXT_HISTORY_ACCESS.fetch_add(1, Ordering::Relaxed), Ordering::Relaxed);
    }

    /// Writes the task file and drops the conversation from memory when the task is idle; it is
    /// read again on its next use. Written here, under the state lock: some changes (`apply_local`)
    /// wait for the turn's next `persist` and aren't in the file yet. `last_access` keeps a
    /// history that was read since the caller saw that access.
    fn unload_history_if_idle(&self, last_access: Option<u64>) -> bool {
        let mut file = self.file.lock();
        if file.deleted {
            return false;
        }
        let live = self.live.lock();
        if live.as_ref().is_some_and(|l| !l.peer.is_closed()) || self.connecting_peer.lock().is_some() {
            return false;
        }
        let mut s = self.state.lock();
        if !s.history.is_loaded()
            || last_access.is_some_and(|access| access != self.history_access.load(Ordering::Relaxed))
            || s.history.unreadable
            || s.ephemeral
            || s.busy
            || s.autonomous != AutonomousTurn::Idle
            || s.pending_prompt.is_some()
            || !s.background_tasks.is_empty()
            || !self.permissions.lock().is_empty()
        {
            return false;
        }
        let asked = self.saves_asked.fetch_add(1, Ordering::AcqRel) + 1;
        let path = self.shared.paths.store_dir.join(format!("{}.json", self.id));
        // Most conversations were only read: a file that has it all is not written again.
        let written = serde_json::to_vec(&task_file(&s)).map_err(|e| e.to_string()).and_then(|bytes| {
            if std::fs::read(&path).is_ok_and(|saved| saved == bytes) { Ok(()) } else { write_file(&path, &bytes) }
        });
        if let Err(e) = written {
            tracing::warn!("saving agent task {}: {e}", self.id);
            return false;
        }
        file.saved = asked;
        s.history.set_file(path.clone());
        remove_subagent_sidecar(&path);
        s.history.unload()
    }

    /// Settles any turn interrupted by `shutdown()` and flushes unsaved state without
    /// rewriting untouched or archived tasks.
    fn finish_shutdown(&self, was_live: bool, reason: AgentShutdownReason) {
        let mut file = self.file.lock();
        let auto_resume_once = self.auto_resume_on_close.swap(false, Ordering::AcqRel);
        let settled = {
            let mut s = self.state.lock();
            let archived = s.task.status == AgentStatus::Archived;
            let in_flight = !archived
                && (s.busy
                    || matches!(s.task.status, AgentStatus::Running | AgentStatus::NeedsInput | AgentStatus::Starting));
            if was_live || s.busy || in_flight {
                let was_waiting_for_input = s.task.status == AgentStatus::NeedsInput;
                s.requeue_steering();
                s.busy = false;
                s.autonomous = AutonomousTurn::Idle;
                self.finish_turn_seq(&mut s);
                let mut pushed_unsent = false;
                if let Some(unsent) = s.pending_prompt.take()
                    && !archived
                {
                    let attachments = unsent
                        .files
                        .iter()
                        .map(|f| file_name(&f.0))
                        .chain(unsent.images.iter().map(|i| i.name.clone().unwrap_or_else(|| "image".into())))
                        .collect();
                    s.history.conversation.main.push(AgentEntry::User {
                        text: unsent.text,
                        attachments,
                        images: unsent.images,
                        sent_ms: Some(now_ms()),
                        done_ms: None,
                        steered: false,
                        recovery: None,
                        retry_attempt: None,
                        turn_tokens: None,
                        turn_diffs: Vec::new(),
                        turn_summary: None,
                    });
                    pushed_unsent = true;
                }
                if s.history.is_loaded()
                    && (pushed_unsent
                        || (in_flight
                            && !self.prompt_sent.load(Ordering::Acquire)
                            && running_turn(&s.history.conversation.main.entries).is_some()))
                    && let Some(turn_idx) = turn_starts(&s.history.conversation.main.entries).len().checked_sub(1)
                {
                    s.history.unsent_turns.insert(turn_idx as u32);
                }
                if in_flight {
                    let approval_mode = config::approval_fingerprint(&s.task.config);
                    s.task.status = AgentStatus::Ready;
                    s.task.error = None;
                    s.task.unread = true;
                    s.task.interrupted = Some(Box::new(AgentInterrupted {
                        reason: reason.into(),
                        at_ms: now_ms(),
                        was_waiting_for_input,
                        approval_mode,
                        auto_resume_once: auto_resume_once && !was_waiting_for_input,
                    }));
                }
                s.task.retry = None;
                s.task.background.clear();
                s.background_tasks.clear();
                if s.history.is_loaded() {
                    s.history.conversation.settle(now_ms());
                }
                true
            } else {
                false
            }
        };
        if settled {
            self.cancel_pending.store(false, Ordering::Release);
            self.explicit_stop.store(false, Ordering::Release);
            self.send_now.store(false, Ordering::Release);
            self.prompt_sent.store(false, Ordering::Release);
            self.saves_asked.fetch_add(1, Ordering::AcqRel);
        }
        self.save_locked(&mut file);
        self.save_scheduled.store(false, Ordering::Release);
    }

    fn mark_dirty(self: &Arc<Self>, indices: impl IntoIterator<Item = (Session, usize)>) {
        self.observability_rev.fetch_add(1, Ordering::Release);
        self.dirty.lock().extend(indices);
        if !self.flush_scheduled.swap(true, Ordering::AcqRel) {
            let task = self.clone();
            self.shared.runtime.spawn(async move {
                tokio::time::sleep(FLUSH_DELAY).await;
                task.flush_scheduled.store(false, Ordering::Release);
                task.flush();
            });
        }
    }

    fn flush(&self) {
        let indices = std::mem::take(&mut *self.dirty.lock());
        let events: Vec<AgentEvent> = {
            let s = self.state.lock();
            let mut streamed = self.streamed.lock();
            indices
                .into_iter()
                .filter_map(|(subagent, i)| {
                    let entry = s.history.conversation.timeline(&subagent)?.entries.get(i)?;
                    entry_event(&self.id, &mut streamed, subagent, i, entry)
                })
                .collect()
        };
        for e in events {
            self.shared.emit(e);
        }
    }

    /// Folds an update made here (not by the agent) into the main conversation.
    fn apply_local(self: &Arc<Self>, update: &Value) {
        let changed = self.state.lock().history.conversation.apply(None, update, now_ms());
        self.mark_dirty(changed);
    }

    async fn shell(self: &Arc<Self>, command: &str, cwd: &Path, cancel: &ide_core::CancellationToken) {
        let call = format!("shell-{}", uuid::Uuid::new_v4().simple());
        self.apply_local(&json!({
            "sessionUpdate": "tool_call",
            "toolCallId": call,
            "title": format!("! {command}"),
            "kind": "execute",
            "status": "in_progress",
        }));
        let ran = shell::run(command, cwd, cancel).await;
        let status = if ran.code == Some(0) { "completed" } else { "failed" };
        self.apply_local(&json!({
            "sessionUpdate": "tool_call_update",
            "toolCallId": call,
            "status": status,
            "content": [{ "type": "content", "content": { "type": "text", "text": ran.shown() } }],
        }));
        self.state.lock().shell_context.push(ran.context(command));
        self.persist();
    }

    /// Removes the task's own entries and returns them.
    fn take_entries(self: &Arc<Self>) -> Vec<AgentEntry> {
        let entries = {
            let mut s = self.state.lock();
            let entries = s.history.conversation.main.entries.clone();
            s.history.conversation.truncate(0);
            s.ide_mcp_invocations.clear();
            entries
        };
        self.streamed.lock().clear();
        self.shared.emit(AgentEvent::Truncated { task: self.id.clone(), length: 0 });
        entries
    }

    fn push_entry(self: &Arc<Self>, entry: AgentEntry) -> usize {
        let i = self.state.lock().history.conversation.main.push(entry);
        self.mark_dirty([(None, i)]);
        i
    }

    /// Verifies that a worktree task's `cwd` still resolves strictly inside its own worktree
    /// checkout root under `worktrees_dir`, canonicalizing `s.task.cwd` in place.
    fn verify_worktree_cwd_confined(&self) -> IdeResult<PathBuf> {
        let (isolation, cwd) = {
            let s = self.state.lock();
            (s.task.isolation, s.task.cwd.0.clone())
        };
        if isolation != Isolation::Worktree {
            return Ok(cwd);
        }
        let canon_cwd = worktree::verify_confined_worktree_cwd(&self.shared.paths.worktrees_dir, &cwd)?;
        if canon_cwd != cwd {
            self.state.lock().task.cwd = IpcPath(canon_cwd.clone());
        }
        Ok(canon_cwd)
    }

    async fn enforce_scheduled_permissions_inner(
        self: &Arc<Self>,
        mode: Option<automation::AutomationPermissionMode>,
        extra_choices: &[AgentConfigChoice],
    ) -> IdeResult<()> {
        let interactive = self
            .shared
            .new_task_approvals
            .read()
            .as_ref()
            .map(|h| h())
            .unwrap_or(ide_core::settings::NewTaskApprovals::Bypass);
        let base = {
            let provider = self.state.lock().task.provider.clone();
            self.shared.base_id(&provider)
        };
        let mut non_approval_choices = {
            let mut s = self.state.lock();
            let model_opt_id =
                s.task.config.iter().find(|o| o.category.as_deref() == Some("model")).map(|o| o.id.clone());
            let current_model = model_of(&s.task.config);
            let switching_model = extra_choices.iter().any(|c| {
                (model_opt_id.as_deref() == Some(c.id.as_str()) || c.id == "model")
                    && current_model.as_deref() != Some(c.value.as_str())
            });
            if switching_model {
                let per_model_ids: HashSet<String> =
                    s.task.config.iter().filter(|o| config::is_per_model_option(o)).map(|o| o.id.clone()).collect();
                s.wanted.retain(|c| !per_model_ids.contains(&c.id) && !config::is_per_model_option_id(&c.id));
            }
            for choice in extra_choices {
                if let Some(existing) = s.wanted.iter_mut().find(|c| c.id == choice.id) {
                    existing.value = choice.value.clone();
                } else {
                    s.wanted.push(choice.clone());
                }
            }
            let mut target_config = s.task.config.clone();
            let mut target_wanted = s.wanted.clone();
            config::clamp_automation_permissions(&base, mode, interactive, &mut target_config, &mut target_wanted);
            s.wanted = target_wanted;
            let non_approval: Vec<AgentConfigChoice> = extra_choices
                .iter()
                .filter(|c| {
                    let known_approval =
                        s.task.config.iter().find(|o| o.id == c.id).is_some_and(config::is_approval_option);
                    !known_approval && !config::is_approval_option_id(&c.id)
                })
                .cloned()
                .collect();
            non_approval
        };
        self.persist();

        let live = self.live.lock().clone().filter(|l| !l.peer.is_closed());
        if let Some(live) = live {
            // Apply model first so updated per-model configOptions (effort, context_tier, fast…)
            // are merged before applying per-model choices.
            {
                let s = self.state.lock();
                non_approval_choices.sort_by_key(|c| match s.task.config.iter().find(|o| o.id == c.id) {
                    Some(o) if o.category.as_deref() == Some("model") => 0,
                    Some(o) if config::is_per_model_option(o) => 2,
                    None if c.id == "model" => 0,
                    None if config::is_per_model_option_id(&c.id) => 2,
                    _ => 1,
                });
            }

            for choice in non_approval_choices {
                let Some(target_opt) = self.state.lock().task.config.iter().find(|o| o.id == choice.id).cloned() else {
                    continue;
                };
                if config::is_approval_option(&target_opt) {
                    continue;
                }
                let already =
                    target_opt.id != "service_tier" && target_opt.current.as_deref() == Some(choice.value.as_str());
                if already || !target_opt.values.iter().any(|v| v.value == choice.value) {
                    continue;
                }
                {
                    let mut sent = self.config_sent.lock();
                    sent.retain(|(id, _)| id != &choice.id);
                    sent.insert((choice.id.clone(), choice.value.clone()));
                }
                let (method, mut params) = config::set_request(&target_opt, &choice.value);
                params["sessionId"] = json!(live.session);
                let reply =
                    tokio::time::timeout(SCHEDULED_CONFIG_TIMEOUT, live.peer.request::<_, Value>(method, params, None));
                match reply.await.unwrap_or(Err(ide_jsonrpc::RpcError::Timeout)) {
                    Ok(reply) => {
                        let mut s = self.state.lock();
                        if let Some(options) = reply.get("configOptions") {
                            self.merge_session_config(&mut s, options, Some(live.driver));
                        } else {
                            if target_opt.category.as_deref() == Some("model")
                                && target_opt.current.as_deref() != Some(choice.value.as_str())
                            {
                                s.task.config.retain(|o| !config::is_per_model_option(o));
                            }
                            if let Some(o) = s.task.config.iter_mut().find(|o| o.id == choice.id) {
                                o.current = Some(choice.value.clone());
                            }
                        }
                        s.task.model = model_of(&s.task.config).or(s.task.model.take());
                        sync_usage_context_size(&mut s.task);
                    }
                    Err(e) => {
                        tracing::warn!(
                            "agent task {}: setting automation config {} to {} failed: {}",
                            self.id,
                            choice.id,
                            choice.value,
                            self.describe(e)
                        );
                    }
                }
            }

            // Recompute approval diffs against the post-model-switch config and enforce strictly.
            let to_apply = {
                let mut s = self.state.lock();
                let mut target_config = s.task.config.clone();
                let mut target_wanted = s.wanted.clone();
                config::clamp_automation_permissions(&base, mode, interactive, &mut target_config, &mut target_wanted);
                let mut diffs = Vec::new();
                for next_opt in &target_config {
                    let prev_cur =
                        s.task.config.iter().find(|o| o.id == next_opt.id).and_then(|o| o.current.as_deref());
                    if let Some(next_val) = next_opt.current.as_deref()
                        && prev_cur != Some(next_val)
                        && next_opt.values.iter().any(|v| v.value == next_val)
                    {
                        diffs.push((next_opt.id.clone(), next_val.to_owned()));
                    }
                }
                s.wanted = target_wanted;
                diffs
            };

            for (opt_id, val) in to_apply {
                let Some(target_opt) = self.state.lock().task.config.iter().find(|o| o.id == opt_id).cloned() else {
                    continue;
                };
                if config::is_client_approval(&opt_id) {
                    if let Some(o) = self.state.lock().task.config.iter_mut().find(|o| o.id == opt_id) {
                        o.current = Some(val);
                    }
                    continue;
                }
                let (method, mut params) = config::set_request(&target_opt, &val);
                params["sessionId"] = json!(live.session);
                let reply = tokio::time::timeout(SCHEDULED_CONFIG_TIMEOUT, live.peer.request(method, params, None));
                let reply: Value = reply.await.unwrap_or(Err(ide_jsonrpc::RpcError::Timeout)).map_err(|e| {
                    IdeError::internal(format!(
                        "Agent rejected required approval setting ({opt_id}={val}): {}",
                        self.describe(e)
                    ))
                })?;
                if let Some(options) = reply.get("configOptions") {
                    self.merge_session_config(&mut self.state.lock(), options, Some(live.driver));
                } else if let Some(o) = self.state.lock().task.config.iter_mut().find(|o| o.id == opt_id) {
                    o.current = Some(val);
                }
            }
            let current_cfg = self.state.lock().task.config.clone();
            config::verify_automation_ceiling(&base, mode, interactive, &current_cfg).map_err(IdeError::invalid)?;
            self.approve_pending();
            self.persist();
            self.emit_task();
        }
        Ok(())
    }

    async fn check_scheduled_dispatch_guard(self: &Arc<Self>, meta: &ScheduledTurnMeta) -> Result<(), String> {
        self.verify_worktree_cwd_confined().map_err(|e| e.to_string())?;
        let (project_root, isolation) = {
            let s = self.state.lock();
            (
                s.task
                    .project_root
                    .as_ref()
                    .map(|p| p.0.clone())
                    .unwrap_or_else(|| self.shared.paths.project_root.clone()),
                s.task.isolation,
            )
        };
        if let Some(check) = self.shared.dispatch_trust.read().clone() {
            check(&project_root, isolation)?;
        }
        self.enforce_scheduled_permissions_inner(meta.permissions, &meta.extra_choices).await.map_err(|e| e.to_string())
    }

    /// Runs `prompt`, then the queued messages, until the queue is empty, a turn fails, or
    /// the user stops one. The caller set `busy`.
    async fn run_scheduled(self: Arc<Self>, prompt: AgentPrompt, scheduled: Option<ScheduledTurnMeta>, epoch: u64) {
        self.run_with_recovery(prompt, scheduled, None, epoch).await;
    }

    async fn run_with_recovery(
        self: Arc<Self>,
        mut prompt: AgentPrompt,
        mut scheduled: Option<ScheduledTurnMeta>,
        mut recovery: Option<InterruptionReason>,
        epoch: u64,
    ) {
        self.explicit_stop.store(false, Ordering::Release);
        self.force_resume_now.store(false, Ordering::Release);
        // Not as soon as the last background task ends: the agent may still report on it.
        self.recycle_if_pending();
        let mut network_resumes_this_turn: u32 = 0;
        let mut capacity_retries = 0;
        loop {
            if self.shared.shut_down_since(epoch) {
                return;
            }
            self.state.lock().active_scheduled_turn = scheduled.clone();
            // Scheduled choices are applied by the dispatch guard with the approval ceiling.
            let choices = if scheduled.is_some() { &[][..] } else { prompt.target_config.as_slice() };
            if let Some(target) = &prompt.target_provider
                && let Err(reason) = self.prepare_handoff(target, choices, epoch).await
            {
                if self.shared.shut_down_since(epoch) {
                    return;
                }
                {
                    let mut s = self.state.lock();
                    s.busy = false;
                    s.active_scheduled_turn = None;
                    s.pending_prompt = None;
                    s.task
                        .queue
                        .insert(0, AgentQueued { id: uuid::Uuid::new_v4().simple().to_string(), prompt, scheduled });
                    s.change_status(AgentStatus::Failed, Some(reason.clone()));
                }
                self.push_entry(AgentEntry::Error { message: reason, warning: false });
                self.persist_for_epoch(epoch);
                self.emit_task();
                return;
            }
            if prompt.swarm
                && let Err(reason) = self.prepare_swarm(&prompt, epoch).await
            {
                if self.shared.shut_down_since(epoch) {
                    return;
                }
                {
                    let mut s = self.state.lock();
                    s.busy = false;
                    s.active_scheduled_turn = None;
                    s.pending_prompt = None;
                    s.task
                        .queue
                        .insert(0, AgentQueued { id: uuid::Uuid::new_v4().simple().to_string(), prompt, scheduled });
                    s.change_status(AgentStatus::Failed, Some(reason.clone()));
                }
                self.push_entry(AgentEntry::Error { message: reason, warning: false });
                self.persist_for_epoch(epoch);
                self.emit_task();
                return;
            }
            if recovery.is_none() || recovery == Some(InterruptionReason::CursorCapacity) {
                if let Err(err) = self.verify_worktree_cwd_confined() {
                    self.state.lock().active_scheduled_turn = None;
                    return self.fail(Failure::from(err.to_string()), epoch);
                }
                if let Some(ref meta) = scheduled
                    && let Err(reason) = self.check_scheduled_dispatch_guard(meta).await
                {
                    if let Some(on_blocked) = self.shared.scheduled_blocked.read().clone() {
                        on_blocked(meta, &reason);
                    }
                    {
                        let mut s = self.state.lock();
                        s.active_scheduled_turn = None;
                        s.pending_prompt = None;
                        s.task.queue.retain(|q| q.scheduled.is_none());
                    }
                    return self.fail(Failure::from(reason), epoch);
                }
            }
            // The message shows before the agent starts and the checkout is recorded, which run concurrently.
            let retry_attempt = (recovery == Some(InterruptionReason::CursorCapacity) && capacity_retries > 0)
                .then_some(capacity_retries as u32);
            if !self.show_prompt(&prompt, recovery.take(), retry_attempt, epoch) {
                self.state.lock().active_scheduled_turn = None;
                return;
            }
            let local_turn = {
                let mut s = self.state.lock();
                s.turn_start_seq = self.shared.next_turn_seq();
                s.turn_end_seq = None;
                (s.task.isolation == Isolation::Local).then(|| {
                    let seq = s.turn_start_seq;
                    self.shared.local_ide_writes.lock().insert(seq, HashSet::new());
                    LocalTurn { shared: &self.shared, seq }
                })
            };
            let mut result = tokio::select! {
                result = self.turn(&prompt, epoch) => result,
                () = self.stream_turn_previews(epoch) => unreachable!(),
            };
            if self.shared.shut_down_since(epoch) {
                return;
            }
            if !self.prompt_sent.load(Ordering::Acquire) {
                let mut s = self.state.lock();
                if let Some(turn_idx) = turn_starts(&s.history.conversation.main.entries).len().checked_sub(1) {
                    s.history.unsent_turns.insert(turn_idx as u32);
                    if let Some(Some(turn)) = s.history.turns.get_mut(turn_idx)
                        && turn.changed.is_none()
                    {
                        *turn = Arc::new(worktree::TurnStart { changed: Some(BTreeSet::new()), ..(**turn).clone() });
                    }
                }
            }
            tokio::time::sleep(TURN_GRACE).await;
            if self.shared.shut_down_since(epoch) {
                return;
            }
            let review_snapshot = self.review_turn(false).await;
            self.record_turn_changes(epoch, review_snapshot).await;
            drop(local_turn);
            self.refresh_turn_previews(epoch).await;
            if self.shared.shut_down_since(epoch) {
                return;
            }
            // Cursor ACP ends the turn successfully even when its final response is a
            // capacity error. Check after TURN_GRACE so trailing chunks have arrived.
            if let Some(error) = self.cursor_retriable_error(&result) {
                if self.cancel_pending.load(Ordering::Acquire) || self.send_now.load(Ordering::Acquire) {
                    result = Ok("cancelled".into());
                } else if let Some(&delay) = CURSOR_RETRY_DELAYS.get(capacity_retries) {
                    capacity_retries += 1;
                    if self.wait_for_cursor_retry(capacity_retries, delay, &error, epoch).await {
                        let quiet = self.turn_was_quiet();
                        let changed = self.end_turn(&mut self.state.lock(), Some(now_ms()));
                        self.mark_dirty(changed);
                        recovery = Some(InterruptionReason::CursorCapacity);
                        prompt = retry_prompt(prompt, quiet, InterruptionReason::CursorCapacity);
                        continue;
                    }
                    if self.shared.shut_down_since(epoch) {
                        return;
                    }
                    result = Ok("cancelled".into());
                } else {
                    self.settle_interrupted(InterruptionReason::CursorCapacity, epoch);
                    return;
                }
            }
            if let Err(ref failure) = result
                && failure.network
                && !self.explicit_stop.load(Ordering::Acquire)
            {
                let window_mins = self.effective_recovery_window_mins();
                if window_mins == 0 {
                    self.settle_interrupted(InterruptionReason::NetworkTimeout, epoch);
                    return;
                }
                if network_resumes_this_turn < MAX_NETWORK_RESUMES_PER_TURN {
                    // Kill any broken child session before waiting for network to return.
                    if let Some(live) = self.take_live() {
                        live.peer.kill();
                        self.cancel_permissions();
                    }
                    match self.wait_for_network(&failure.message, now_ms(), epoch).await {
                        NetworkWaitOutcome::ShutDown => return,
                        NetworkWaitOutcome::Cancelled => {
                            result = Ok("cancelled".into());
                        }
                        NetworkWaitOutcome::Expired => {
                            self.settle_interrupted(InterruptionReason::NetworkTimeout, epoch);
                            return;
                        }
                        NetworkWaitOutcome::Recovered { forced } => {
                            if forced || self.record_auto_resume_attempt(now_ms()) {
                                let quiet = self.turn_was_quiet();
                                let changed = self.end_turn(&mut self.state.lock(), Some(now_ms()));
                                self.mark_dirty(changed);
                                network_resumes_this_turn += 1;
                                prompt = retry_prompt(prompt, quiet, InterruptionReason::NetworkTimeout);
                                recovery = Some(InterruptionReason::NetworkTimeout);
                                continue;
                            } else {
                                self.settle_interrupted(InterruptionReason::NetworkTimeout, epoch);
                                return;
                            }
                        }
                    }
                }
            }
            let (changed, next, archived, turn_at_end, ctx_epoch_at_end, had_background) = {
                let mut s = self.state.lock();
                // An agent can return end_turn when Stop cancels a permission request.
                // Take the stop under the same lock as the decision to send the next message.
                let explicit_stop = self.explicit_stop.swap(false, Ordering::AcqRel);
                if explicit_stop {
                    result = Ok("cancelled".into());
                }
                let cancelled = self.cancel_pending.swap(false, Ordering::AcqRel);
                let send_now = self.send_now.swap(false, Ordering::AcqRel);
                // A Stop before the turn began is known only from its cancel.
                let mut stopped = explicit_stop || cancelled && !send_now;
                while s.has_child_sessions() && (stopped || self.explicit_stop.swap(false, Ordering::AcqRel)) {
                    drop(s);
                    stopped = false;
                    self.cancel_pending.store(false, Ordering::Release);
                    if self.end_subagents(true) {
                        result = Ok("cancelled".into());
                    }
                    s = self.state.lock();
                }
                if self.shared.shut_down_since(epoch) {
                    return;
                }
                // A wake during TURN_GRACE already owns any new tools and permissions.
                // Keep the queue and the running status until its idle report.
                if s.autonomous == AutonomousTurn::Pending {
                    if result.is_ok() && s.task.status != AgentStatus::Archived {
                        s.autonomous = AutonomousTurn::Running;
                        s.active_scheduled_turn = None;
                        s.bump_context_usage_epoch();
                        s.turn_start_seq = self.shared.next_turn_seq();
                        s.turn_end_seq = None;
                        if explicit_stop {
                            self.explicit_stop.store(true, Ordering::Release);
                        }
                        return;
                    }
                    s.autonomous = AutonomousTurn::Idle;
                }
                let changed = self.end_turn(&mut s, Some(now_ms()));
                self.finish_turn_seq(&mut s);
                let archived = s.task.status == AgentStatus::Archived;
                let held = s.requeue_steering();
                let go_on = !archived
                    && !held
                    && match &result {
                        Ok(stop) => stop != "cancelled" || send_now,
                        Err(_) => false,
                    };
                let next = (go_on && !s.task.queue.is_empty()).then(|| s.task.queue.remove(0));
                let (turn_at_end, ctx_epoch_at_end) = (self.turns.load(Ordering::Acquire), s.context_usage_epoch);
                // Read before the task is free: they can end while the turn is being saved.
                let had_background = !s.background_tasks.is_empty();
                if next.is_none() {
                    s.busy = false;
                    s.active_scheduled_turn = None;
                }
                (changed, next, archived, turn_at_end, ctx_epoch_at_end, had_background)
            };
            self.mark_dirty(changed);
            if archived {
                self.persist_for_epoch(epoch);
                return;
            }
            let stopped_early = match &result {
                Ok(stop) if stop == "refusal" => Some("The agent declined to continue."),
                Ok(stop) if stop == "max_tokens" => {
                    Some("The reply was cut off: the agent reached its output token limit.")
                }
                Ok(stop) if stop == "max_turn_requests" => {
                    Some("The turn stopped: the agent reached its limit of model requests per turn.")
                }
                _ => None,
            };
            if let Some(message) = stopped_early {
                if self.shared.shut_down_since(epoch) {
                    return;
                }
                self.push_entry(AgentEntry::Error { message: message.into(), warning: false });
            }
            match (next, result) {
                (Some(queued), _) => {
                    if self.shared.shut_down_since(epoch) {
                        return;
                    }
                    self.emit_task();
                    network_resumes_this_turn = 0;
                    capacity_retries = 0;
                    prompt = queued.prompt;
                    scheduled = queued.scheduled;
                    recovery = None;
                }
                (None, Ok(stop)) => {
                    if !self.finish_turn(Some(stop != "cancelled"), epoch) {
                        return;
                    }
                    self.mark_context_usage_stale();
                    // With background work the recycle waits for the next turn: a report may still come.
                    if !had_background && self.has_pending_recycle() {
                        let candidate = self
                            .live
                            .lock()
                            .clone()
                            .filter(|l| l.resumable && l.capabilities.context_usage && !l.peer.is_closed());
                        if let Some(candidate) = candidate {
                            self.capture_context_usage(&candidate, epoch).await;
                            if self.shared.shut_down_since(epoch) {
                                return;
                            }
                            if self.recycle_if_still_idle(turn_at_end, ctx_epoch_at_end, &candidate.session) {
                                return;
                            }
                            // Another turn or busy operation took over during capture; it owns
                            // recycling and idle release from here.
                            if self.turns.load(Ordering::Acquire) != turn_at_end || self.state.lock().busy {
                                return;
                            }
                            // A live config switch or rollback already scheduled its replacement
                            // capture; keep the live session up and ensure idle release is armed.
                            if self.state.lock().context_usage_epoch != ctx_epoch_at_end {
                                return self.release_when_idle();
                            }
                        } else {
                            let is_resumable = self.live.lock().as_ref().is_some_and(|l| l.resumable);
                            if !is_resumable {
                                self.refresh_context_usage(epoch);
                            }
                            if self.recycle_if_pending() {
                                return;
                            }
                        }
                    }
                    self.refresh_context_usage(epoch);
                    return self.release_when_idle();
                }
                (None, Err(failure)) => return self.fail(failure, epoch),
            }
        }
    }

    fn effective_recovery_window_mins(&self) -> u32 {
        let override_mins = self.state.lock().task.recovery_window_mins;
        override_mins.unwrap_or_else(|| self.shared.recovery_settings().0.minutes())
    }

    fn record_auto_resume_attempt(&self, now: f64) -> bool {
        let mut times = self.auto_resume_times.lock();
        while times.front().is_some_and(|&t| now - t > AUTO_RESUME_SLIDING_WINDOW_MS) {
            times.pop_front();
        }
        if times.len() >= MAX_AUTO_RESUMES_PER_WINDOW {
            return false;
        }
        times.push_back(now);
        true
    }

    async fn wait_for_network(&self, error_msg: &str, outage_started_ms: f64, epoch: u64) -> NetworkWaitOutcome {
        // Ensure status shows Running while holding the outage retry state.
        {
            let mut s = self.state.lock();
            if self.shared.shut_down_since(epoch) {
                return NetworkWaitOutcome::ShutDown;
            }
            if s.task.status == AgentStatus::Starting {
                s.task.status = AgentStatus::Running;
            }
        }
        let provider = self.state.lock().task.provider.clone();
        let mut attempt: u32 = 1;
        let mut delay_ms = self.shared.network_probe_initial_ms.load(Ordering::Relaxed).max(10);
        let max_delay_ms = self.shared.network_probe_max_ms.load(Ordering::Relaxed).max(delay_ms);

        loop {
            if self.shared.shut_down_since(epoch) {
                return NetworkWaitOutcome::ShutDown;
            }
            if self.cancel_pending.load(Ordering::Acquire)
                || self.explicit_stop.load(Ordering::Acquire)
                || self.send_now.load(Ordering::Acquire)
            {
                self.set_retry(None);
                return NetworkWaitOutcome::Cancelled;
            }
            if self.force_resume_now.swap(false, Ordering::AcqRel) {
                self.set_retry(None);
                return NetworkWaitOutcome::Recovered { forced: true };
            }
            let window_mins = self.effective_recovery_window_mins();
            let deadline_ms = outage_started_ms + (window_mins as f64) * 60_000.0;
            let now = now_ms();
            if window_mins == 0 || now >= deadline_ms {
                self.set_retry(None);
                return NetworkWaitOutcome::Expired;
            }
            let wait_ms = delay_ms.min((deadline_ms - now).ceil().max(1.0) as u64);
            self.set_retry(Some(AgentRetry {
                attempt,
                max_retries: None,
                retry_at_ms: now + wait_ms as f64,
                error: Some(error_msg.to_owned()),
                deadline_ms: Some(deadline_ms),
            }));

            let notified = self.network_poke.notified();
            tokio::select! {
                _ = tokio::time::sleep(Duration::from_millis(wait_ms)) => {}
                _ = notified => {}
            }

            if self.shared.shut_down_since(epoch) {
                return NetworkWaitOutcome::ShutDown;
            }
            if self.cancel_pending.load(Ordering::Acquire)
                || self.explicit_stop.load(Ordering::Acquire)
                || self.send_now.load(Ordering::Acquire)
            {
                self.set_retry(None);
                return NetworkWaitOutcome::Cancelled;
            }
            if self.force_resume_now.swap(false, Ordering::AcqRel) {
                self.set_retry(None);
                return NetworkWaitOutcome::Recovered { forced: true };
            }
            let window_mins = self.effective_recovery_window_mins();
            let deadline_ms = outage_started_ms + (window_mins as f64) * 60_000.0;
            if window_mins == 0 || now_ms() >= deadline_ms {
                self.set_retry(None);
                return NetworkWaitOutcome::Expired;
            }
            if self.shared.probe_network(&provider).await {
                self.set_retry(None);
                return NetworkWaitOutcome::Recovered { forced: false };
            }
            attempt = attempt.saturating_add(1);
            delay_ms = (delay_ms.saturating_mul(2)).min(max_delay_ms);
        }
    }

    /// Cursor's streamed request failure that ended this turn (see `CURSOR_RETRIABLE_ERROR`).
    fn cursor_retriable_error(&self, result: &Result<String, Failure>) -> Option<String> {
        let provider = self.state.lock().task.provider.clone();
        if self.shared.base_id(&provider) != "cursor" || !matches!(result, Ok(stop) if stop == "end_turn") {
            return None;
        }
        let s = self.state.lock();
        match s.history.conversation.main.entries.last() {
            Some(AgentEntry::Agent { text, .. }) => cursor_error_line(text).map(str::to_owned),
            _ => None,
        }
    }

    /// Whether the turn just ended produced nothing but failures (see `unanswered_prompt`).
    fn turn_was_quiet(&self) -> bool {
        unanswered_prompt(&self.state.lock().history.conversation.main.entries).is_some()
    }

    async fn wait_for_cursor_retry(&self, attempt: usize, delay: Duration, error: &str, epoch: u64) -> bool {
        #[cfg(test)]
        let delay = delay.min(Duration::from_millis(150));
        let until = tokio::time::Instant::now() + delay;
        self.set_retry(Some(AgentRetry {
            attempt: attempt as u32,
            max_retries: Some(CURSOR_RETRY_DELAYS.len() as u32),
            retry_at_ms: now_ms() + delay.as_secs_f64() * 1000.0,
            error: Some(error.to_owned()),
            deadline_ms: None,
        }));
        loop {
            let notified = self.network_poke.notified();
            if self.shared.shut_down_since(epoch)
                || self.cancel_pending.load(Ordering::Acquire)
                || self.explicit_stop.load(Ordering::Acquire)
                || self.send_now.load(Ordering::Acquire)
            {
                return false;
            }
            if tokio::time::Instant::now() >= until {
                return true;
            }
            tokio::select! {
                _ = tokio::time::sleep_until(until) => {}
                _ = notified => {}
            }
        }
    }

    fn settle_interrupted(self: &Arc<Self>, reason: InterruptionReason, epoch: u64) {
        self.cancel_permissions();
        if reason == InterruptionReason::NetworkTimeout
            && let Some(live) = self.take_live()
        {
            live.peer.kill();
        }
        let mut file = self.file.lock();
        if self.shared.shut_down_since(epoch) {
            return;
        }
        let dirty = {
            let mut s = self.state.lock();
            let now = now_ms();
            let dirty = s.history.conversation.settle(now);
            self.finish_turn_seq(&mut s);
            let approval_mode = config::approval_fingerprint(&s.task.config);
            s.requeue_steering();
            // Meant for this turn: left set, the next message would be taken for a stopped one.
            self.explicit_stop.store(false, Ordering::Release);
            self.cancel_pending.store(false, Ordering::Release);
            self.send_now.store(false, Ordering::Release);
            self.prompt_sent.store(false, Ordering::Release);
            s.busy = false;
            s.autonomous = AutonomousTurn::Idle;
            s.active_scheduled_turn = None;
            if reason == InterruptionReason::NetworkTimeout {
                s.task.background.clear();
                s.background_tasks.clear();
            }
            s.change_status(AgentStatus::Ready, None);
            s.task.unread = true;
            s.task.interrupted = Some(Box::new(AgentInterrupted {
                reason,
                at_ms: now,
                was_waiting_for_input: false,
                approval_mode,
                auto_resume_once: false,
            }));
            dirty
        };
        self.saves_asked.fetch_add(1, Ordering::AcqRel);
        self.save_locked(&mut file);
        drop(file);
        self.mark_dirty(dirty);
        self.emit_task();
        self.emit_attention(AgentAttentionReason::Failed);
        if reason == InterruptionReason::CursorCapacity {
            self.release_when_idle();
        }
    }

    /// Whether a settings change queued a recycle that can proceed now.
    fn has_pending_recycle(&self) -> bool {
        let pending = [&self.mcp_reload_pending, &self.skills_reload_pending, &self.memory_reload_pending];
        pending.iter().any(|p| p.load(Ordering::Acquire))
            && self.state.lock().background_tasks.is_empty()
            && self.permissions.lock().is_empty()
    }

    /// Recycles the session for a settings change that came while the agent worked, unless
    /// something of it still does.
    fn recycle_if_pending(&self) -> bool {
        let recycle = self.has_pending_recycle();
        if recycle {
            self.recycle_resumable_session();
        }
        recycle
    }

    /// Recycles `expected_session` only if no new turn, autonomous wake, rollback, archive, or
    /// live config switch took over while an async pre-recycle snapshot awaited on the session.
    fn recycle_if_still_idle(&self, expected_turn: u64, expected_ctx_epoch: u64, expected_session: &str) -> bool {
        let pending = [&self.mcp_reload_pending, &self.skills_reload_pending, &self.memory_reload_pending];
        let live = {
            let mut live = self.live.lock();
            let mut s = self.state.lock();
            if s.busy
                || s.task.status == AgentStatus::Archived
                || s.autonomous != AutonomousTurn::Idle
                || self.turns.load(Ordering::Acquire) != expected_turn
                || s.context_usage_epoch != expected_ctx_epoch
                || !s.background_tasks.is_empty()
                || !self.permissions.lock().is_empty()
                || !pending.iter().any(|p| p.load(Ordering::Acquire))
            {
                return false;
            }
            let matching =
                live.as_ref().is_some_and(|l| l.resumable && !l.peer.is_closed() && l.session == expected_session);
            if !matching {
                return false;
            }
            for flag in pending {
                flag.store(false, Ordering::Release);
            }
            s.idle_since = None;
            live.take()
        };
        if let Some(live) = live {
            tracing::debug!("agent task {}: recycling idle resumable session", self.id);
            live.peer.kill();
            self.cancel_permissions();
            self.clear_shown_background();
        }
        true
    }

    /// Drops an idle resumable live session so the next turn reloads it.
    fn recycle_resumable_session(&self) {
        self.mcp_reload_pending.store(false, Ordering::Release);
        self.skills_reload_pending.store(false, Ordering::Release);
        self.memory_reload_pending.store(false, Ordering::Release);
        let live = {
            let mut live = self.live.lock();
            if live.as_ref().is_some_and(|l| l.resumable && !l.peer.is_closed()) { live.take() } else { None }
        };
        if let Some(live) = live {
            self.state.lock().idle_since = None;
            tracing::debug!("agent task {}: recycling idle resumable session", self.id);
            live.peer.kill();
            self.cancel_permissions();
            self.clear_shown_background();
        }
    }

    async fn switch_discovered_model(self: &Arc<Self>, target: AgentConfigOption, value: String) -> IdeResult<()> {
        let provider = self.state.lock().task.provider.clone();
        let candidate =
            self.shared.paths.catalogs.selectable_model(&self.shared, &provider, &value).ok_or_else(|| {
                IdeError::invalid(format!("{} has no value {value} in the current model catalog", target.name))
            })?;
        let unlisted = self.shared.paths.catalogs.is_unlisted(&self.shared, &provider, &value);
        let no_process = self.live.lock().is_none();
        let selection = {
            let mut s = self.state.lock();
            if s.task.status == AgentStatus::Archived {
                return Err(IdeError::invalid("the task is archived"));
            }
            s.model_choice += 1;
            // Nothing to switch or resume yet, as after a failed start: the next message starts on it.
            if unlisted && !s.busy && s.session_id.is_none() && no_process {
                s.pending_model = None;
                s.discovering_model = None;
                s.task.config.retain(|o| !config::is_per_model_option(o));
                if !s.task.config.iter().any(|o| o.id == target.id) {
                    s.task.config.push(target.clone());
                }
                let model = s.task.config.iter_mut().find(|o| o.id == target.id).expect("model option");
                if !model.values.iter().any(|v| v.value == value) {
                    model.values.push(candidate);
                }
                model.current = Some(value.clone());
                s.task.model = Some(value.clone());
                s.wanted.retain(|c| c.id != target.id);
                s.wanted.push(AgentConfigChoice { id: target.id, value });
                drop(s);
                self.persist();
                self.emit_task();
                return Ok(());
            }
            s.discovering_model = Some(s.model_choice);
            DiscoveringModel { state: &self.state, generation: s.model_choice }
        };
        let model_choice = selection.generation;
        // A prompt starting during the switch must not grab the peer we're about to recycle.
        let connecting = self.connecting.lock().await;
        let previous_model = {
            let s = self.state.lock();
            if s.model_choice != model_choice {
                return Ok(());
            }
            if s.task.status == AgentStatus::Archived {
                return Err(IdeError::invalid("the task is archived"));
            }
            s.task.model.clone()
        };
        let live = self.live.lock().clone();
        let result = if let Some(live) = live.as_ref().filter(|l| !l.peer.is_closed()) {
            let (method, mut params) = config::set_request(&target, &value);
            params["sessionId"] = json!(live.session);
            if unlisted {
                set_openidea_meta(&mut params, "unlistedModel", json!(true));
            }
            match live.peer.request::<_, Value>(method, params, None).await {
                Ok(reply) if config::accepts_model(&reply, &target.id, &value) => Ok(Some(reply)),
                Ok(_) => Err(format!("The agent did not switch to model {value}.")),
                Err(e) => Err(self.describe(e)),
            }
        } else {
            Ok(None)
        };

        let refused = match result {
            Ok(Some(reply)) => {
                let (config, model, model_changed) = {
                    let mut s = self.state.lock();
                    if s.model_choice != model_choice {
                        return Ok(());
                    }
                    if s.task.status == AgentStatus::Archived {
                        return Err(IdeError::invalid("the task is archived"));
                    }
                    if let Some(options) = reply.get("configOptions") {
                        self.merge_session_config(&mut s, options, live.as_ref().map(|live| live.driver));
                    } else if s.task.model.as_deref() != Some(value.as_str()) {
                        s.task.config.retain(|o| !config::is_per_model_option(o));
                    }
                    let model =
                        if let Some(i) = s.task.config.iter().position(|o| o.category.as_deref() == Some("model")) {
                            &mut s.task.config[i]
                        } else {
                            s.task.config.push(target.clone());
                            s.task.config.last_mut().unwrap()
                        };
                    if !model.values.iter().any(|v| v.value == value) {
                        model.values.push(candidate);
                    }
                    model.current = Some(value.clone());
                    let model_changed = previous_model.as_deref() != Some(value.as_str());
                    s.task.model = Some(value.clone());
                    sync_usage_context_size(&mut s.task);
                    if model_changed {
                        s.bump_context_usage_epoch();
                    }
                    s.pending_model = None;
                    s.wanted.retain(|c| c.id != target.id);
                    s.wanted.push(AgentConfigChoice { id: target.id, value });
                    let model = s.task.model.clone().filter(|_| s.task.config.iter().any(config::is_per_model_option));
                    (s.task.config.clone(), model, model_changed)
                };
                self.shared.remember(&provider, Some(&config), None, model.as_deref());
                self.persist();
                self.emit_task();
                if model_changed {
                    let epoch = self.shared.shutdown_epoch();
                    self.refresh_context_usage(epoch);
                }
                return Ok(());
            }
            refused => refused,
        };
        {
            let s = self.state.lock();
            if s.model_choice != model_choice {
                return Ok(());
            }
            // Reopening the session helps when its list is older than the catalog. The agent
            // never listed this model, so its answer stands.
            if unlisted && let Err(error) = refused {
                return Err(IdeError::unavailable(error));
            }
            if s.session_id.is_none()
                || live.as_ref().is_some_and(|l| !l.resumable)
                || self.start_fresh.load(Ordering::Acquire)
            {
                return Err(IdeError::unavailable(
                    refused.err().unwrap_or_else(|| "The agent does not support resuming this session.".into()),
                ));
            }
            if s.busy || !s.background_tasks.is_empty() || !self.permissions.lock().is_empty() {
                return Err(IdeError::invalid("wait until the agent is done"));
            }
        }
        // Catalog discovery never owns the chat session. Let a newer model choice supersede it.
        drop(connecting);
        let options = self.shared.paths.catalogs.load_levels(&self.shared, &provider, &value).await;
        let _connecting = self.connecting.lock().await;
        {
            let mut s = self.state.lock();
            if s.model_choice != model_choice {
                return Ok(());
            }
            if s.task.status == AgentStatus::Archived {
                return Err(IdeError::invalid("the task is archived"));
            }
            if s.busy || !s.background_tasks.is_empty() || !self.permissions.lock().is_empty() {
                return Err(IdeError::invalid("wait until the agent is done"));
            }
            let options = options.map_err(IdeError::unavailable)?;
            let choices = s
                .pending_model
                .take()
                .filter(|pending| pending.model.value == value)
                .map(|pending| pending.choices)
                .unwrap_or_default();
            let retained_service_tier = self
                .shared
                .spec(&provider)
                .filter(|spec| spec.driver == provider::Driver::Codex)
                .and_then(|_| s.wanted.iter().find(|c| c.id == "service_tier").cloned());
            s.pending_model = Some(PendingModel {
                retained_service_tier,
                model: AgentConfigChoice { id: target.id, value },
                candidate: Some(candidate),
                options,
                choices,
            });
        }
        self.recycle_resumable_session();
        self.persist();
        self.emit_task();
        Ok(())
    }

    /// Stops the agent's process once the task has stayed idle for [`IDLE_RELEASE`], so
    /// finished tasks don't keep an agent (and what it started) running. Only an agent that
    /// reloads its session: the next message starts it again with the conversation intact.
    /// A turn's background tasks outlive it: the release waits for the last one, and the
    /// delay runs again once the agent reports it done.
    /// Runs the agent on another machine from now on (`None`: this computer). The session there
    /// starts fresh with the conversation handed over.
    pub(crate) fn move_to(self: &Arc<Self>, remote: Option<Box<TaskRemote>>) {
        self.kill();
        let dirty = {
            let mut s = self.state.lock();
            s.task.remote = remote;
            s.session_id = None;
            s.pending_model = None;
            s.needs_handoff = !s.history.conversation.main.entries.is_empty();
            s.task.usage = None;
            s.invalidate_context_usage();
            s.task.updated_ms = now_ms();
            s.history.conversation.archive_session()
        };
        self.streamed.lock().clear();
        self.persist();
        self.mark_dirty(dirty);
        self.emit_task();
    }

    fn release_when_idle(self: &Arc<Self>) {
        let since = std::time::Instant::now();
        {
            let mut state = self.state.lock();
            if state.busy || state.task.status == AgentStatus::Archived {
                return;
            }
            state.idle_since = if state.background_tasks.is_empty() { Some(since) } else { None };
        }
        self.schedule_idle_release(false);
    }

    fn schedule_idle_release(self: &Arc<Self>, use_existing_since: bool) {
        if !self.live.lock().as_ref().is_some_and(|l| l.resumable && !l.peer.is_closed()) {
            self.idle_epoch.fetch_add(1, Ordering::AcqRel);
            return;
        }
        let delay = self.shared.idle_release_delay();
        self.schedule_idle_release_with(delay, use_existing_since, None);
    }

    fn schedule_idle_release_with(
        self: &Arc<Self>,
        delay: Option<Duration>,
        use_existing_since: bool,
        expected_epoch: Option<u64>,
    ) {
        let Some(delay) = delay else {
            // Disabling idle release voids any pending timer even if the task is transiently busy.
            self.idle_epoch.fetch_add(1, Ordering::AcqRel);
            return;
        };
        let wait = {
            let state = self.state.lock();
            if state.busy || state.task.status == AgentStatus::Archived {
                // Leave `idle_epoch` untouched while transiently busy (e.g. `checkout_branch`):
                // active turns bump `turns` and reschedule on completion; non-turn guards keep
                // their existing timer, which re-reads the updated delay on wakeup.
                return;
            }
            if !state.background_tasks.is_empty() {
                delay
            } else if use_existing_since {
                match state.idle_since {
                    Some(since) => delay.saturating_sub(since.elapsed()),
                    None => delay,
                }
            } else {
                delay
            }
        };
        if !self.live.lock().as_ref().is_some_and(|l| l.resumable && !l.peer.is_closed()) {
            return;
        }
        let epoch = match expected_epoch {
            Some(prev) => {
                if self.idle_epoch.compare_exchange(prev, prev + 1, Ordering::AcqRel, Ordering::Acquire).is_err() {
                    return;
                }
                prev + 1
            }
            None => self.idle_epoch.fetch_add(1, Ordering::AcqRel) + 1,
        };
        let turn = self.turns.load(Ordering::Acquire);
        let shutdown = self.shared.shutdown_epoch();
        let task = Arc::downgrade(self);
        self.shared.runtime.spawn(async move {
            if !wait.is_zero() {
                tokio::time::sleep(wait).await;
            }
            let Some(task) = task.upgrade() else { return };
            let is_stale = || {
                task.shared.shut_down_since(shutdown)
                    || task.turns.load(Ordering::Acquire) != turn
                    || task.idle_epoch.load(Ordering::Acquire) != epoch
            };
            if is_stale() {
                return;
            }
            let Some(current_delay) = task.shared.idle_release_delay() else { return };
            if is_stale() {
                return;
            }
            let (busy, archived, waiting, since) = {
                let s = task.state.lock();
                (s.busy, s.task.status == AgentStatus::Archived, !s.background_tasks.is_empty(), s.idle_since)
            };
            if busy || archived || !task.permissions.lock().is_empty() || is_stale() {
                return;
            }
            // Stopping now would orphan what the agent still runs in the background: its
            // result would never reach the conversation. Wait for the last task; when it
            // is done, its report voids this schedule and starts the delay over.
            if waiting && task.live.lock().as_ref().is_some_and(|l| l.resumable && !l.peer.is_closed()) {
                tracing::debug!("agent task {}: idle, waiting for its background tasks", task.id);
                task.schedule_idle_release_with(Some(current_delay), false, Some(epoch));
                return;
            }
            if let Some(since) = since {
                let remaining = current_delay.saturating_sub(since.elapsed());
                if !remaining.is_zero() {
                    task.schedule_idle_release_with(Some(current_delay), true, Some(epoch));
                    return;
                }
            }
            task.stop_idle_agent(shutdown, is_stale).await;
        });
    }

    /// Stops the process of an idle agent that reloads its session with the next message.
    async fn stop_idle_agent(self: &Arc<Self>, shutdown: u64, is_stale: impl Fn() -> bool) {
        let candidate = {
            let live = self.live.lock();
            let state = self.state.lock();
            if is_stale()
                || state.busy
                || state.task.status == AgentStatus::Archived
                || !state.background_tasks.is_empty()
                || !self.permissions.lock().is_empty()
            {
                None
            } else {
                live.as_ref()
                    .filter(|l| l.resumable && !l.peer.is_closed())
                    .cloned()
                    .map(|l| (l, state.context_usage_epoch))
            }
        };
        let Some((candidate, candidate_ctx_epoch)) = candidate else { return };
        // Capture while `self.live` is still published so concurrent shutdown/delete/eviction/prompt
        // still see and own the live process.
        if candidate.capabilities.context_usage {
            self.capture_context_usage(&candidate, shutdown).await;
        }
        let (live, reschedule) = {
            let mut live = self.live.lock();
            let mut state = self.state.lock();
            if is_stale()
                || state.busy
                || state.task.status == AgentStatus::Archived
                || !state.background_tasks.is_empty()
                || !self.permissions.lock().is_empty()
            {
                (None, false)
            } else if state.context_usage_epoch != candidate_ctx_epoch {
                // A native rollback or live model/context-tier change happened during capture;
                // keep the live session up so its replacement refresh can finish, then release on
                // a fresh idle window.
                (None, true)
            } else if live
                .as_ref()
                .is_some_and(|l| l.resumable && !l.peer.is_closed() && l.session == candidate.session)
            {
                state.idle_since = None;
                (live.take(), false)
            } else {
                (None, false)
            }
        };
        if reschedule {
            self.release_when_idle();
            return;
        }
        if let Some(live) = live {
            tracing::debug!("agent task {}: idle, stopping the agent until the next message", self.id);
            close_live(live).await;
            self.clear_shown_background();
            let task = self.clone();
            let _ = tokio::task::spawn_blocking(move || {
                if task.unload_history_if_idle(None) {
                    ide_core::memory::release_free_pages_soon();
                }
            })
            .await;
        }
    }

    fn mark_context_usage_stale(&self) {
        let mut s = self.state.lock();
        s.usage_revision = s.usage_revision.wrapping_add(1);
    }

    fn begin_context_usage_request(&self) -> ContextUsageTicket {
        let provider_gen = self.provider_generation.load(Ordering::Acquire);
        let turns_before = self.turns.load(Ordering::Acquire);
        let mut s = self.state.lock();
        s.context_usage_request_seq = s.context_usage_request_seq.wrapping_add(1);
        ContextUsageTicket {
            provider_gen,
            turns_before,
            ctx_epoch: s.context_usage_epoch,
            usage_rev: s.usage_revision,
            request_seq: s.context_usage_request_seq,
        }
    }

    fn needs_context_usage_snapshot(&self) -> bool {
        let s = self.state.lock();
        if s.ephemeral {
            return false;
        }
        let stale = s.context_usage.is_none() || s.context_usage_revision != s.usage_revision;
        if !stale {
            return false;
        }
        s.task.usage.is_some() || (s.history.is_loaded() && !s.history.conversation.main.entries.is_empty())
    }

    fn record_context_usage(
        self: &Arc<Self>,
        usage: AgentContextUsage,
        ticket: ContextUsageTicket,
        session_id: &str,
        epoch: u64,
    ) {
        let (changed, emit_task, can_persist) = {
            let mut s = self.state.lock();
            if self.shared.shut_down_since(epoch)
                || self.provider_generation.load(Ordering::Acquire) != ticket.provider_gen
                || s.session_id.as_deref() != Some(session_id)
                || self.turns.load(Ordering::Acquire) != ticket.turns_before
                || s.context_usage_epoch != ticket.ctx_epoch
                || ticket.request_seq < s.context_usage_applied_seq
            {
                return;
            }
            s.context_usage_applied_seq = ticket.request_seq;
            let same_meter =
                s.task.usage.as_ref().is_none_or(|u| u.used == usage.total_tokens && u.size == usage.max_tokens);
            let next_rev = if !s.busy && same_meter { s.usage_revision } else { ticket.usage_rev };
            s.context_usage_revision = next_rev;
            let mut emit_task = false;
            if usage.max_tokens > 0 && (s.task.usage.is_none() || s.usage_revision == ticket.usage_rev) {
                let prev_cost = s.task.usage.as_ref().and_then(|u| u.cost.clone());
                let updated = AgentUsage { used: usage.total_tokens, size: usage.max_tokens, cost: prev_cost };
                if s.task.usage.as_ref() != Some(&updated) {
                    s.task.usage = Some(updated);
                    emit_task = true;
                }
            }
            let changed = emit_task || s.context_usage.as_ref() != Some(&usage);
            s.context_usage = Some(usage);
            (changed, emit_task, s.history.is_loaded())
        };
        if emit_task {
            self.emit_task();
        }
        if changed && can_persist {
            self.persist_soon_for_epoch(epoch);
        }
    }

    async fn capture_context_usage(self: &Arc<Self>, live: &Live, epoch: u64) {
        if !live.capabilities.context_usage || live.peer.is_closed() || !self.needs_context_usage_snapshot() {
            return;
        }
        let _flight = self.context_usage_flight.lock().await;
        if live.peer.is_closed() || !self.needs_context_usage_snapshot() || self.shared.shut_down_since(epoch) {
            return;
        }
        let ticket = self.begin_context_usage_request();
        let request = live.peer.request::<_, AgentContextUsage>(
            "_openidea/context_usage",
            json!({ "sessionId": live.session }),
            None,
        );
        match tokio::time::timeout(CONTEXT_USAGE_SNAPSHOT_TIMEOUT, request).await {
            Ok(Ok(usage)) => {
                self.record_context_usage(usage, ticket, &live.session, epoch);
            }
            Ok(Err(error)) => {
                tracing::debug!("agent task {}: caching context usage failed: {error}", self.id);
            }
            Err(_) => {
                tracing::debug!("agent task {}: caching context usage timed out", self.id);
            }
        }
    }

    fn refresh_context_usage(self: &Arc<Self>, epoch: u64) {
        let Some(live) = self.live.lock().clone().filter(|l| l.capabilities.context_usage && !l.peer.is_closed())
        else {
            return;
        };
        if !self.needs_context_usage_snapshot() || self.shared.shut_down_since(epoch) {
            return;
        }
        let task = self.clone();
        self.shared.runtime.spawn(async move {
            task.capture_context_usage(&live, epoch).await;
        });
    }

    /// Ends a turn that failed: nothing it started stays open.
    fn fail(self: &Arc<Self>, failure: Failure, epoch: u64) {
        if self.shared.shut_down_since(epoch) {
            return;
        }
        self.cancel_permissions();
        let gone = self.live.lock().as_ref().is_none_or(|l| l.peer.is_closed());
        // The next message starts the agent again (loading the session): what failed may
        // be fixed outside it meanwhile (signed in, updated, another model chosen).
        if !gone && let Some(live) = self.take_live() {
            live.peer.kill();
        }
        let mut file = self.file.lock();
        if self.shared.shut_down_since(epoch) {
            return;
        }
        let dirty = {
            let mut s = self.state.lock();
            self.finish_turn_seq(&mut s);
            let mut dirty = if gone { s.history.conversation.settle(now_ms()) } else { Vec::new() };
            let i = s
                .history
                .conversation
                .main
                .push(AgentEntry::Error { message: failure.message.clone(), warning: false });
            dirty.push((None, i));
            s.task.background.clear();
            s.requeue_steering();
            self.prompt_sent.store(false, Ordering::Release);
            s.busy = false;
            s.autonomous = AutonomousTurn::Idle;
            s.active_scheduled_turn = None;
            match failure.limit {
                Some(resets) => {
                    s.task.resets_ms = resets;
                    s.change_status(AgentStatus::Limited, Some(failure.message));
                }
                None => s.change_status(AgentStatus::Failed, Some(failure.message)),
            }
            s.task.unread = true;
            dirty
        };
        self.saves_asked.fetch_add(1, Ordering::AcqRel);
        self.save_locked(&mut file);
        drop(file);
        self.mark_dirty(dirty);
        self.emit_task();
        self.emit_attention(AgentAttentionReason::Failed);
        self.maybe_spawn_auto_judge(epoch);
    }

    fn maybe_spawn_auto_judge(self: &Arc<Self>, epoch: u64) {
        if self.shared.shut_down_since(epoch) {
            return;
        }
        let batch_id = {
            let s = self.state.lock();
            match s.task.batch.as_deref() {
                Some(b) if b.role == AgentBatchRole::Attempt => b.id.clone(),
                _ => return,
            }
        };
        let Some(tasks_map) = self.shared.all_tasks.get().and_then(Weak::upgrade) else { return };
        let target = {
            let _guard = self.shared.judge_claim_lock.lock();
            let members: Vec<Arc<Task>> = {
                let map = tasks_map.read();
                map.values()
                    .filter(|t| t.state.lock().task.batch.as_deref().is_some_and(|b| b.id == batch_id))
                    .cloned()
                    .collect()
            };
            let mut any_completed_ready = false;
            for m in &members {
                let s = m.state.lock();
                let Some(b) = s.task.batch.as_deref() else { continue };
                if b.role == AgentBatchRole::Judge && s.task.status != AgentStatus::Archived {
                    return;
                }
                if b.role == AgentBatchRole::Attempt {
                    if s.busy
                        || !s.task.queue.is_empty()
                        || matches!(
                            s.task.status,
                            AgentStatus::Starting | AgentStatus::Running | AgentStatus::NeedsInput
                        )
                    {
                        return;
                    }
                    if s.task.status == AgentStatus::Ready && s.task.interrupted.is_none() {
                        any_completed_ready = true;
                    }
                }
            }
            if !any_completed_ready {
                return;
            }
            let mut judge_target = None;
            for m in &members {
                let taken = m.state.lock().pending_judge.take();
                if taken.is_some() {
                    m.persist();
                    if judge_target.is_none() {
                        judge_target = taken;
                    }
                }
            }
            let Some(target) = judge_target else { return };
            target
        };
        let shared = self.shared.clone();
        self.shared.runtime.spawn(async move {
            if let Err(e) = start_judge_task(&shared, &tasks_map, &batch_id, target, epoch).await {
                tracing::warn!("auto-judge for batch {batch_id} failed: {e}");
            }
        });
    }

    /// Whether this task's live session supports mid-turn steering for `prompt` (matching when
    /// the composer presents the action as "Steer" rather than "Send now").
    fn can_steer_prompt(&self, s: &TaskState, prompt: &AgentPrompt) -> bool {
        if prompt.swarm
            || !prompt.target_config.is_empty()
            || prompt.target_provider.as_ref().is_some_and(|target| target != &s.task.provider)
            || s.task.status != AgentStatus::Running
        {
            return false;
        }
        let Some(live) = self.live.lock().clone().filter(|l| l.capabilities.steer && !l.peer.is_closed()) else {
            return false;
        };
        (prompt.images.is_empty() || live.capabilities.images) && steer_method(&live.init).is_some()
    }

    /// Adds `prompt` to the running turn when the agent takes that; gives it back otherwise.
    /// `now` asks the agent to take it at once instead of at its next step. An agent that
    /// says the message waits for it keeps it in `steering` until it reports taking it.
    async fn steer(self: &Arc<Self>, prompt: AgentPrompt, now: bool) -> Result<(), Box<AgentPrompt>> {
        let live = self.live.lock().clone().filter(|l| l.capabilities.steer && !l.peer.is_closed());
        let provider = self.state.lock().task.provider.clone();
        if prompt.swarm
            || !prompt.target_config.is_empty()
            || prompt.target_provider.as_ref().is_some_and(|target| target != &provider)
        {
            return Err(Box::new(prompt));
        }
        let cursor = self.shared.base_id(&provider) == "cursor";
        let running = {
            let s = self.state.lock();
            let turn_active = self.prompt_sent.load(Ordering::Acquire) || s.autonomous == AutonomousTurn::Running;
            // During Cursor backoff the ACP turn has already ended. Send Now must
            // cancel the wait and dispatch the new prompt as a turn of its own.
            s.busy && s.task.status == AgentStatus::Running && turn_active && !(cursor && s.task.retry.is_some())
        };
        let Some((live, method)) = live
            .filter(|l| running && (prompt.images.is_empty() || l.capabilities.images))
            .and_then(|l| steer_method(&l.init).map(|m| (l, m)))
        else {
            return Err(Box::new(prompt));
        };
        let content = self.content(&live, &prompt).await;
        let mut params = json!({ "sessionId": live.session, "prompt": content });
        // In `steering` before the request: the agent may report taking it before it answers.
        let id = steer_waits(&live.init).then(|| {
            let item =
                AgentQueued { id: uuid::Uuid::new_v4().simple().to_string(), prompt: prompt.clone(), scheduled: None };
            params["id"] = json!(item.id);
            let id = item.id.clone();
            let mut s = self.state.lock();
            s.steers_unconfirmed.insert(id.clone());
            s.task.steering.push(item);
            id
        });
        if now {
            params["now"] = json!(true);
        }
        let sent: Result<Value, RpcError> = live.peer.request(method, params, None).await;
        // `_session/steering` answers with an outcome: only `injected` joined the turn
        // (`promptRequired`: no turn is running any more).
        let sent = match sent {
            Ok(reply) => match reply.get("outcome").and_then(Value::as_str) {
                None | Some("injected") => Ok(reply.get("waits").and_then(Value::as_bool) == Some(true)),
                Some(outcome) => Err(reply.get("reason").and_then(Value::as_str).unwrap_or(outcome).to_owned()),
            },
            Err(e) => Err(e.to_string()),
        };
        let Some(id) = id else {
            return match sent {
                Ok(_) => {
                    self.push_steered(prompt);
                    Ok(())
                }
                Err(e) => {
                    // The turn ended meanwhile: the message waits for the next one instead.
                    tracing::debug!("agent task {}: steering failed: {e}", self.id);
                    Err(Box::new(prompt))
                }
            };
        };
        {
            let mut s = self.state.lock();
            s.steers_unconfirmed.remove(&id);
            // Settled meanwhile: taken, or dropped into the queue.
            let Some(index) = s.task.steering.iter().position(|item| item.id == id) else { return Ok(()) };
            if sent != Ok(true) {
                s.task.steering.remove(index);
            }
        }
        self.persist();
        self.emit_task();
        match sent {
            Ok(true) => Ok(()),
            Ok(false) => {
                self.push_steered(prompt);
                Ok(())
            }
            Err(e) => {
                tracing::debug!("agent task {}: steering failed: {e}", self.id);
                Err(Box::new(prompt))
            }
        }
    }

    /// Asks the agent to take waiting message `id` at once. An agent that can't is stopped,
    /// and the message is sent next unless the agent took it meanwhile.
    async fn steer_now(self: &Arc<Self>, id: &str) {
        let live = self.live.lock().clone().filter(|l| !l.peer.is_closed());
        let taken: Result<Value, String> = match live {
            Some(live) => live
                .peer
                .request(STEER_NOW_METHOD, json!({ "sessionId": live.session, "id": id }), None)
                .await
                .map_err(|e| e.to_string()),
            None => Err("the agent is not running".into()),
        };
        let Err(e) = taken else { return };
        {
            let mut s = self.state.lock();
            // Taken or dropped meanwhile.
            if !s.task.steering.iter().any(|item| item.id == id) {
                return;
            }
            tracing::debug!("agent task {}: sending a steered message now failed: {e}", self.id);
            s.steer_sent_now = Some(id.to_owned());
        }
        self.send_now.store(true, Ordering::Release);
        self.cancel();
    }

    /// Settles waiting message `id`: taken, it joins the conversation here; dropped, it
    /// waits in the queue for the user.
    fn settle_steer(self: &Arc<Self>, id: &str, taken: bool) -> bool {
        let prompt = {
            let mut s = self.state.lock();
            let Some(index) = s.task.steering.iter().position(|item| item.id == id) else { return false };
            if taken {
                Some(s.task.steering.remove(index).prompt)
            } else {
                s.requeue_steered(index);
                None
            }
        };
        if let Some(prompt) = prompt {
            self.push_steered(prompt);
        }
        self.emit_task();
        true
    }

    /// Adds a message the agent took into its running turn to the conversation.
    fn push_steered(self: &Arc<Self>, prompt: AgentPrompt) {
        let attachments = prompt
            .files
            .iter()
            .map(|f| file_name(&f.0))
            .chain(prompt.images.iter().map(|i| i.name.clone().unwrap_or_else(|| "image".into())))
            .collect();
        self.push_entry(AgentEntry::User {
            text: prompt.text,
            attachments,
            images: prompt.images,
            sent_ms: Some(now_ms()),
            done_ms: None,
            steered: true,
            recovery: None,
            retry_attempt: None,
            turn_tokens: None,
            turn_diffs: Vec::new(),
            turn_summary: None,
        });
    }

    async fn prepare_swarm(self: &Arc<Self>, prompt: &AgentPrompt, epoch: u64) -> Result<(), String> {
        let manager =
            self.shared.swarm_mcp.manager().ok_or_else(|| "Swarm is unavailable for this project".to_owned())?;
        manager.promote_to_swarm(self, prompt, epoch).await
    }

    /// Adds the user's message to the conversation and shows the task starting.
    fn show_prompt(
        self: &Arc<Self>,
        prompt: &AgentPrompt,
        recovery: Option<InterruptionReason>,
        retry_attempt: Option<u32>,
        epoch: u64,
    ) -> bool {
        let attachments = prompt
            .files
            .iter()
            .map(|f| file_name(&f.0))
            .chain(prompt.images.iter().map(|i| i.name.clone().unwrap_or_else(|| "image".into())))
            .collect();
        // Launching the agent can take a while (`npx` fetches its adapter on first use).
        let starting = self.live.lock().as_ref().is_none_or(|l| l.peer.is_closed());
        let mut file = self.file.lock();
        if self.shared.shut_down_since(epoch) {
            return false;
        }
        let i = {
            let mut s = self.state.lock();
            self.prompt_sent.store(false, Ordering::Release);
            s.pending_prompt = None;
            s.waits = None;
            // Once continued locally the task no longer represents a pure import. Persist
            // this even when history is later unloaded and the list has only task metadata.
            s.task.imported = false;
            let i = s.history.conversation.main.push(AgentEntry::User {
                text: prompt.text.clone(),
                attachments,
                images: prompt.images.clone(),
                sent_ms: Some(now_ms()),
                done_ms: None,
                steered: false,
                recovery,
                retry_attempt,
                turn_tokens: None,
                turn_diffs: Vec::new(),
                turn_summary: None,
            });
            s.change_status(if starting { AgentStatus::Starting } else { AgentStatus::Running }, None);
            i
        };
        self.saves_asked.fetch_add(1, Ordering::AcqRel);
        self.save_locked(&mut file);
        drop(file);
        self.mark_dirty([(None, i)]);
        self.emit_task();
        true
    }

    /// Sends one prompt, starting the agent first if needed; returns the stop reason.
    async fn turn(self: &Arc<Self>, prompt: &AgentPrompt, epoch: u64) -> Result<String, Failure> {
        self.turns.fetch_add(1, Ordering::AcqRel);
        self.turn_started.store(false, Ordering::Release);
        self.prompt_sent.store(false, Ordering::Release);
        {
            let mut s = self.state.lock();
            // A new turn measures afresh: the previous turn's samples are not its speed.
            s.turn_stats.values_mut().for_each(turn_stats::TurnStats::reset);
            s.task.stats.tokens = None;
            s.task.resets_ms = None;
            s.idle_since = None;
        }
        // Start the agent session and record the pre-turn checkout checkpoint concurrently. Both
        // finish before `session/prompt` runs so the agent cannot modify files before they are
        // captured, without stalling agent launch behind a large repository scan.
        let checkpoint_cancel = ide_core::CancellationToken::new();
        *self.checkpoint_cancel.lock() = Some(checkpoint_cancel.clone());
        struct ClearCheckpointCancel<'a>(&'a Task);
        impl Drop for ClearCheckpointCancel<'_> {
            fn drop(&mut self) {
                *self.0.checkpoint_cancel.lock() = None;
            }
        }
        let _clear_checkpoint_cancel = ClearCheckpointCancel(self);

        let ensure = async {
            let result = self.ensure_session(epoch).await;
            if result.is_err() || self.shared.shut_down_since(epoch) || self.cancel_pending.load(Ordering::Acquire) {
                checkpoint_cancel.cancel();
            }
            result
        };
        let checkpoint = self.checkout_before_turn(epoch, checkpoint_cancel.clone());
        let (live, ()) = tokio::join!(ensure, checkpoint);
        drop(_clear_checkpoint_cancel);
        let mut live = live.map_err(Failure::from)?;
        if self.shared.shut_down_since(epoch) {
            return Ok("cancelled".into());
        }
        // Stopped while the agent started: the prompt is never sent.
        if self.cancel_pending.load(Ordering::Acquire) {
            return Ok("cancelled".into());
        }
        self.review_turn(true).await;
        if !prompt.images.is_empty() && !live.capabilities.images {
            return Err(Failure::from("This agent can't read images.".to_owned()));
        }
        let shell = std::mem::take(&mut self.state.lock().shell_context);
        let history = {
            let s = self.state.lock();
            s.needs_handoff.then(|| {
                let entries = &s.history.conversation.main.entries;
                let end =
                    entries.iter().rposition(|e| matches!(e, AgentEntry::User { steered: false, .. })).unwrap_or(0);
                handoff::context(&entries[..end], &s.task.previous_agents, &s.task.provider)
            })
        };
        let with_shell = |mut content: Vec<Value>| {
            if !shell.is_empty() {
                content.insert(0, json!({ "type": "text", "text": shell.join("\n") }));
            }
            if let Some(history) = history.as_ref().filter(|s| !s.is_empty()) {
                content.insert(0, json!({"type": "text", "text": history}));
            }
            content
        };
        let mut content = with_shell(self.content(&live, prompt).await);
        {
            let mut s = self.state.lock();
            if let Some(selection) = &s.prompt_optimization {
                config::verify_optimization(selection, &s.task.config).map_err(Failure::from)?;
            }
            s.history.conversation.main.seal();
            self.prompt_sent.store(true, Ordering::Release);
        }
        self.resume_running(epoch);
        let mut result: Result<Value, RpcError> =
            live.peer.request("session/prompt", json!({ "sessionId": live.session, "prompt": content }), None).await;
        if live.driver == provider::Driver::Copilot
            && self.state.lock().prompt_optimization.is_none()
            && !self.shared.shut_down_since(epoch)
            && !self.turn_started.load(Ordering::Acquire)
            && let Err(RpcError::Server { code, ref message, .. }) = result
            && is_headless_protocol_error(code)
            && !acp::auth_required(code, message)
        {
            tracing::warn!(
                "agent task {}: Copilot headless prompt failed ({message}); falling back to `copilot --acp`",
                self.id
            );
            let raw_spec = self.shared.spec(&live.provider);
            live.peer.kill();
            *self.live.lock() = None;
            live = self.ensure_session_with_copilot_acp(epoch, OpenFor::Message, true).await.map_err(Failure::from)?;
            if self.shared.shut_down_since(epoch) {
                return Ok("cancelled".into());
            }
            if !prompt.images.is_empty() && !live.capabilities.images {
                return Err(Failure::from("This agent can't read images.".to_owned()));
            }
            content = with_shell(self.content(&live, prompt).await);
            result = live
                .peer
                .request("session/prompt", json!({ "sessionId": live.session, "prompt": content }), None)
                .await;
            if result.is_ok()
                && let Some(raw_spec) = raw_spec
            {
                self.shared.mark_copilot_acp_fallback(&raw_spec);
            }
        }
        if self.shared.shut_down_since(epoch) {
            return Ok("cancelled".into());
        }
        match result {
            Ok(v) => {
                self.state.lock().needs_handoff = false;
                if let Some(tokens) = config::tokens_of(&v) {
                    let changed = {
                        let mut s = self.state.lock();
                        s.task.stats.tokens = Some(tokens.clone());
                        s.history.conversation.main.record_turn_tokens(tokens)
                    };
                    if let Some(index) = changed {
                        self.mark_dirty([(None, index)]);
                    }
                    self.emit_task();
                }
                Ok(v.get("stopReason").and_then(Value::as_str).unwrap_or("end_turn").to_owned())
            }
            Err(e) => Err(self.failure(e)),
        }
    }

    /// The prompt as ACP content blocks for `live`'s agent.
    async fn content(&self, live: &Live, prompt: &AgentPrompt) -> Vec<Value> {
        let prepared = if !prompt.files.is_empty() {
            let files: Vec<PathBuf> = prompt.files.iter().map(|f| f.0.clone()).collect();
            let options = PrepareOptions {
                embedded: live.embedded,
                audio: live.capabilities.audio,
                documents: live.capabilities.documents,
            };
            let (cwd, root) = {
                let s = self.state.lock();
                (
                    s.task.cwd.0.clone(),
                    s.task
                        .project_root
                        .as_ref()
                        .map(|r| r.0.clone())
                        .unwrap_or_else(|| self.shared.paths.project_root.clone()),
                )
            };
            let extra_roots = self.shared.workspace_roots.read().clone();
            let task_stage = attachments::task_dir(&self.shared.paths.store_dir, &self.id);
            let draft_stage = attachments::draft_dir(&self.shared.paths.store_dir);
            tokio::task::spawn_blocking(move || {
                let mut workspace_roots = vec![cwd, root];
                if let Some(hook) = extra_roots {
                    workspace_roots.extend(hook());
                }
                let stage_roots = [task_stage.clone(), draft_stage];
                files
                    .iter()
                    .map(|f| prepare_prompt_file(f, options, &workspace_roots, &stage_roots, &task_stage))
                    .collect()
            })
            .await
            .unwrap_or_default()
        } else {
            Vec::new()
        };
        blocks(prompt, &prepared, self.editor_note(prompt).await)
    }

    async fn editor_note(&self, prompt: &AgentPrompt) -> Option<String> {
        let editor = prompt_editor(prompt)?;
        // Tasks saved before per-task roots have none: they ran in the backend's project.
        let (cwd, root) = {
            let s = self.state.lock();
            if s.active_scheduled_turn.is_some() || s.task.automation.is_some() {
                return None;
            }
            (
                s.task.cwd.0.clone(),
                s.task
                    .project_root
                    .as_ref()
                    .map(|r| r.0.clone())
                    .unwrap_or_else(|| self.shared.paths.project_root.clone()),
            )
        };
        // Looking up attached projects and checking a worktree can both touch the filesystem.
        let roots = self.shared.workspace_roots.read().clone();
        tokio::task::spawn_blocking(move || {
            let path = &editor.path.0;
            let known = path.starts_with(&cwd)
                || path.starts_with(&root)
                || roots.is_some_and(|hook| hook().iter().any(|r| path.starts_with(r)));
            known.then(|| editor_context_text(&editor, &cwd, Some(&root)))
        })
        .await
        .ok()
        .flatten()
    }

    /// What a failed request means for the user: signed out, out of quota, or the agent's message.
    fn failure(&self, e: RpcError) -> Failure {
        if let Some(resets) = usage_limit(&e) {
            let message = match &e {
                RpcError::Server { message, .. } if !message.is_empty() => message.clone(),
                _ => "The usage limit was reached.".into(),
            };
            return Failure { message, limit: Some(resets), network: false };
        }
        let network = is_transient_network_error(&e);
        let guidance = self.live.lock().as_ref().map(|live| live.sign_in_message.clone());
        let message = self.sign_in_error(&e, guidance.as_deref()).unwrap_or_else(|| self.describe(e));
        Failure { message, limit: None, network }
    }

    fn sign_in_error(&self, e: &RpcError, guidance: Option<&str>) -> Option<String> {
        let RpcError::Server { code, message, .. } = e else { return None };
        if !acp::auth_required(*code, message) {
            return None;
        }
        tracing::warn!(task = %self.id, code, %message, "agent sign-in failed");
        let Some(guidance) = guidance else { return Some(message.clone()) };
        Some(if message.trim().is_empty() || guidance.contains(message) {
            guidance.to_owned()
        } else {
            format!("{guidance}\n\n{message}")
        })
    }

    /// Runs `method` and, on an auth error, tries the agent's own ACP `authenticate` once before retrying.
    /// A session open that lands while the agent is still activating its plugins fails with a
    /// retryable "service unavailable" (see [`acp::service_warming_up`]); waits that out with
    /// backoff rather than failing the task over a startup race.
    async fn request_with_auth(
        &self,
        peer: &acp::Conn,
        init: &acp::Negotiated,
        tried_auth: &mut bool,
        method: &str,
        params: Value,
    ) -> Result<Value, RpcError> {
        let mut deadline = tokio::time::Instant::now() + WARMUP_WINDOW;
        let mut delay = WARMUP_DELAY;
        loop {
            let result = tokio::time::timeout_at(deadline, peer.request(method, &params, None))
                .await
                .unwrap_or(Err(RpcError::Timeout));
            let Err(error) = &result else {
                return result;
            };
            if !*tried_auth
                && let RpcError::Server { code, message, .. } = error
                && acp::auth_required(*code, message)
                && let Some(method_id) = init.agent_auth_method()
            {
                *tried_auth = true;
                let auth = peer.request::<_, Value>("authenticate", json!({ "methodId": method_id }), None);
                match tokio::time::timeout(WARMUP_WINDOW, auth).await.unwrap_or(Err(RpcError::Timeout)) {
                    Ok(_) => {
                        deadline = tokio::time::Instant::now() + WARMUP_WINDOW;
                        delay = WARMUP_DELAY;
                        continue;
                    }
                    Err(e) => tracing::debug!(task = %self.id, method_id, error = %e, "agent authenticate failed"),
                }
                return result;
            }
            if !acp::service_warming_up(error) || peer.is_closed() || tokio::time::Instant::now() + delay >= deadline {
                return result;
            }
            tracing::info!(task = %self.id, method, "agent still starting up; retrying session open in {delay:?}");
            tokio::time::sleep(delay).await;
            delay = (delay * 2).min(WARMUP_MAX_DELAY);
        }
    }

    /// Releases any idle local Codex peer in this manager that still holds `session_id`
    /// (for example another task whose idle-release timer has not fired yet), so this
    /// task can take over the thread's writer lock without disturbing busy tasks.
    fn release_idle_codex_writer(&self, session_id: &str) -> usize {
        let Some(tasks_map) = self.shared.all_tasks.get().and_then(Weak::upgrade) else {
            return 0;
        };
        let others: Vec<Arc<Task>> = {
            let map = tasks_map.read();
            map.values().filter(|t| t.id != self.id).cloned().collect()
        };
        let mut released = 0;
        for other in others {
            let stale = {
                let mut live = other.live.lock();
                let mut state = other.state.lock();
                if state.busy
                    || !state.background_tasks.is_empty()
                    || !other.permissions.lock().is_empty()
                    || !live.as_ref().is_some_and(|l| {
                        l.driver == provider::Driver::Codex
                            && l.session == session_id
                            && l.resumable
                            && !l.peer.is_closed()
                    })
                {
                    None
                } else {
                    state.idle_since = None;
                    live.take()
                }
            };
            if let Some(live) = stale {
                tracing::info!(
                    "agent task {}: releasing idle Codex session {} held by task {} before retrying session/load",
                    self.id,
                    session_id,
                    other.id
                );
                live.peer.kill();
                other.clear_shown_background();
                released += 1;
            }
        }
        released
    }

    /// Loads a saved session, recovering from transient Codex `already has an active writer`
    /// conflicts by releasing any idle local task holding the same thread and retrying with
    /// bounded backoff while an exiting `codex app-server` releases its lock.
    #[allow(clippy::too_many_arguments)]
    async fn load_session_with_recovery(
        self: &Arc<Self>,
        peer: &acp::Conn,
        init: &acp::Negotiated,
        tried_auth: &mut bool,
        driver: provider::Driver,
        session_id: &str,
        params: Value,
        clear_replayed: bool,
        epoch: u64,
    ) -> Result<Value, RpcError> {
        let mut result = self.request_with_auth(peer, init, tried_auth, "session/load", params.clone()).await;
        let Err(ref error) = result else {
            return result;
        };
        if !is_codex_writer_conflict(driver, error) {
            return result;
        }
        for (attempt, delay) in WRITER_CONFLICT_RETRY_DELAYS.iter().copied().enumerate() {
            let released = self.release_idle_codex_writer(session_id);
            if self.shared.shut_down_since(epoch) || peer.is_closed() {
                return result;
            }
            tracing::info!(
                task = %self.id,
                session = session_id,
                attempt = attempt + 1,
                released,
                "Codex session/load hit active writer conflict; retrying in {delay:?}"
            );
            tokio::time::sleep(delay).await;
            if self.shared.shut_down_since(epoch) || peer.is_closed() {
                return result;
            }
            if clear_replayed {
                self.take_entries();
            }
            result = self.request_with_auth(peer, init, tried_auth, "session/load", params.clone()).await;
            match &result {
                Ok(_) => {
                    tracing::info!(
                        task = %self.id,
                        session = session_id,
                        attempt = attempt + 1,
                        "Codex session/load recovered after active writer conflict"
                    );
                    return result;
                }
                Err(err) if !is_codex_writer_conflict(driver, err) => return result,
                Err(_) => {}
            }
        }
        result
    }

    /// An idle OpenCode task whose session another client (OpenCode remote) may have changed:
    /// opening it refreshes the saved conversation from the shared session once per run.
    fn awaits_external_sync(&self) -> bool {
        if self.external_sync_started.load(Ordering::Acquire) {
            return false;
        }
        let provider = {
            let s = self.state.lock();
            if s.task.imported
                || s.busy
                || s.task.status != AgentStatus::Ready
                || s.session_id.is_none()
                || s.pending_prompt.is_some()
                || s.autonomous != AutonomousTurn::Idle
                || !s.task.queue.is_empty()
                || !s.background_tasks.is_empty()
                || s.pending_native_fork.is_some()
                || s.pending_model.is_some()
                || s.pending_rollback != 0
                || !s.task.previous_agents.is_empty()
            {
                return false;
            }
            s.task.provider.clone()
        };
        if self.shared.base_id(&provider) != "opencode" {
            return false;
        }
        self.live.lock().as_ref().is_none_or(|live| live.peer.is_closed())
    }

    fn load_external_session(self: &Arc<Self>, epoch: u64) {
        if self.external_sync_started.swap(true, Ordering::AcqRel) {
            return;
        }
        let task = self.clone();
        let slots = self.shared.history_loads.clone();
        self.shared.runtime.spawn(async move {
            let _slot = slots.running.acquire().await;
            match task.ensure_session_for(epoch, OpenFor::Refresh).await {
                Ok(_) => task.release_when_idle(),
                Err(e) => tracing::debug!("agent task {}: refreshing its shared session failed: {e}", task.id),
            }
        });
    }

    /// A task holding a recorded session but none of its history (an import whose load failed or
    /// was cut short) that is idle and not yet loading it in this run.
    fn awaits_recorded_history(&self) -> bool {
        *self.recorded_load.borrow() == RecordedLoad::NotStarted && self.lacks_recorded_history()
    }

    fn lacks_recorded_history(&self) -> bool {
        if !self.adopts_replay() || self.live.lock().is_some() {
            return false;
        }
        let provider = self.state.lock().task.provider.clone();
        let base = self.shared.base_id(&provider);
        let s = self.state.lock();
        !s.busy
            && s.session_id.is_some()
            && s.pending_native_fork.is_none()
            // An import from an agent's own list keeps the title it had there.
            && (RECORDED_SESSION_AGENTS.contains(&base.as_str()) || s.title_renamed)
    }

    /// Opens the recorded session in the background, once per run: its replay shows the history
    /// before a first message (#312).
    fn load_recorded_session(self: &Arc<Self>, epoch: u64) {
        let started = self.recorded_load.send_if_modified(|load| {
            let start = *load == RecordedLoad::NotStarted;
            if start {
                *load = RecordedLoad::Running;
            }
            start
        });
        if !started {
            return;
        }
        let task = self.clone();
        let slots = self.shared.history_loads.clone();
        self.shared.runtime.spawn(async move {
            // Every load runs an agent process with its MCP servers: a batch of them takes turns.
            let slot = slots.running.acquire().await;
            let loaded = task.ensure_session_for(epoch, OpenFor::History).await;
            let end = match loaded {
                Ok(_) => {
                    task.mark_context_usage_stale();
                    task.refresh_context_usage(epoch);
                    task.release_when_idle();
                    // Kept until their release, the processes of a batch would still pile up.
                    let oldest = {
                        let mut kept = slots.kept.lock();
                        kept.push_back((Arc::downgrade(&task), task.turns.load(Ordering::Acquire)));
                        if kept.len() > MAX_HISTORY_LOADS { kept.pop_front() } else { None }
                    };
                    if let Some((oldest, turn)) = oldest
                        && let Some(oldest) = oldest.upgrade()
                    {
                        oldest.stop_idle_agent(epoch, || oldest.turns.load(Ordering::Acquire) != turn).await;
                    }
                    RecordedLoad::Done
                }
                Err(e) => {
                    tracing::warn!("agent task {}: loading its recorded session failed: {e}", task.id);
                    RecordedLoad::Failed(e, std::time::Instant::now())
                }
            };
            drop(slot);
            task.recorded_load.send_replace(end);
        });
    }

    /// Loads the history of a task that holds a recorded session without it, or joins the load
    /// under way, and waits for it up to `wait`. An earlier failure is tried again, but not the one
    /// that just happened: clearing what it replayed makes the UI read the conversation again.
    async fn load_missing_history(self: &Arc<Self>, epoch: u64, wait: Duration) -> Result<(), String> {
        if !self.adopts_replay() {
            return Ok(());
        }
        if self.lacks_recorded_history() {
            self.recorded_load.send_if_modified(|load| {
                if matches!(load, RecordedLoad::Failed(_, at) if at.elapsed() >= HISTORY_RETRY_AFTER) {
                    *load = RecordedLoad::NotStarted;
                }
                false
            });
            self.load_recorded_session(epoch);
        }
        let mut load = self.recorded_load.subscribe();
        let deadline = tokio::time::Instant::now() + wait;
        while *load.borrow_and_update() == RecordedLoad::Running {
            // A message sent meanwhile shows at once.
            if self.state.lock().busy || tokio::time::Instant::now() >= deadline {
                return Ok(());
            }
            let _ = tokio::time::timeout(Duration::from_millis(200), load.changed()).await;
        }
        let end = load.borrow().clone();
        match end {
            RecordedLoad::Failed(e, _) if self.lacks_recorded_history() => Err(e),
            _ => Ok(()),
        }
    }

    async fn ensure_session(self: &Arc<Self>, epoch: u64) -> Result<Live, String> {
        self.ensure_session_for(epoch, OpenFor::Message).await
    }

    async fn ensure_session_for(self: &Arc<Self>, epoch: u64, open_for: OpenFor) -> Result<Live, String> {
        self.ensure_session_with_copilot_acp(epoch, open_for, false).await
    }

    async fn ensure_session_with_copilot_acp(
        self: &Arc<Self>,
        epoch: u64,
        open_for: OpenFor,
        force_copilot_acp: bool,
    ) -> Result<Live, String> {
        let _guard = self.connecting.lock().await;
        if self.shared.shut_down_since(epoch) {
            return Err("The agent manager shut down.".into());
        }
        if open_for == OpenFor::Refresh {
            // A closed task's history may still be on disk. Check it before releasing the idle peer.
            let task = self.clone();
            let old = tokio::task::spawn_blocking(move || {
                if task.file.lock().deleted {
                    return Err(String::from("The task was deleted."));
                }
                let mut live = task.live.lock();
                let s = task.state.lock();
                s.check_refresh(&task.shared)?;
                if *task.recorded_load.borrow() == RecordedLoad::Running
                    || task.start_fresh.load(Ordering::Acquire)
                    || live.as_ref().is_some_and(|l| !l.resumable)
                    || !task.permissions.lock().is_empty()
                {
                    return Err(String::from("The session is still active or cannot be resumed."));
                }
                Ok(live.take())
            })
            .await
            .map_err(|e| e.to_string())??;
            if let Some(old) = old {
                close_live(old).await;
            }
        }
        let live = self.live.lock().clone();
        if let Some(live) = live {
            if !live.peer.is_closed() {
                return Ok(live);
            }
            live.peer.end_children();
        }
        let (provider_id, saved, pending) = {
            let s = self.state.lock();
            (s.task.provider.clone(), s.session_id.clone(), s.pending_model.clone())
        };
        let is_fresh_session = saved.is_none();
        let pending_model = pending.as_ref();
        let raw_spec = self.shared.spec(&provider_id).ok_or_else(|| format!("unknown agent {provider_id}"))?;
        let can_fallback = !force_copilot_acp
            && raw_spec.driver == provider::Driver::Copilot
            && !self.shared.uses_copilot_acp_fallback(&raw_spec);
        let primary_spec = if raw_spec.driver == provider::Driver::Copilot && !can_fallback {
            native::copilot::acp_fallback_spec(&raw_spec)
        } else {
            raw_spec.clone()
        };
        let opened =
            match self.open_session(&provider_id, primary_spec, open_for, saved.clone(), pending_model, epoch).await {
                Ok(live) => Ok(live),
                Err(err)
                    if can_fallback
                        && err.acp_fallback != native::copilot::AcpFallback::None
                        && !self.shared.shut_down_since(epoch) =>
                {
                    tracing::warn!(
                        "agent task {}: Copilot headless session setup failed ({}); falling back to `copilot --acp`",
                        self.id,
                        err.message
                    );
                    let acp_spec = native::copilot::acp_fallback_spec(&raw_spec);
                    let fallback =
                        self.open_session(&provider_id, acp_spec, open_for, saved, pending_model, epoch).await;
                    if fallback.is_ok() && err.acp_fallback == native::copilot::AcpFallback::Sticky {
                        self.shared.mark_copilot_acp_fallback(&raw_spec);
                    }
                    fallback
                }
                Err(err) => Err(err),
            };
        let live = match opened {
            Ok(live) => live,
            Err(err) => {
                if !self.shared.shut_down_since(epoch) {
                    let mut s = self.state.lock();
                    if pending.is_some() && s.pending_model == pending {
                        s.pending_model = None;
                        drop(s);
                        self.persist_for_epoch(epoch);
                        self.emit_task();
                    }
                }
                return Err(err.message);
            }
        };
        // For genuinely new sessions (not replays/imports of an existing session), capture which
        // instruction memory files existed at startup BEFORE the final shutdown check & publication.
        let needs_startup_memories = is_fresh_session && self.state.lock().startup_memory_ids.is_none();
        if needs_startup_memories {
            let roots = vec![self.shared.paths.project_root.clone()];
            let home = self.shared.paths.home_dir.clone();
            let ids: Vec<String> = tokio::task::spawn_blocking(move || {
                memory::discover_memories(&roots, home.as_deref())
                    .into_iter()
                    .filter(|m| m.kind == AgentMemoryKind::Instruction)
                    .map(|m| m.id)
                    .collect()
            })
            .await
            .unwrap_or_default();
            let mut s = self.state.lock();
            if s.startup_memory_ids.is_none() {
                s.startup_memory_ids = Some(ids);
            }
        }
        {
            let publication = (open_for == OpenFor::Refresh).then(|| self.file.lock());
            let mut slot = self.live.lock();
            if publication.as_ref().is_some_and(|file| file.deleted)
                || self.shared.shut_down_since(epoch)
                || live.peer.is_closed()
            {
                drop(slot);
                *self.connecting_peer.lock() = None;
                live.peer.kill();
                return Err("The agent manager shut down.".into());
            }
            *slot = Some(live.clone());
        }
        *self.connecting_peer.lock() = None;
        if matches!(live.quota.as_deref(), Some(quota::Source::Native)) && !self.state.lock().ephemeral {
            let shared = self.shared.clone();
            let connected = live.clone();
            self.shared.runtime.spawn(async move {
                let _ = shared.read_limits(&connected, None).await;
            });
        }
        Ok(live)
    }

    async fn open_session(
        self: &Arc<Self>,
        provider_id: &str,
        spec: provider::ProviderSpec,
        open_for: OpenFor,
        saved: Option<String>,
        pending_model: Option<&PendingModel>,
        epoch: u64,
    ) -> Result<Live, SessionOpenError> {
        let verified_cwd =
            self.verify_worktree_cwd_confined().map_err(|e| SessionOpenError::no_fallback(e.to_string()))?;
        let client = Client::new(
            self,
            epoch,
            saved.as_deref().filter(|_| pending_model.is_some() || spec.driver == provider::Driver::Copilot),
        );
        let cwd = verified_cwd.as_path();
        let launch_cwd = cwd.to_path_buf();
        let base_id = spec.base_id().to_owned();
        // An agent on another machine is found on that machine's `PATH`, as configured.
        let remote = self.state.lock().task.remote.as_deref().cloned();
        let catalog_spec = (remote.is_none() && spec.driver == provider::Driver::Copilot).then(|| spec.clone());
        let discovery_spec = (remote.is_none()
            && spec.driver == provider::Driver::Acp
            && saved.is_none()
            && open_for == OpenFor::Message
            && !self.state.lock().ephemeral)
            .then(|| spec.clone());
        let (mut spec, login_spec) = if remote.is_some() {
            (spec.clone().with_model_service().map_err(|e| SessionOpenError::no_fallback(e.message))?, spec)
        } else {
            tokio::task::spawn_blocking(move || {
                let spec =
                    spec.resolve_for_launch_with_copilot_env(&launch_cwd, provider::prefer_stored_copilot_auth())?;
                let launch = spec.clone().prepare_node(&launch_cwd).map_err(|error| error.message)?;
                Ok::<_, String>((launch, spec))
            })
            .await
            .map_err(|e| SessionOpenError::no_fallback(e.to_string()))?
            .map_err(SessionOpenError::no_fallback)?
        };
        if self.shared.shut_down_since(epoch) {
            return Err(SessionOpenError::no_fallback("The agent manager shut down."));
        }
        if let Some(catalog_spec) = catalog_spec.as_ref()
            && let Some(saved_catalog) = self.shared.paths.catalogs.cached_matching(&self.shared, catalog_spec)
        {
            self.shared.paths.catalogs.copilot_catalogs().seed_from_saved(&spec, &saved_catalog);
        }
        let optimizing = self.state.lock().prompt_optimization.is_some();
        let memory_delivery = if optimizing { None } else { self.memory_delivery(spec.driver, &base_id) };
        let disabled_servers = || {
            let mut off: Vec<_> = self.shared.effective_mcp_servers().into_iter().map(|s| s.name).collect();
            off.extend([BUILTIN_SERVER.to_owned(), mcp::BUILTIN_MCP_NAME.to_owned()]);
            off
        };
        if spec.driver == provider::Driver::Acp && provider::is_copilot_provider(&base_id) {
            let mcp_overrides = self.state.lock().task.session_mcp_overrides();
            let off = if optimizing {
                disabled_servers()
            } else {
                self.shared.mcp_servers_off_for_session(&base_id, &mcp_overrides)
            };
            for name in off {
                spec.args.push("--disable-mcp-server".into());
                spec.args.push(name);
            }
        }
        self.stderr.lock().clear();
        self.config_sent.lock().clear();
        let weak = Arc::downgrade(self);
        let on_stderr: Box<dyn Fn(String) + Send + Sync> = Box::new(move |line| {
            if let Some(t) = weak.upgrade()
                && !t.shared.shut_down_since(epoch)
            {
                let mut buf = t.stderr.lock();
                if buf.len() == STDERR_LINES {
                    buf.pop_front();
                }
                buf.push_back(line);
            }
        });
        // Speaks ACP v1 or v2, whichever the agent chooses; the task sees v1 either way.
        {
            let mut s = self.state.lock();
            if let Some(start) = s.task.previous_agents.last().map(|segment| segment.end_entry) {
                s.history.conversation.main.isolate_session(start as usize);
            }
        }
        let handler = acp::Dialect::wrap(client.clone());
        let started = match &remote {
            Some(remote) => self.connect_remote(&spec, remote, handler.clone(), on_stderr),
            None => (self.shared.connector)(&spec, cwd, handler.clone(), on_stderr),
        };
        let raw_peer = started.map_err(|e| SessionOpenError {
            message: format!("Couldn't start {} (`{}`): {e}", spec.name, spec.command),
            acp_fallback: if remote.is_none() && !native::copilot::is_missing_binary_error(&e) {
                native::copilot::AcpFallback::Sticky
            } else {
                native::copilot::AcpFallback::None
            },
        })?;
        let mut stop_on_err = OpeningPeer::register(self, raw_peer.clone(), epoch)
            .ok_or_else(|| SessionOpenError::no_fallback("The agent manager shut down."))?;
        let peer = acp::Conn::new(raw_peer.clone(), handler);

        let init = peer.initialize(&client_info()).await.map_err(|e| {
            let acp_fallback = native::copilot::fallback_for_rpc_error(&e, false);
            SessionOpenError { message: self.describe(e), acp_fallback }
        })?;
        if let Some(args) = init.auth_methods.iter().find_map(|method| {
            if method.get("type").and_then(Value::as_str) != Some("terminal") {
                return None;
            }
            method.get("args")?.as_array()?.iter().map(|v| v.as_str().map(str::to_owned)).collect::<Option<Vec<_>>>()
        }) {
            self.shared.terminal_auth_args.write().insert(provider_id.to_owned(), args);
        }
        let sign_in_message = login_spec.sign_in_message(&init.auth_methods);
        let can_load = init.load_session();
        let (mut capabilities, embedded) = capabilities_of(&init);
        let quota = quota::Source::for_session(login_spec, remote.is_some()).map(Arc::new);
        capabilities.usage_limits = quota.is_some();
        let (mcp_overrides, project_root) = {
            let s = self.state.lock();
            (s.task.session_mcp_overrides(), s.task.project_root.clone().map(|p| p.0))
        };
        let mcp_nonce = if optimizing || remote.is_some() || mcp_overrides.get(mcp::BUILTIN_MCP_NAME) == Some(&false) {
            None
        } else {
            McpSessionNonceGuard::issue(&self.shared.mcp_session_nonces, &self.id, &raw_peer).ok()
        };
        let (mut mcp_servers, roots, skills_delivery, memory_delivery, cwd_s) = match &remote {
            Some(remote) => {
                (McpForSession { servers: Vec::new(), off: Vec::new() }, Vec::new(), None, None, remote.cwd.clone())
            }
            None if optimizing => {
                // No IDE tools, project MCP servers, skills, memory or additional workspace roots.
                let off = disabled_servers();
                let cwd_s =
                    ide_core::canonicalize(cwd).unwrap_or_else(|_| cwd.to_path_buf()).to_string_lossy().into_owned();
                (McpForSession { servers: Vec::new(), off }, Vec::new(), None, None, cwd_s)
            }
            None => {
                self.shared.prepare_mcp_servers().await;
                let mcp_servers = self.shared.mcp_servers_for_session(
                    &base_id,
                    &init,
                    &mcp_overrides,
                    mcp_nonce.as_ref().map(|g| g.nonce.as_str()),
                );
                let roots = self.shared.additional_directories(&init, cwd, project_root.as_deref());
                let skills_delivery = self.stage_skills(stage_key(spec.driver), cwd).await;
                // Agents that compare canonical paths fail in a symlinked directory (macOS `/tmp`).
                let cwd_s =
                    ide_core::canonicalize(cwd).unwrap_or_else(|_| cwd.to_path_buf()).to_string_lossy().into_owned();
                (mcp_servers, roots, skills_delivery, memory_delivery, cwd_s)
            }
        };
        let swarm_session = if self.state.lock().task.swarm.is_some() {
            let (entry, session) = self
                .open_swarm_mcp(&raw_peer, remote.as_ref(), &init, spec.driver)
                .await
                .map_err(|e| SessionOpenError::no_fallback(e.message))?;
            mcp_servers.servers.retain(|s| s["name"] != swarm_mcp::NAME);
            mcp_servers.off.retain(|s| s != swarm_mcp::NAME);
            mcp_servers.servers.push(entry);
            Some(Arc::new(session))
        } else {
            None
        };
        let pending_native_fork = self.state.lock().pending_native_fork.clone();

        let mut opening_params =
            session_params(&cwd_s, &mcp_servers, skills_delivery.as_ref(), memory_delivery.as_ref(), &roots);
        if spec.driver == provider::Driver::Codex || (!optimizing && init.session("options")) {
            let s = self.state.lock();
            let mut wanted = s.wanted.clone();
            if let Some(pending) = pending_model {
                pending.apply(&mut wanted, &s.task.config);
            }
            if spec.driver == provider::Driver::Codex {
                // Restore intent even when the resumed model cannot expose the Fast control.
                if let Some(fast) =
                    wanted.iter().find(|c| c.id == "service_tier").and_then(|c| c.value.parse::<bool>().ok())
                {
                    opening_params["_meta"]["openidea"]["codexFast"] = json!(fast);
                }
            }
            if !optimizing && init.session("options") {
                let initial = initial_config_options(&wanted, &s.task.config);
                if !initial.is_empty() {
                    opening_params["configOptions"] = Value::Array(initial);
                }
            }
        }

        let mut tried_auth = false;
        let mut session = None;
        if open_for == OpenFor::Refresh && pending_native_fork.is_some() {
            return Err(SessionOpenError::no_fallback("The session changed while refreshing."));
        }
        if let Some(fork) = pending_native_fork {
            if !capabilities.fork {
                return Err(SessionOpenError::no_fallback("the agent can't continue a recorded session"));
            }
            let mut params = opening_params.clone();
            params["sessionId"] = json!(&fork.source);
            if let Some(target) = &fork.target {
                set_openidea_meta(&mut params, "forkSessionId", json!(target));
            }
            if let Some(turns) = fork.turns {
                set_openidea_meta(&mut params, "forkTurns", json!(turns));
            }
            let reply = self
                .request_with_auth(&peer, &init, &mut tried_auth, "session/fork", params)
                .await
                .map_err(|e| SessionOpenError::no_fallback(self.describe(e)))?;
            let id = reply
                .get("sessionId")
                .and_then(Value::as_str)
                .ok_or_else(|| SessionOpenError::no_fallback("the agent returned no session"))?
                .to_owned();
            if fork.turns.is_some() && forked_turns(&reply) == fork.turns {
                self.state.lock().pending_rollback = 0;
            }
            session = Some((id, reply));
        } else {
            let start_fresh = self.start_fresh.load(Ordering::Acquire);
            if (pending_model.is_some() || open_for == OpenFor::Refresh)
                && (saved.is_none() || !can_load || start_fresh)
            {
                return Err(SessionOpenError::no_fallback("The agent does not support resuming this session."));
            }
            if let (Some(id), true, false) = (saved, can_load, start_fresh) {
                // The replay goes before what this turn already showed (the user's message).
                let refresh = open_for == OpenFor::Refresh;
                if refresh {
                    let candidate = self.state.lock().history.conversation.refresh_candidate();
                    *client.refresh.lock() = Some((id.clone(), base_id == "cursor", candidate));
                }
                let shown = (!refresh && self.adopts_replay()).then(|| self.take_entries());
                self.replay_complete.store(false, Ordering::Release);
                *self.loading_session.lock() = Some(id.clone());
                self.replaying.store(true, Ordering::Release);
                let mut params = opening_params.clone();
                params["sessionId"] = json!(&id);
                if refresh || shown.is_some() {
                    params["replayFrom"] = json!({ "type": "start" });
                } else {
                    self.add_subagent_links(&mut params, usize::MAX);
                }
                let loaded = self
                    .load_session_with_recovery(
                        &peer,
                        &init,
                        &mut tried_auth,
                        spec.driver,
                        &id,
                        params,
                        shown.is_some(),
                        epoch,
                    )
                    .await;
                if !self.replay_complete.load(Ordering::Acquire) {
                    let _ = tokio::time::timeout(REPLAY_GRACE, self.wait_replay_complete()).await;
                }
                self.replaying.store(false, Ordering::Release);
                *self.loading_session.lock() = None;
                if let Some(shown) = shown {
                    if loaded.is_ok() {
                        self.adopting_replay.store(false, Ordering::Release);
                        let mut state = self.state.lock();
                        let cut =
                            if state.task.imported { state.history.conversation.defer_tool_tail(None) } else { None };
                        let changed = self.end_turn(&mut state, None);
                        drop(state);
                        if let Some(length) = cut {
                            self.streamed.lock().clear();
                            self.shared.emit(AgentEvent::Truncated { task: self.id.clone(), length: length as u32 });
                        }
                        self.mark_dirty(changed);
                    } else {
                        // A failed load may still have replayed part of it.
                        self.take_entries();
                    }
                    for entry in shown {
                        self.push_entry(entry);
                    }
                }
                match loaded {
                    Ok(v) => session = Some((id, v)),
                    // Not silently: a new session would lose the conversation and replace the saved id.
                    Err(e) => {
                        if self.shared.shut_down_since(epoch) {
                            return Err(SessionOpenError::no_fallback("The agent manager shut down."));
                        }
                        tracing::info!("agent task {}: session/load failed: {e}", self.id);
                        if let Some(message) = self.sign_in_error(&e, Some(&sign_in_message)) {
                            return Err(SessionOpenError::no_fallback(message));
                        }
                        // Warm-up, timeouts and writer conflicts can clear before the next attempt,
                        // and only a message whose failure the user sees may give up the session.
                        let writer_conflict = is_codex_writer_conflict(spec.driver, &e);
                        if writer_conflict && open_for == OpenFor::Message {
                            return Err(SessionOpenError::no_fallback(format!(
                                "Couldn't reopen this conversation's {} session: {}\n\nAnother Codex process or \
                                 session still holds this thread's writer lock. Close it and Retry, or Fork to \
                                 continue in a new writable session.",
                                spec.name,
                                self.describe(e)
                            )));
                        }
                        if acp::service_warming_up(&e)
                            || matches!(e, RpcError::Timeout)
                            || writer_conflict
                            || pending_model.is_some()
                            || open_for != OpenFor::Message
                        {
                            return Err(SessionOpenError::no_fallback(format!(
                                "Couldn't reopen this conversation's {} session: {}",
                                spec.name,
                                self.describe(e)
                            )));
                        }
                        self.start_fresh.store(true, Ordering::Release);
                        return Err(SessionOpenError::no_fallback(format!(
                            "Couldn't reopen this conversation's {} session: {}\n\nSend the message again to \
                             continue in a new session. The agent won't see the earlier conversation.",
                            spec.name,
                            self.describe(e)
                        )));
                    }
                }
            }
        }
        let mut adopted_discovery = None;
        // A matching discovery session has never seen a prompt; resume it with the same
        // project MCP and workspace parameters a new task would have sent.
        if session.is_none()
            && init.session("resume")
            && let Some(discovery_spec) = discovery_spec.as_ref()
        {
            let fingerprint = {
                let spec = discovery_spec.clone();
                let root = self.shared.paths.project_root.clone();
                tokio::task::spawn_blocking(move || AgentCatalogs::launch_fingerprint(&spec, &root))
                    .await
                    .map_err(|e| SessionOpenError::no_fallback(e.to_string()))?
            };
            if let Some(reserved) =
                self.shared.paths.catalogs.claim_session(&self.shared, discovery_spec, Path::new(&cwd_s), &fingerprint)
            {
                let mut params = opening_params.clone();
                params["sessionId"] = json!(&reserved.id);
                match self.request_with_auth(&peer, &init, &mut tried_auth, "session/resume", params).await {
                    Ok(reply) => {
                        let id = reply.get("sessionId").and_then(Value::as_str).unwrap_or(&reserved.id).to_owned();
                        adopted_discovery = Some(reserved);
                        session = Some((id, reply));
                    }
                    Err(e) if acp::discover::session_gone(&e) => {
                        reserved.consume().map_err(SessionOpenError::no_fallback)?;
                    }
                    Err(e) => return Err(SessionOpenError::no_fallback(self.describe(e))),
                }
            }
        }
        let resumed = session.is_some();
        let (session_id, result) = match session {
            Some(s) => s,
            None => {
                let mut params = opening_params;
                if self.state.lock().ephemeral {
                    mark_ephemeral(&mut params);
                }
                let v = self.request_with_auth(&peer, &init, &mut tried_auth, "session/new", params).await.map_err(
                    |e| match self.sign_in_error(&e, Some(&sign_in_message)) {
                        Some(msg) => SessionOpenError::no_fallback(msg),
                        None => {
                            let acp_fallback = native::copilot::fallback_for_rpc_error(&e, true);
                            SessionOpenError { message: self.describe(e), acp_fallback }
                        }
                    },
                )?;
                let id = v
                    .get("sessionId")
                    .and_then(Value::as_str)
                    .ok_or_else(|| SessionOpenError {
                        message: "the agent returned no session".into(),
                        acp_fallback: native::copilot::AcpFallback::Sticky,
                    })?
                    .to_owned();
                (id, v)
            }
        };

        // A fork of an earlier point: the copied session still has the later turns.
        let pending = std::mem::take(&mut self.state.lock().pending_rollback);
        if pending > 0 {
            if resumed && capabilities.rollback {
                let mut params = json!({ "sessionId": session_id, "turns": pending });
                self.add_subagent_links(&mut params, usize::MAX);
                if let Err(e) = peer.request::<_, Value>("_openidea/rollback", params, None).await {
                    tracing::warn!("agent task {}: dropping {pending} forked turns failed: {e}", self.id);
                }
            } else {
                tracing::warn!("agent task {}: can't drop {pending} forked turns", self.id);
            }
        }

        // The session's settings, then the user's choices on top.
        // A session that reports none keeps the last known ones, but what is set is unknown.
        let mut reported = config::options_of(&result);
        if let Some(update) = client.take_opening_config()
            && let Some(config) = update.get("configOptions")
            && (spec.driver == provider::Driver::Copilot
                || reported.iter().all(|o| o.category.as_deref() != Some("model")))
        {
            config::merge_update(&mut reported, config);
        }
        let known = !reported.is_empty();
        if optimizing && !known {
            return Err(SessionOpenError::no_fallback("The agent did not report its model and read-only mode."));
        }
        if known && !optimizing {
            self.shared.remember(provider_id, Some(&reported), None, model_of(&reported).as_deref());
        }
        let (mut options, mut wanted, ceiling_active, effective_perm_mode, is_judge) = {
            let s = self.state.lock();
            let options = if known { reported } else { s.task.config.clone() };
            let mut wanted = s.wanted.clone();
            // A catalog probe may have switched the reserved session to inspect another
            // model. Starting a task without a choice still uses the reported default.
            if let Some(model) = adopted_discovery.as_ref().and_then(|session| session.default_model.as_ref())
                && !wanted.iter().any(|choice| choice.id == model.id)
            {
                wanted.push(model.clone());
            }
            if let Some(pending) = pending_model {
                pending.apply(&mut wanted, &s.task.config);
            }
            let auto_perm = s.task.automation.as_ref().map(|a| a.permissions.unwrap_or_default());
            let sched_perm = s.active_scheduled_turn.as_ref().map(|m| m.permissions);
            let ceiling_active = auto_perm.is_some() || sched_perm.is_some();
            let effective_perm_mode = sched_perm.unwrap_or(auto_perm);
            let is_judge = s.task.batch.as_deref().is_some_and(|b| b.role == AgentBatchRole::Judge);
            (options, wanted, ceiling_active, effective_perm_mode, is_judge)
        };
        config::add_client_options(&spec, &mut options);
        let interactive = self
            .shared
            .new_task_approvals
            .read()
            .as_ref()
            .map(|h| h())
            .unwrap_or(ide_core::settings::NewTaskApprovals::Bypass);
        if is_judge {
            let mut scratch = options.clone();
            config::apply_judge_read_only(&base_id, &mut scratch, &mut wanted);
        } else if ceiling_active {
            // Compute clamped choices on a scratch copy of `options` so `options[i].current` still
            // reflects what the CLI reported and the `wanted` loop below sends any needed downgrade!
            let mut scratch = options.clone();
            config::clamp_automation_permissions(&base_id, effective_perm_mode, interactive, &mut scratch, &mut wanted);
        }
        // Changing model can replace the effort / context-tier choices; validate those only afterwards.
        wanted.sort_by_key(|c| {
            if let Some(pending) = pending_model {
                if c == &pending.model {
                    return 0;
                }
                if pending.choices.contains(c) {
                    return 2;
                }
            }
            match options.iter().find(|o| o.id == c.id) {
                Some(o) if o.category.as_deref() == Some("model") => 0,
                Some(o) if config::is_per_model_option(o) => 2,
                None if c.id == "model" => 0,
                None if config::is_per_model_option_id(&c.id) => 2,
                _ => 1,
            }
        });
        let handoff = self.state.lock().needs_handoff && !resumed;
        let mut model_options = known;
        for choice in &wanted {
            let pending = pending_model.is_some_and(|p| &p.model == choice);
            let explicit = pending_model.is_some_and(|p| p.choices.contains(choice));
            let pending_missing = pending
                && !options.iter().any(|o| {
                    o.id == choice.id
                        && (o.values.iter().any(|v| v.value == choice.value)
                            || (known && o.current.as_deref() == Some(choice.value.as_str())))
                });
            let explicit_missing = explicit
                && (!model_options
                    || !options.iter().any(|o| {
                        o.id == choice.id
                            && config::is_per_model_option(o)
                            && o.values.iter().any(|v| v.value == choice.value)
                    }));
            // On a resumed Copilot session backed by a stale catalog, allow a pending model or
            // per-model choice missing from the stale list to reach `set_config`, which refreshes
            // the catalog once before rejecting an unknown value.
            let copilot_stale_probe = spec.driver == provider::Driver::Copilot && (pending_missing || explicit_missing);
            // The agent decides about a model it doesn't list, and its refusal reaches the user.
            let unlisted_model = self.shared.paths.catalogs.is_unlisted(&self.shared, provider_id, &choice.value)
                && options.iter().any(|o| {
                    o.id == choice.id
                        && o.category.as_deref() == Some("model")
                        && !o.values.iter().any(|v| v.value == choice.value)
                });
            if pending_missing && !copilot_stale_probe && !unlisted_model {
                return Err(SessionOpenError::no_fallback(format!(
                    "The reloaded session does not offer model {}.",
                    choice.value
                )));
            }
            if explicit_missing && !copilot_stale_probe {
                return Err(SessionOpenError::no_fallback(format!(
                    "The selected model no longer offers {} value {}.",
                    choice.id, choice.value
                )));
            }
            // An option the session doesn't offer yet is set once it does (`apply_late_choices`).
            let o = match options.iter().find(|o| o.id == choice.id).cloned() {
                Some(o) => o,
                None if copilot_stale_probe => AgentConfigOption {
                    id: choice.id.clone(),
                    name: choice.id.clone(),
                    description: None,
                    category: None,
                    current: None,
                    default_value: None,
                    values: Vec::new(),
                    via: AgentConfigVia::Option,
                    boolean: None,
                },
                None => continue,
            };
            if config::is_client_approval(&o.id) {
                if o.values.iter().any(|v| v.value == choice.value) {
                    options.iter_mut().find(|o| o.id == choice.id).unwrap().current = Some(choice.value.clone());
                }
                continue;
            }
            if config::is_per_model_option(&o) && !model_options && !handoff && !copilot_stale_probe {
                continue;
            }
            // A displayed tier can be inherited. Preserve an explicit Fast/Standard choice
            // even when it currently looks the same, so subsequent turns receive the override.
            let already =
                o.id != "service_tier" && (known || explicit) && o.current.as_deref() == Some(choice.value.as_str());
            if already || (!copilot_stale_probe && !unlisted_model && !o.values.iter().any(|v| v.value == choice.value))
            {
                continue;
            }
            let required_ceiling_opt = ceiling_active && config::is_approval_option(&o);
            self.config_sent.lock().insert((choice.id.clone(), choice.value.clone()));
            let (method, mut params) = config::set_request(&o, &choice.value);
            params["sessionId"] = json!(session_id);
            if unlisted_model {
                set_openidea_meta(&mut params, "unlistedModel", json!(true));
            }
            match peer.request::<_, Value>(method, params, None).await {
                Ok(reply) => {
                    let observed = client.take_opening_config();
                    let report =
                        if reply.get("configOptions").is_some() { &reply } else { observed.as_ref().unwrap_or(&reply) };
                    if pending && !config::accepts_model(report, &o.id, &choice.value) {
                        return Err(SessionOpenError::no_fallback(format!(
                            "The reloaded session did not switch to model {}.",
                            choice.value
                        )));
                    }
                    if let Some(fresh) = report.get("configOptions") {
                        config::merge_session_update(&spec, &mut options, fresh, &[]);
                        if explicit
                            && !options.iter().any(|option| {
                                option.id == choice.id && option.current.as_deref() == Some(choice.value.as_str())
                            })
                        {
                            return Err(SessionOpenError::no_fallback(format!(
                                "The selected model did not accept {} value {}.",
                                choice.id, choice.value
                            )));
                        }
                        model_options = true;
                    } else {
                        if optimizing {
                            return Err(SessionOpenError::no_fallback(
                                "The agent did not confirm the selected model and read-only mode.",
                            ));
                        }
                        if o.category.as_deref() == Some("model") {
                            if o.current.as_deref() != Some(choice.value.as_str()) {
                                // Some agents acknowledge the model switch without listing settings.
                                // Ask the agent to apply the handoff's explicit choices on the new model.
                                options.retain_mut(|option| {
                                    if !config::is_per_model_option(option) {
                                        return true;
                                    }
                                    option.current = None;
                                    handoff && wanted.iter().any(|choice| choice.id == option.id)
                                });
                            }
                            model_options = false;
                        }
                        if let Some(o) = options.iter_mut().find(|o| o.id == choice.id) {
                            o.current = Some(choice.value.clone());
                        }
                    }
                }
                Err(RpcError::Server { code: codes::INVALID_PARAMS, .. }) if copilot_stale_probe && pending => {
                    return Err(SessionOpenError::no_fallback(format!(
                        "The reloaded session does not offer model {}.",
                        choice.value
                    )));
                }
                Err(RpcError::Server { code: codes::INVALID_PARAMS, .. }) if copilot_stale_probe && explicit => {
                    return Err(SessionOpenError::no_fallback(format!(
                        "The selected model no longer offers {} value {}.",
                        choice.id, choice.value
                    )));
                }
                Err(e) if optimizing || pending || explicit || handoff || required_ceiling_opt || unlisted_model => {
                    return Err(SessionOpenError::no_fallback(self.describe(e)));
                }
                Err(e) => tracing::warn!("agent task {}: setting {} to {} failed: {e}", self.id, o.id, choice.value),
            }
        }
        if ceiling_active {
            config::verify_automation_ceiling(&base_id, effective_perm_mode, interactive, &options)
                .map_err(SessionOpenError::no_fallback)?;
        }
        if self.shared.shut_down_since(epoch) {
            return Err(SessionOpenError::no_fallback("The agent manager shut down."));
        }
        let publication = (open_for == OpenFor::Refresh).then(|| self.file.lock());
        if publication.as_ref().is_some_and(|file| file.deleted) {
            return Err(SessionOpenError::no_fallback("The task was deleted."));
        }
        let remembered = {
            let mut s = self.state.lock();
            if self.shared.shut_down_since(epoch) {
                return Err(SessionOpenError::no_fallback("The agent manager shut down."));
            }
            {
                // Atomically drain any buffered background catalog refresh and disable opening
                // capture while holding `self.state`, so later `config_option_update` notifications
                // queue behind this write and never get clobbered.
                let mut opening = client.opening_config.lock();
                if spec.driver == provider::Driver::Copilot
                    && let Some(update) = opening.as_mut().and_then(|o| o.options.take())
                    && let Some(fresh) = update.get("configOptions")
                {
                    config::merge_session_update(&spec, &mut options, fresh, &[]);
                }
                *opening = None;
            }
            if let Some(pending) = pending_model {
                if s.pending_model.as_ref() != Some(pending) {
                    return Err(SessionOpenError::no_fallback(
                        "The pending model settings changed while reopening the session.",
                    ));
                }
                let TaskState { task, wanted, .. } = &mut *s;
                pending.apply(wanted, &task.config);
            }
            if let Some(selection) = &s.prompt_optimization {
                config::verify_optimization(selection, &options).map_err(SessionOpenError::no_fallback)?;
            }
            if let Some(discovery) = adopted_discovery.take() {
                discovery.consume().map_err(SessionOpenError::no_fallback)?;
            }
            if open_for == OpenFor::Refresh {
                s.check_refresh(&self.shared).map_err(SessionOpenError::no_fallback)?;
                let (parent, _, mut replay) = client
                    .refresh
                    .lock()
                    .take()
                    .ok_or_else(|| SessionOpenError::no_fallback("No session history received."))?;
                let conflict = || {
                    SessionOpenError::no_fallback(
                        "The recording is empty or conflicts with the saved conversation. The conversation was kept.",
                    )
                };
                if parent != session_id || s.session_id.as_ref() != Some(&session_id) {
                    return Err(conflict());
                }
                let changed = if s.task.imported {
                    replay.defer_tool_tail(Some(s.history.conversation.main.entries.len()));
                    replay.end_turn(None, &HashSet::new());
                    replay.recording_changes(&s.history.conversation).ok_or_else(conflict)?
                } else if base_id == "opencode" {
                    s.history.conversation.sync_shared_replay(&replay).ok_or_else(conflict)?
                } else {
                    return Err(conflict());
                };
                if !changed.is_empty() {
                    if s.task.imported {
                        s.history.conversation = replay;
                    }
                    self.streamed.lock().clear();
                    self.mark_dirty(changed);
                    s.task.updated_ms = now_ms();
                }
                self.adopting_replay.store(false, Ordering::Release);
            }
            let remembered = options.clone();
            s.task.model = model_of(&options).or(s.task.model.take());
            s.task.config = options;
            s.pending_model = None;
            s.task.capabilities = task_capabilities(capabilities);
            if !resumed && !s.task.previous_agents.is_empty() {
                s.needs_handoff = true;
            }
            if !capabilities.context_usage || s.session_id.as_deref() != Some(session_id.as_str()) {
                s.invalidate_context_usage();
            }
            s.session_id = Some(session_id.clone());
            // The recorded session is forked (or the fork resumed): the one-shot intent is spent.
            s.pending_native_fork = None;
            self.start_fresh.store(false, Ordering::Release);
            // The (re)started process runs nothing yet: whatever it reports next is all of it.
            s.background_tasks = Vec::new();
            s.task.background.clear();
            remembered
        };
        let model = model_of(&remembered).filter(|_| model_options);
        if !optimizing {
            self.shared.remember(provider_id, Some(&remembered), None, model.as_deref());
        }
        self.persist_soon_for_epoch(epoch);
        self.emit_task();
        drop(publication);
        stop_on_err.hand_off();
        Ok(Live {
            quota,
            limits_generation: client.limits_generation,
            provider: provider_id.to_owned(),
            driver: spec.driver,
            sign_in_message,
            peer,
            session: session_id,
            capabilities,
            embedded,
            resumable: can_load,
            init,
            mcp_nonce,
            _swarm_session: swarm_session,
        })
    }

    /// Sends the user's choices that the session offers only now: an option advertised
    /// after the session started, or a value that appears once a model that has it runs.
    fn apply_late_choices(self: &Arc<Self>) {
        let Some(live) = self.live.lock().clone().filter(|l| !l.peer.is_closed()) else { return };
        let due: Vec<(AgentConfigOption, String)> = {
            let s = self.state.lock();
            let mut sent = self.config_sent.lock();
            s.wanted
                .iter()
                .filter_map(|c| {
                    let o = s.task.config.iter().find(|o| o.id == c.id && !config::is_client_approval(&o.id))?;
                    let due = o.current.as_deref() != Some(c.value.as_str())
                        && o.values.iter().any(|v| v.value == c.value)
                        && sent.insert((c.id.clone(), c.value.clone()));
                    due.then(|| (o.clone(), c.value.clone()))
                })
                .collect()
        };
        if due.is_empty() {
            self.approve_pending();
            return;
        }
        let task = self.clone();
        let epoch = self.shared.shutdown_epoch();
        self.shared.runtime.spawn(async move {
            let mut context_changed = false;
            for (option, value) in due {
                if task.shared.shut_down_since(epoch) {
                    return;
                }
                let (method, mut params) = config::set_request(&option, &value);
                params["sessionId"] = json!(live.session);
                match live.peer.request::<_, Value>(method, params, None).await {
                    Ok(reply) => {
                        let mut s = task.state.lock();
                        if task.shared.shut_down_since(epoch) {
                            return;
                        }
                        if let Some(fresh) = reply.get("configOptions") {
                            task.merge_session_config(&mut s, fresh, Some(live.driver));
                        } else if option.category.as_deref() == Some("model") {
                            s.task.config.retain(|o| !config::is_per_model_option(o));
                        }
                        if let Some(o) = s.task.config.iter_mut().find(|o| o.id == option.id) {
                            o.current = Some(value);
                        }
                        s.task.model = model_of(&s.task.config).or(s.task.model.take());
                        sync_usage_context_size(&mut s.task);
                        if option.category.as_deref() == Some("model") || config::is_context_option(&option.id) {
                            s.bump_context_usage_epoch();
                            context_changed = true;
                        }
                        // As in `set_config`: a copy without per-model options can't vouch for them.
                        let model = s.task.model.clone().filter(|_| {
                            reply.get("configOptions").is_some()
                                || (option.category.as_deref() != Some("model")
                                    && s.task.config.iter().any(config::is_per_model_option))
                        });
                        let (provider, options) = (s.task.provider.clone(), s.task.config.clone());
                        drop(s);
                        task.shared.remember(&provider, Some(&options), None, model.as_deref());
                    }
                    Err(e) if task.shared.shut_down_since(epoch) => {
                        let _ = e;
                        return;
                    }
                    Err(e) => tracing::warn!("agent task {}: setting {} to {value} failed: {e}", task.id, option.id),
                }
            }
            if task.shared.shut_down_since(epoch) {
                return;
            }
            task.approve_pending();
            task.persist_soon_for_epoch(epoch);
            task.emit_task();
            if context_changed {
                task.refresh_context_usage(epoch);
            }
        });
    }

    /// A user-facing message for a failed request, with the agent's last stderr lines when it died.
    fn describe(&self, e: RpcError) -> String {
        let warming = acp::service_warming_up(&e);
        match e {
            RpcError::Closed => {
                let tail: Vec<String> = self.stderr.lock().iter().cloned().collect();
                if tail.is_empty() {
                    "The agent process exited.".into()
                } else {
                    format!("The agent process exited:\n{}", tail.join("\n"))
                }
            }
            RpcError::Server { message, data, .. } => {
                let text = with_details(message, data.as_ref());
                if warming {
                    format!("{text}\n\nThe agent hasn't finished starting up. Try again in a moment.")
                } else {
                    text
                }
            }
            RpcError::Timeout => "The agent timed out. Try again in a moment.".into(),
            e => e.to_string(),
        }
    }

    fn merge_session_config(&self, state: &mut TaskState, options: &Value, driver: Option<provider::Driver>) {
        if let Some(mut spec) = self.shared.spec(&state.task.provider) {
            if let Some(driver) = driver {
                spec.driver = driver;
            }
            let interactive = state.active_scheduled_turn.is_none()
                && state.task.automation.is_none()
                && !state.task.batch.as_deref().is_some_and(|batch| batch.role == AgentBatchRole::Judge);
            let wanted = if interactive { state.wanted.as_slice() } else { &[] };
            config::merge_session_update(&spec, &mut state.task.config, options, wanted);
        } else {
            config::merge_update(&mut state.task.config, options);
        }
    }

    /// Applies a `session/update` of session `session` (the task's, or one of its subagents').
    #[cfg(test)]
    fn on_update(self: &Arc<Self>, session: Option<&str>, update: &Value) {
        let provider = self.state.lock().task.provider.clone();
        self.on_update_for_epoch(
            session,
            update,
            self.shared.shutdown_epoch(),
            self.shared.limits_generation(&provider),
        );
    }

    fn is_foreign_session(&self, session: &str) -> bool {
        if let Some(loading) = self.loading_session.lock().as_deref() {
            return session != loading;
        }
        // Before new/fork replies, neither a saved id nor a disconnected peer identifies the parent.
        self.live.lock().as_ref().is_some_and(|live| !live.peer.is_closed() && live.session != session)
    }

    fn on_update_for_epoch(
        self: &Arc<Self>,
        session: Option<&str>,
        update: &Value,
        epoch: u64,
        limits_generation: u64,
    ) {
        if self.shared.shut_down_since(epoch) {
            return;
        }
        let kind = update.get("sessionUpdate").and_then(Value::as_str).unwrap_or_default();
        let (provider, is_child) = {
            let s = self.state.lock();
            if s.history.conversation.drops_update(session, kind, update) {
                return;
            }
            (s.task.provider.clone(), s.history.conversation.owner(session).is_some())
        };
        let base = self.shared.base_id(&provider);
        if base == "cursor" {
            if !is_child && session.is_some_and(|id| self.is_foreign_session(id)) {
                return;
            }
            if is_child && matches!(kind, "replay_complete" | "notice") {
                return;
            }
            if self.state.lock().history.conversation.orphan_cursor_update(session, kind, update) {
                return;
            }
        }
        if kind == "replay_complete" {
            self.replay_complete.store(true, Ordering::Release);
            self.replay_notify.notify_waiters();
            return;
        }
        if kind == "notice" {
            if !self.replaying.load(Ordering::Acquire)
                && let Some(title) =
                    update.get("title").and_then(Value::as_str).map(str::trim).filter(|t| !t.is_empty())
            {
                let severity = update.get("severity").and_then(Value::as_str).unwrap_or("info").to_owned();
                let description = update
                    .get("description")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|d| !d.is_empty())
                    .map(str::to_owned);
                self.shared.emit(AgentEvent::Notice {
                    task: self.id.clone(),
                    severity,
                    title: title.to_owned(),
                    description,
                });
            }
            return;
        }
        // A subagent's title, settings and usage are its own, not the task's.
        if is_child {
            if kind == "usage_update" {
                self.turn_stats_of(session, update);
            }
            if !SESSION_STATE.contains(&kind) && (!self.replaying.load(Ordering::Acquire) || self.adopts_replay()) {
                self.apply(session, kind, update, epoch);
            }
            return;
        }
        if kind == RETRY_UPDATE {
            if !self.replaying.load(Ordering::Acquire) {
                self.set_retry(retry_of(update, now_ms()));
            }
            return;
        }
        if kind == LIMITS_UPDATE {
            if !self.replaying.load(Ordering::Acquire) {
                if update["signedOut"] == true {
                    if self.shared.clear_limits_if_current(&provider, Some(limits_generation)) {
                        self.shared.paths.catalogs.clear_peer_limits(&self.shared, &provider);
                    }
                } else {
                    self.shared.record_limits(provider, update, limits_generation, None, None);
                }
            }
            return;
        }
        if kind == BACKGROUND_TASKS_UPDATE {
            if !self.replaying.load(Ordering::Acquire) {
                let tasks = update.get("tasks").and_then(Value::as_array).cloned().unwrap_or_default();
                let emptied = self.set_background_tasks(tasks);
                self.finish_turn(None, epoch);
                // The last one finished while the agent is up: the usual delay starts over.
                if emptied {
                    self.release_when_idle();
                }
            }
            return;
        }
        if kind == TOKENS_UPDATE {
            if !self.replaying.load(Ordering::Acquire)
                && let Ok(used) = AgentTokens::deserialize(&update["tokens"])
            {
                let index = {
                    let mut s = self.state.lock();
                    let Some((index, turn)) = s.history.conversation.main.add_turn_tokens(&used) else { return };
                    s.task.stats.tokens = Some(turn);
                    index
                };
                self.mark_dirty([(None, index)]);
                self.persist_soon_for_epoch(epoch);
                self.emit_task();
            }
            return;
        }
        if kind == SUBAGENT_TYPES_UPDATE {
            let types = Vec::<AgentSubagentType>::deserialize(&update["subagentTypes"]).unwrap_or_default();
            self.shared.remember_subagent_types(&provider, &types);
            let previous = std::mem::replace(&mut self.state.lock().task.subagent_types, types.clone());
            if previous != types {
                self.persist_soon_for_epoch(epoch);
                self.emit_task();
            }
            return;
        }
        if kind == SESSION_STATE_UPDATE {
            if !self.replaying.load(Ordering::Acquire) && self.state.lock().session_id.as_deref() == session {
                match update.get("state").and_then(Value::as_str) {
                    Some("running") => self.set_autonomous(true, epoch),
                    Some("idle") => self.set_autonomous(false, epoch),
                    _ => {}
                }
            }
            return;
        }
        if kind == "session_info_update" {
            // OpenCode's `/goal` slash command answers `session/prompt` at once while the goal keeps
            // working in the background. Its goal state tells whether that work is still running.
            if !self.replaying.load(Ordering::Acquire)
                && let Some(goal) = update.get("_meta").and_then(|meta| meta.get("opencode/goal"))
                && self.state.lock().session_id.as_deref() == session
            {
                let running = goal.get("status").and_then(Value::as_str) == Some("active");
                self.set_autonomous(running, epoch);
            }
            let depth = update.pointer("/_meta/hermes/sessionProvenance/compressionDepth").and_then(Value::as_u64);
            if let Some(depth) = depth.and_then(|d| u32::try_from(d).ok()) {
                let changed = {
                    let mut s = self.state.lock();
                    std::mem::replace(&mut s.task.stats.compressions, depth) != depth
                };
                if changed {
                    self.persist_soon_for_epoch(epoch);
                    self.emit_task();
                }
            }
            // The agent's own title for the session replaces the first line of the prompt,
            // unless the user named the task.
            let title = update.get("title").and_then(Value::as_str).map(str::trim).filter(|t| !t.is_empty());
            if let Some(title) = title {
                // Check and write under one lock: a rename landing between them would be lost.
                let mut s = self.state.lock();
                let user_named = update.get("userNamed").and_then(Value::as_bool) == Some(true);
                let flag_changed = user_named && !s.title_renamed;
                // `/rename` names the task the same way the tab does: keep what was showing.
                if user_named && !s.title_renamed && s.auto_title.is_none() {
                    s.auto_title = Some(s.task.title.clone());
                }
                if user_named {
                    s.title_renamed = true;
                }
                if (user_named || !s.title_renamed) && s.task.title != title {
                    s.task.title = title.to_owned();
                    drop(s);
                    self.persist_soon_for_epoch(epoch);
                    self.emit_task();
                } else if flag_changed {
                    drop(s);
                    self.persist_soon_for_epoch(epoch);
                    self.emit_task();
                }
            }
            return;
        }
        // Session state (also while `session/load` replays history).
        let driver = self.live.lock().as_ref().map(|live| live.driver);
        let mut usage_changed = false;
        let task_changed = {
            let mut s = self.state.lock();
            match kind {
                "config_option_update" => {
                    if let Some(options) = update.get("configOptions") {
                        self.merge_session_config(&mut s, options, driver);
                        s.task.model = model_of(&s.task.config).or(s.task.model.take());
                    }
                    true
                }
                "current_mode_update" => {
                    if let Some(mode) = update.get("currentModeId").and_then(Value::as_str) {
                        config::set_mode(&mut s.task.config, mode);
                    }
                    true
                }
                "available_commands_update" => {
                    s.task.commands = config::commands_of(update, &base);
                    true
                }
                "usage_update" => {
                    let next = config::usage_of(update).map(|mut u| {
                        if u.cost.is_none() {
                            u.cost = s.task.usage.as_ref().and_then(|prev| prev.cost.clone());
                        }
                        u
                    });
                    if let Some(next) = next
                        && s.task.usage.as_ref() != Some(&next)
                    {
                        s.task.usage = Some(next);
                        s.usage_revision = s.usage_revision.wrapping_add(1);
                        usage_changed = true;
                    }
                    s.task.stats.turn = s.turn_stats.entry(String::new()).or_default().sample(update, now_ms());
                    true
                }
                "prompt_suggestions_update" => {
                    if self.replaying.load(Ordering::Acquire) {
                        false
                    } else {
                        let next = prompt_suggestions_of(update);
                        let changed = *s.task.prompt_suggestions != next;
                        *s.task.prompt_suggestions = next;
                        changed
                    }
                }
                _ => false,
            }
        };
        if task_changed {
            if matches!(kind, "config_option_update" | "current_mode_update") {
                let next = self.state.lock().snapshot();
                self.shared.review_mode(&self.id, self.shared.reviewed(&next));
            }
            if kind == "prompt_suggestions_update" || self.state.lock().prompt_optimization.is_some() {
                self.emit_task();
                return;
            }
            let (config, commands, model, busy, history_loaded) = {
                let s = self.state.lock();
                (
                    s.task.config.clone(),
                    s.task.commands.clone(),
                    s.task.model.clone().filter(|_| kind == "config_option_update"),
                    s.busy,
                    s.history.is_loaded(),
                )
            };
            self.shared.remember(&provider, Some(&config), Some(&commands), model.as_deref());
            if kind != "usage_update"
                || (usage_changed && !busy && history_loaded && !self.replaying.load(Ordering::Acquire))
            {
                self.persist_soon_for_epoch(epoch);
            }
            self.emit_task();
            if kind == "config_option_update" && !self.replaying.load(Ordering::Acquire) {
                self.apply_late_choices();
            }
            if !self.replaying.load(Ordering::Acquire) && kind == "current_mode_update" {
                self.approve_pending();
            }
            return;
        }
        if self.replaying.load(Ordering::Acquire) {
            if self.adopts_replay() {
                self.apply(session, kind, update, epoch);
            }
            return;
        }
        // Ephemeral one-shot tasks (commit message, prompt optimization) read the last agent
        // entry after the prompt; drop startup banners sent before `session/prompt` (such as
        // pi-acp's context notice) so a failed or empty turn cannot return them as the reply.
        if !self.prompt_sent.load(Ordering::Acquire) && self.state.lock().ephemeral {
            return;
        }
        // The first sign that the agent took the prompt: a stop sent before it is repeated.
        if !self.turn_started.swap(true, Ordering::AcqRel)
            && self.cancel_pending.load(Ordering::Acquire)
            && let Some(live) = self.live.lock().clone()
        {
            let _ = live.peer.notify("session/cancel", json!({ "sessionId": live.session }));
        }
        self.apply(session, kind, update, epoch);
    }

    /// A subagent's own `usage_update`: its turn stats live on its card, keyed by session.
    fn turn_stats_of(self: &Arc<Self>, session: Option<&str>, update: &Value) {
        if self.replaying.load(Ordering::Acquire) {
            return;
        }
        let stats = {
            let mut s = self.state.lock();
            s.turn_stats.entry(session.unwrap_or_default().to_owned()).or_default().sample(update, now_ms())
        };
        if let Some(stats) = stats {
            self.shared.emit(AgentEvent::TurnStats {
                task: self.id.clone(),
                session: session.map(str::to_owned),
                stats: Box::new(stats),
            });
        }
    }

    fn add_subagent_links(&self, params: &mut Value, len: usize) {
        let links = self.state.lock().history.conversation.agent_links(len);
        if !links.is_empty() {
            set_openidea_meta(params, "subagents", Value::Array(links));
        }
    }

    fn adopts_replay(&self) -> bool {
        self.adopting_replay.load(Ordering::Acquire)
    }

    fn apply(self: &Arc<Self>, session: Option<&str>, kind: &str, update: &Value, epoch: u64) {
        // Output again: the retried request went through.
        self.set_retry(None);
        let applied = {
            let mut s = self.state.lock();
            let conversation = &mut s.history.conversation;
            if conversation.drops_update(session, kind, update) {
                return;
            }
            let now = now_ms();
            let applied = if self.replaying.load(Ordering::Acquire) {
                conversation.apply_replayed(session, update, now)
            } else {
                conversation.apply(session, update, now)
            };
            if applied.iter().any(|(owner, index)| {
                let Some(AgentEntry::Tool { kind, status, .. }) = conversation.main.entries.get(*index) else {
                    return false;
                };
                owner.is_none()
                    && may_write_files(kind)
                    && matches!(status, AgentToolStatus::Completed | AgentToolStatus::Failed)
            }) {
                self.preview_requested.notify_one();
            }
            applied
        };
        let asked = kind == "user_question" && !applied.is_empty() && !self.replaying.load(Ordering::Acquire);
        self.mark_dirty(applied);
        // A subagent that stopped working no longer waits for what it asked.
        if kind == "subagent_update"
            && update.pointer("/state/state").and_then(Value::as_str) == Some("idle")
            && let Some(child) = update.get("sessionId").and_then(Value::as_str)
        {
            self.cancel_requests_of(&Some(child.to_owned()));
        }
        // A subagent can start or finish after the turn that started it: nothing else saves it then.
        if kind == "subagent_update" {
            self.persist_subagents_soon_for_epoch(epoch);
        } else if kind == "user_question" {
            self.persist_soon_for_epoch(epoch);
        }
        // The turn goes on without an answer, so the status never says that one is waited for.
        if asked {
            let marked_unread = !std::mem::replace(&mut self.state.lock().task.unread, true);
            if marked_unread {
                self.emit_task();
            }
            self.emit_attention(AgentAttentionReason::Input);
        }
    }

    /// Blocks the calling (blocking-pool) thread until the user answers. `rpc_id` is the
    /// request's JSON-RPC id.
    fn ask_permission(self: &Arc<Self>, params: &Value, rpc_id: Option<Value>, epoch: u64) -> Value {
        // Reject before consulting command policies or the session's automatic approvals.
        if self.shared.shut_down_since(epoch) || {
            let s = self.state.lock();
            s.prompt_optimization.is_some() || s.history.conversation.is_dropped(params["sessionId"].as_str())
        } {
            return json!({ "outcome": { "outcome": "cancelled" } });
        }
        let id = self.next_permission.fetch_add(1, Ordering::Relaxed);
        let (questions, by_index) = asked_questions(params);
        let title = permission_title(params);
        // An agent that answers by index titles its request "Ask user N question(s)"; its
        // first question says what it wants, as the Claude Code adapter titles its own.
        let title =
            if by_index { questions.first().map(|question| question.question.clone()).unwrap_or(title) } else { title };
        let title = self.labelled(params, title);
        let options: Vec<AgentPermissionOption> = params
            .get("options")
            .and_then(Value::as_array)
            .map(|a| {
                a.iter()
                    .filter_map(|o| {
                        Some(AgentPermissionOption {
                            id: o.get("optionId")?.as_str()?.to_owned(),
                            name: o.get("name").and_then(Value::as_str).unwrap_or_default().to_owned(),
                            kind: o.get("kind").and_then(Value::as_str).unwrap_or_default().to_owned(),
                        })
                    })
                    .collect()
            })
            .unwrap_or_default();
        let asked: Vec<String> = questions
            .iter()
            .map(|question| question.answer_key.clone().unwrap_or_else(|| question.question.clone()))
            .collect();
        let command = security::extract_command(params);
        // What the card names as the command: not for a request that grants more than running it.
        let shown = command.as_deref().filter(|_| !security::widens_access(params)).map(shown_command);
        let asked_for = security::explicit_ask(params);
        let explicit = asked_for.is_some();
        let reason =
            asked_for.and_then(|ask| ask["reason"].as_str()).filter(|r| !r.trim().is_empty()).map(str::to_owned);
        let is_judge = self.state.lock().task.batch.as_deref().is_some_and(|b| b.role == AgentBatchRole::Judge);
        if is_judge {
            let reject = options
                .iter()
                .find(|o| o.kind == "reject_once")
                .or_else(|| options.iter().find(|o| o.kind.starts_with("reject")))
                .cloned();
            let _ = self.push_entry(AgentEntry::Permission {
                id,
                title,
                command: shown,
                reason,
                options,
                questions: Vec::new(),
                form: None,
                url_elicitation: None,
                chosen: Some("Denied (read-only judge)".to_owned()),
            });
            return match reject {
                Some(option) => json!({ "outcome": { "outcome": "selected", "optionId": option.id } }),
                None => json!({ "outcome": { "outcome": "cancelled" } }),
            };
        }
        if let Some(hook) = self.shared.security.read().clone()
            && let Some(command) = command.as_deref()
        {
            match security::evaluate_command(command, &hook()) {
                security::PolicyDecision::Blocked(pattern) => {
                    let reject = options.iter().find(|o| o.kind.starts_with("reject")).cloned();
                    let _ = self.push_entry(AgentEntry::Permission {
                        id,
                        title,
                        command: shown.clone(),
                        reason,
                        options,
                        questions: Vec::new(),
                        form: None,
                        url_elicitation: None,
                        chosen: Some(format!("Blocked by policy ({pattern})")),
                    });
                    return match reject {
                        Some(option) => json!({ "outcome": { "outcome": "selected", "optionId": option.id } }),
                        None => json!({ "outcome": { "outcome": "cancelled" } }),
                    };
                }
                security::PolicyDecision::Allowed if !explicit && !security::widens_access(params) => {
                    if let Some(allow) = options
                        .iter()
                        .find(|o| o.kind == "allow_once")
                        .or_else(|| options.iter().find(|o| o.kind.starts_with("allow")))
                    {
                        return json!({ "outcome": { "outcome": "selected", "optionId": allow.id } });
                    }
                }
                security::PolicyDecision::Allowed | security::PolicyDecision::AskUser => {}
            }
        }
        // Short-circuit bypass approvals without recording a permission entry, flashing NeedsInput, or persisting.
        if !self.cancel_pending.load(Ordering::Acquire)
            && !explicit
            && questions.is_empty()
            && let Some(option) = options.iter().find(|o| o.kind == "allow_once")
            && config::bypass_approvals(&self.state.lock().task.config)
        {
            return json!({ "outcome": { "outcome": "selected", "optionId": option.id } });
        }
        let (tx, rx) = std::sync::mpsc::channel();
        let entry = {
            let mut file = self.file.lock();
            if self.shared.shut_down_since(epoch) {
                return json!({ "outcome": { "outcome": "cancelled" } });
            }
            let entry = {
                let mut s = self.state.lock();
                let entry = s.history.conversation.main.push(AgentEntry::Permission {
                    id,
                    title,
                    command: shown,
                    reason,
                    options: options.clone(),
                    questions,
                    form: None,
                    url_elicitation: None,
                    chosen: None,
                });
                let session = s.history.conversation.owner(params.get("sessionId").and_then(Value::as_str));
                self.permissions
                    .lock()
                    .insert(id, PendingRequest { session, rpc_id, elicitation_id: None, explicit, reply: tx });
                s.change_status(AgentStatus::NeedsInput, None);
                entry
            };
            self.saves_asked.fetch_add(1, Ordering::AcqRel);
            self.save_locked(&mut file);
            entry
        };
        self.mark_dirty([(None, entry)]);
        self.emit_task();
        self.approve_pending();
        self.emit_attention_if_input_pending(epoch);

        let wait_started = std::time::Instant::now();
        let answer = rx.recv().ok().flatten();
        let wait_ms = u32::try_from(wait_started.elapsed().as_millis()).unwrap_or(u32::MAX);
        if self.shared.shut_down_since(epoch) {
            return json!({ "outcome": { "outcome": "cancelled" } });
        }
        let answers = answer
            .as_deref()
            .filter(|_| !asked.is_empty())
            .and_then(|reply| serde_json::from_str::<serde_json::Map<String, Value>>(reply).ok());
        let name = match &answers {
            Some(answers) => asked
                .iter()
                .filter_map(|question| answers.get(question))
                .map(|items| match items {
                    Value::Array(items) => items.iter().filter_map(Value::as_str).collect::<Vec<_>>().join(", "),
                    item => item.as_str().unwrap_or_default().to_owned(),
                })
                .collect::<Vec<_>>()
                .join("; "),
            None => answer
                .as_ref()
                .and_then(|reply| options.iter().find(|option| &option.id == reply))
                .map_or_else(|| "Cancelled".to_owned(), |option| option.name.clone()),
        };
        let wait_dirty = params.pointer("/toolCall/toolCallId").and_then(Value::as_str).and_then(|tool_call_id| {
            let mut s = self.state.lock();
            let session = s.history.conversation.owner(params.get("sessionId").and_then(Value::as_str));
            s.history.conversation.record_permission_wait(&session, tool_call_id, wait_ms).map(|i| (session, i))
        });
        self.settle(id, name, epoch);
        if let Some(dirty) = wait_dirty {
            self.mark_dirty([dirty]);
        }
        // An agent that answers by index reads the answers beside the outcome, keyed by
        // question index, with its Submit option chosen; anything less cancels the request.
        if by_index {
            let submit = options.iter().find(|option| option.kind == "allow_once").or_else(|| options.first());
            return match (answers.as_ref(), submit) {
                (Some(answers), Some(submit)) => {
                    let picked: serde_json::Map<String, Value> = asked
                        .iter()
                        .enumerate()
                        .filter_map(|(index, question)| {
                            let items = answers.get(question)?;
                            let answer = match items {
                                Value::Array(items) => {
                                    items.iter().filter_map(Value::as_str).collect::<Vec<_>>().join(", ")
                                }
                                item => item.as_str().unwrap_or_default().to_owned(),
                            };
                            Some((index.to_string(), json!(answer)))
                        })
                        .collect();
                    json!({ "outcome": { "outcome": "selected", "optionId": submit.id }, "answers": picked })
                }
                _ => json!({ "outcome": { "outcome": "cancelled" } }),
            };
        }
        match answer {
            Some(option) => json!({ "outcome": { "outcome": "selected", "optionId": option } }),
            None => json!({ "outcome": { "outcome": "cancelled" } }),
        }
    }

    /// A request from a subagent is answered in the task's conversation, named after the subagent.
    fn labelled(&self, params: &Value, title: String) -> String {
        let session = params.get("sessionId").and_then(Value::as_str);
        match session.and_then(|s| self.state.lock().history.conversation.label(s)) {
            Some(label) => format!("{label}: {title}"),
            None => title,
        }
    }

    /// An agent's elicitation (`elicitation/create` in form or URL mode): asked in the
    /// conversation like a permission request, and answered with its values/consent, declined or
    /// cancelled. Blocks like `ask_permission`.
    fn elicit(
        self: &Arc<Self>,
        params: &Value,
        raw: Option<&[u8]>,
        rpc_id: Option<Value>,
        epoch: u64,
    ) -> Result<Value, String> {
        let mut parsed = elicitation::parse(params)?;
        if let elicitation::Elicitation::Form(form) = &mut parsed
            && let Some(raw) = raw
        {
            elicitation::in_schema_order(form, raw);
        }
        if self.shared.shut_down_since(epoch) || {
            let s = self.state.lock();
            s.prompt_optimization.is_some() || s.history.conversation.is_dropped(params["sessionId"].as_str())
        } {
            return Ok(match &parsed {
                elicitation::Elicitation::Form(form) => elicitation::answer(form, None).0,
                elicitation::Elicitation::Url(_) => elicitation::answer_url(None).0,
            });
        }
        let id = self.next_permission.fetch_add(1, Ordering::Relaxed);
        let message = params.get("message").and_then(Value::as_str).unwrap_or_default().trim().to_owned();
        let questions = match &parsed {
            elicitation::Elicitation::Form(form) => elicitation::questions_of(form, params, &message),
            elicitation::Elicitation::Url(_) => None,
        };
        let (tx, rx) = std::sync::mpsc::channel();
        let entry = {
            let mut file = self.file.lock();
            if self.shared.shut_down_since(epoch) {
                return Ok(match &parsed {
                    elicitation::Elicitation::Form(form) => elicitation::answer(form, None).0,
                    elicitation::Elicitation::Url(_) => elicitation::answer_url(None).0,
                });
            }
            let title = self.labelled(params, message);
            let (form_field, url_field, elicitation_id) = match &parsed {
                elicitation::Elicitation::Form(form) => {
                    (if questions.is_some() { None } else { Some(form.clone()) }, None, None)
                }
                elicitation::Elicitation::Url(url) => (None, Some(url.clone()), Some(url.elicitation_id.clone())),
            };
            let entry = {
                let mut s = self.state.lock();
                let entry = s.history.conversation.main.push(AgentEntry::Permission {
                    id,
                    title,
                    command: None,
                    reason: None,
                    options: elicitation::options(),
                    questions: questions.clone().unwrap_or_default(),
                    form: form_field,
                    url_elicitation: url_field,
                    chosen: None,
                });
                let session = s.history.conversation.owner(params.get("sessionId").and_then(Value::as_str));
                self.permissions
                    .lock()
                    .insert(id, PendingRequest { session, rpc_id, elicitation_id, explicit: false, reply: tx });
                s.change_status(AgentStatus::NeedsInput, None);
                entry
            };
            self.saves_asked.fetch_add(1, Ordering::AcqRel);
            self.save_locked(&mut file);
            entry
        };
        self.mark_dirty([(None, entry)]);
        self.emit_task();
        self.emit_attention_if_input_pending(epoch);
        let mut reply = rx.recv().ok().flatten();
        let (response, chosen) = match &parsed {
            elicitation::Elicitation::Form(form) => {
                if questions.is_some() {
                    reply = elicitation::answer_questions(form, params, reply.as_deref());
                }
                elicitation::answer(form, reply.as_deref())
            }
            elicitation::Elicitation::Url(_) => elicitation::answer_url(reply.as_deref()),
        };
        if self.shared.shut_down_since(epoch) {
            return Ok(response);
        }
        self.settle(id, chosen, epoch);
        Ok(response)
    }

    async fn wait_replay_complete(&self) {
        loop {
            let notified = self.replay_notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if self.replay_complete.load(Ordering::Acquire) {
                return;
            }
            notified.await;
        }
    }

    /// Records the answer to the request; the turn runs on once nothing else waits.
    /// Saved before it returns, which is before the agent is told: a restart after that keeps the answer.
    fn settle(self: &Arc<Self>, request: u32, chosen: String, epoch: u64) {
        let mut file = self.file.lock();
        if self.shared.shut_down_since(epoch) {
            return;
        }
        let (entry, resumed, finished) = {
            let mut s = self.state.lock();
            let mut entry = None;
            let mut finished = false;
            for (i, card) in s.history.conversation.main.entries.iter_mut().enumerate().rev() {
                if let AgentEntry::Permission { id, chosen: answer, .. } = card
                    && *id == request
                {
                    *answer = Some(chosen);
                    entry = Some(i);
                    break;
                }
            }
            let resumed = s.task.status == AgentStatus::NeedsInput && self.permissions.lock().is_empty();
            if resumed {
                // A subagent can still ask after the turn that started it ended.
                if s.busy {
                    s.change_status(AgentStatus::Running, None);
                } else {
                    finished = self.rest(&mut s, None);
                }
            }
            (entry, resumed, finished)
        };
        self.saves_asked.fetch_add(1, Ordering::AcqRel);
        self.save_locked(&mut file);
        drop(file);
        if let Some(entry) = entry {
            self.mark_dirty([(None, entry)]);
        }
        if resumed {
            self.emit_task();
        }
        if finished {
            self.emit_turn_finished();
            self.maybe_spawn_auto_judge(epoch);
        }
    }

    fn approve_pending(&self) {
        let s = self.state.lock();
        if self.cancel_pending.load(Ordering::Acquire) || !config::bypass_approvals(&s.task.config) {
            return;
        }
        let mut pending = self.permissions.lock();
        for entry in s.history.conversation.main.entries.iter().rev() {
            // A request with questions is never satisfied by a bypass: its Submit option
            // would answer with no answers.
            if let AgentEntry::Permission { id, options, questions, chosen: None, .. } = entry
                && questions.is_empty()
                && let Some(option) = options.iter().find(|o| o.kind == "allow_once")
                && pending.get(id).is_some_and(|request| !request.explicit)
                && let Some(request) = pending.remove(id)
            {
                let _ = request.reply.send(Some(option.id.clone()));
            }
        }
    }

    fn cancel_permissions(&self) {
        for (_, request) in self.permissions.lock().drain() {
            let _ = request.reply.send(None);
        }
    }

    /// Answers the open requests of session `session` as cancelled: its work was stopped or ended.
    fn cancel_requests_of(&self, session: &Session) {
        for (_, request) in self.permissions.lock().extract_if(|_, r| &r.session == session) {
            let _ = request.reply.send(None);
        }
    }

    /// Set Ready here because a cancelled request would otherwise set Running while rollback holds the task busy.
    fn cancel_dropped_requests(&self, s: &mut TaskState, cut: usize) -> (HashSet<String>, bool) {
        let dropped = s.history.conversation.subagents_after(cut);
        let mut pending = self.permissions.lock();
        let before = pending.len();
        for (_, request) in pending.extract_if(|_, r| r.session.as_ref().is_some_and(|id| dropped.contains(id))) {
            let _ = request.reply.send(None);
        }
        let resumed = before != 0 && pending.is_empty() && s.task.status == AgentStatus::NeedsInput;
        if resumed {
            s.change_status(AgentStatus::Ready, None);
        }
        (dropped, resumed)
    }

    /// Answers the open request the agent sent with JSON-RPC id `rpc_id` as cancelled: the agent withdrew it.
    fn withdraw(&self, rpc_id: &Value) {
        for (_, request) in self.permissions.lock().extract_if(|_, r| r.rpc_id.as_ref() == Some(rpc_id)) {
            let _ = request.reply.send(None);
        }
    }

    /// Completes any still-pending URL elicitation matching `elicitation_id`.
    /// Unknown or already-settled ids are ignored per the ACP elicitation spec.
    fn complete_elicitation(&self, elicitation_id: &str) {
        for (_, request) in
            self.permissions.lock().extract_if(|_, r| r.elicitation_id.as_deref() == Some(elicitation_id))
        {
            let _ = request.reply.send(Some(elicitation::ACCEPT.to_owned()));
        }
    }

    /// Settles what the task's ended turn left open (see [`Conversation::end_turn`]). Its own
    /// requests are answered as cancelled; a subagent's stay open while the subagent works.
    fn end_turn(&self, s: &mut TaskState, done: Option<f64>) -> Vec<(Session, usize)> {
        let mut pending = self.permissions.lock();
        for (_, request) in pending.extract_if(|_, r| r.session.is_none()) {
            let _ = request.reply.send(None);
        }
        let open: HashSet<u32> = pending.keys().copied().collect();
        drop(pending);
        self.prompt_sent.store(false, Ordering::Release);
        s.history.conversation.end_turn(done, &open)
    }

    fn cancel_explicit(self: &Arc<Self>) {
        let in_turn = {
            let s = self.state.lock();
            if s.busy {
                // Under the lock: the turn's end takes it there before it releases the task.
                self.explicit_stop.store(true, Ordering::Release);
                self.send_now.store(false, Ordering::Release);
            }
            s.busy
        };
        if in_turn || !self.end_subagents(false) {
            self.cancel();
        }
    }

    /// Ends the subagents that go on after the turn, which `session/cancel` leaves at work, with
    /// their session: the next message loads it again. False when there are none, or when the
    /// agent can't load a session.
    fn end_subagents(self: &Arc<Self>, in_turn: bool) -> bool {
        let live = {
            let mut live = self.live.lock();
            let mut s = self.state.lock();
            if s.busy != in_turn || !s.has_child_sessions() {
                return false;
            }
            let Some(live) = live.take_if(|live| live.resumable) else { return false };
            s.waits = None;
            s.idle_since = None;
            if !in_turn {
                self.explicit_stop.store(true, Ordering::Release);
                s.change_status(AgentStatus::Ready, None);
            }
            live
        };
        live.peer.end_children();
        close_live_soon(&self.shared.runtime, live);
        if !in_turn {
            self.persist();
            self.emit_task();
            self.maybe_spawn_auto_judge(self.shared.shutdown_epoch());
        }
        true
    }

    fn cancel(&self) {
        // Also before the turn has started; nothing to stop when idle.
        if self.state.lock().busy {
            self.cancel_pending.store(true, Ordering::Release);
        }
        if let Some(cancel) = self.checkpoint_cancel.lock().as_ref() {
            cancel.cancel();
        }
        self.network_poke.notify_waiters();
        // A subagent that works on keeps its requests until it stops.
        self.cancel_requests_of(&None);
        if let Some(live) = self.live.lock().clone() {
            let _ = live.peer.notify("session/cancel", json!({ "sessionId": live.session }));
        }
    }

    /// Detaches the live session so the caller can send `session/close` before stopping the peer.
    fn take_live_for_close(&self) -> Option<Live> {
        self.cancel_permissions();
        if let Some(cancel) = self.checkpoint_cancel.lock().as_ref() {
            cancel.cancel();
        }
        if let Some(peer) = self.connecting_peer.lock().take() {
            peer.kill();
        }
        let live = self.take_live()?;
        self.state.lock().idle_since = None;
        self.clear_shown_background();
        Some(live)
    }

    /// Archives a task with subagents at work before they end, so that nothing reports it `Ready`.
    fn retire_subagents(&self) {
        let mut s = self.state.lock();
        if s.has_child_sessions() {
            s.change_status(AgentStatus::Archived, None);
        }
    }

    /// Detaches the live session; its subagents end here.
    fn take_live(&self) -> Option<Live> {
        let live = self.live.lock().take()?;
        live.peer.end_children();
        Some(live)
    }

    /// Stops the agent; returns its connection, to wait for its process to exit.
    fn kill(&self) -> Option<acp::Conn> {
        let live = self.take_live_for_close()?;
        live.peer.kill();
        Some(live.peer)
    }
}

/// Sends ACP `session/close` (when supported) with a short bounded timeout, then stops the peer.
async fn close_live(live: Live) -> acp::Conn {
    if live.init.session("close") && !live.peer.is_closed() {
        let close = live.peer.request::<_, Value>("session/close", json!({ "sessionId": live.session }), None);
        let _ = tokio::time::timeout(SESSION_CLOSE_TIMEOUT, close).await;
    }
    live.peer.kill();
    live.peer
}

/// Closes a detached live session in the background from synchronous paths (`archive`).
fn close_live_soon(runtime: &tokio::runtime::Handle, live: Live) {
    if live.init.session("close") && !live.peer.is_closed() {
        runtime.spawn(async move {
            let _ = close_live(live).await;
        });
    } else {
        live.peer.kill();
    }
}

/// Answers the agent's requests on behalf of one task.
struct Client {
    task: Weak<Task>,
    provider_generation: u64,
    /// The connection that sent a delayed update may already have been replaced.
    limits_generation: u64,
    epoch: u64,
    opening_config: Mutex<Option<OpeningConfig>>,
    /// A manual reread must not publish partial entries or clear the original on failure.
    refresh: Mutex<Option<(String, bool, Conversation)>>,
}

/// Config replays belong to the candidate connection until its model and settings are confirmed.
struct OpeningConfig {
    session: String,
    options: Option<Value>,
}

impl Client {
    fn new(task: &Arc<Task>, epoch: u64, opening_session: Option<&str>) -> Arc<Self> {
        Arc::new(Self {
            task: Arc::downgrade(task),
            provider_generation: task.provider_generation.load(Ordering::Acquire),
            limits_generation: task.shared.limits_generation(&task.state.lock().task.provider),
            epoch,
            refresh: Mutex::new(None),
            opening_config: Mutex::new(
                opening_session.map(|id| OpeningConfig { session: id.to_owned(), options: None }),
            ),
        })
    }

    fn active_task(&self) -> Option<Arc<Task>> {
        self.task.upgrade().filter(|task| task.provider_generation.load(Ordering::Acquire) == self.provider_generation)
    }

    fn take_opening_config(&self) -> Option<Value> {
        self.opening_config.lock().as_mut()?.options.take()
    }
}

impl Handler for Client {
    fn on_notification(&self, method: &str, params: Value) {
        if matches!(method, STEER_TAKEN_NOTIFICATION | STEER_DROPPED_NOTIFICATION) {
            if let Some(task) = self.active_task()
                && !task.shared.shut_down_since(self.epoch)
                && let Some(id) = params.get("id").and_then(Value::as_str)
                && task.settle_steer(id, method == STEER_TAKEN_NOTIFICATION)
            {
                task.persist();
            }
            return;
        }
        if method == WARNING_NOTIFICATION {
            if let Some(task) = self.active_task()
                && !task.shared.shut_down_since(self.epoch)
                && let Some(message) = params.get("message").and_then(Value::as_str).filter(|s| !s.trim().is_empty())
            {
                task.push_entry(AgentEntry::Error { message: message.to_owned(), warning: true });
                task.persist_soon_for_epoch(self.epoch);
            }
            return;
        }
        if method == "elicitation/complete" {
            if let Some(task) = self.active_task()
                && !task.shared.shut_down_since(self.epoch)
                && let Some(id) = params.get("elicitationId").and_then(Value::as_str)
            {
                task.complete_elicitation(id);
            }
            return;
        }
        // The agent took a request back: ACP's `$/cancel_request`, or `$/cancelRequest` as a
        // `Peer` sends it (the native drivers' side of their connection).
        let withdrawn = match method {
            "$/cancel_request" => params.get("requestId"),
            "$/cancelRequest" => params.get("id"),
            _ => None,
        };
        if let Some(rpc_id) = withdrawn {
            if let Some(task) = self.active_task() {
                task.withdraw(rpc_id);
            }
            return;
        }
        if method == "session/update"
            && let (Some(task), Some(update)) = (self.active_task(), params.get("update"))
        {
            if task.shared.shut_down_since(self.epoch) {
                return;
            }
            if update.get("sessionUpdate").and_then(Value::as_str) == Some("config_option_update")
                && let Some(opening) = self.opening_config.lock().as_mut()
            {
                if params.get("sessionId").and_then(Value::as_str) == Some(opening.session.as_str()) {
                    opening.options = Some(update.clone());
                }
                return;
            }
            let kind = update["sessionUpdate"].as_str().unwrap_or_default();
            let session = params["sessionId"].as_str();
            if let Some((parent, cursor, history)) = self.refresh.lock().as_mut() {
                let owner = history.owner(session);
                if (session != Some(parent.as_str()) && owner.is_none()) || history.drops_update(session, kind, update)
                {
                    return;
                }
                if *cursor && history.orphan_cursor_update(session, kind, update) {
                    return;
                }
                if kind == "replay_complete" {
                    if owner.is_none() {
                        task.replay_complete.store(true, Ordering::Release);
                        task.replay_notify.notify_waiters();
                    }
                } else {
                    history.apply_replayed(session, update, now_ms());
                }
                return;
            }
            task.on_update_for_epoch(
                params.get("sessionId").and_then(Value::as_str),
                update,
                self.epoch,
                self.limits_generation,
            );
        }
    }

    fn on_request(&self, method: &str, params: Value) -> Result<Value, (i64, String)> {
        let task = self.active_task().ok_or((codes::INTERNAL_ERROR, "task closed".to_owned()))?;
        match method {
            "session/request_permission" => Ok(task.ask_permission(&params, None, self.epoch)),
            "elicitation/create" => {
                task.elicit(&params, None, None, self.epoch).map_err(|e| (codes::INVALID_PARAMS, e))
            }
            _ => Err((codes::METHOD_NOT_FOUND, format!("unsupported method {method}"))),
        }
    }

    fn on_request_raw(&self, method: &str, params: Value, raw: &[u8]) -> Result<Value, (i64, String, Option<Value>)> {
        if !matches!(method, "session/request_permission" | "elicitation/create") {
            return self.on_request_with_data(method, params);
        }
        let task = self.active_task().ok_or((codes::INTERNAL_ERROR, "task closed".to_owned(), None))?;
        let rpc_id = request_id(raw);
        if method == "session/request_permission" {
            return Ok(task.ask_permission(&params, rpc_id, self.epoch));
        }
        task.elicit(&params, Some(raw), rpc_id, self.epoch).map_err(|e| (codes::INVALID_PARAMS, e, None))
    }
}

/// The JSON-RPC id of request `raw`, as the agent sent it.
fn request_id(raw: &[u8]) -> Option<Value> {
    #[derive(Deserialize)]
    struct Request {
        id: Value,
    }
    serde_json::from_slice::<Request>(raw).ok().map(|request| request.id)
}

/// The prompt trimmed, or `None` when there is nothing to send.
fn clean(mut prompt: AgentPrompt) -> Option<AgentPrompt> {
    prompt.text = prompt.text.trim().to_owned();
    (!prompt.text.is_empty() || !prompt.images.is_empty() || !prompt.files.is_empty()).then_some(prompt)
}

fn permission_title(params: &Value) -> String {
    let call = &params["toolCall"];
    let title = call.get("title").and_then(Value::as_str).filter(|t| !t.is_empty());
    if call.get("kind").and_then(Value::as_str) == Some("execute") {
        if let Some(command) = call.pointer("/rawInput/command").and_then(Value::as_str).filter(|c| !c.is_empty()) {
            // Network approvals describe the host rather than approving command execution.
            if !title.is_some_and(|t| t.starts_with("Allow network access to ")) {
                return format!("Run {}", shell_script(command).unwrap_or_else(|| command.to_owned()));
            }
        }
        if title.is_none()
            && let Some(content) = call.get("content").and_then(Value::as_array)
            && let Some(text) = content.iter().find_map(|c| c.pointer("/content/text").and_then(Value::as_str))
        {
            return format!("Run {text}");
        }
    }
    title.unwrap_or("The agent asks for permission").to_owned()
}

/// A command as a permission card shows it: the script of a `<shell> -c <script>` line.
fn shown_command(command: &str) -> String {
    shell_script(command).unwrap_or_else(|| command.to_owned())
}

/// The script of a `<shell> -c <quoted script>` command line, when the whole line is exactly that.
pub(crate) fn shell_script(command: &str) -> Option<String> {
    let command = command.trim();
    if let Some(script) = powershell_script(command) {
        return Some(script);
    }
    let (shell, rest) = command.split_once(' ')?;
    if !matches!(shell.rsplit('/').next(), Some("sh" | "bash" | "zsh")) {
        return None;
    }
    let quoted = rest.strip_prefix("-lc ").or_else(|| rest.strip_prefix("-c "))?;
    let mut out = String::new();
    let mut chars = quoted.chars();
    // Adjacent quoted words, e.g. 'a'\''b' or "a \"b\"".
    while let Some(c) = chars.next() {
        match c {
            '\'' => loop {
                match chars.next()? {
                    '\'' => break,
                    c => out.push(c),
                }
            },
            '"' => loop {
                match chars.next()? {
                    '"' => break,
                    '\\' => match chars.next()? {
                        c @ ('"' | '\\' | '$' | '`') => out.push(c),
                        '\n' => {}
                        c => {
                            out.push('\\');
                            out.push(c);
                        }
                    },
                    c => out.push(c),
                }
            },
            '\\' => out.push(chars.next()?),
            _ => return None,
        }
    }
    Some(out)
}

/// Whether a program is PowerShell, from its name or the last part of its path.
fn is_powershell_program(program: &str) -> bool {
    let base = program.rsplit(['/', '\\']).next().unwrap_or(program).to_ascii_lowercase();
    let base = base.strip_suffix(".exe").unwrap_or(&base);
    matches!(base, "pwsh" | "powershell")
}

/// The program and the rest of a command line. A quoted program ends at its closing quote; an
/// unquoted Windows path with spaces ends at its `.exe`.
fn command_program(command: &str) -> Option<(&str, &str)> {
    if let Some(quoted) = command.strip_prefix('"') {
        let end = quoted.find('"')?;
        return Some((&quoted[..end], &quoted[end + 1..]));
    }
    let end = command.find(char::is_whitespace).unwrap_or(command.len());
    if is_powershell_program(&command[..end]) {
        return Some((&command[..end], &command[end..]));
    }
    let drive_path = matches!(command.as_bytes(), [drive, b':', b'\\' | b'/', ..] if drive.is_ascii_alphabetic());
    if !drive_path && !command.starts_with("\\\\") {
        return None;
    }
    let lower = command.to_ascii_lowercase();
    let mut from = 0;
    while let Some(offset) = lower[from..].find(".exe") {
        let end = from + offset + 4;
        if command[end..].starts_with(char::is_whitespace) && is_powershell_program(&command[..end]) {
            return Some((&command[..end], &command[end..]));
        }
        from = end;
    }
    None
}

/// One whitespace-delimited argument; a double-quoted word loses its quotes. `\"` inside it is a
/// literal quote (Windows command-line quoting), so paths keep their backslashes.
fn command_word(text: &str) -> Option<(String, &str)> {
    let text = text.trim_start();
    if text.is_empty() {
        return None;
    }
    let Some(quoted) = text.strip_prefix('"') else {
        let end = text.find(char::is_whitespace).unwrap_or(text.len());
        return Some((text[..end].to_owned(), &text[end..]));
    };
    let mut out = String::new();
    let mut slashes = 0usize;
    for (i, c) in quoted.char_indices() {
        if c == '\\' {
            slashes += 1;
            continue;
        }
        if c == '"' {
            if slashes % 2 == 1 {
                out.push_str(&"\\".repeat(slashes / 2));
                out.push('"');
                slashes = 0;
                continue;
            }
            out.push_str(&"\\".repeat(slashes / 2));
            return Some((out, &quoted[i + 1..]));
        }
        if slashes > 0 {
            out.push_str(&"\\".repeat(slashes));
            slashes = 0;
        }
        out.push(c);
    }
    None
}

/// A PowerShell script written as one quoted literal: `'...'` (a doubled `''` is one quote) or
/// `"..."` (Windows command-line `\"` and PowerShell `""` both give a quote). Anything after the
/// literal other than whitespace means the line is not a plain wrapper and stays as it is.
fn script_literal(text: &str) -> Option<String> {
    let quote = text.chars().next()?;
    if quote != '\'' && quote != '"' {
        return None;
    }
    let body = &text[1..];
    let mut out = String::new();
    let mut slashes = 0usize;
    let mut pos = 0usize;
    while pos < body.len() {
        let c = body[pos..].chars().next()?;
        let next = pos + c.len_utf8();
        if quote == '"' && c == '\\' {
            slashes += 1;
            pos = next;
            continue;
        }
        if c == quote {
            if quote == '"' && slashes % 2 == 1 {
                out.push_str(&"\\".repeat(slashes / 2));
                out.push('"');
                slashes = 0;
                pos = next;
                continue;
            }
            if slashes > 0 {
                out.push_str(&"\\".repeat(slashes / 2));
                slashes = 0;
            }
            if body[next..].starts_with(quote) {
                out.push(quote);
                pos = next + quote.len_utf8();
                continue;
            }
            return text[1 + next..].trim().is_empty().then_some(out);
        }
        if slashes > 0 {
            out.push_str(&"\\".repeat(slashes));
            slashes = 0;
        }
        out.push(c);
        pos = next;
    }
    None
}

/// The script of a PowerShell line: `pwsh(.exe)` / `powershell(.exe)`, its path quoted or ending
/// at `.exe`, flags such as `-NoProfile` or `-ExecutionPolicy Bypass`, then `-Command` / `-c`
/// and one quoted script. `-File` and `-EncodedCommand` lines are left alone.
fn powershell_script(command: &str) -> Option<String> {
    let (program, rest) = command_program(command)?;
    if !is_powershell_program(program) {
        return None;
    }
    let mut rest = rest.trim_start();
    loop {
        let (flag, after) = command_word(rest)?;
        let flag = flag.to_ascii_lowercase();
        if flag == "-command" || flag == "-c" {
            return script_literal(after.trim_start());
        }
        if flag.len() < 2 || !flag.starts_with('-') || !flag[1..].chars().all(|c| c.is_ascii_alphabetic()) {
            return None;
        }
        if matches!(flag.as_str(), "-file" | "-encodedcommand" | "-e" | "-ec" | "-enc" | "-f") {
            return None;
        }
        rest = after.trim_start();
        // PowerShell parameters that take a value, which is not the command.
        if matches!(
            flag.as_str(),
            "-executionpolicy"
                | "-windowstyle"
                | "-inputformat"
                | "-outputformat"
                | "-version"
                | "-configurationname"
                | "-custompipename"
                | "-workingdirectory"
                | "-psconsolefile"
                | "-settingsfile"
        ) {
            let (_value, after) = command_word(rest)?;
            rest = after.trim_start();
        }
    }
}

/// The questions a permission request asks, and whether they answer by question index.
/// The Claude Code adapter carries them as `_meta.questions`, answered as the option id;
/// Qwen Code (ACP) as `_meta.qwenQuestions`, answered with `answers` keyed by index beside
/// the id of its Submit option.
fn asked_questions(params: &Value) -> (Vec<AgentQuestion>, bool) {
    for (pointer, by_index) in [("/toolCall/_meta/questions", false), ("/toolCall/_meta/qwenQuestions", true)] {
        if let Some(questions) = params
            .pointer(pointer)
            .and_then(|questions| serde_json::from_value::<Vec<AgentQuestion>>(questions.clone()).ok())
            .filter(|questions| !questions.is_empty())
        {
            return (questions, by_index);
        }
    }
    (Vec::new(), false)
}

/// Capability flags that govern inline file encoding for a connected agent.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
struct PrepareOptions {
    embedded: bool,
    audio: bool,
    documents: bool,
}

/// Inline representation prepared for a referenced file when the agent supports it.
#[derive(Clone, Debug, PartialEq, Eq)]
enum PreparedInline {
    Text(String),
    Audio { mime_type: &'static str, data: String },
    Blob { mime_type: &'static str, data: String },
}

/// On-disk metadata and optional inline payload gathered for a referenced file.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
struct PreparedFile {
    inline: Option<PreparedInline>,
    mime_type: Option<&'static str>,
    size: Option<u64>,
    staged_path: Option<PathBuf>,
    readonly_snapshot: bool,
}

/// ACP content blocks, with text and inline images in prompt order. File references and
/// attachments without an inline label follow the prompt.
fn blocks(prompt: &AgentPrompt, prepared: &[PreparedFile], editor: Option<String>) -> Vec<Value> {
    let mut out = Vec::new();
    let mut inline: HashMap<_, _> =
        prompt.images.iter().filter_map(|image| Some((image.inline_number?, image))).collect();
    let mut start = 0;
    const LABEL: &str = "[Image #";
    if !inline.is_empty() {
        for (at, _) in prompt.text.match_indices(LABEL) {
            let digits_start = at + LABEL.len();
            let tail = &prompt.text[digits_start..];
            let count = tail.bytes().take(10).take_while(u8::is_ascii_digit).count();
            if tail.starts_with('0') || tail.as_bytes().get(count) != Some(&b']') {
                continue;
            }
            let Ok(number) = tail[..count].parse::<u32>() else { continue };
            let Some(image) = inline.remove(&number) else { continue };
            if at > start {
                out.push(json!({ "type": "text", "text": &prompt.text[start..at] }));
            }
            let mut block = images::content(image);
            block["_meta"] = json!({ "openideaImageNumber": number });
            out.push(block);
            start = digits_start + count + 1;
        }
    }
    if start < prompt.text.len() {
        out.push(json!({ "type": "text", "text": &prompt.text[start..] }));
    }
    // After the message, so the agent reads the question first and the hint as its setting.
    if let Some(text) = editor {
        out.push(json!({
            "type": "text",
            "text": format!("<ide-context>\n{text}\n</ide-context>"),
            "_meta": { "openidea": { "editorContext": true } },
        }));
    }
    let mut readonly_notes = Vec::new();
    for (i, f) in prompt.files.iter().enumerate() {
        let file = prepared.get(i);
        let effective = file.and_then(|p| p.staged_path.as_deref()).unwrap_or(&f.0);
        let uri = file_uri(effective);
        let mime_type = match file {
            Some(p) => p.mime_type,
            None => mime_type_for_path(effective),
        };
        let is_readonly_snapshot = file.is_some_and(|p| p.readonly_snapshot);
        out.push(match file.and_then(|p| p.inline.as_ref()) {
            Some(PreparedInline::Text(text)) => {
                let mut resource = json!({ "uri": uri, "text": text });
                if let Some(mime) = mime_type {
                    resource["mimeType"] = json!(mime);
                }
                if is_readonly_snapshot {
                    readonly_notes.push(ide_core::ipc_path::to_ipc(effective));
                }
                json!({ "type": "resource", "resource": resource })
            }
            Some(PreparedInline::Audio { mime_type, data }) => {
                json!({ "type": "audio", "mimeType": mime_type, "data": data })
            }
            Some(PreparedInline::Blob { mime_type, data }) => {
                json!({ "type": "resource", "resource": { "uri": uri, "mimeType": mime_type, "blob": data } })
            }
            None => {
                let mut link = json!({ "type": "resource_link", "uri": uri, "name": file_name(&f.0) });
                if let Some(mime) = mime_type {
                    link["mimeType"] = json!(mime);
                }
                if let Some(size) = file.and_then(|p| p.size) {
                    link["size"] = json!(size);
                }
                if is_readonly_snapshot {
                    readonly_notes.push(ide_core::ipc_path::to_ipc(effective));
                }
                link
            }
        });
    }
    if !readonly_notes.is_empty() {
        let lines: Vec<String> = readonly_notes
            .into_iter()
            .map(|p| {
                let safe: String = p
                    .chars()
                    .flat_map(|c| match c {
                        '<' => "&lt;".chars().collect::<Vec<_>>(),
                        '>' => "&gt;".chars().collect(),
                        '&' => "&amp;".chars().collect(),
                        c if c.is_control() => vec!['\u{FFFD}'],
                        c => vec![c],
                    })
                    .collect();
                format!("Read-only attached file snapshot (do not edit): {safe}")
            })
            .collect();
        out.push(json!({
            "type": "text",
            "text": format!("<ide-context>\n{}\n</ide-context>", lines.join("\n")),
            "_meta": { "openidea": { "stagedAttachments": true } },
        }));
    }
    out.extend(prompt.images.iter().filter(|i| i.inline_number.is_none()).map(images::content));
    out
}

/// Leave slash commands alone. A path such as `/tmp/x.rs` is not a command.
fn prompt_editor(prompt: &AgentPrompt) -> Option<EditorContext> {
    let editor = prompt.editor.as_ref()?;
    if editor.path.0.components().any(|c| c == std::path::Component::ParentDir) {
        return None;
    }
    let first = prompt.text.split_whitespace().next().unwrap_or_default();
    let command = first.strip_prefix('/').is_some_and(|word| {
        word.starts_with(|c: char| c.is_ascii_alphabetic())
            && word.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | ':' | '.' | '-'))
    });
    (!command).then(|| editor.clone())
}

/// What the `<ide-context>` block says about the open file. The path is the one the agent
/// can use from its working folder: a task in a worktree works on a copy of the project, so
/// the file is named by its place in that copy, and when the copy lacks it the project's
/// file is named with a note, so the agent doesn't look for it in the worktree.
fn editor_context_text(editor: &EditorContext, cwd: &Path, project_root: Option<&Path>) -> String {
    let shown = |p: &Path| ide_core::ipc_path::to_ipc(p);
    let path = &editor.path.0;
    let place = if let Ok(rel) = path.strip_prefix(cwd) {
        shown(rel)
    } else if let Some(rel) = project_root.and_then(|root| path.strip_prefix(root).ok()) {
        if cwd.join(rel).is_file() { shown(rel) } else { format!("{} (in the main checkout)", shown(rel)) }
    } else {
        shown(path)
    };
    // The path is text a repository's author chose: it must not end the block or start a line.
    let place: String = place
        .chars()
        .flat_map(|c| match c {
            '<' => "&lt;".chars().collect::<Vec<_>>(),
            '>' => "&gt;".chars().collect(),
            '&' => "&amp;".chars().collect(),
            c if c.is_control() => vec!['\u{FFFD}'],
            c => vec![c],
        })
        .collect();
    let dirty = if editor.dirty { " (unsaved changes)" } else { "" };
    if editor.visible {
        format!("The user has {place} open in the editor{dirty}.")
    } else {
        format!("The user last had {place} open in the editor{dirty}; another tab is shown now.")
    }
}

/// MIME type inferred from a path's extension for ACP `resource_link` / `resource` metadata.
pub(crate) fn mime_type_for_path(path: &Path) -> Option<&'static str> {
    let ext = path.extension()?.to_str()?.to_ascii_lowercase();
    Some(match ext.as_str() {
        // Documents
        "pdf" => "application/pdf",
        "doc" => "application/msword",
        "docx" => "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "odt" => "application/vnd.oasis.opendocument.text",
        "rtf" => "application/rtf",
        "xls" => "application/vnd.ms-excel",
        "xlsx" => "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "ppt" => "application/vnd.ms-powerpoint",
        "pptx" => "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        // Structured & plain text
        "md" | "markdown" | "mdx" => "text/markdown",
        "csv" => "text/csv",
        "tsv" => "text/tab-separated-values",
        "txt" | "log" => "text/plain",
        "json" | "jsonc" | "jsonl" => "application/json",
        "xml" => "application/xml",
        "yaml" | "yml" => "application/yaml",
        "toml" => "application/toml",
        "html" | "htm" => "text/html",
        "css" => "text/css",
        "sql" => "application/sql",
        // Source code
        "rs" => "text/x-rust",
        "ts" | "tsx" => "text/typescript",
        "js" | "jsx" | "mjs" | "cjs" => "text/javascript",
        "py" => "text/x-python",
        "java" => "text/x-java-source",
        "kt" | "kts" => "text/x-kotlin",
        "go" => "text/x-go",
        "c" | "h" => "text/x-c",
        "cpp" | "cc" | "cxx" | "hpp" => "text/x-c++",
        "cs" => "text/x-csharp",
        "rb" => "text/x-ruby",
        "php" => "text/x-php",
        "swift" => "text/x-swift",
        "sh" | "bash" | "zsh" => "text/x-shellscript",
        // Images
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "bmp" => "image/bmp",
        "svg" => "image/svg+xml",
        "avif" => "image/avif",
        "heic" => "image/heic",
        "heif" => "image/heif",
        "tif" | "tiff" => "image/tiff",
        "ico" => "image/x-icon",
        // Audio
        "wav" => "audio/wav",
        "mp3" => "audio/mpeg",
        "m4a" => "audio/mp4",
        "aac" => "audio/aac",
        "ogg" | "oga" => "audio/ogg",
        "opus" => "audio/opus",
        "flac" => "audio/flac",
        "weba" => "audio/webm",
        // Video
        "mp4" | "m4v" => "video/mp4",
        "mov" => "video/quicktime",
        "webm" => "video/webm",
        "mkv" => "video/x-matroska",
        "avi" => "video/x-msvideo",
        // Archives
        "zip" => "application/zip",
        "gz" => "application/gzip",
        "tar" => "application/x-tar",
        "7z" => "application/x-7z-compressed",
        _ => return None,
    })
}

fn is_non_text_mime(mime: &str) -> bool {
    mime == "application/pdf"
        || mime == "application/msword"
        || mime == "application/rtf"
        || mime == "application/zip"
        || mime == "application/gzip"
        || mime == "application/x-tar"
        || mime == "application/x-7z-compressed"
        || mime.starts_with("application/vnd.")
        || (mime.starts_with("image/") && mime != "image/svg+xml")
        || mime.starts_with("audio/")
        || mime.starts_with("video/")
}

/// Metadata (MIME type, size) and capability-gated inline representation for a referenced file.
fn prepare_file(path: &Path, options: PrepareOptions) -> PreparedFile {
    let mime_type = mime_type_for_path(path);
    let Ok(meta) = std::fs::metadata(path) else {
        return PreparedFile { mime_type, ..PreparedFile::default() };
    };
    if !meta.is_file() {
        return PreparedFile::default();
    }
    let size = Some(meta.len());
    let inline = if options.audio
        && let Some(mime) = mime_type.filter(|m| m.starts_with("audio/"))
        && meta.len() <= MAX_AUDIO_INLINE_BYTES
    {
        std::fs::read(path).ok().filter(|b| !b.is_empty()).map(|bytes| PreparedInline::Audio {
            mime_type: mime,
            data: base64::Engine::encode(&base64::engine::general_purpose::STANDARD, bytes),
        })
    } else if options.documents && mime_type == Some("application/pdf") && meta.len() <= MAX_DOCUMENT_INLINE_BYTES {
        std::fs::read(path).ok().filter(|b| !b.is_empty()).map(|bytes| PreparedInline::Blob {
            mime_type: "application/pdf",
            data: base64::Engine::encode(&base64::engine::general_purpose::STANDARD, bytes),
        })
    } else if options.embedded && meta.len() <= MAX_EMBED && !mime_type.is_some_and(is_non_text_mime) {
        std::fs::read(path).ok().and_then(|bytes| String::from_utf8(bytes).ok()).map(PreparedInline::Text)
    } else {
        None
    };
    PreparedFile { inline, mime_type, size, staged_path: None, readonly_snapshot: false }
}

/// Resolves a prompt file against workspace roots and stages external files as read-only copies.
fn prepare_prompt_file(
    path: &Path,
    options: PrepareOptions,
    workspace_roots: &[PathBuf],
    stage_roots: &[PathBuf],
    task_stage_dir: &Path,
) -> PreparedFile {
    if attachments::is_within_any(path, stage_roots) {
        let mut prepared = prepare_file(path, options);
        prepared.readonly_snapshot = true;
        return prepared;
    }
    // An agent can't read inside an archive, even one of the project's.
    if attachments::is_within_any(path, workspace_roots) && !ide_vfs::is_archive_path(path) {
        return prepare_file(path, options);
    }
    if let Ok(staged) = attachments::stage_external_file(task_stage_dir, path, workspace_roots) {
        let mut prepared = prepare_file(&staged.path, options);
        prepared.staged_path = Some(staged.path);
        prepared.readonly_snapshot = true;
        return prepared;
    }
    prepare_file(path, options)
}

/// A task file from before a field existed, with that field's empty value.
fn upgrade(mut file: Value) -> Value {
    // Older imports kept their external title and had no local title or checkout baseline.
    let legacy_import = file["sessionId"].is_string()
        && file["titleRenamed"] == true
        && file["autoTitle"].is_null()
        && file["pendingNativeFork"].is_null()
        && file["before"].is_null()
        && file["task"]["batch"].is_null()
        && file["task"]["automation"].is_null()
        && file["task"]["swarm"].is_null()
        && file["task"]["remote"].is_null()
        && file["task"]["isolation"] == "local";
    if let Some(task) = file.get_mut("task").and_then(Value::as_object_mut) {
        task.entry("imported").or_insert(Value::Bool(legacy_import));
        for (key, empty) in [
            ("config", json!([])),
            ("commands", json!([])),
            ("usage", Value::Null),
            ("queue", json!([])),
            ("mcpOverrides", json!({})),
        ] {
            task.entry(key).or_insert(empty);
        }
    }
    for entry in file.get_mut("entries").and_then(Value::as_array_mut).into_iter().flatten() {
        upgrade_entry(entry);
    }
    file
}

/// Fills in what an entry saved by an earlier version leaves out.
fn upgrade_entry(entry: &mut Value) {
    if entry.get("type").and_then(Value::as_str) == Some("user")
        && let Some(e) = entry.as_object_mut()
    {
        e.entry("attachments").or_insert(json!([]));
    }
}

enum NetworkWaitOutcome {
    Recovered { forced: bool },
    Expired,
    Cancelled,
    ShutDown,
}

/// Why a turn failed.
struct Failure {
    message: String,
    /// The usage limit was reached: `Some(when it resets, if known)`.
    limit: Option<Option<f64>>,
    /// Failed due to a transient outbound network / transport error.
    network: bool,
}

impl From<String> for Failure {
    fn from(message: String) -> Self {
        let lower = message.to_lowercase();
        let network = is_transient_network_text(&lower);
        Self { message, limit: None, network }
    }
}

pub(crate) fn is_transient_network_error(e: &RpcError) -> bool {
    let RpcError::Server { code, message, data } = e else { return false };
    if acp::auth_required(*code, message) || usage_limit(e).is_some() {
        return false;
    }
    if let Some(d) = data.as_ref()
        && (d.pointer("/openidea/network").and_then(Value::as_bool) == Some(true)
            || d.get("failureKind").and_then(Value::as_str) == Some("transport"))
    {
        return true;
    }
    let full = with_details(message.clone(), data.as_ref()).to_lowercase();
    is_transient_network_text(&full)
}

pub(crate) fn is_transient_network_text(lower: &str) -> bool {
    if ["400", "401", "403", "404", "422", "bad request", "unauthorized", "forbidden", "invalid model"]
        .iter()
        .any(|k| lower.contains(k))
    {
        return false;
    }
    [
        "network error",
        "network is unreachable",
        "connection reset",
        "connection refused",
        "connection closed",
        "connection timed out",
        "tls handshake",
        "enotfound",
        "eai_again",
        "econnreset",
        "econnrefused",
        "etimedout",
        "ehostunreach",
        "enetunreach",
        "temporary failure in name resolution",
        "failed to lookup address",
        "failed to connect",
        "transport error",
        "502 bad gateway",
        "503 service unavailable",
        "504 gateway timeout",
    ]
    .iter()
    .any(|k| lower.contains(k))
}

fn default_network_probe(provider: &str) -> bool {
    use std::net::{TcpStream, ToSocketAddrs};

    let timeout = Duration::from_secs(3);
    for key in ["HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy", "HTTP_PROXY", "http_proxy"] {
        if let Ok(raw) = std::env::var(key)
            && let Some(host_port) = proxy_host_port(&raw)
        {
            return tcp_reachable(&host_port, timeout);
        }
    }
    let targets: &[&str] = match provider {
        "copilot" => &["api.githubcopilot.com:443", "github.com:443"],
        "claude" | "claude-acp" => &["api.anthropic.com:443"],
        "codex" | "codex-acp" => &["api.openai.com:443"],
        _ => &["github.com:443", "1.1.1.1:443"],
    };
    fn tcp_reachable(target: &str, timeout: Duration) -> bool {
        let Ok(addrs) = target.to_socket_addrs() else { return false };
        for addr in addrs.take(3) {
            if TcpStream::connect_timeout(&addr, timeout).is_ok() {
                return true;
            }
        }
        false
    }
    targets.iter().any(|t| tcp_reachable(t, timeout))
}

fn proxy_host_port(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let without_scheme = trimmed.split_once("://").map_or(trimmed, |(_, rest)| rest);
    let authority = without_scheme.split('/').next()?;
    let host_port = authority.rsplit_once('@').map_or(authority, |(_, hp)| hp);
    if host_port.is_empty() {
        return None;
    }
    if host_port.contains(':') { Some(host_port.to_owned()) } else { Some(format!("{host_port}:80")) }
}

/// The `Error: RetriableError: …` line Cursor streamed at the end of `text`, if any.
fn cursor_error_line(text: &str) -> Option<&str> {
    let text = text.trim();
    let start = text.rfind(CURSOR_RETRIABLE_ERROR)?;
    let line = &text[start..];
    ((start == 0 || text[..start].ends_with('\n')) && !line.contains('\n')).then_some(line)
}

/// The last prompt's text and images when nothing but failures followed it: no reply, thought,
/// tool call or plan. The agent may not have recorded such a prompt (the session existed, but
/// the request failed before the agent saved the turn), so a retry sends it again instead of
/// asking the agent to continue from a turn it never saw.
fn unanswered_prompt(entries: &[AgentEntry]) -> Option<(String, Vec<AgentImage>)> {
    let i = entries.iter().rposition(|e| matches!(e, AgentEntry::User { steered: false, .. }))?;
    let quiet = entries[i + 1..].iter().all(|e| match e {
        AgentEntry::Agent { text, .. } => text.trim().is_empty() || cursor_error_line(text) == Some(text.trim()),
        AgentEntry::Error { .. } => true,
        _ => false,
    });
    match &entries[i] {
        AgentEntry::User { text, images, .. } if quiet => Some((text.clone(), images.clone())),
        _ => None,
    }
}

/// What an automatic retry sends: the same prompt when its turn produced nothing (`quiet`),
/// otherwise a request to continue the interrupted turn.
fn retry_prompt(prompt: AgentPrompt, quiet: bool, reason: InterruptionReason) -> AgentPrompt {
    if quiet {
        // A provider switch or swarm promotion it asked for has already happened.
        AgentPrompt { target_provider: None, target_config: Vec::new(), swarm: false, ..prompt }
    } else {
        continuation_prompt_for(reason)
    }
}

fn continuation_prompt_for(reason: InterruptionReason) -> AgentPrompt {
    let cause = match reason {
        InterruptionReason::WindowClose => "the project window was closed",
        InterruptionReason::Quit => "OpenIDEA quit",
        InterruptionReason::Restart => "OpenIDEA restarted",
        InterruptionReason::BackendUpgrade => "the OpenIDEA backend upgraded",
        InterruptionReason::BackendStop => "the OpenIDEA backend stopped",
        InterruptionReason::UnexpectedExit => "OpenIDEA exited unexpectedly",
        InterruptionReason::NetworkTimeout => "the network connection dropped",
        InterruptionReason::CursorCapacity => "Cursor reported a capacity limit",
    };
    AgentPrompt {
        target_provider: None,
        target_config: Vec::new(),
        swarm: false,
        text: format!(
            "The previous turn was interrupted because {cause}. Inspect the current workspace and git state before repeating any side-effecting commands, then continue from where you left off."
        ),
        files: Vec::new(),
        images: Vec::new(),
        editor: None,
    }
}

pub(crate) fn is_usage_limit_text(text: &str) -> bool {
    let m = text.to_lowercase();
    ["usage limit", "rate limit", "rate_limit", "quota", "too many requests", "429"].iter().any(|k| m.contains(k))
}

/// Whether `e` reports a usage or rate limit, and when it resets: as native agents report
/// it (`data.openidea.usageLimit.resetsAtMs`), or as ACP agents word it.
pub(crate) fn usage_limit(e: &RpcError) -> Option<Option<f64>> {
    let RpcError::Server { message, data, .. } = e else { return None };
    if let Some(limit) = data.as_ref().and_then(|d| d.pointer("/openidea/usageLimit")) {
        return Some(limit.get("resetsAtMs").and_then(Value::as_f64));
    }
    is_usage_limit_text(message).then_some(None)
}

/// An error's message with the detail ACP agents put in `data` (`{"details": …}` or a string):
/// generic codes such as "Internal error" say nothing without it.
pub(crate) fn with_details(message: String, data: Option<&Value>) -> String {
    let details = match data {
        Some(Value::String(text)) => text.as_str(),
        Some(data) => data.get("details").and_then(Value::as_str).unwrap_or_default(),
        None => "",
    }
    .trim();
    if details.is_empty() || message.contains(details) {
        message
    } else if message.trim().is_empty() {
        details.to_owned()
    } else {
        format!("{message}: {details}")
    }
}

pub(crate) fn client_info() -> Value {
    json!({ "name": "OpenIDEA", "version": env!("CARGO_PKG_VERSION") })
}

/// What the agent said it can do, and whether it takes embedded files.
fn shown_background(tasks: &[Value], known: &[AgentBackgroundTask]) -> Vec<AgentBackgroundTask> {
    let now = now_ms();
    tasks
        .iter()
        .filter_map(|task| {
            let id = task.get("task_id")?.as_str()?.to_owned();
            let started_ms = known.iter().find(|seen| seen.id == id).map_or(now, |seen| seen.started_ms);
            let text = |key: &str| task.get(key).and_then(Value::as_str).unwrap_or_default().to_owned();
            Some(AgentBackgroundTask {
                id,
                kind: text("task_type"),
                description: text("description"),
                started_ms,
                has_output: task.get(OUTPUT_PATH).is_some(),
            })
        })
        .collect()
}

/// The method that adds a message to the running turn: OpenIDEA's own, or the
/// `_session/steering` extension an agent advertises in the response's top-level `_meta`
/// (OMP).
/// Whether the agent's steer reply may say the message waits for it, with `_openidea/steer_taken`
/// or `_openidea/steer_dropped` naming the request's `id` later.
fn steer_waits(init: &acp::Negotiated) -> bool {
    init.meta("/openidea/steerWaits").and_then(Value::as_bool) == Some(true)
}

fn steer_method(init: &acp::Negotiated) -> Option<&'static str> {
    let supported = |v: Option<&Value>| v.and_then(Value::as_bool) == Some(true);
    if supported(init.meta("/openidea/steer")) {
        Some("_openidea/steer")
    } else if supported(init.meta.as_ref().and_then(|m| m.pointer("/steering/supported"))) {
        Some("_session/steering")
    } else {
        None
    }
}

fn capabilities_of(init: &acp::Negotiated) -> (AgentCapabilities, bool) {
    let meta = |p: &str| init.meta(p).and_then(Value::as_bool) == Some(true);
    let capabilities = AgentCapabilities {
        images: init.prompt("image"),
        fork: init.session("fork"),
        rollback: meta("/openidea/rollback"),
        steer: steer_method(init).is_some(),
        background_tasks: meta("/openidea/backgroundTasks"),
        context_usage: meta("/openidea/contextUsage"),
        usage_limits: false,
        audio: init.prompt("audio"),
        documents: init.prompt("documents") || meta("/openidea/documents"),
    };
    (capabilities, init.prompt("embeddedContext"))
}

/// Every task can fork and roll back: natively when the agent supports it, or by continuing in
/// a fresh session with handoff context otherwise. `Live.capabilities` keeps the agent's native
/// support so backend operations choose the right path.
fn task_capabilities(mut capabilities: AgentCapabilities) -> AgentCapabilities {
    capabilities.fork = true;
    capabilities.rollback = true;
    capabilities
}

/// Initial `configOptions` entries for ACP session setup requests when the agent advertises
/// `sessionCapabilities.options` / `capabilities.session.options`.
fn initial_config_options(wanted: &[AgentConfigChoice], known: &[AgentConfigOption]) -> Vec<Value> {
    let mut ordered: Vec<&AgentConfigChoice> = Vec::new();
    for choice in wanted {
        if config::is_client_approval(&choice.id) {
            continue;
        }
        if let Some(option) = known.iter().find(|o| o.id == choice.id)
            && option.via != AgentConfigVia::Option
        {
            continue;
        }
        if let Some(existing) = ordered.iter_mut().find(|c| c.id == choice.id) {
            *existing = choice;
        } else {
            ordered.push(choice);
        }
    }
    ordered.sort_by_key(|c| match known.iter().find(|o| o.id == c.id) {
        Some(o) if o.category.as_deref() == Some("model") => 0,
        Some(o) if config::is_per_model_option(o) => 2,
        None if c.id == "model" => 0,
        None if config::is_per_model_option_id(&c.id) => 2,
        _ => 1,
    });
    ordered
        .into_iter()
        .map(|choice| {
            let is_bool = known.iter().find(|o| o.id == choice.id).is_some_and(|o| o.boolean == Some(true));
            if is_bool {
                json!({ "configId": choice.id, "type": "boolean", "value": choice.value == "true" })
            } else {
                json!({ "configId": choice.id, "type": "id", "value": choice.value })
            }
        })
        .collect()
}

/// The turns of a conversation: the user's messages that started one.
fn turn_starts(entries: &[AgentEntry]) -> Vec<usize> {
    entries
        .iter()
        .enumerate()
        .filter(|(_, e)| matches!(e, AgentEntry::User { steered: false, .. }))
        .map(|(i, _)| i)
        .collect()
}

/// Whether turn `turn` never reached `session/prompt`, so it changed no files and never entered
/// the agent's own turn history.
fn turn_never_ran(s: &TaskState, starts: &[usize], turn: usize) -> bool {
    if s.history.unsent_turns.contains(&(turn as u32)) {
        return true;
    }
    // Tasks persisted before `unsent_turns` existed: a turn cancelled during its pre-turn
    // checkpoint left no `TurnStart` and no entries after its user message.
    if s.history.turns.get(turn).and_then(Option::as_ref).is_some() {
        return false;
    }
    let Some(&entry_idx) = starts.get(turn) else { return false };
    let next = starts.get(turn + 1).copied().unwrap_or(s.history.conversation.main.entries.len());
    entry_idx + 1 == next
        && matches!(
            s.history.conversation.main.entries.get(entry_idx),
            Some(AgentEntry::User {
                done_ms: Some(_),
                turn_tokens: None,
                turn_diffs,
                turn_summary: None,
                ..
            }) if turn_diffs.is_empty()
        )
}

fn may_write_files(kind: &str) -> bool {
    is_edit_tool_kind(kind) || matches!(kind, "execute" | "other")
}

/// ACP tool kinds that modify files on disk (excluding read/search/fetch tools).
fn is_edit_tool_kind(kind: &str) -> bool {
    matches!(kind, "edit" | "write" | "create" | "delete" | "move")
}

fn canonical_claim_root(root: &Path) -> (PathBuf, PathBuf) {
    let canon = ide_core::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
    let key = worktree::normalize_path_key(canon.clone());
    (canon, key)
}

fn claim_file_key(claim_root: &Path, rel: &str) -> PathBuf {
    worktree::normalize_path_key(claim_root.join(rel))
}

fn has_active_subagent(conv: &Conversation) -> bool {
    let active =
        |entries: &[AgentEntry]| entries.iter().any(|e| matches!(e, AgentEntry::Subagent { ended_ms: None, .. }));
    active(&conv.main.entries) || conv.subagent_entries().any(|(_, entries)| active(entries))
}

fn overlaps_local_turn(s: &TaskState, my_start_seq: u64) -> bool {
    if s.task.isolation != Isolation::Local {
        return false;
    }
    if s.task.status != AgentStatus::Archived && has_active_subagent(&s.history.conversation) {
        return true;
    }
    if s.turn_start_seq == 0 {
        return false;
    }
    match s.turn_end_seq {
        None => s.task.status != AgentStatus::Archived,
        Some(end) => my_start_seq > 0 && end > my_start_seq,
    }
}

fn walk_turn_entries<'a>(conv: &'a Conversation, start: usize, mut visit: impl FnMut(&'a AgentEntry)) {
    let entries = &conv.main.entries;
    if start >= entries.len() {
        return;
    }
    let turn_sent_ms = match &entries[start] {
        AgentEntry::User { sent_ms, .. } => *sent_ms,
        _ => None,
    };
    let subagents_by_id: HashMap<&str, &[AgentEntry]> = conv.subagent_entries().collect();
    let mut visited: HashSet<&str> = HashSet::new();
    let mut stack: Vec<&[AgentEntry]> = vec![&entries[start..]];
    // Also include subagents started in earlier turns that were still running during this turn.
    for entry in &entries[..start] {
        if let AgentEntry::Subagent { id, ended_ms, .. } = entry
            && (ended_ms.is_none() || (turn_sent_ms.is_some() && *ended_ms >= turn_sent_ms))
        {
            visit(entry);
            if visited.insert(id.as_str())
                && let Some(sub_entries) = subagents_by_id.get(id.as_str())
            {
                stack.push(sub_entries);
            }
        }
    }
    while let Some(slice) = stack.pop() {
        for entry in slice {
            visit(entry);
            if let AgentEntry::Subagent { id, .. } = entry
                && visited.insert(id.as_str())
                && let Some(sub_entries) = subagents_by_id.get(id.as_str())
            {
                stack.push(sub_entries);
            }
        }
    }
}

fn collect_turn_reported_diffs(conv: &Conversation, start: usize, cwd: &Path) -> BTreeSet<PathBuf> {
    let mut reported = BTreeSet::new();
    walk_turn_entries(conv, start, |entry| {
        if let AgentEntry::Tool { diffs, status, .. } = entry
            && *status != AgentToolStatus::Failed
        {
            for diff in diffs {
                reported.insert(worktree::normalize_path_key(worktree::normalize_lexical(&cwd.join(&diff.path.0))));
            }
        }
    });
    reported
}

fn collect_turn_tool_activity(
    conv: &Conversation,
    cwd: &Path,
    canon_base: &Path,
    claim_root: &Path,
) -> TurnToolActivity {
    let mut out = TurnToolActivity::default();
    let Some(start) = turn_starts(&conv.main.entries).last().copied() else { return out };
    walk_turn_entries(conv, start, |entry| match entry {
        AgentEntry::Tool { kind, locations, diffs, status, .. } => {
            if matches!(kind.as_str(), "execute" | "other") && diffs.is_empty() {
                out.has_unreported_writer = true;
            }
            if *status == AgentToolStatus::Failed {
                return;
            }
            let mut record = |path: &Path| {
                let abs = worktree::normalize_lexical(&cwd.join(path));
                if let Ok(rel) = worktree::rel_in(canon_base, &abs)
                    && !rel.is_empty()
                    && worktree::claude_worktree_rel_root(&rel).is_none()
                {
                    out.reported_keys.insert(claim_file_key(claim_root, &rel));
                }
            };
            for diff in diffs {
                record(&diff.path.0);
            }
            if is_edit_tool_kind(kind) {
                if diffs.is_empty() && locations.is_empty() {
                    out.has_unreported_writer = true;
                }
                for loc in locations {
                    record(&loc.0);
                }
            }
        }
        AgentEntry::Subagent { ended_ms, .. } if ended_ms.is_none() => {
            out.has_unreported_writer = true;
        }
        _ => {}
    });
    out
}

fn keeps_live_local_file(
    claim_root: &Path,
    rel: &str,
    self_activity: &TurnToolActivity,
    sibling: &SiblingCheckoutActivity,
) -> bool {
    let key = claim_file_key(claim_root, rel);
    if self_activity.reported_keys.contains(&key) {
        return true;
    }
    if !self_activity.may_attribute_unreported(sibling.has_unreported_writer) {
        return false;
    }
    !sibling.ide_writes.contains(&key) && !sibling.reported_keys.contains(&key) && !sibling.claimed_keys.contains(&key)
}

fn attribute_live_turn_changes(
    changed: &BTreeSet<String>,
    claim_root: &Path,
    self_activity: &TurnToolActivity,
    sibling: &SiblingCheckoutActivity,
) -> BTreeSet<String> {
    changed.iter().filter(|rel| keeps_live_local_file(claim_root, rel, self_activity, sibling)).cloned().collect()
}

/// Whether a tool call title represents Claude Code's `EnterWorktree` tool.
fn is_enter_worktree_tool(title: &str) -> bool {
    title == "EnterWorktree" || title == "Enter worktree" || title.starts_with("Enter worktree ")
}

/// Scans already-loaded conversation entries (main and subagents) for read-only
/// `.claude/worktrees/` tool paths and records them into `s.claude_worktree_paths` without
/// touching `s.touched` or deserializing unloaded history.
fn sync_claude_worktree_paths(s: &mut TaskState) -> bool {
    if !s.history.is_loaded() {
        return false;
    }
    let mut found = Vec::new();
    let mut maybe_push = |path: &Path| {
        let raw = path.to_string_lossy();
        if raw.contains(".claude/worktrees/") || raw.contains(".claude\\worktrees\\") {
            found.push(raw.into_owned());
        }
    };
    let mut scan = |entries: &[AgentEntry]| {
        for entry in entries {
            let AgentEntry::Tool { kind, title, locations, diffs, status, .. } = entry else { continue };
            if *status == AgentToolStatus::Failed {
                continue;
            }
            for diff in diffs {
                maybe_push(&diff.path.0);
            }
            if is_edit_tool_kind(kind) || is_enter_worktree_tool(title) {
                for loc in locations {
                    maybe_push(&loc.0);
                }
            }
        }
    };
    scan(&s.history.conversation.main.entries);
    for (_, sub_entries) in s.history.conversation.subagent_entries() {
        scan(sub_entries);
    }
    let mut added = false;
    for path in found {
        if s.claude_worktree_paths.insert(path) {
            added = true;
        }
    }
    added
}

/// Refuses unmanaged checkout operations (such as switching branches) on external linked Git
/// worktrees (`isolation == Isolation::Local` with `cwd` in a linked worktree distinct from
/// `project_root`).
async fn ensure_not_external_worktree(task: &Arc<Task>, message: &'static str) -> IdeResult<()> {
    let (isolation, cwd) = {
        let s = task.state.lock();
        (s.task.isolation, s.task.cwd.0.clone())
    };
    let project_root = task.project_root();
    if isolation != Isolation::Local || cwd == project_root {
        return Ok(());
    }
    let is_external = blocking(move || Ok(worktree::inspect_linked_worktree(&project_root, &cwd).is_some())).await?;
    if is_external {
        return Err(IdeError::invalid(message));
    }
    Ok(())
}

/// Inspects `cwd` as a linked Git worktree only when Git is enabled, the worktree's owning main
/// repository is trusted (if a trust hook is installed), and using the project's configured Git
/// executable.
fn inspect_linked_worktree_safe(shared: &Shared, project_root: &Path, cwd: &Path) -> Option<worktree::LinkedWorktree> {
    if !git_enabled(shared) {
        return None;
    }
    let git = shared.git_executable.read().as_ref().and_then(|hook| hook());
    let trust = shared.repo_trust.read().clone();
    ide_vcs::with_git_executable(git.as_deref(), || {
        let wt = worktree::inspect_linked_worktree(project_root, cwd)?;
        worktree::linked_worktree_trusted(&wt, trust.as_deref()).then_some(wt)
    })
}

/// Normalizes any in-memory `.claude/worktrees/` tool paths inside the blocking VCS pool (where
/// `with_known_repos` `RepoScope` is active) and merges them into a read-only `touched` copy —
/// preserving file-level attribution for file edits and whole-worktree attribution for
/// `EnterWorktree` roots.
fn merge_claude_worktree_paths(
    project_root: &Path,
    cwd: &Path,
    touched: Option<Arc<BTreeSet<String>>>,
    raw_wt_paths: &[PathBuf],
) -> Option<Arc<BTreeSet<String>>> {
    if raw_wt_paths.is_empty() {
        return touched;
    }
    let touched = touched?;
    let base_root = worktree::baseline_root(cwd);
    let mut extra = BTreeSet::new();
    for path in raw_wt_paths {
        let abs = worktree::resolve_tool_path(Some(project_root), cwd, path);
        if let Ok(rel) = worktree::rel_in(&base_root, &abs).or_else(|_| worktree::rel_in(cwd, &abs))
            && worktree::claude_worktree_rel_root(&rel).is_some()
            && !touched.contains(&rel)
        {
            extra.insert(rel);
        }
    }
    if extra.is_empty() {
        return Some(touched);
    }
    let mut merged = (*touched).clone();
    merged.extend(extra);
    Some(Arc::new(merged))
}

enum EffectiveBase {
    Untrusted,
    Resolved {
        base: worktree::TaskBase,
        touched: Option<Arc<BTreeSet<String>>>,
        linked: Option<worktree::LinkedWorktree>,
    },
}

/// Whether an external `cwd != project_root` belongs to an untrusted Git repository (either a
/// linked worktree whose owning main repo is untrusted, or another untrusted checkout).
fn is_external_cwd_untrusted(
    project_root: &Path,
    cwd: &Path,
    repo_trust: Option<&(dyn Fn(&Path) -> bool + Send + Sync)>,
) -> bool {
    if cwd == project_root {
        return false;
    }
    let Some(check) = repo_trust else { return false };
    if let Some(wt) = worktree::inspect_linked_worktree(project_root, cwd) {
        return !worktree::linked_worktree_trusted(&wt, Some(check));
    }
    Repo::discover(cwd).ok().flatten().and_then(|r| ide_core::canonicalize(r.root()).ok()).is_some_and(|c| !check(&c))
}

/// Upgrades a `TaskBase::Local` whose `cwd` is a trusted external linked Git worktree distinct
/// from `project_root` into `TaskBase::Worktree` (with `touched = None`) for read-only change
/// listing and diff lookups, returning `EffectiveBase::Untrusted` when `cwd` belongs to an
/// untrusted repository so callers never fall through to unrestricted Git CLI execution.
fn resolve_effective_base(
    project_root: &Path,
    at: worktree::TaskBase,
    touched: Option<Arc<BTreeSet<String>>>,
    repo_trust: Option<&(dyn Fn(&Path) -> bool + Send + Sync)>,
) -> EffectiveBase {
    if let worktree::TaskBase::Local { cwd, start } = &at
        && cwd != project_root
    {
        if let Some(wt) = worktree::inspect_linked_worktree(project_root, cwd) {
            if !worktree::linked_worktree_trusted(&wt, repo_trust) {
                return EffectiveBase::Untrusted;
            }
            // Orphan/unborn external worktrees have no commit to diff against: stay on `TaskBase::Local`
            // (with `touched: None`) so `read_changes` lists files via `repo.status()` instead of failing
            // on `HEAD`.
            let base = match start.clone().or_else(|| wt.base_commit.clone()) {
                Some(rev) => worktree::TaskBase::Worktree { cwd: cwd.clone(), base: rev },
                None => worktree::TaskBase::Local { cwd: cwd.clone(), start: None },
            };
            return EffectiveBase::Resolved { base, touched: None, linked: Some(wt) };
        }
        if let Some(check) = repo_trust
            && let Ok(Some(repo)) = Repo::discover(cwd)
            && let Ok(canon) = ide_core::canonicalize(repo.root())
            && !check(&canon)
        {
            return EffectiveBase::Untrusted;
        }
    }
    EffectiveBase::Resolved { base: at, touched, linked: None }
}

/// When the turn's tool calls that may write files without reporting them, and its subagents,
/// ran: a file the turn didn't write itself (the user's save, another task's edit) is told
/// apart by its modification time (#11694). `None` when a time is missing (tasks saved before).
fn unreported_writes(entries: &[AgentEntry], sent_ms: Option<f64>) -> Option<worktree::WriteWindows> {
    let now = now_ms();
    let mut windows = Vec::new();
    for entry in entries {
        match entry {
            AgentEntry::Tool { kind, diffs, started_ms, ended_ms, .. } if may_write_files(kind) && diffs.is_empty() => {
                windows.push(((*started_ms)?, ended_ms.unwrap_or(now)));
            }
            AgentEntry::Subagent { started_ms, ended_ms, .. } => windows.push((*started_ms, ended_ms.unwrap_or(now))),
            _ => {}
        }
    }
    Some(worktree::WriteWindows { turn_start: sent_ms?, windows })
}

/// The turn running now: the last message that started one, until the turn ends.
fn running_turn(entries: &[AgentEntry]) -> Option<usize> {
    let last = *turn_starts(entries).last()?;
    matches!(entries[last], AgentEntry::User { done_ms: None, .. }).then_some(last)
}

/// The source turns a `session/fork` kept, when the agent cut the copy itself.
fn forked_turns(reply: &Value) -> Option<u32> {
    reply.pointer("/_meta/openidea/forkTurns").and_then(Value::as_u64).and_then(|n| u32::try_from(n).ok())
}

/// Sets `_meta.openidea.<key>` on request params.
fn set_openidea_meta(params: &mut Value, key: &str, value: Value) {
    if !params["_meta"].is_object() {
        params["_meta"] = json!({});
    }
    if !params["_meta"]["openidea"].is_object() {
        params["_meta"]["openidea"] = json!({});
    }
    params["_meta"]["openidea"][key] = value;
}

/// The MCP servers of a session, and the names of the ones off for it.
struct McpForSession {
    servers: Vec<Value>,
    off: Vec<String>,
}

/// The driver a session's staged skills are staged for (`skills::stage` matches on it):
/// the native CLIs take the farm, everything else (an ACP agent) gets the `/` menu filter.
fn stage_key(driver: provider::Driver) -> &'static str {
    match driver {
        provider::Driver::Claude => "claude",
        provider::Driver::Codex => "codex",
        provider::Driver::Copilot => "copilot",
        provider::Driver::Acp => "acp",
    }
}

/// The session parameters `session/new`, `session/load` and `session/fork` share: the MCP
/// servers, and the ones off for this session, so an agent that also loads its own
/// configuration (Claude Code) can keep a same-named server of it off too — plus the
/// session's staged skills for the drivers that take them, and the workspace's other roots.
fn session_params(
    cwd: &str,
    mcp: &McpForSession,
    skills: Option<&skills::Delivery>,
    memory: Option<&memory::Delivery>,
    roots: &[String],
) -> Value {
    let mut params = json!({ "cwd": cwd, "mcpServers": mcp.servers });
    if !roots.is_empty() {
        params["additionalDirectories"] = json!(roots);
    }
    let mut meta = json!({});
    if !mcp.off.is_empty() {
        meta["mcpServersOff"] = json!(mcp.off);
    }
    if let Some(skills) = skills
        && let Ok(v) = serde_json::to_value(skills)
    {
        meta["skills"] = v;
    }
    if let Some(memory) = memory
        && let Ok(v) = serde_json::to_value(memory)
        && v.as_object().is_some_and(|m| !m.is_empty())
    {
        meta["memory"] = v;
    }
    if !meta.is_null() && meta.as_object().is_some_and(|m| !m.is_empty()) {
        params["_meta"] = json!({ "openidea": meta });
    }
    params
}

/// `_meta.openidea.ephemeral` of `session/new`: the native drivers start the session without
/// saving it (Claude Code `--no-session-persistence`, Codex `ephemeral` threads).
fn mark_ephemeral(params: &mut Value) {
    if !params["_meta"]["openidea"].is_object() {
        params["_meta"]["openidea"] = json!({});
    }
    params["_meta"]["openidea"]["ephemeral"] = json!(true);
}

fn is_false(b: &bool) -> bool {
    !*b
}

fn is_zero(n: &u32) -> bool {
    *n == 0
}

/// The retry a [`RETRY_UPDATE`] announces, timed from `now`.
fn retry_of(update: &Value, now: f64) -> Option<AgentRetry> {
    let n = |k: &str| update.get(k).and_then(Value::as_u64);
    Some(AgentRetry {
        attempt: u32::try_from(n("attempt")?).unwrap_or(u32::MAX),
        max_retries: n("maxRetries").and_then(|m| u32::try_from(m).ok()),
        retry_at_ms: now + n("retryDelayMs").unwrap_or(0) as f64,
        error: update.get("error").and_then(Value::as_str).filter(|e| !e.is_empty()).map(str::to_owned),
        deadline_ms: None,
    })
}

fn restore_config_choice(
    task: &Task,
    target: &AgentConfigOption,
    value: &str,
    previous: Option<&str>,
    model_choice: u64,
    previous_levels: Option<Vec<AgentConfigOption>>,
) {
    let option = target.id.as_str();
    let is_model = target.category.as_deref() == Some("model");
    let mut s = task.state.lock();
    if (is_model && s.model_choice != model_choice)
        || !s.task.config.iter().any(|o| o.id == option && o.current.as_deref() == Some(value))
    {
        return;
    }
    s.wanted.retain(|c| c.id != option);
    if let Some(previous) = previous {
        s.wanted.push(AgentConfigChoice { id: option.to_owned(), value: previous.to_owned() });
    }
    if let Some(o) = s.task.config.iter_mut().find(|o| o.id == option) {
        o.current = previous.map(str::to_owned);
    }
    if let Some(levels) = previous_levels {
        s.task.config.retain(|o| !config::is_per_model_option(o));
        s.task.config.extend(levels);
    }
    s.task.model = model_of(&s.task.config).or(s.task.model.take());
}

fn model_of(config: &[AgentConfigOption]) -> Option<String> {
    config.iter().find(|o| o.category.as_deref() == Some("model")).and_then(|o| o.current.clone())
}

/// Commands the agent implements on its own and never lists in `availableCommands`.
fn builtin_commands(provider: &str) -> Vec<AgentCommand> {
    match provider {
        // Codex app-server has no command-list API, so the native adapter supplies its
        // stable builtins and merges the session's dynamic skills separately.
        "codex" => native::codex::builtin_commands(),
        // OpenCode ACP handles `/compact` via session.summarize but omits it from its command list.
        "opencode" => vec![AgentCommand {
            name: "compact".into(),
            description: "compact the conversation".into(),
            hint: None,
            source: AgentCommandSource::Command,
            choices: Vec::new(),
        }],
        _ => Vec::new(),
    }
}

fn file_name(path: &Path) -> String {
    path.file_name().map_or_else(|| path.to_string_lossy().into_owned(), |n| n.to_string_lossy().into_owned())
}

/// `file://` URI of an absolute path, percent-encoded.
fn file_uri(path: &Path) -> String {
    let s = path.to_string_lossy().replace('\\', "/");
    let mut out = String::from(if s.starts_with('/') { "file://" } else { "file:///" });
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || b"/-._~:".contains(&b) {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

/// Title to show once a custom name is cleared: the one captured when the user named the
/// task, else the first question.
fn automatic_title(s: &TaskState) -> Option<String> {
    if let Some(title) = s.auto_title.as_deref().map(str::trim).filter(|t| !t.is_empty()) {
        return Some(title.to_owned());
    }
    let text = s.history.conversation.main.entries.iter().find_map(|entry| match entry {
        AgentEntry::User { text, steered: false, .. } if !text.trim().is_empty() => Some(text.as_str()),
        _ => None,
    })?;
    Some(title_of_text(text))
}

fn title_of_text(text: &str) -> String {
    title_of(&AgentPrompt {
        target_provider: None,
        target_config: Vec::new(),
        swarm: false,
        text: text.to_owned(),
        files: Vec::new(),
        images: Vec::new(),
        editor: None,
    })
}

/// The title of a task: the first line of the prompt that says something. Text inside a code
/// fence (```` ```text ````) is pasted material, so a line outside the fences wins; a prompt
/// that is all one pasted block still names its task from inside it.
fn title_of(prompt: &AgentPrompt) -> String {
    let is_fence = |l: &str| l.starts_with("```") || l.starts_with("~~~");
    let (mut outside, mut inside, mut fenced) = (None, None, false);
    for l in prompt.text.lines().map(str::trim) {
        if is_fence(l) {
            fenced = !fenced;
        } else if !l.is_empty() {
            let slot = if fenced { &mut inside } else { &mut outside };
            slot.get_or_insert(l);
            if outside.is_some() {
                break;
            }
        }
    }
    let line = outside.or(inside);
    let line = match line {
        Some(l) => l.to_owned(),
        None => prompt.files.first().map(|f| file_name(&f.0)).unwrap_or_else(|| "Image".into()),
    };
    match line.char_indices().nth(60) {
        Some((cut, _)) => format!("{}…", &line[..cut]),
        None => line,
    }
}

fn now_ms() -> f64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0.0, |d| d.as_millis() as f64)
}

/// Computes `(display_label, slug_suffix)` for each target in a parallel batch so identical
/// providers or models receive readable, collision-free labels and branch suffixes.
fn compute_batch_disambiguators(
    specs: &[provider::ProviderSpec],
    configs: &[Vec<AgentConfigOption>],
) -> Vec<(String, String)> {
    let mut provider_counts: HashMap<&str, usize> = HashMap::new();
    let mut provider_model_counts: HashMap<(&str, Option<&str>), usize> = HashMap::new();
    let mut raw_labels = Vec::with_capacity(specs.len());
    let mut model_ids = Vec::with_capacity(specs.len());

    for (spec, config) in specs.iter().zip(configs) {
        *provider_counts.entry(spec.id.as_str()).or_insert(0) += 1;
        let model_opt = config.iter().find(|o| o.category.as_deref() == Some("model"));
        let model_val = model_opt.and_then(|o| o.current.as_deref());
        *provider_model_counts.entry((spec.id.as_str(), model_val)).or_insert(0) += 1;
        model_ids.push(model_val);

        let model_label = model_opt.and_then(|o| {
            let cur = o.current.as_deref()?;
            let found = o.values.iter().find(|v| v.value == cur);
            Some(found.map_or(cur, |v| if v.name.is_empty() { cur } else { v.name.as_str() }))
        });
        let effort_label = config.iter().find(|o| o.category.as_deref() == Some("thought_level")).and_then(|o| {
            let cur = o.current.as_deref()?;
            let found = o.values.iter().find(|v| v.value == cur);
            Some(found.map_or(cur, |v| if v.name.is_empty() { cur } else { v.name.as_str() }))
        });

        let mut parts = vec![spec.name.clone()];
        if let Some(m) = model_label {
            parts.push(m.to_owned());
        }
        if let Some(e) = effort_label {
            parts.push(e.to_owned());
        }
        raw_labels.push(parts.join(" · "));
    }

    let mut label_totals: HashMap<&str, usize> = HashMap::new();
    for l in &raw_labels {
        *label_totals.entry(l.as_str()).or_insert(0) += 1;
    }
    let mut label_seen: HashMap<String, usize> = HashMap::new();
    let mut slug_seen: HashMap<String, usize> = HashMap::new();

    let mut out = Vec::with_capacity(specs.len());
    for i in 0..specs.len() {
        let spec = &specs[i];
        let base_label = &raw_labels[i];
        let label = if label_totals.get(base_label.as_str()).copied().unwrap_or(0) > 1 {
            let n = label_seen.entry(base_label.clone()).and_modify(|c| *c += 1).or_insert(1);
            format!("{base_label} #{n}")
        } else {
            base_label.clone()
        };

        let model_val = model_ids[i];
        let short_model = model_val.map(|m| m.rsplit('/').next().unwrap_or(m));
        let base_slug = if provider_counts.get(spec.id.as_str()).copied().unwrap_or(0) <= 1 {
            spec.id.clone()
        } else if let Some(sm) = short_model {
            let clean = sm.strip_prefix(&format!("{}-", spec.id)).unwrap_or(sm);
            format!("{}-{clean}", spec.id)
        } else {
            spec.id.clone()
        };

        let needs_index = provider_counts.get(spec.id.as_str()).copied().unwrap_or(0) > 1
            && provider_model_counts.get(&(spec.id.as_str(), model_val)).copied().unwrap_or(0) > 1;
        let slug_suffix = if needs_index {
            let n = slug_seen.entry(base_slug.clone()).and_modify(|c| *c += 1).or_insert(1);
            format!("{base_slug}-{n}")
        } else {
            base_slug
        };
        out.push((label, slug_suffix));
    }
    out
}

async fn start_judge_task(
    shared: &Arc<Shared>,
    tasks_map: &Arc<RwLock<HashMap<String, Arc<Task>>>>,
    batch_id: &str,
    target: NewAgentBatchTarget,
    epoch: u64,
) -> IdeResult<AgentTask> {
    if shared.shut_down_since(epoch) {
        return Err(IdeError::cancelled());
    }
    let spec =
        shared.spec(&target.provider).ok_or_else(|| IdeError::invalid(format!("unknown agent {}", target.provider)))?;

    let (mut attempts, old_judges) = {
        let map = tasks_map.read();
        let mut attempts = Vec::new();
        let mut judges = Vec::new();
        for t in map.values() {
            let role = t.state.lock().task.batch.as_ref().filter(|b| b.id == batch_id).map(|b| (b.role, b.index));
            match role {
                Some((AgentBatchRole::Attempt, idx)) => attempts.push((idx, t.clone())),
                Some((AgentBatchRole::Judge, _)) => judges.push(t.clone()),
                None => {}
            }
        }
        attempts.sort_by_key(|(idx, _)| *idx);
        (attempts, judges)
    };

    if attempts.is_empty() {
        return Err(IdeError::not_found(format!("no comparison batch {batch_id}")));
    }
    for j in &old_judges {
        if j.state.lock().busy {
            return Err(IdeError::invalid("a judge evaluation is already running for this comparison"));
        }
    }
    for (_, a) in &attempts {
        let s = a.state.lock();
        if s.busy || matches!(s.task.status, AgentStatus::Starting | AgentStatus::Running | AgentStatus::NeedsInput) {
            return Err(IdeError::invalid("wait for all attempts to finish before running the judge"));
        }
    }

    // Archive any previous completed Judge task in this batch so the active scorecard is unambiguous,
    // and clean up its isolated worktree if it had one.
    for j in old_judges {
        let (changed, old_wt) = {
            let mut s = j.state.lock();
            let wt = (s.task.isolation == Isolation::Worktree).then(|| {
                (
                    j.id.clone(),
                    s.task.project_root.clone().map(|p| p.0).unwrap_or_else(|| shared.paths.project_root.clone()),
                    s.task.cwd.0.clone(),
                    s.task.base_commit.clone(),
                )
            });
            let changed = if s.task.status != AgentStatus::Archived {
                s.change_status(AgentStatus::Archived, None);
                true
            } else {
                false
            };
            (changed, wt)
        };
        if changed {
            j.persist();
            j.emit_task();
        }
        if let Some((jid, jroot, jcwd, jbase)) = old_wt {
            let wdir = shared.paths.worktrees_dir.clone();
            let _ = vcs(shared, move || {
                worktree::remove_owned_automation_worktree(&jroot, &wdir, &jcwd, &jid, jbase.as_deref(), true)
            })
            .await;
        }
    }

    let first_task = attempts[0].1.state.lock().task.clone();
    let base_title = first_task.title.clone();
    let root = first_task.project_root.clone().map(|p| p.0).unwrap_or_else(|| shared.paths.project_root.clone());

    let mut original_prompt = String::new();
    let mut attempt_sections = Vec::with_capacity(attempts.len());

    for (pos, (_, handle)) in attempts.drain(..).enumerate() {
        let attempt_num = pos + 1;
        let (task_snap, user_text, assistant_text, tool_summary, duration_ms, before) = {
            let s = handle.state.lock();
            let entries = &s.history.conversation.main.entries;
            let first_user = entries
                .iter()
                .find_map(|e| match e {
                    AgentEntry::User { text, .. } => Some(text.clone()),
                    _ => None,
                })
                .unwrap_or_default();
            let last_agent = entries
                .iter()
                .rev()
                .find_map(|e| match e {
                    AgentEntry::Agent { text, .. } if !text.trim().is_empty() => Some(text.clone()),
                    _ => None,
                })
                .unwrap_or_default();
            let mut dur = 0.0;
            let mut tools = Vec::new();
            for e in entries {
                match e {
                    AgentEntry::User { sent_ms: Some(a), done_ms: Some(b), .. } if b > a => dur += b - a,
                    AgentEntry::Tool { title, kind, status, output, command, .. } if kind == "execute" => {
                        let cmd_label = command.as_deref().filter(|c| !c.trim().is_empty()).unwrap_or(title.as_str());
                        let snippet: String = output.as_deref().unwrap_or_default().chars().take(400).collect();
                        tools.push(format!(
                            "  - [{status:?}] {cmd_label}{}",
                            if snippet.trim().is_empty() {
                                String::new()
                            } else {
                                format!(": {}", snippet.trim().replace('\n', " "))
                            }
                        ));
                    }
                    _ => {}
                }
            }
            (s.task.clone(), first_user, last_agent, tools.join("\n"), dur, (*s.before).clone())
        };
        if original_prompt.is_empty() && !user_text.is_empty() {
            original_prompt = user_text;
        }
        let diff_text = if task_snap.isolation == Isolation::Worktree
            && let Some(base) = task_snap.base_commit.clone()
            && git_enabled(shared)
        {
            let cwd = task_snap.cwd.0.clone();
            vcs(shared, move || worktree::diff_summary_for_judge(&cwd, &base, &before, 24_000))
                .await
                .unwrap_or_else(|e| format!("(could not read diff: {e})"))
        } else {
            "(local or non-git session — evaluate based on response and tool evidence)".to_owned()
        };

        let label =
            task_snap.batch.as_deref().and_then(|b| b.label.clone()).unwrap_or_else(|| task_snap.provider.clone());
        let total_tokens = task_snap.stats.tokens.as_ref().map_or(0, |t| t.input + t.output);
        let secs = (duration_ms / 1000.0).round() as u64;
        let mut reply_excerpt: String = assistant_text.chars().take(6_000).collect();
        if assistant_text.chars().count() > 6_000 {
            reply_excerpt.push_str("\n… [truncated]");
        }
        attempt_sections.push(format!(
            "## Attempt {attempt_num}: {label}\n- Task ID: `{}`\n- Status: `{:?}`{}\n- Worktree / CWD: `{}`{}\n- Active Time: {}s\n- Reported Tokens: {}\n\n### Tool / Validation Runs\n{}\n\n### Final Assistant Response\n{}\n\n### Code Changes (Diff against base)\n```diff\n{}\n```\n",
            task_snap.id,
            task_snap.status,
            task_snap.error.as_deref().map_or(String::new(), |e| format!(" (error: {e})")),
            task_snap.cwd.0.display(),
            task_snap.branch.as_deref().map_or(String::new(), |b| format!(" (branch `{b}`)")),
            secs,
            total_tokens,
            if tool_summary.is_empty() { "(none recorded)" } else { &tool_summary },
            if reply_excerpt.is_empty() { "(no response)" } else { &reply_excerpt },
            diff_text.trim(),
        ));
    }

    let attempt_count = attempt_sections.len() as u32;
    let eval_text = format!(
        "You are an impartial code-review Judge evaluating {attempt_count} independent agent attempts on the same task.\n\
         IMPORTANT: Do NOT edit, create, or delete any files, and do NOT run mutating git commands. Inspect read-only only if needed.\n\n\
         # Original User Prompt\n{}\n\n\
         # Candidate Attempts\n{}\n\
         # Required Output Format\n\
         First, output a single fenced JSON block with language tag `openidea-judge-scorecard` matching this exact schema:\n\
         ```openidea-judge-scorecard\n\
         {{\n  \
           \"recommendedAttempt\": 1,\n  \
           \"headline\": \"<Winning model/agent> won\",\n  \
           \"summary\": \"<1-2 sentence executive comparison explaining why the recommended attempt won or if none succeeded>\",\n  \
           \"attempts\": [\n    \
             {{\n      \
               \"attempt\": 1,\n      \
               \"solution\": \"<1-2 sentences on what Attempt 1 implemented/answered>\",\n      \
               \"comparison\": \"<1-2 sentences comparing its approach and completeness against the other attempts>\",\n      \
               \"validation\": \"<what tests, builds, or checks ran and passed/failed>\",\n      \
               \"codeQuality\": \"<assessment of conventions, edge cases, and maintainability>\",\n      \
               \"checks\": {{ \"tests\": \"passed|failed|notRun\", \"build\": \"passed|failed|notRun\", \"lint\": \"passed|failed|notRun\" }}\n    \
             }}\n  \
           ]\n\
         }}\n\
         ```\n\
         Set `\"recommendedAttempt\": null` only if every attempt failed to address the prompt.\n\
         After the JSON block, provide a brief markdown summary of key trade-offs.",
        if original_prompt.is_empty() { &base_title } else { &original_prompt },
        attempt_sections.join("\n---\n\n"),
    );

    let mut config = shared.session_config(&spec.id, &target.config);
    let mut wanted = target.config;
    config::apply_judge_read_only(spec.base_id(), &mut config, &mut wanted);
    let judge_disambig = compute_batch_disambiguators(std::slice::from_ref(&spec), std::slice::from_ref(&config));
    let judge_label = judge_disambig.into_iter().next().map(|(l, _)| l).unwrap_or_else(|| spec.name.clone());

    let id = uuid::Uuid::new_v4().simple().to_string();
    // The Judge only reads: with worktree attempts it gets its own worktree at the shared base; with
    // local attempts it reads the checkout they shared.
    let worktree_base =
        first_task.base_commit.clone().filter(|_| first_task.isolation == Isolation::Worktree && git_enabled(shared));
    let judge_isolation = if worktree_base.is_some() { Isolation::Worktree } else { Isolation::Local };
    let (judge_cwd, judge_branch, judge_base, judge_base_commit) = if let Some(base_sha) = worktree_base {
        let base_label = first_task.base.clone().unwrap_or_else(|| base_sha.clone());
        let dir = shared.paths.worktrees_dir.clone();
        let r = root.clone();
        let t = base_title.clone();
        let tid = id.clone();
        let created = vcs(shared, move || {
            worktree::create_for_task_with_options(
                &r,
                &dir,
                worktree::CreateWorktreeOptions {
                    task_id: &tid,
                    title: &t,
                    slug_suffix: Some("judge"),
                    base: None,
                    resolved_base: Some((&base_label, &base_sha)),
                },
            )
        })
        .await?;
        (created.cwd, Some(created.branch), Some(created.base), Some(created.base_commit))
    } else {
        (first_task.cwd.0.clone(), None, first_task.base.clone(), first_task.base_commit.clone())
    };

    let mut mcp_overrides = target.mcp_overrides;
    mcp_overrides.insert(mcp::BUILTIN_MCP_NAME.to_owned(), false);

    let now = now_ms();
    let task = AgentTask {
        turn_ended: false,
        imported: false,
        expired_checkpoints: None,
        previous_agents: Box::default(),
        subagents: Box::default(),
        project_root: Some(IpcPath(root)),
        id,
        title: format!("Judge: {base_title}"),
        provider: spec.id.clone(),
        model: model_of(&config),
        status: AgentStatus::Starting,
        isolation: judge_isolation,
        cwd: IpcPath(judge_cwd),
        branch: judge_branch,
        base: judge_base,
        base_commit: judge_base_commit,
        error: None,
        created_ms: now,
        updated_ms: now,
        config,
        commands: shared.known_commands(&spec.id),
        subagent_types: Vec::new(),
        usage: None,
        queue: Vec::new(),
        steering: Vec::new(),
        capabilities: shared.probes.lock().get(&spec.id).map(|p| p.capabilities).unwrap_or_default(),
        resets_ms: None,
        retry: None,
        background: Box::default(),
        mcp_overrides,
        skill_overrides: target.skill_overrides,
        memory_overrides: target.memory_overrides.filter(|m| !m.is_empty()).map(Box::new),
        stats: Box::default(),
        interrupted: None,
        unread: false,
        recovery_window_mins: None,
        automation: None,
        batch: Some(Box::new(AgentTaskBatch {
            id: batch_id.to_owned(),
            role: AgentBatchRole::Judge,
            index: 0,
            count: attempt_count,
            label: Some(judge_label),
        })),
        applied: false,
        prompt_suggestions: Box::default(),
        swarm: None,
        remote: None,
    };
    let judge_prompt = AgentPrompt {
        text: eval_text,
        files: Vec::new(),
        images: Vec::new(),
        target_provider: None,
        target_config: Vec::new(),
        swarm: false,
        editor: None,
    };
    let file = TaskFile {
        task: task.clone(),
        session_id: None,
        entries: Vec::new(),
        wanted,
        pending_model: None,
        pending_switch: None,
        before: BTreeMap::new(),
        saved: None,
        touched: Some(BTreeSet::new()),
        ide_saves: BTreeMap::new(),
        claude_worktree_paths: BTreeSet::new(),
        turn: None,
        turns: Vec::new(),
        unsent_turns: BTreeSet::new(),
        subagents: Vec::new(),
        pending_rollback: 0,
        title_renamed: true,
        auto_title: None,
        ephemeral: false,
        pending_native_fork: None,
        needs_handoff: false,
        applied_files: BTreeMap::new(),
        pending_judge: None,
        ide_mcp_invocations: Vec::new(),
        startup_memory_ids: None,
        baseline_pending: false,
        context_usage: None,
    };
    let handle = Task::restore(file, shared.clone());
    {
        let mut s = handle.state.lock();
        s.busy = true;
        s.pending_prompt = Some(judge_prompt.clone());
    }
    tasks_map.write().insert(handle.id.clone(), handle.clone());
    handle.emit_task();
    handle.persist();
    shared.runtime.spawn(async move { handle.run_scheduled(judge_prompt, None, epoch).await });
    Ok(task)
}

/// The user's home, for tools that keep state there (Codex sessions).
fn home_dir() -> Option<PathBuf> {
    std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")).map(PathBuf::from)
}

/// How many times each file was written, in test builds: lets a test count a task's saves.
#[cfg(test)]
static FILE_WRITES: std::sync::LazyLock<Mutex<HashMap<PathBuf, u32>>> = std::sync::LazyLock::new(Mutex::default);

fn write_file(path: &Path, bytes: &[u8]) -> Result<(), String> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    let tmp = path.with_extension("json.tmp");
    (|| -> std::io::Result<()> {
        use std::io::Write;
        let mut file = std::fs::File::create(&tmp)?;
        file.write_all(bytes)?;
        // Without the flush, a power loss can keep the rename but not the data,
        // and this file is the only copy of the conversation.
        ide_vfs::sync(&file, path)?;
        drop(file);
        std::fs::rename(&tmp, path)
    })()
    .map_err(|e| e.to_string())?;
    #[cfg(test)]
    {
        *FILE_WRITES.lock().entry(path.to_owned()).or_default() += 1;
    }
    Ok(())
}

/// Subagent progress saved beside the task file, without rewriting the transcript.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SubagentSidecar {
    subagents: Vec<SavedSubagent>,
    cards: Vec<SavedSubagentCard>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SavedSubagentCard {
    owner: Option<String>,
    entry: AgentEntry,
}

fn subagent_sidecar_path(task_file: &Path) -> PathBuf {
    task_file.with_extension("subagents")
}

fn overlay_subagent_sidecar(history: &mut History, task_file: &Path) {
    let path = subagent_sidecar_path(task_file);
    let Ok(bytes) = std::fs::read(&path) else { return };
    match serde_json::from_slice::<SubagentSidecar>(&bytes) {
        Ok(save) => {
            history.conversation.restore_subagents(
                save.subagents,
                save.cards.into_iter().map(|card| (card.owner, card.entry)).collect(),
            );
        }
        Err(e) => tracing::warn!("reading subagents of agent task {}: {e}", path.display()),
    }
}

fn write_sidecar(path: &Path, bytes: &[u8]) -> Result<(), String> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    let tmp = path.with_extension("subagents.tmp");
    std::fs::write(&tmp, bytes).and_then(|()| std::fs::rename(&tmp, path)).map_err(|e| e.to_string())
}

fn remove_subagent_sidecar(task_file: &Path) {
    let _ = std::fs::remove_file(subagent_sidecar_path(task_file));
}

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> IdeResult<T> + Send + 'static) -> IdeResult<T> {
    tokio::task::spawn_blocking(f).await.map_err(|e| IdeError::internal(e.to_string()))?
}

fn git_enabled(shared: &Shared) -> bool {
    shared.git_enabled.read().as_ref().is_none_or(|hook| hook())
}

fn known_repos(shared: &Shared, cwd: &Path) -> Option<(PathBuf, ide_vcs::Repos)> {
    let repos = shared.repos.read().as_ref().and_then(|hook| hook(cwd))?;
    let canon = ide_core::canonicalize(cwd).unwrap_or_else(|_| cwd.to_path_buf());
    Some((canon, repos))
}

/// The worktree to accept from, its base, the project's root and what was changed as the task started.
type AcceptSource = (PathBuf, String, PathBuf, Arc<BTreeMap<String, worktree::Stamp>>);

/// [`blocking`] for work that runs git: the repositories it opens run the project's git.
/// Fails without running it while Git integration is off.
async fn vcs<T: Send + 'static>(shared: &Shared, f: impl FnOnce() -> IdeResult<T> + Send + 'static) -> IdeResult<T> {
    if !git_enabled(shared) {
        return Err(IdeError::unavailable("Git integration is disabled"));
    }
    let git = shared.git_executable.read().as_ref().and_then(|hook| hook());
    let known = known_repos(shared, &shared.paths.project_root);
    blocking(move || ide_vcs::with_git_executable(git.as_deref(), || worktree::with_known_repos(known, f))).await
}

/// [`vcs`] for work on a task's folder: `f` gets the working copy of another version control
/// system the folder is in, which needs no Git integration.
async fn checkout<T: Send + 'static>(
    shared: &Shared,
    cwd: PathBuf,
    f: impl FnOnce(Option<&dyn ide_vcs::Backend>) -> IdeResult<T> + Send + 'static,
) -> IdeResult<T> {
    let hook = shared.working_copy.read().clone();
    let enabled = git_enabled(shared);
    let git = shared.git_executable.read().as_ref().and_then(|hook| hook());
    let known = known_repos(shared, &cwd);
    blocking(move || {
        let wc = match hook {
            Some(hook) => backend_changes::find(&hook, enabled, &cwd)?,
            None => None,
        };
        if wc.is_none() && !enabled {
            return Err(IdeError::unavailable("Git integration is disabled"));
        }
        ide_vcs::with_git_executable(git.as_deref(), || worktree::with_known_repos(known, || f(wc.as_deref())))
    })
    .await
}

/// Like [`checkout`], but never fails when Git integration is disabled: recorded task edits and
/// saved `.before/` copies still work without Git.
async fn recorded_checkout<T: Send + 'static>(
    shared: &Shared,
    cwd: PathBuf,
    f: impl FnOnce(Option<&dyn ide_vcs::Backend>, bool) -> IdeResult<T> + Send + 'static,
) -> IdeResult<T> {
    let hook = shared.working_copy.read().clone();
    let enabled = git_enabled(shared);
    let git = shared.git_executable.read().as_ref().and_then(|hook| hook());
    let known = if enabled { known_repos(shared, &cwd) } else { None };
    blocking(move || {
        let wc = match hook {
            Some(hook) => backend_changes::find(&hook, enabled, &cwd).ok().flatten(),
            None => None,
        };
        if enabled {
            ide_vcs::with_git_executable(git.as_deref(), || {
                worktree::with_known_repos(known, || f(wc.as_deref(), true))
            })
        } else {
            f(wc.as_deref(), false)
        }
    })
    .await
}

enum InitialCapture {
    Snapshot(Option<Arc<worktree::TurnSnapshot>>),
    Unread,
}

fn capture_initial_snapshot(
    hook: Option<backend_changes::WorkingCopyHook>,
    enabled: bool,
    git: Option<PathBuf>,
    known: Option<(PathBuf, ide_vcs::Repos)>,
    cwd: &Path,
    cancel: Option<&ide_core::CancellationToken>,
) -> IdeResult<InitialCapture> {
    if cancel.is_some_and(ide_core::CancellationToken::is_cancelled) {
        return Err(IdeError::cancelled());
    }
    match hook.map(|hook| backend_changes::find(&hook, enabled, cwd)) {
        Some(Err(e)) => {
            tracing::warn!("reading the working copy as an agent task starts: {e}");
            Ok(InitialCapture::Unread)
        }
        Some(Ok(Some(wc))) => match backend_changes::capture_turn_snapshot(&*wc, cancel) {
            Ok(snap) => Ok(InitialCapture::Snapshot(Some(Arc::new(snap)))),
            Err(e) if e.kind == ide_core::error::ErrorKind::Cancelled => Err(e),
            Err(e) => {
                tracing::warn!("reading the changes there as an agent task starts: {e}");
                Ok(InitialCapture::Unread)
            }
        },
        _ if enabled => ide_vcs::with_git_executable(git.as_deref(), || {
            worktree::with_known_repos(known, || match worktree::capture_turn_snapshot(cwd, cancel) {
                Ok(snap) => Ok(InitialCapture::Snapshot(snap.map(Arc::new))),
                Err(e) if e.kind == ide_core::error::ErrorKind::Cancelled => Err(e),
                Err(e) => {
                    tracing::warn!("reading the checkout as an agent task starts: {e}");
                    Ok(InitialCapture::Snapshot(None))
                }
            })
        }),
        _ => Ok(InitialCapture::Snapshot(None)),
    }
}

/// A local task's initial branch/commit without running a full working-tree status scan.
async fn local_head(shared: &Shared, root: PathBuf) -> Option<(String, String)> {
    if !git_enabled(shared) {
        return None;
    }
    let git = shared.git_executable.read().as_ref().and_then(|hook| hook());
    let known = known_repos(shared, &root);
    blocking(move || {
        Ok(ide_vcs::with_git_executable(git.as_deref(), || {
            worktree::with_known_repos(known, || worktree::head_of(&root).ok())
        }))
    })
    .await
    .ok()
    .flatten()
}

/// A local task's start: the commit (in Git) and the files already changed.
async fn local_baseline(
    shared: &Shared,
    root: PathBuf,
) -> IdeResult<(Option<(String, String)>, worktree::CheckoutSnapshot)> {
    let hook = shared.working_copy.read().clone();
    let enabled = git_enabled(shared);
    let git = shared.git_executable.read().as_ref().and_then(|hook| hook());
    let known = known_repos(shared, &root);
    blocking(move || {
        Ok(match hook.map(|hook| backend_changes::find(&hook, enabled, &root)) {
            // The task starts all the same; what it can't do is roll back to here.
            Some(Err(e)) => {
                tracing::warn!("reading the working copy as an agent task starts: {e}");
                (None, unread_snapshot())
            }
            Some(Ok(Some(wc))) => {
                let start = backend_changes::task_start(&*wc).unwrap_or_else(|e| {
                    tracing::warn!("reading the changes there as an agent task starts: {e}");
                    unread_snapshot()
                });
                (None, start)
            }
            _ if enabled => ide_vcs::with_git_executable(git.as_deref(), || {
                worktree::with_known_repos(known, || {
                    (worktree::head_of(&root).ok(), worktree::snapshot_with_untracked(&root).unwrap_or_default())
                })
            }),
            _ => (None, worktree::CheckoutSnapshot::default()),
        })
    })
    .await
}

/// Copies the files a task finds changed as it starts into `dir`; whether anything was saved.
async fn save_before(
    shared: &Shared,
    cwd: PathBuf,
    snapshot: worktree::CheckoutSnapshot,
    dir: PathBuf,
) -> IdeResult<bool> {
    checkout(shared, cwd.clone(), move |wc| match wc {
        Some(wc) => backend_changes::save_before(wc, &snapshot, &dir),
        None => worktree::save_before(&cwd, &snapshot, &dir),
    })
    .await
}

fn unread_snapshot() -> worktree::CheckoutSnapshot {
    worktree::CheckoutSnapshot { before: backend_changes::unread(), ..Default::default() }
}

/// Reads of one kind (a task's changes, say) keyed by task. Reading a large project's
/// repositories takes a while, and the panels showing a task's changes ask again as events
/// arrive: the reads of one task run one at a time, and a request that waited for one to
/// finish takes the result of a read that started after it was made rather than reading again.
/// So a burst of requests costs at most two reads, and none gets a result older than itself.
struct ReadFlights<T> {
    started: AtomicU64,
    flights: Mutex<HashMap<String, Arc<Flight<T>>>>,
}

/// The last read of one key, with the number it started as.
type Flight<T> = tokio::sync::Mutex<Option<(u64, IdeResult<T>)>>;

impl<T> Default for ReadFlights<T> {
    fn default() -> Self {
        Self { started: AtomicU64::new(0), flights: Mutex::new(HashMap::new()) }
    }
}

impl<T: Clone> ReadFlights<T> {
    async fn read(&self, key: &str, read: impl std::future::Future<Output = IdeResult<T>>) -> IdeResult<T> {
        let asked = self.started.load(Ordering::SeqCst);
        let flight = self.flights.lock().entry(key.to_owned()).or_default().clone();
        let mut last = flight.lock().await;
        let out = match &*last {
            Some((started, result)) if *started > asked => result.clone(),
            _ => {
                let started = self.started.fetch_add(1, Ordering::SeqCst) + 1;
                let result = read.await;
                *last = Some((started, result.clone()));
                result
            }
        };
        drop(last);
        // Nobody else waits on it: drop the kept result with the entry.
        let mut flights = self.flights.lock();
        if flights.get(key).is_some_and(|f| Arc::ptr_eq(f, &flight) && Arc::strong_count(f) == 2) {
            flights.remove(key);
        }
        out
    }
}

async fn read_changes<T: Send + 'static>(
    shared: &Shared,
    cwd: PathBuf,
    f: impl FnOnce(Option<&dyn ide_vcs::Backend>) -> IdeResult<T> + Send + 'static,
) -> IdeResult<T> {
    let permit = shared.change_reads.clone().acquire_owned().await.map_err(|e| IdeError::internal(e.to_string()))?;
    checkout(shared, cwd, move |wc| {
        // Dropping the caller doesn't cancel a blocking job. Keep the slot with the work.
        let _permit = permit;
        f(wc)
    })
    .await
}

/// Nothing of `sessions` was deleted, for `reason`.
fn sessions_left(sessions: &[String], reason: impl Into<String>) -> AgentDeleteHistory {
    AgentDeleteHistory::Left { reason: reason.into(), sessions: u32::try_from(sessions.len()).unwrap_or(u32::MAX) }
}

/// Deletes `sessions` over ACP in their order. What is left is reported rather than raised: deleting
/// the task must not fail because the agent refused. An agent that stops answering isn't asked again.
async fn delete_sessions_over_acp(peer: &Peer, init: &acp::Negotiated, sessions: &[String]) -> AgentDeleteHistory {
    if !init.session("delete") {
        return sessions_left(sessions, "the agent does not delete its sessions");
    }
    let mut removed = 0u32;
    let mut failure = None;
    for session in sessions {
        let reply = tokio::time::timeout(
            SESSION_DELETE_TIMEOUT,
            peer.request::<_, Value>("session/delete", json!({ "sessionId": session }), None),
        )
        .await;
        match reply {
            Ok(Ok(_)) => removed += 1,
            Ok(Err(e)) => failure = Some(e.to_string()),
            Err(_) => {
                failure = Some("the agent did not answer in time".to_owned());
                break;
            }
        }
    }
    match failure {
        None => AgentDeleteHistory::Removed { sessions: removed },
        Some(reason) => {
            let all = u32::try_from(sessions.len()).unwrap_or(u32::MAX);
            AgentDeleteHistory::Left { reason, sessions: all - removed }
        }
    }
}

/// The sessions `peer` lists (`session/list`, following its cursor), or `None` when the agent
/// can't list sessions or load one again. Asks for each of `roots` and keeps the sessions that ran in
/// it; `None` asks for every session the agent has.
async fn list_sessions(
    peer: &Peer,
    provider: &str,
    roots: Option<&[PathBuf]>,
) -> Result<Option<Vec<ExternalSession>>, RpcError> {
    let reply = peer.request::<_, Value>("initialize", acp::initialize_params(&client_info()), None).await?;
    let init = acp::Negotiated::from_initialize(&reply);
    if !init.session("list") || !init.load_session() {
        return Ok(None);
    }
    let roots = roots.map_or_else(|| vec![None], |roots| roots.iter().map(|r| Some(r.as_path())).collect());
    let mut out: Vec<ExternalSession> = Vec::new();
    let mut seen = HashSet::new();
    for root in roots {
        // Agents may match `cwd` as a string: pass the project root as it is spelled.
        let project = root.map(Path::to_string_lossy);
        let mut cursor: Option<String> = None;
        for _ in 0..SESSION_LIST_PAGES {
            let mut params = json!({});
            if let Some(cwd) = &project {
                params["cwd"] = json!(cwd);
            }
            if let Some(c) = &cursor {
                params["cursor"] = json!(c);
            }
            let page = peer.request::<_, Value>("session/list", params, None).await?;
            out.extend(
                page.get("sessions")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                    .filter_map(|s| listed_session(provider, root, s))
                    .filter(|s| seen.insert(s.session_id.clone())),
            );
            cursor = page.get("nextCursor").and_then(Value::as_str).filter(|c| !c.is_empty()).map(str::to_owned);
            if cursor.is_none() {
                break;
            }
        }
    }
    Ok(Some(out))
}

/// One `session/list` entry as an importable session, when it ran in `root` or below (`None`
/// keeps every entry).
fn listed_session(provider: &str, root: Option<&Path>, session: &Value) -> Option<ExternalSession> {
    let session_id = session.get("sessionId").and_then(Value::as_str).filter(|id| !id.is_empty())?;
    let cwd = session.get("cwd").and_then(Value::as_str);
    if let (Some(root), Some(cwd)) = (root, cwd)
        && !Path::new(cwd).starts_with(root)
    {
        return None;
    }
    let title =
        session.get("title").and_then(Value::as_str).map(str::trim).filter(|t| !t.is_empty()).unwrap_or(session_id);
    let updated_ms = session
        .get("updatedAt")
        .and_then(Value::as_str)
        .and_then(|t| automation::parse_iso_timestamp_ms(t).ok())
        .unwrap_or(0.0);
    let created_ms =
        session.get("timeCreated").and_then(Value::as_str).and_then(|t| automation::parse_iso_timestamp_ms(t).ok());
    // Agents that name the parent (the day the protocol carries it) need no database.
    let parent_session_id =
        session.get("parentSessionId").and_then(Value::as_str).filter(|id| !id.is_empty()).map(str::to_owned);
    Some(ExternalSession {
        provider: provider.to_owned(),
        session_id: session_id.to_owned(),
        title: title.to_owned(),
        cwd: cwd.map(str::to_owned),
        updated_ms,
        created_ms,
        in_use: false,
        forkable: false,
        parent_session_id,
        worktree: None,
    })
}

/// The folders whose sessions `scope` lists, or `None` for every folder on the machine.
fn session_folders(shared: &Shared, scope: SessionScope) -> IdeResult<Option<Vec<external::SessionFolder>>> {
    let root = &shared.paths.project_root;
    match scope {
        SessionScope::Project => Ok(Some(
            shared.project_folders().into_iter().map(|path| external::SessionFolder { path, worktree: None }).collect(),
        )),
        SessionScope::Repository => {
            if !git_enabled(shared) {
                return Err(IdeError::unavailable("Git integration is disabled"));
            }
            let git = shared.git_executable.read().as_ref().and_then(|hook| hook());
            ide_vcs::with_git_executable(git.as_deref(), || {
                // Several when they lie below the project's folder.
                let repos = match known_repos(shared, root) {
                    Some((_, repos)) => repos.all().to_vec(),
                    None => {
                        let found: Vec<_> =
                            shared.project_folders().iter().map(|f| Repo::discover(f)).collect::<IdeResult<_>>()?;
                        found.into_iter().flatten().map(Arc::new).collect()
                    }
                };
                external::repository_folders(&shared.project_folders(), &repos).map(Some)
            })
        }
        SessionScope::All => Ok(None),
    }
}

#[cfg(test)]
mod replay;
#[cfg(test)]
mod replay_tests;
#[cfg(test)]
mod tests;
#[cfg(test)]
mod writer_conflict_tests;

/// The name agents know the built-in server by (its tools are `mcp__OpenIDEA__…` in Claude Code).
const BUILTIN_SERVER: &str = "OpenIDEA";

fn stdio_mcp_servers(
    executable: Option<&std::path::Path>,
    supported: bool,
    root: &std::path::Path,
    session_nonce: Option<&str>,
) -> Vec<Value> {
    let Some(executable) = executable.filter(|_| supported) else { return Vec::new() };
    let command = ide_mcp::stdio_command(executable, root);
    let mut env: Vec<Value> = ["OPENIDEA_SERVER_HOME", "OPENIDEA_DATA_DIR"]
        .into_iter()
        .filter_map(|name| std::env::var(name).ok().map(|value| json!({ "name": name, "value": value })))
        .collect();
    if let Some(nonce) = session_nonce.filter(|s| !s.is_empty()) {
        env.push(json!({ "name": ide_mcp::SESSION_NONCE_ENV, "value": nonce }));
    }
    vec![json!({ "name": BUILTIN_SERVER, "command": command[0], "args": command[1..], "env": env })]
}

/// What was sent of a streaming text: its first `bytes` (`utf16` UTF-16 units), hashed. The
/// text only grows while it streams; the hash tells one that went on from one that was replaced
/// (at its end or anywhere before) without keeping a copy of it.
struct Sent {
    index: usize,
    bytes: usize,
    utf16: usize,
    hash: u64,
}

impl Sent {
    fn new(index: usize, text: &str) -> Self {
        Self { index, bytes: text.len(), utf16: text.encode_utf16().count(), hash: Self::digest(text) }
    }

    fn digest(text: &str) -> u64 {
        let mut hasher = DefaultHasher::new();
        hasher.write(text.as_bytes());
        hasher.finish()
    }

    /// `text` at `index` as sent after this, when it is this text with more at the end.
    fn extended(&self, index: usize, text: &str) -> Option<Self> {
        if self.index != index || text.len() <= self.bytes || !text.is_char_boundary(self.bytes) {
            return None;
        }
        let mut hasher = DefaultHasher::new();
        hasher.write(&text.as_bytes()[..self.bytes]);
        if hasher.finish() != self.hash {
            return None;
        }
        let more = &text[self.bytes..];
        hasher.write(more.as_bytes());
        Some(Self { index, bytes: text.len(), utf16: self.utf16 + more.encode_utf16().count(), hash: hasher.finish() })
    }

    /// Whether `text` is exactly what was sent.
    fn is(&self, text: &str) -> bool {
        text.len() == self.bytes && Self::digest(text) == self.hash
    }
}

/// A running tool call as last sent: the entry without its output, and what was sent of that.
struct SentTool {
    call: AgentEntry,
    output: Sent,
}

/// What each window was last sent of the entries that stream, so the next flush sends the rest.
#[derive(Default)]
struct Streamed {
    /// The message each session streams now.
    messages: HashMap<Session, Sent>,
    /// The tool calls still running, by session and entry index.
    tools: HashMap<(Session, usize), SentTool>,
}

impl Streamed {
    fn clear(&mut self) {
        self.messages.clear();
        self.tools.clear();
    }
}

/// The event that brings the UI's copy of entry `i` up to date: only the new text when
/// it extends the message (or the tool output) last sent, else the whole entry; `None`
/// when the UI's copy of a tool already is the entry.
fn entry_event(
    task: &str,
    streamed: &mut Streamed,
    subagent: Session,
    i: usize,
    entry: &AgentEntry,
) -> Option<AgentEvent> {
    let whole = |subagent| AgentEvent::Entry { task: task.to_owned(), subagent, index: i as u32, entry: entry.clone() };
    let text = match entry {
        AgentEntry::Agent { text, .. } | AgentEntry::Thought { text, .. } => Some(text),
        AgentEntry::Tool { .. } => return tool_event(task, streamed, subagent, i, entry),
        _ => None,
    };
    let Some(text) = text else {
        if matches!(entry, AgentEntry::Subagent { .. }) {
            streamed.tools.remove(&(subagent.clone(), i));
        }
        if streamed.messages.get(&subagent).is_some_and(|sent| sent.index == i) {
            streamed.messages.remove(&subagent);
        }
        return Some(whole(subagent));
    };
    match streamed.messages.get(&subagent).and_then(|sent| Some((sent.bytes, sent.utf16, sent.extended(i, text)?))) {
        Some((bytes, from, sent)) => {
            streamed.messages.insert(subagent.clone(), sent);
            Some(AgentEvent::Append {
                task: task.to_owned(),
                subagent,
                index: i as u32,
                from: from as u32,
                text: text[bytes..].to_owned(),
            })
        }
        None => {
            streamed.messages.insert(subagent.clone(), Sent::new(i, text));
            Some(whole(subagent))
        }
    }
}

/// Captures a complete observability snapshot of `task` (entries, subagents, IDE MCP calls)
/// together with `(instance_id, observability_rev)` observed before locking `state`.
fn snapshot_of_task(task: &Arc<Task>) -> (TaskObservabilitySnapshot, u64, u64) {
    let rev = task.observability_rev.load(Ordering::Acquire);
    let s = task.state.lock();
    let subagents =
        s.history.conversation.saved_subagents().into_iter().map(|sub| (sub.id, sub.parent, sub.entries)).collect();
    let snap = TaskObservabilitySnapshot {
        task: s.task.clone(),
        entries: s.history.conversation.main.entries.clone(),
        subagents,
        ide_mcp_invocations: s.ide_mcp_invocations.clone(),
        startup_memory_ids: s.startup_memory_ids.clone(),
    };
    (snap, task.instance_id, rev)
}

/// [`entry_event`] for a tool call: the output it grew by while the rest of it is unchanged.
fn tool_event(
    task: &str,
    streamed: &mut Streamed,
    subagent: Session,
    i: usize,
    entry: &AgentEntry,
) -> Option<AgentEvent> {
    let AgentEntry::Tool {
        id,
        title,
        kind,
        status,
        locations,
        images,
        output,
        diffs,
        started_ms,
        ended_ms,
        command,
        raw_command,
        description,
        attribution,
        compaction,
    } = entry
    else {
        return None;
    };
    let call = AgentEntry::Tool {
        id: id.clone(),
        title: title.clone(),
        kind: kind.clone(),
        status: *status,
        locations: locations.clone(),
        images: images.clone(),
        output: None,
        diffs: diffs.clone(),
        started_ms: *started_ms,
        ended_ms: *ended_ms,
        command: command.clone(),
        raw_command: raw_command.clone(),
        description: description.clone(),
        attribution: attribution.as_ref().map(|a| {
            let mut stripped = (**a).clone();
            stripped.result_bytes = None;
            Box::new(stripped)
        }),
        compaction: compaction.clone(),
    };
    let text = output.as_deref().unwrap_or_default();
    let key = (subagent, i);
    if let Some(sent) = streamed.tools.get_mut(&key).filter(|sent| sent.call == call) {
        if let Some(output) = sent.output.extended(i, text) {
            let (bytes, from) = (sent.output.bytes, sent.output.utf16);
            sent.output = output;
            return Some(AgentEvent::ToolOutput {
                task: task.to_owned(),
                subagent: key.0,
                index: i as u32,
                from: from as u32,
                text: text[bytes..].to_owned(),
            });
        }
        if sent.output.is(text) {
            return None;
        }
    }
    if matches!(status, AgentToolStatus::Pending | AgentToolStatus::Running) {
        streamed.tools.insert(key.clone(), SentTool { call, output: Sent::new(i, text) });
    } else {
        streamed.tools.remove(&key);
    }
    Some(AgentEvent::Entry { task: task.to_owned(), subagent: key.0, index: i as u32, entry: entry.clone() })
}

fn is_codex_writer_conflict(driver: provider::Driver, error: &RpcError) -> bool {
    driver == provider::Driver::Codex
        && matches!(error, RpcError::Server { message, .. } if message.contains("already has an active writer"))
}

struct SessionOpenError {
    message: String,
    acp_fallback: native::copilot::AcpFallback,
}

impl SessionOpenError {
    fn no_fallback(message: impl Into<String>) -> Self {
        Self { message: message.into(), acp_fallback: native::copilot::AcpFallback::None }
    }
}

/// Background loads of recorded sessions at the same time, and agents left running after one.
const MAX_HISTORY_LOADS: usize = 2;

/// Limits the agents started only to read a recorded history.
struct HistoryLoads {
    running: tokio::sync::Semaphore,
    /// Tasks whose agent still runs after a load, oldest first, with their turn count then.
    kept: Mutex<VecDeque<(std::sync::Weak<Task>, u64)>>,
}

impl Default for HistoryLoads {
    fn default() -> Self {
        Self { running: tokio::sync::Semaphore::new(MAX_HISTORY_LOADS), kept: Mutex::default() }
    }
}

#[derive(Clone, PartialEq, Eq)]
enum RecordedLoad {
    NotStarted,
    Running,
    Done,
    Failed(String, std::time::Instant),
}

/// Why a session opens: for a message, whose failure the user sees, or to show the recorded history.
#[derive(Clone, Copy, PartialEq, Eq)]
enum OpenFor {
    Message,
    History,
    Refresh,
}

/// Registers an opening peer on `task.connecting_peer` so `kill()` can terminate it
/// mid-handshake, and kills it on early error return.
struct OpeningPeer<'a> {
    task: &'a Task,
    peer: Option<Peer>,
}

impl<'a> OpeningPeer<'a> {
    fn register(task: &'a Task, peer: Peer, epoch: u64) -> Option<Self> {
        let file = task.file.lock();
        let mut slot = task.connecting_peer.lock();
        if file.deleted || task.shared.shut_down_since(epoch) {
            drop(slot);
            peer.kill();
            return None;
        }
        *slot = Some(peer.clone());
        Some(Self { task, peer: Some(peer) })
    }

    /// Hands ownership to `ensure_session`, which clears `connecting_peer` right after
    /// publishing `live` so there is no gap where `kill()` could miss the peer.
    fn hand_off(&mut self) {
        self.peer = None;
    }
}

impl Drop for OpeningPeer<'_> {
    fn drop(&mut self) {
        if let Some(peer) = self.peer.take() {
            *self.task.connecting_peer.lock() = None;
            peer.kill();
        }
    }
}

fn is_headless_protocol_error(code: i64) -> bool {
    matches!(
        code,
        ide_jsonrpc::codes::PARSE_ERROR
            | ide_jsonrpc::codes::INVALID_REQUEST
            | ide_jsonrpc::codes::METHOD_NOT_FOUND
            | ide_jsonrpc::codes::INVALID_PARAMS
    )
}

/// Keeps `task.usage.size` aligned with the active model and `context_tier` when pricing
/// metadata reports the selected tier's token limit.
fn sync_usage_context_size(task: &mut AgentTask) {
    let Some(usage) = task.usage.as_mut() else { return };
    let Some(model_opt) = task.config.iter().find(|o| o.category.as_deref() == Some("model")) else { return };
    let Some(model_id) = model_opt.current.as_deref() else { return };
    let Some(pricing) = model_opt.values.iter().find(|v| v.value == model_id).and_then(|v| v.pricing.as_deref()) else {
        return;
    };
    let tier = task
        .config
        .iter()
        .find(|o| config::is_context_option(&o.id))
        .and_then(|o| o.current.as_deref())
        .unwrap_or("default");
    if let Some(tokens) = pricing
        .tiers
        .get(tier)
        .or_else(|| pricing.tiers.get("default"))
        .or_else(|| pricing.tiers.get("long_context"))
        .and_then(|t| t.context_tokens)
        .filter(|&n| n > 0)
    {
        usage.size = tokens;
    }
}

const MAX_PROMPT_SUGGESTIONS: usize = 5;

/// Extracts plain-text prompt suggestions from an ACP `prompt_suggestions_update` payload.
fn prompt_suggestions_of(update: &Value) -> Vec<String> {
    let Some(items) = update.get("suggestions").and_then(Value::as_array) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for item in items {
        let Some(blocks) = item.get("prompt").and_then(Value::as_array) else {
            continue;
        };
        let mut text = String::new();
        for block in blocks {
            match block.get("type").and_then(Value::as_str) {
                Some("text") => {
                    if let Some(s) = block.get("text").and_then(Value::as_str) {
                        text.push_str(s);
                    }
                }
                Some("resource_link") => {
                    let label = block
                        .get("name")
                        .and_then(Value::as_str)
                        .filter(|s| !s.trim().is_empty())
                        .or_else(|| block.get("uri").and_then(Value::as_str).and_then(|u| u.rsplit('/').next()));
                    if let Some(label) = label {
                        if !text.is_empty() && !text.ends_with(char::is_whitespace) {
                            text.push(' ');
                        }
                        text.push('@');
                        text.push_str(label.trim());
                    }
                }
                _ => {}
            }
        }
        let trimmed = text.trim();
        if !trimmed.is_empty() && !out.iter().any(|existing| existing == trimmed) {
            out.push(trimmed.to_owned());
            if out.len() >= MAX_PROMPT_SUGGESTIONS {
                break;
            }
        }
    }
    out
}

#[cfg(test)]
mod prompt_suggestion_tests {
    use super::prompt_suggestions_of;
    use serde_json::json;

    #[test]
    fn parses_text_and_resource_link_prompt_suggestions() {
        let update = json!({
            "sessionUpdate": "prompt_suggestions_update",
            "suggestions": [
                { "prompt": [{ "type": "text", "text": "Run the unit tests" }] },
                {
                    "prompt": [
                        { "type": "text", "text": "Explain " },
                        { "type": "resource_link", "uri": "file:///repo/src/lib.rs", "name": "src/lib.rs" }
                    ]
                },
                { "prompt": [{ "type": "text", "text": "   " }] },
                { "prompt": [{ "type": "text", "text": "Run the unit tests" }] }
            ]
        });
        assert_eq!(prompt_suggestions_of(&update), vec!["Run the unit tests", "Explain @src/lib.rs"]);
        assert!(prompt_suggestions_of(&json!({ "suggestions": [] })).is_empty());
    }

    #[test]
    fn fs_change_log_tracks_clean_scoped_overflow_and_detach() {
        use super::{FsChangeLog, MAX_TRACKED_FS_EVENTS, SCOPED_PREVIEW_PATH_LIMIT, WatchedChange, WatchedDelta};
        use std::path::PathBuf;

        let mut log = FsChangeLog::default();
        assert_eq!(log.since(0), WatchedDelta::Unwatched);

        log.set_attached(true);
        let s0 = log.seq;
        assert_eq!(log.since(s0), WatchedDelta::Clean);

        let p1 = PathBuf::from("/work/repo-a/file.rs");
        let r1 = PathBuf::from("/work/repo-b");
        log.record(WatchedChange::Paths(vec![p1.clone(), p1.clone()]));
        let s1 = log.record(WatchedChange::RepoRoot(r1.clone()));
        assert_eq!(log.since(s0), WatchedDelta::Scoped { seq: s1, paths: vec![p1], repo_roots: vec![r1] });
        assert_eq!(log.since(s1), WatchedDelta::Clean);

        // Exceeding the scoped path limit falls back to FullRescan.
        let many: Vec<PathBuf> =
            (0..=SCOPED_PREVIEW_PATH_LIMIT).map(|i| PathBuf::from(format!("/work/f_{i}"))).collect();
        let s2 = log.record(WatchedChange::Paths(many));
        assert_eq!(log.since(s1), WatchedDelta::FullRescan { seq: s2 });

        // Overflowing the bounded event ring also falls back to FullRescan for stale cursors.
        for i in 0..=MAX_TRACKED_FS_EVENTS {
            log.record(WatchedChange::Paths(vec![PathBuf::from(format!("/work/ring_{i}"))]));
        }
        assert!(matches!(log.since(s2), WatchedDelta::FullRescan { .. }));

        // Detaching returns Unwatched cleanly.
        log.set_attached(false);
        assert_eq!(log.since(log.seq), WatchedDelta::Unwatched);
    }
}
