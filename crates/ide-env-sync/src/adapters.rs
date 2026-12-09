//! Declarative, versioned per-agent adapter registry.
//!
//! Each adapter declares its paths, file-matching rules, merge strategy, trust class,
//! and portability policy instead of hardcoding agent layouts across core sync logic.

use crate::model::{
    ADAPTER_SCHEMA_VERSION, EnvSyncAgent, EnvSyncCategory, EnvSyncMergeStrategy, EnvSyncScope, EnvSyncTrust,
};

/// How an adapter handles local home/workspace paths inside its assets.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PathPolicy {
    /// Never auto-rewrite free text (Markdown instructions/rules); flag hardcoded paths as warnings.
    WarnOnly,
    /// Apply recorded, reversible transforms on structured config keys and normalize before hashing.
    ReversibleRewrite,
}

/// How an adapter locates files under its scope root (`~` or workspace root).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MatchRule {
    /// One exact relative file (e.g. `.claude/CLAUDE.md`).
    ExactFile(&'static str),
    /// All text files under a relative directory matching optional suffix (e.g. `.md` or `.instructions.md`).
    DirectoryFiles { dir: &'static str, suffix: Option<&'static str>, max_depth: usize },
    /// Skill directories under a root (each subdirectory containing `SKILL.md`, plus its non-binary support files).
    SkillRoot { dir: &'static str, max_depth: usize },
    /// Structured JSON/TOML file patched at specific key paths only.
    StructuredFile { path: &'static str, keys: &'static [&'static str] },
    /// OpenIDEA global `settings.toml` located under `config_dir` (portable keys only).
    OpenIdeaGlobalSettings { keys: &'static [&'static str] },
    /// OpenIDEA workspace `.openidea/settings.toml` (portable keys only, excluding machine SDK paths).
    OpenIdeaWorkspaceSettings { keys: &'static [&'static str] },
    /// Agent CLI plugins discovered via `ide_agent::plugins`.
    AgentCliPlugins,
}

/// Declarative specification for one adapter entry.
#[derive(Clone, Copy, Debug)]
pub struct AdapterSpec {
    pub id: &'static str,
    pub version: u32,
    pub agent: EnvSyncAgent,
    pub scope: EnvSyncScope,
    pub category: EnvSyncCategory,
    pub default_trust: EnvSyncTrust,
    pub merge_strategy: EnvSyncMergeStrategy,
    pub path_policy: PathPolicy,
    pub match_rule: MatchRule,
    pub label: &'static str,
}

/// Portable keys of global `~/.openidea/config/settings.toml` synced across hosts.
/// Includes `mcpServer.enabled` so remote built-in agents can use IDE tools out of the box (#6657).
pub const OPENIDEA_USER_MCP_KEYS: &[&str] = &["agents.mcpServers", "mcpServer.enabled"];

/// Portable agent default/policy keys of global `~/.openidea/config/settings.toml`.
pub const OPENIDEA_USER_DEFAULT_KEYS: &[&str] =
    &["agents.defaults", "agents.newTaskApprovals", "agents.skills", "agents.safeCommands", "agents.allowedCommands"];

/// Portable workspace `.openidea/settings.toml` keys (explicitly excludes machine-specific SDK/JRE/interpreter paths).
pub const OPENIDEA_WORKSPACE_PORTABLE_KEYS: &[&str] = &[
    "agents.mcpServers",
    "agents.skills",
    "spelling.projectWords",
    "editor.formatOnSave",
    "editor.tabSize",
    "editor.insertSpaces",
    "inspections",
];

/// Machine-specific key prefixes that must never be synced in workspace settings.
pub const EXCLUDED_WORKSPACE_SETTINGS_PREFIXES: &[&str] = &[
    "languages.java.maven.home",
    "languages.java.gradle.home",
    "languages.java.jdk",
    "languages.java.runnerJre",
    "languages.python.interpreter",
    "languages.python.venv",
    "languages.node.path",
    "languages.go.goroot",
    "languages.rust.toolchain",
    "sdk.",
];

/// Directory names skipped during recursive discovery.
pub const SKIP_DISCOVERY_DIRS: &[&str] =
    &[".git", "node_modules", "target", "dist", "build", "out", "vendor", "coverage", "__pycache__", ".venv", "venv"];

/// File extensions treated as executable scripts inside skill/hook directories.
pub const SCRIPT_EXTENSIONS: &[&str] =
    &["sh", "bash", "zsh", "fish", "py", "rb", "pl", "js", "mjs", "cjs", "ts", "mts", "ps1", "bat", "cmd"];

/// File extensions treated as native compiled binaries (never copied blindly across OS/arch).
pub const NATIVE_BINARY_EXTENSIONS: &[&str] = &["so", "dylib", "dll", "exe", "node", "a", "lib", "o", "obj"];

/// Declarative v1 adapter registry covering all supported coding agents and OpenIDEA settings.
pub const ADAPTERS: &[AdapterSpec] = &[
    // ─── User Scope: Instructions & Memories ─────────────────────────────
    AdapterSpec {
        id: "copilot.user.instructions_main",
        version: ADAPTER_SCHEMA_VERSION,
        agent: EnvSyncAgent::Copilot,
        scope: EnvSyncScope::User,
        category: EnvSyncCategory::Instructions,
        default_trust: EnvSyncTrust::SafeText,
        merge_strategy: EnvSyncMergeStrategy::WholeTextFile,
        path_policy: PathPolicy::WarnOnly,
        match_rule: MatchRule::ExactFile(".copilot/copilot-instructions.md"),
        label: "Copilot User Instructions",
    },
    AdapterSpec {
        id: "copilot.user.instructions_dir",
        version: ADAPTER_SCHEMA_VERSION,
        agent: EnvSyncAgent::Copilot,
        scope: EnvSyncScope::User,
        category: EnvSyncCategory::Instructions,
        default_trust: EnvSyncTrust::SafeText,
        merge_strategy: EnvSyncMergeStrategy::WholeTextFile,
        path_policy: PathPolicy::WarnOnly,
        match_rule: MatchRule::DirectoryFiles {
            dir: ".copilot/instructions",
            suffix: Some(".instructions.md"),
            max_depth: 4,
        },
        label: "Copilot Scoped Instructions",
    },
    AdapterSpec {
        id: "claude.user.instructions",
        version: ADAPTER_SCHEMA_VERSION,
        agent: EnvSyncAgent::Claude,
        scope: EnvSyncScope::User,
        category: EnvSyncCategory::Instructions,
        default_trust: EnvSyncTrust::SafeText,
        merge_strategy: EnvSyncMergeStrategy::WholeTextFile,
        path_policy: PathPolicy::WarnOnly,
        match_rule: MatchRule::ExactFile(".claude/CLAUDE.md"),
        label: "Claude User Instructions",
    },
    AdapterSpec {
        id: "claude.user.rules",
        version: ADAPTER_SCHEMA_VERSION,
        agent: EnvSyncAgent::Claude,
        scope: EnvSyncScope::User,
        category: EnvSyncCategory::Instructions,
        default_trust: EnvSyncTrust::SafeText,
        merge_strategy: EnvSyncMergeStrategy::WholeTextFile,
        path_policy: PathPolicy::WarnOnly,
        match_rule: MatchRule::DirectoryFiles { dir: ".claude/rules", suffix: Some(".md"), max_depth: 4 },
        label: "Claude User Rules",
    },
    AdapterSpec {
        id: "codex.user.instructions",
        version: ADAPTER_SCHEMA_VERSION,
        agent: EnvSyncAgent::Codex,
        scope: EnvSyncScope::User,
        category: EnvSyncCategory::Instructions,
        default_trust: EnvSyncTrust::SafeText,
        merge_strategy: EnvSyncMergeStrategy::WholeTextFile,
        path_policy: PathPolicy::WarnOnly,
        match_rule: MatchRule::ExactFile(".codex/AGENTS.md"),
        label: "Codex User Instructions",
    },
    AdapterSpec {
        id: "codex.user.instructions_override",
        version: ADAPTER_SCHEMA_VERSION,
        agent: EnvSyncAgent::Codex,
        scope: EnvSyncScope::User,
        category: EnvSyncCategory::Instructions,
        default_trust: EnvSyncTrust::SafeText,
        merge_strategy: EnvSyncMergeStrategy::WholeTextFile,
        path_policy: PathPolicy::WarnOnly,
        match_rule: MatchRule::ExactFile(".codex/AGENTS.override.md"),
        label: "Codex Override Instructions",
    },
    AdapterSpec {
        id: "gemini.user.instructions",
        version: ADAPTER_SCHEMA_VERSION,
        agent: EnvSyncAgent::Gemini,
        scope: EnvSyncScope::User,
        category: EnvSyncCategory::Instructions,
        default_trust: EnvSyncTrust::SafeText,
        merge_strategy: EnvSyncMergeStrategy::WholeTextFile,
        path_policy: PathPolicy::WarnOnly,
        match_rule: MatchRule::ExactFile(".gemini/GEMINI.md"),
        label: "Gemini User Instructions",
    },
    AdapterSpec {
        id: "cursor.user.rules",
        version: ADAPTER_SCHEMA_VERSION,
        agent: EnvSyncAgent::Cursor,
        scope: EnvSyncScope::User,
        category: EnvSyncCategory::Instructions,
        default_trust: EnvSyncTrust::SafeText,
        merge_strategy: EnvSyncMergeStrategy::WholeTextFile,
        path_policy: PathPolicy::WarnOnly,
        match_rule: MatchRule::DirectoryFiles { dir: ".cursor/rules", suffix: None, max_depth: 4 },
        label: "Cursor User Rules",
    },
    AdapterSpec {
        id: "shared.user.instructions",
        version: ADAPTER_SCHEMA_VERSION,
        agent: EnvSyncAgent::Shared,
        scope: EnvSyncScope::User,
        category: EnvSyncCategory::Instructions,
        default_trust: EnvSyncTrust::SafeText,
        merge_strategy: EnvSyncMergeStrategy::WholeTextFile,
        path_policy: PathPolicy::WarnOnly,
        match_rule: MatchRule::ExactFile(".agents/AGENTS.md"),
        label: "Shared AGENTS.md",
    },
    AdapterSpec {
        id: "hermes.user.memory",
        version: ADAPTER_SCHEMA_VERSION,
        agent: EnvSyncAgent::Hermes,
        scope: EnvSyncScope::User,
        category: EnvSyncCategory::Instructions,
        default_trust: EnvSyncTrust::SafeText,
        merge_strategy: EnvSyncMergeStrategy::WholeTextFile,
        path_policy: PathPolicy::WarnOnly,
        match_rule: MatchRule::DirectoryFiles { dir: ".hermes/memories", suffix: Some(".md"), max_depth: 2 },
        label: "Hermes Memories",
    },
    // ─── User Scope: Skills, Subagents & Slash Commands ──────────────────
    AdapterSpec {
        id: "shared.user.skills",
        version: ADAPTER_SCHEMA_VERSION,
        agent: EnvSyncAgent::Shared,
        scope: EnvSyncScope::User,
        category: EnvSyncCategory::Skills,
        default_trust: EnvSyncTrust::SafeText,
        merge_strategy: EnvSyncMergeStrategy::WholeTextFile,
        path_policy: PathPolicy::WarnOnly,
        match_rule: MatchRule::SkillRoot { dir: ".agents/skills", max_depth: 5 },
        label: "Shared Skills",
    },
    AdapterSpec {
        id: "openidea.user.skills",
        version: ADAPTER_SCHEMA_VERSION,
        agent: EnvSyncAgent::OpenIdea,
        scope: EnvSyncScope::User,
        category: EnvSyncCategory::Skills,
        default_trust: EnvSyncTrust::SafeText,
        merge_strategy: EnvSyncMergeStrategy::WholeTextFile,
        path_policy: PathPolicy::WarnOnly,
        match_rule: MatchRule::SkillRoot { dir: ".openidea/config/skills", max_depth: 5 },
        label: "OpenIDEA Skills",
    },
    AdapterSpec {
        id: "claude.user.skills",
        version: ADAPTER_SCHEMA_VERSION,
        agent: EnvSyncAgent::Claude,
        scope: EnvSyncScope::User,
        category: EnvSyncCategory::Skills,
        default_trust: EnvSyncTrust::SafeText,
        merge_strategy: EnvSyncMergeStrategy::WholeTextFile,
        path_policy: PathPolicy::WarnOnly,
        match_rule: MatchRule::SkillRoot { dir: ".claude/skills", max_depth: 5 },
        label: "Claude Skills",
    },
    AdapterSpec {
        id: "copilot.user.skills",
        version: ADAPTER_SCHEMA_VERSION,
        agent: EnvSyncAgent::Copilot,
        scope: EnvSyncScope::User,
        category: EnvSyncCategory::Skills,
        default_trust: EnvSyncTrust::SafeText,
        merge_strategy: EnvSyncMergeStrategy::WholeTextFile,
        path_policy: PathPolicy::WarnOnly,
        match_rule: MatchRule::SkillRoot { dir: ".copilot/skills", max_depth: 5 },
        label: "Copilot Skills",
    },
    AdapterSpec {
        id: "codex.user.skills",
        version: ADAPTER_SCHEMA_VERSION,
        agent: EnvSyncAgent::Codex,
        scope: EnvSyncScope::User,
        category: EnvSyncCategory::Skills,
        default_trust: EnvSyncTrust::SafeText,
        merge_strategy: EnvSyncMergeStrategy::WholeTextFile,
        path_policy: PathPolicy::WarnOnly,
        match_rule: MatchRule::SkillRoot { dir: ".codex/skills", max_depth: 5 },
        label: "Codex Skills",
    },
    AdapterSpec {
        id: "cursor.user.skills",
        version: ADAPTER_SCHEMA_VERSION,
        agent: EnvSyncAgent::Cursor,
        scope: EnvSyncScope::User,
        category: EnvSyncCategory::Skills,
        default_trust: EnvSyncTrust::SafeText,
        merge_strategy: EnvSyncMergeStrategy::WholeTextFile,
        path_policy: PathPolicy::WarnOnly,
        match_rule: MatchRule::SkillRoot { dir: ".cursor/skills", max_depth: 5 },
        label: "Cursor Skills",
    },
    AdapterSpec {
        id: "claude.user.agents",
        version: ADAPTER_SCHEMA_VERSION,
        agent: EnvSyncAgent::Claude,
        scope: EnvSyncScope::User,
        category: EnvSyncCategory::Commands,
        default_trust: EnvSyncTrust::SafeText,
        merge_strategy: EnvSyncMergeStrategy::WholeTextFile,
        path_policy: PathPolicy::WarnOnly,
        match_rule: MatchRule::DirectoryFiles { dir: ".claude/agents", suffix: Some(".md"), max_depth: 4 },
        label: "Claude Subagents",
    },
    AdapterSpec {
        id: "claude.user.commands",
        version: ADAPTER_SCHEMA_VERSION,
        agent: EnvSyncAgent::Claude,
        scope: EnvSyncScope::User,
        category: EnvSyncCategory::Commands,
        default_trust: EnvSyncTrust::SafeText,
        merge_strategy: EnvSyncMergeStrategy::WholeTextFile,
        path_policy: PathPolicy::WarnOnly,
        match_rule: MatchRule::DirectoryFiles { dir: ".claude/commands", suffix: Some(".md"), max_depth: 4 },
        label: "Claude Commands",
    },
    AdapterSpec {
        id: "copilot.user.prompts",
        version: ADAPTER_SCHEMA_VERSION,
        agent: EnvSyncAgent::Copilot,
        scope: EnvSyncScope::User,
        category: EnvSyncCategory::Commands,
        default_trust: EnvSyncTrust::SafeText,
        merge_strategy: EnvSyncMergeStrategy::WholeTextFile,
        path_policy: PathPolicy::WarnOnly,
        match_rule: MatchRule::DirectoryFiles { dir: ".copilot/prompts", suffix: Some(".md"), max_depth: 4 },
        label: "Copilot Prompts",
    },
    // ─── User Scope: Hooks (Executable category) ─────────────────────────
    AdapterSpec {
        id: "claude.user.hooks_settings",
        version: ADAPTER_SCHEMA_VERSION,
        agent: EnvSyncAgent::Claude,
        scope: EnvSyncScope::User,
        category: EnvSyncCategory::Hooks,
        default_trust: EnvSyncTrust::Executable,
        merge_strategy: EnvSyncMergeStrategy::StructuredJsonPatch,
        path_policy: PathPolicy::ReversibleRewrite,
        match_rule: MatchRule::StructuredFile { path: ".claude/settings.json", keys: &["hooks"] },
        label: "Claude Code Hooks (settings.json)",
    },
    AdapterSpec {
        id: "claude.user.hooks_dir",
        version: ADAPTER_SCHEMA_VERSION,
        agent: EnvSyncAgent::Claude,
        scope: EnvSyncScope::User,
        category: EnvSyncCategory::Hooks,
        default_trust: EnvSyncTrust::Executable,
        merge_strategy: EnvSyncMergeStrategy::WholeTextFile,
        path_policy: PathPolicy::WarnOnly,
        match_rule: MatchRule::DirectoryFiles { dir: ".claude/hooks", suffix: None, max_depth: 3 },
        label: "Claude Hook Scripts",
    },
    // ─── User Scope: MCP Configs & Agent Defaults (Key-Level Patching) ───
    AdapterSpec {
        id: "openidea.user.mcp",
        version: ADAPTER_SCHEMA_VERSION,
        agent: EnvSyncAgent::OpenIdea,
        scope: EnvSyncScope::User,
        category: EnvSyncCategory::McpConfig,
        default_trust: EnvSyncTrust::Executable,
        merge_strategy: EnvSyncMergeStrategy::StructuredTomlPatch,
        path_policy: PathPolicy::ReversibleRewrite,
        match_rule: MatchRule::OpenIdeaGlobalSettings { keys: OPENIDEA_USER_MCP_KEYS },
        label: "OpenIDEA MCP Servers & IDE MCP Server",
    },
    AdapterSpec {
        id: "openidea.user.agent_defaults",
        version: ADAPTER_SCHEMA_VERSION,
        agent: EnvSyncAgent::OpenIdea,
        scope: EnvSyncScope::User,
        category: EnvSyncCategory::AgentDefaults,
        default_trust: EnvSyncTrust::SafeText,
        merge_strategy: EnvSyncMergeStrategy::StructuredTomlPatch,
        path_policy: PathPolicy::ReversibleRewrite,
        match_rule: MatchRule::OpenIdeaGlobalSettings { keys: OPENIDEA_USER_DEFAULT_KEYS },
        label: "OpenIDEA Agent Defaults & Skill Policies",
    },
    AdapterSpec {
        id: "claude.user.mcp",
        version: ADAPTER_SCHEMA_VERSION,
        agent: EnvSyncAgent::Claude,
        scope: EnvSyncScope::User,
        category: EnvSyncCategory::McpConfig,
        default_trust: EnvSyncTrust::Executable,
        merge_strategy: EnvSyncMergeStrategy::StructuredJsonPatch,
        path_policy: PathPolicy::ReversibleRewrite,
        match_rule: MatchRule::StructuredFile { path: ".claude.json", keys: &["mcpServers"] },
        label: "Claude MCP Servers (~/.claude.json)",
    },
    AdapterSpec {
        id: "copilot.user.mcp",
        version: ADAPTER_SCHEMA_VERSION,
        agent: EnvSyncAgent::Copilot,
        scope: EnvSyncScope::User,
        category: EnvSyncCategory::McpConfig,
        default_trust: EnvSyncTrust::Executable,
        merge_strategy: EnvSyncMergeStrategy::StructuredJsonPatch,
        path_policy: PathPolicy::ReversibleRewrite,
        match_rule: MatchRule::StructuredFile { path: ".copilot/mcp-config.json", keys: &["mcpServers"] },
        label: "Copilot MCP Servers (~/.copilot/mcp-config.json)",
    },
    AdapterSpec {
        id: "codex.user.mcp",
        version: ADAPTER_SCHEMA_VERSION,
        agent: EnvSyncAgent::Codex,
        scope: EnvSyncScope::User,
        category: EnvSyncCategory::McpConfig,
        default_trust: EnvSyncTrust::Executable,
        merge_strategy: EnvSyncMergeStrategy::StructuredTomlPatch,
        path_policy: PathPolicy::ReversibleRewrite,
        match_rule: MatchRule::StructuredFile { path: ".codex/config.toml", keys: &["mcp_servers"] },
        label: "Codex MCP Servers (~/.codex/config.toml)",
    },
    // ─── User Scope: Plugins ─────────────────────────────────────────────
    AdapterSpec {
        id: "agent.user.cli_plugins",
        version: ADAPTER_SCHEMA_VERSION,
        agent: EnvSyncAgent::Shared,
        scope: EnvSyncScope::User,
        category: EnvSyncCategory::Plugins,
        default_trust: EnvSyncTrust::Executable,
        merge_strategy: EnvSyncMergeStrategy::PluginManifest,
        path_policy: PathPolicy::ReversibleRewrite,
        match_rule: MatchRule::AgentCliPlugins,
        label: "Agent CLI Plugins",
    },
    // ─── Workspace Scope (Untracked / Portable Slices; Git-Ignored Opt-In) ─
    AdapterSpec {
        id: "workspace.claude.local_instructions",
        version: ADAPTER_SCHEMA_VERSION,
        agent: EnvSyncAgent::Claude,
        scope: EnvSyncScope::Workspace,
        category: EnvSyncCategory::Instructions,
        default_trust: EnvSyncTrust::SafeText,
        merge_strategy: EnvSyncMergeStrategy::WholeTextFile,
        path_policy: PathPolicy::WarnOnly,
        match_rule: MatchRule::ExactFile("CLAUDE.local.md"),
        label: "Workspace CLAUDE.local.md",
    },
    AdapterSpec {
        id: "workspace.shared.local_instructions",
        version: ADAPTER_SCHEMA_VERSION,
        agent: EnvSyncAgent::Shared,
        scope: EnvSyncScope::Workspace,
        category: EnvSyncCategory::Instructions,
        default_trust: EnvSyncTrust::SafeText,
        merge_strategy: EnvSyncMergeStrategy::WholeTextFile,
        path_policy: PathPolicy::WarnOnly,
        match_rule: MatchRule::ExactFile("AGENTS.local.md"),
        label: "Workspace AGENTS.local.md",
    },
    AdapterSpec {
        id: "workspace.github.skills",
        version: ADAPTER_SCHEMA_VERSION,
        agent: EnvSyncAgent::Copilot,
        scope: EnvSyncScope::Workspace,
        category: EnvSyncCategory::Skills,
        default_trust: EnvSyncTrust::SafeText,
        merge_strategy: EnvSyncMergeStrategy::WholeTextFile,
        path_policy: PathPolicy::WarnOnly,
        match_rule: MatchRule::SkillRoot { dir: ".github/skills", max_depth: 5 },
        label: "Workspace GitHub Skills",
    },
    AdapterSpec {
        id: "workspace.claude.skills",
        version: ADAPTER_SCHEMA_VERSION,
        agent: EnvSyncAgent::Claude,
        scope: EnvSyncScope::Workspace,
        category: EnvSyncCategory::Skills,
        default_trust: EnvSyncTrust::SafeText,
        merge_strategy: EnvSyncMergeStrategy::WholeTextFile,
        path_policy: PathPolicy::WarnOnly,
        match_rule: MatchRule::SkillRoot { dir: ".claude/skills", max_depth: 5 },
        label: "Workspace Claude Skills",
    },
    AdapterSpec {
        id: "workspace.claude.agents",
        version: ADAPTER_SCHEMA_VERSION,
        agent: EnvSyncAgent::Claude,
        scope: EnvSyncScope::Workspace,
        category: EnvSyncCategory::Commands,
        default_trust: EnvSyncTrust::SafeText,
        merge_strategy: EnvSyncMergeStrategy::WholeTextFile,
        path_policy: PathPolicy::WarnOnly,
        match_rule: MatchRule::DirectoryFiles { dir: ".claude/agents", suffix: Some(".md"), max_depth: 4 },
        label: "Workspace Claude Subagents",
    },
    AdapterSpec {
        id: "workspace.claude.commands",
        version: ADAPTER_SCHEMA_VERSION,
        agent: EnvSyncAgent::Claude,
        scope: EnvSyncScope::Workspace,
        category: EnvSyncCategory::Commands,
        default_trust: EnvSyncTrust::SafeText,
        merge_strategy: EnvSyncMergeStrategy::WholeTextFile,
        path_policy: PathPolicy::WarnOnly,
        match_rule: MatchRule::DirectoryFiles { dir: ".claude/commands", suffix: Some(".md"), max_depth: 4 },
        label: "Workspace Claude Commands",
    },
    AdapterSpec {
        id: "workspace.shared.skills",
        version: ADAPTER_SCHEMA_VERSION,
        agent: EnvSyncAgent::Shared,
        scope: EnvSyncScope::Workspace,
        category: EnvSyncCategory::Skills,
        default_trust: EnvSyncTrust::SafeText,
        merge_strategy: EnvSyncMergeStrategy::WholeTextFile,
        path_policy: PathPolicy::WarnOnly,
        match_rule: MatchRule::SkillRoot { dir: ".agents/skills", max_depth: 5 },
        label: "Workspace Shared Skills",
    },
    AdapterSpec {
        id: "workspace.openidea.skills",
        version: ADAPTER_SCHEMA_VERSION,
        agent: EnvSyncAgent::OpenIdea,
        scope: EnvSyncScope::Workspace,
        category: EnvSyncCategory::Skills,
        default_trust: EnvSyncTrust::SafeText,
        merge_strategy: EnvSyncMergeStrategy::WholeTextFile,
        path_policy: PathPolicy::WarnOnly,
        match_rule: MatchRule::SkillRoot { dir: ".openidea/skills", max_depth: 5 },
        label: "Workspace OpenIDEA Skills",
    },
    AdapterSpec {
        id: "workspace.openidea.settings",
        version: ADAPTER_SCHEMA_VERSION,
        agent: EnvSyncAgent::OpenIdea,
        scope: EnvSyncScope::Workspace,
        category: EnvSyncCategory::AgentDefaults,
        default_trust: EnvSyncTrust::SafeText,
        merge_strategy: EnvSyncMergeStrategy::StructuredTomlPatch,
        path_policy: PathPolicy::ReversibleRewrite,
        match_rule: MatchRule::OpenIdeaWorkspaceSettings { keys: OPENIDEA_WORKSPACE_PORTABLE_KEYS },
        label: "Workspace Portable Settings (.openidea/settings.toml)",
    },
];

/// Looks up an adapter spec by its stable ID.
pub fn find_adapter(id: &str) -> Option<&'static AdapterSpec> {
    ADAPTERS.iter().find(|spec| spec.id == id)
}

/// Returns the structured keys managed by an adapter, if any.
pub fn adapter_structured_keys(spec: &AdapterSpec) -> &'static [&'static str] {
    match spec.match_rule {
        MatchRule::StructuredFile { keys, .. }
        | MatchRule::OpenIdeaGlobalSettings { keys }
        | MatchRule::OpenIdeaWorkspaceSettings { keys } => keys,
        _ => &[],
    }
}
