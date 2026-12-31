//! Unified Agent Rules & Memory hub: discovers curated instruction files, path-scoped
//! rules, and cross-session learned auto-memories across coding agents (`claude`, `codex`,
//! `copilot`, `cursor`, `gemini`, `hermes`, and custom ACP agents), deduplicates symlinks
//! and `@AGENTS.md` wrapper imports, resolves per-provider auto-memory policies under
//! Workspace Trust, and builds native per-session `_meta.openidea.memory` payloads only
//! for drivers that enforce them (`claude`, `codex`).

use crate::frontmatter::{Frontmatter, unquote};
use crate::{
    AgentAutoMemoryStatus, AgentMemoryCatalog, AgentMemoryCreateTarget, AgentMemoryEntry, AgentMemoryKind,
    AgentMemoryOrigin, AgentMemoryOverrides, AgentMemorySettings, AgentMemorySource, AutoMemoryMode,
    CreateAgentMemoryInput, McpScope, PromoteAgentMemoryInput, hermes,
};
use ide_core::output_encoding::strip_ansi;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};

const MAX_DESCRIPTION_CHARS: usize = 200;
const CLAUDE_MEMORY_INDEX_LINE_CAP: u32 = 200;
const CLAUDE_MEMORY_INDEX_WARN_LINES: u32 = 180;
const CLAUDE_MEMORY_INDEX_BYTE_CAP: u64 = 25 * 1024;
const CLAUDE_MEMORY_INDEX_WARN_BYTES: u64 = 22 * 1024;
const INSTRUCTION_WARN_LINES: u32 = 200;

const CLAUDE_AUTO_MODES: &[AutoMemoryMode] = &[AutoMemoryMode::Inherit, AutoMemoryMode::ReadWrite, AutoMemoryMode::Off];
const CODEX_AUTO_MODES: &[AutoMemoryMode] =
    &[AutoMemoryMode::Inherit, AutoMemoryMode::ReadWrite, AutoMemoryMode::ReadOnly, AutoMemoryMode::Off];
const HERMES_AUTO_MODES: &[AutoMemoryMode] = &[AutoMemoryMode::ReadWrite, AutoMemoryMode::Off];

const SKIP_MONOREPO_DIRS: &[&str] =
    &["node_modules", "target", "dist", "build", "out", "vendor", "coverage", ".git", ".openidea", ".idea"];

/// Both global and workspace `[agents.memory]` settings plus workspace roots and trust.
#[derive(Clone, Debug)]
pub struct MemoryPolicy {
    pub user: AgentMemorySettings,
    pub workspace: AgentMemorySettings,
    pub workspace_trusted: bool,
    pub workspace_roots: Vec<PathBuf>,
}

impl Default for MemoryPolicy {
    fn default() -> Self {
        Self {
            user: AgentMemorySettings::default(),
            workspace: AgentMemorySettings::default(),
            workspace_trusted: true,
            workspace_roots: Vec::new(),
        }
    }
}

/// Per-session auto-memory payload attached to `session/new`, `session/load`, and `session/fork`
/// at `_meta.openidea.memory` for native drivers that enforce it (`claude`, `codex`).
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Delivery {
    pub auto_memory: AutoMemoryMode,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub claude_auto_memory: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub codex_use_memories: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub codex_generate_memories: Option<bool>,
}

/// Normalizes a provider id to its auto-memory policy key.
/// Native `claude` and `codex` keep their exact ids (distinct from `claude-acp` / `codex-acp`,
/// whose external ACP adapters do not consume `_meta.openidea.memory`); Hermes profiles collapse
/// onto `"hermes"`.
pub fn provider_key(provider: &str) -> &str {
    let trimmed = provider.trim();
    if trimmed == "hermes" || trimmed.starts_with("hermes-") { "hermes" } else { trimmed }
}

/// Auto-memory modes enforced by `provider`. Empty means the agent manages auto-memory itself.
pub fn supported_auto_memory_modes(provider: &str) -> &'static [AutoMemoryMode] {
    match provider_key(provider) {
        "claude" => CLAUDE_AUTO_MODES,
        "codex" => CODEX_AUTO_MODES,
        "hermes" => HERMES_AUTO_MODES,
        _ => &[],
    }
}

/// True when `provider`'s auto-memory mode is persisted directly in its own native config file
/// (e.g. `~/.hermes/config.yaml`) rather than per-project settings or per-session overrides.
pub fn is_native_config_auto_memory(provider: &str) -> bool {
    provider_key(provider) == "hermes"
}

fn source_key(source: AgentMemorySource) -> &'static str {
    match source {
        AgentMemorySource::Workspace => "workspace",
        AgentMemorySource::ClaudeWorkspace => "claudeWorkspace",
        AgentMemorySource::ClaudeUser => "claudeUser",
        AgentMemorySource::ClaudeAuto => "claudeAuto",
        AgentMemorySource::GithubWorkspace => "githubWorkspace",
        AgentMemorySource::CopilotUser => "copilotUser",
        AgentMemorySource::CodexUser => "codexUser",
        AgentMemorySource::CodexAuto => "codexAuto",
        AgentMemorySource::CursorWorkspace => "cursorWorkspace",
        AgentMemorySource::GeminiWorkspace => "geminiWorkspace",
        AgentMemorySource::GeminiUser => "geminiUser",
        AgentMemorySource::HermesAuto => "hermesAuto",
    }
}

/// Builds a deterministic entry ID (`"<source>::<rel_key>"` with forward slashes).
pub fn entry_id(source: AgentMemorySource, rel: &str) -> String {
    let clean = rel.replace('\\', "/");
    let clean = clean.trim_start_matches('/');
    format!("{}::{clean}", source_key(source))
}

/// Resolves Hermes' root directory, honoring an isolated `home` override (such as tests or
/// custom sandboxes) before falling back to `%LOCALAPPDATA%\hermes` on Windows.
fn hermes_root(home: Option<&Path>) -> Option<PathBuf> {
    if let Some(h) = home {
        let dot_hermes = h.join(".hermes");
        if dot_hermes.exists() {
            return Some(dot_hermes);
        }
        #[cfg(windows)]
        if std::env::var_os("USERPROFILE").as_deref() != Some(h.as_os_str()) {
            return Some(dot_hermes);
        }
    }
    hermes::root(home)
}

/// Discovers all instruction files, path-scoped rules, and local auto-memory notes across
/// `workspaces` (including 2-level nested monorepo packages) and `home`.
/// Symlinked copies and thin `@AGENTS.md` wrapper files collapse onto the canonical entry,
/// recording secondary locations in [`AgentMemoryEntry::also_in`].
pub fn discover_memories(workspaces: &[PathBuf], home: Option<&Path>) -> Vec<AgentMemoryEntry> {
    let mut out: Vec<AgentMemoryEntry> = Vec::new();
    let mut path_index: BTreeMap<PathBuf, usize> = BTreeMap::new();
    let mut seen_workspaces: HashSet<PathBuf> = HashSet::new();
    let mut all_workspaces: Vec<(PathBuf, Option<String>)> = Vec::new();

    for ws in workspaces {
        let canon = ide_core::canonicalize(ws).unwrap_or_else(|_| ws.clone());
        if seen_workspaces.insert(canon) {
            all_workspaces.push((ws.clone(), None));
        }
    }
    let multi_ws = all_workspaces.len() > 1;
    let base_workspaces: Vec<PathBuf> = all_workspaces.iter().map(|(w, _)| w.clone()).collect();
    for ws in &base_workspaces {
        for sub in monorepo_subdirs(ws, 2) {
            let sub_canon = ide_core::canonicalize(&sub).unwrap_or_else(|_| sub.clone());
            if seen_workspaces.insert(sub_canon) {
                let prefix =
                    sub.strip_prefix(ws).ok().map(|p| p.to_string_lossy().replace('\\', "/")).filter(|s| !s.is_empty());
                all_workspaces.push((sub, prefix));
            }
        }
    }

    let mut push = |mut entry: AgentMemoryEntry| {
        let canon = ide_core::canonicalize(&entry.path.0).unwrap_or_else(|_| entry.path.0.clone());
        entry.path = canon.clone().into();
        if let Some(&idx) = path_index.get(&canon) {
            let existing = &mut out[idx];
            if existing.source != entry.source && !existing.also_in.contains(&entry.source) {
                existing.also_in.push(entry.source);
            }
            return;
        }
        // Collapse a thin `CLAUDE.md` wrapper whose sole body is `@AGENTS.md` onto the sibling `AGENTS.md`.
        if matches!(entry.source, AgentMemorySource::ClaudeWorkspace)
            && let Some(imported) = sole_import_target(&canon)
            && let Some(&idx) = path_index.get(&imported)
        {
            let existing = &mut out[idx];
            if !existing.also_in.contains(&entry.source) {
                existing.also_in.push(entry.source);
            }
            return;
        }
        let idx = out.len();
        path_index.insert(canon, idx);
        out.push(entry);
    };

    for (ws, sub_prefix) in &all_workspaces {
        let ws_prefix = if multi_ws && sub_prefix.is_none() { file_name(ws) } else { sub_prefix.clone() };
        let qualify = |rel: &str| match &ws_prefix {
            Some(p) => format!("{p}/{rel}"),
            None => rel.to_owned(),
        };

        // 1. Portable Workspace instructions
        for file in ["AGENTS.md", "AGENTS.override.md"] {
            let p = ws.join(file);
            if p.is_file()
                && let Some(e) = parse_entry(
                    &p,
                    &qualify(file),
                    AgentMemorySource::Workspace,
                    Some(AgentMemoryKind::Instruction),
                    false,
                    Some(ws),
                )
            {
                push(e);
            }
        }

        // 2. Claude Code workspace instructions & rules
        for rel in ["CLAUDE.md", ".claude/CLAUDE.md", "CLAUDE.local.md"] {
            let p = ws.join(rel);
            if p.is_file()
                && let Some(e) = parse_entry(
                    &p,
                    &qualify(rel),
                    AgentMemorySource::ClaudeWorkspace,
                    Some(AgentMemoryKind::Instruction),
                    false,
                    Some(ws),
                )
            {
                push(e);
            }
        }
        for p in markdown_files(&ws.join(".claude/rules"), 4) {
            let rel = rel_from(ws, &p);
            if let Some(e) = parse_entry(&p, &qualify(&rel), AgentMemorySource::ClaudeWorkspace, None, false, Some(ws))
            {
                push(e);
            }
        }

        // 3. GitHub Copilot repository instructions
        let copilot_main = ws.join(".github/copilot-instructions.md");
        if copilot_main.is_file()
            && let Some(e) = parse_entry(
                &copilot_main,
                &qualify(".github/copilot-instructions.md"),
                AgentMemorySource::GithubWorkspace,
                Some(AgentMemoryKind::Instruction),
                false,
                Some(ws),
            )
        {
            push(e);
        }
        for p in files_matching_suffix(&ws.join(".github/instructions"), ".instructions.md", 4) {
            let rel = rel_from(ws, &p);
            if let Some(e) = parse_entry(
                &p,
                &qualify(&rel),
                AgentMemorySource::GithubWorkspace,
                Some(AgentMemoryKind::Rule),
                false,
                Some(ws),
            ) {
                push(e);
            }
        }

        // 4. Cursor rules
        for p in files_matching_suffix(&ws.join(".cursor/rules"), ".mdc", 4) {
            let rel = rel_from(ws, &p);
            if let Some(e) = parse_cursor_mdc(&p, &qualify(&rel)) {
                push(e);
            }
        }
        let cursorrules = ws.join(".cursorrules");
        if cursorrules.is_file()
            && let Some(e) = parse_entry(
                &cursorrules,
                &qualify(".cursorrules"),
                AgentMemorySource::CursorWorkspace,
                Some(AgentMemoryKind::Instruction),
                false,
                Some(ws),
            )
        {
            push(e);
        }

        // 5. Gemini CLI workspace instruction
        let gemini_md = ws.join("GEMINI.md");
        if gemini_md.is_file()
            && let Some(e) = parse_entry(
                &gemini_md,
                &qualify("GEMINI.md"),
                AgentMemorySource::GeminiWorkspace,
                Some(AgentMemoryKind::Instruction),
                false,
                Some(ws),
            )
        {
            push(e);
        }
    }

    if let Some(home) = home {
        // Claude User (`~/.claude/CLAUDE.md`, `~/.claude/rules/**`)
        let claude_home = home.join(".claude");
        let claude_user_md = claude_home.join("CLAUDE.md");
        if claude_user_md.is_file()
            && let Some(e) = parse_entry(
                &claude_user_md,
                "CLAUDE.md",
                AgentMemorySource::ClaudeUser,
                Some(AgentMemoryKind::Instruction),
                false,
                Some(&claude_home),
            )
        {
            push(e);
        }
        for p in markdown_files(&claude_home.join("rules"), 4) {
            let rel = rel_from(&claude_home, &p);
            if let Some(e) = parse_entry(&p, &rel, AgentMemorySource::ClaudeUser, None, false, Some(&claude_home)) {
                push(e);
            }
        }

        // Claude Auto Memory (`~/.claude/projects/<escaped>/memory/**` or user `autoMemoryDirectory`)
        for mem_dir in claude_auto_memory_dirs(&claude_home, home, &base_workspaces) {
            for p in markdown_files(&mem_dir, 2) {
                let rel = rel_from(&mem_dir, &p);
                if let Some(e) = parse_claude_auto_note(&p, &rel) {
                    push(e);
                }
            }
        }

        // Copilot User (`~/.copilot/copilot-instructions.md`, `~/.copilot/instructions/**/*.instructions.md`)
        let copilot_home = home.join(".copilot");
        let copilot_user_md = copilot_home.join("copilot-instructions.md");
        if copilot_user_md.is_file()
            && let Some(e) = parse_entry(
                &copilot_user_md,
                "copilot-instructions.md",
                AgentMemorySource::CopilotUser,
                Some(AgentMemoryKind::Instruction),
                false,
                Some(&copilot_home),
            )
        {
            push(e);
        }
        for p in files_matching_suffix(&copilot_home.join("instructions"), ".instructions.md", 4) {
            let rel = rel_from(&copilot_home, &p);
            if let Some(e) = parse_entry(
                &p,
                &rel,
                AgentMemorySource::CopilotUser,
                Some(AgentMemoryKind::Rule),
                false,
                Some(&copilot_home),
            ) {
                push(e);
            }
        }

        // Codex User (`~/.codex/AGENTS.md`, `AGENTS.override.md`) & Auto (`~/.codex/memories*`)
        let codex_home = home.join(".codex");
        for file in ["AGENTS.md", "AGENTS.override.md"] {
            let p = codex_home.join(file);
            if p.is_file()
                && let Some(e) = parse_entry(
                    &p,
                    file,
                    AgentMemorySource::CodexUser,
                    Some(AgentMemoryKind::Instruction),
                    false,
                    Some(&codex_home),
                )
            {
                push(e);
            }
        }
        if let Some(codex_mem_root) = active_codex_memory_dir(&codex_home) {
            for file in ["MEMORY.md", "memory_summary.md"] {
                let p = codex_mem_root.join(file);
                if p.is_file()
                    && let Some(e) =
                        parse_entry(&p, file, AgentMemorySource::CodexAuto, Some(AgentMemoryKind::AutoNote), true, None)
                {
                    push(e);
                }
            }
            for p in markdown_files(&codex_mem_root.join("rollout_summaries"), 1) {
                let rel = rel_from(&codex_mem_root, &p);
                if let Some(e) =
                    parse_entry(&p, &rel, AgentMemorySource::CodexAuto, Some(AgentMemoryKind::AutoNote), true, None)
                {
                    push(e);
                }
            }
        }

        // Gemini User (`~/.gemini/GEMINI.md`)
        let gemini_user_md = home.join(".gemini/GEMINI.md");
        if gemini_user_md.is_file()
            && let Some(e) = parse_entry(
                &gemini_user_md,
                "GEMINI.md",
                AgentMemorySource::GeminiUser,
                Some(AgentMemoryKind::Instruction),
                false,
                None,
            )
        {
            push(e);
        }

        // Hermes profiles (`<hermes_root>/memories/{MEMORY.md,USER.md}` and `<hermes_root>/profiles/*/memories/*`)
        if let Some(hermes_root) = hermes_root(Some(home)) {
            for profile in hermes::profiles(&hermes_root) {
                let prof_home = if profile == "default" {
                    hermes_root.clone()
                } else {
                    hermes_root.join("profiles").join(&profile)
                };
                for (fname, cat) in [("MEMORY.md", "memory"), ("USER.md", "profile")] {
                    let p = prof_home.join("memories").join(fname);
                    if !p.is_file() {
                        continue;
                    }
                    let rel = if profile == "default" { fname.to_owned() } else { format!("{profile}/{fname}") };
                    if let Some(mut e) = parse_entry(
                        &p,
                        &rel,
                        AgentMemorySource::HermesAuto,
                        Some(AgentMemoryKind::AutoNote),
                        true,
                        None,
                    ) {
                        e.category = Some(cat.to_owned());
                        push(e);
                    }
                }
            }
        }
    }

    out
}

/// Discovers all standalone memory entries across `workspaces` and `home`, then appends
/// projected rule/context entries from enabled agent plugins (deduplicated by canonical path).
pub fn discover_memories_with_plugins(
    workspaces: &[PathBuf],
    home: Option<&Path>,
    projected: Vec<AgentMemoryEntry>,
) -> Vec<AgentMemoryEntry> {
    let mut out = discover_memories(workspaces, home);
    let mut seen: HashSet<PathBuf> =
        out.iter().map(|e| ide_core::canonicalize(&e.path.0).unwrap_or_else(|_| e.path.0.clone())).collect();
    for mut entry in projected {
        let canon = ide_core::canonicalize(&entry.path.0).unwrap_or_else(|_| entry.path.0.clone());
        entry.path = canon.clone().into();
        if seen.insert(canon) {
            out.push(entry);
        }
    }
    out
}

/// Resolves the full [`AgentMemoryCatalog`] (discovered entries + per-provider auto-memory statuses)
/// against `policy` and optional per-session `session_overrides`.
pub fn resolve_catalog(
    entries: Vec<AgentMemoryEntry>,
    session_overrides: Option<&AgentMemoryOverrides>,
    policy: &MemoryPolicy,
    home: Option<&Path>,
) -> AgentMemoryCatalog {
    let providers = build_provider_statuses(&entries, session_overrides, policy, home);
    AgentMemoryCatalog { entries, providers, workspace_trusted: policy.workspace_trusted }
}

/// Resolves the effective [`AutoMemoryMode`] for one `provider` that supports OpenIDEA-managed
/// settings/session overrides (`claude`, `codex`).
/// Precedence: `Session Override > Workspace Settings (when trusted or Off) > User Settings > Inherit`.
pub fn resolve_provider_auto_memory(
    provider: &str,
    session_overrides: Option<&AgentMemoryOverrides>,
    policy: &MemoryPolicy,
) -> (AutoMemoryMode, AgentMemoryOrigin) {
    let supported = supported_auto_memory_modes(provider);
    if supported.is_empty() || is_native_config_auto_memory(provider) {
        return (AutoMemoryMode::Inherit, AgentMemoryOrigin::None);
    }
    let accepts = |mode: AutoMemoryMode| mode != AutoMemoryMode::Inherit && supported.contains(&mode);
    if let Some(mode) = session_overrides.and_then(|s| s.auto_memory)
        && accepts(mode)
    {
        return (mode, AgentMemoryOrigin::Session);
    }
    let key = provider_key(provider);
    if let Some(ws_prov) = policy.workspace.providers.get(key)
        && accepts(ws_prov.auto_memory)
        && (policy.workspace_trusted || ws_prov.auto_memory == AutoMemoryMode::Off)
    {
        return (ws_prov.auto_memory, AgentMemoryOrigin::Workspace);
    }
    if let Some(user_prov) = policy.user.providers.get(key)
        && accepts(user_prov.auto_memory)
    {
        return (user_prov.auto_memory, AgentMemoryOrigin::User);
    }
    (AutoMemoryMode::Inherit, AgentMemoryOrigin::None)
}

fn build_provider_statuses(
    entries: &[AgentMemoryEntry],
    session_overrides: Option<&AgentMemoryOverrides>,
    policy: &MemoryPolicy,
    home: Option<&Path>,
) -> Vec<AgentAutoMemoryStatus> {
    let stats_for = |src: AgentMemorySource| -> (u32, u32) {
        let mut count = 0u32;
        let mut tokens = 0u32;
        for e in entries.iter().filter(|e| e.source == src) {
            count += 1;
            tokens = tokens.saturating_add(e.approx_tokens);
        }
        (count, tokens)
    };

    let (claude_notes, claude_tokens) = stats_for(AgentMemorySource::ClaudeAuto);
    let claude_dir = home.and_then(|h| {
        claude_auto_memory_dirs(&h.join(".claude"), h, &policy.workspace_roots).into_iter().next().or_else(|| {
            policy
                .workspace_roots
                .first()
                .map(|ws| h.join(".claude/projects").join(crate::native::claude::history::escape(ws)).join("memory"))
        })
    });
    let (claude_mode, claude_origin) = resolve_provider_auto_memory("claude", session_overrides, policy);

    let (codex_notes, codex_tokens) = stats_for(AgentMemorySource::CodexAuto);
    let codex_dir =
        home.and_then(|h| active_codex_memory_dir(&h.join(".codex")).or_else(|| Some(h.join(".codex/memories"))));
    let codex_rollouts =
        codex_dir.as_ref().map(|d| markdown_files(&d.join("rollout_summaries"), 1).len() as u32).unwrap_or(0);
    let (codex_mode, codex_origin) = resolve_provider_auto_memory("codex", session_overrides, policy);

    let (hermes_notes, hermes_tokens) = stats_for(AgentMemorySource::HermesAuto);
    let hermes_dir = hermes_root(home).map(|r| r.join("memories"));
    let (hermes_mode, hermes_origin) = match hermes_root(home).and_then(|root| read_hermes_config_memory_mode(&root)) {
        Some(cfg_mode) => (cfg_mode, AgentMemoryOrigin::Native),
        None => (AutoMemoryMode::ReadWrite, AgentMemoryOrigin::Native),
    };

    vec![
        AgentAutoMemoryStatus {
            provider: "claude".into(),
            label: "Claude Code".into(),
            mode: claude_mode,
            origin: claude_origin,
            supported_modes: CLAUDE_AUTO_MODES.to_vec(),
            native_config_only: false,
            note_count: claude_notes,
            rollout_count: 0,
            approx_tokens: claude_tokens,
            storage_path: claude_dir.map(Into::into),
            supports_reset: true,
        },
        AgentAutoMemoryStatus {
            provider: "codex".into(),
            label: "Codex".into(),
            mode: codex_mode,
            origin: codex_origin,
            supported_modes: CODEX_AUTO_MODES.to_vec(),
            native_config_only: false,
            note_count: codex_notes,
            rollout_count: codex_rollouts,
            approx_tokens: codex_tokens,
            storage_path: codex_dir.map(Into::into),
            supports_reset: true,
        },
        AgentAutoMemoryStatus {
            provider: "hermes".into(),
            label: "Hermes Agent".into(),
            mode: hermes_mode,
            origin: hermes_origin,
            supported_modes: HERMES_AUTO_MODES.to_vec(),
            native_config_only: true,
            note_count: hermes_notes,
            rollout_count: 0,
            approx_tokens: hermes_tokens,
            storage_path: hermes_dir.map(Into::into),
            supports_reset: true,
        },
    ]
}

/// Builds the per-session [`Delivery`] payload (`_meta.openidea.memory`) for a native driver
/// (`"claude"` or `"codex"`). Returns `None` when `auto_memory` is `Inherit` or the driver
/// does not consume `_meta.openidea.memory`.
pub fn build_delivery(driver_key: &str, auto_memory: AutoMemoryMode) -> Option<Delivery> {
    if auto_memory == AutoMemoryMode::Inherit {
        return None;
    }
    match driver_key {
        "claude" => match auto_memory {
            AutoMemoryMode::ReadWrite => {
                Some(Delivery { auto_memory, claude_auto_memory: Some(true), ..Delivery::default() })
            }
            AutoMemoryMode::Off => {
                Some(Delivery { auto_memory, claude_auto_memory: Some(false), ..Delivery::default() })
            }
            AutoMemoryMode::Inherit | AutoMemoryMode::ReadOnly => None,
        },
        "codex" => match auto_memory {
            AutoMemoryMode::ReadWrite => Some(Delivery {
                auto_memory,
                codex_use_memories: Some(true),
                codex_generate_memories: Some(true),
                ..Delivery::default()
            }),
            AutoMemoryMode::ReadOnly => Some(Delivery {
                auto_memory,
                codex_use_memories: Some(true),
                codex_generate_memories: Some(false),
                ..Delivery::default()
            }),
            AutoMemoryMode::Off => Some(Delivery {
                auto_memory,
                codex_use_memories: Some(false),
                codex_generate_memories: Some(false),
                ..Delivery::default()
            }),
            AutoMemoryMode::Inherit => None,
        },
        _ => None,
    }
}

/// Explicitly updates Hermes's native `config.yaml` (`memory_enabled` and `user_profile_enabled`).
/// Never called during session startup — only when the user changes Hermes's setting directly.
pub fn set_hermes_auto_memory(provider: &str, mode: AutoMemoryMode, home: Option<&Path>) -> Result<(), String> {
    if !matches!(mode, AutoMemoryMode::ReadWrite | AutoMemoryMode::Off) {
        return Err("Hermes auto-memory supports only On (readWrite) or Off".into());
    }
    let root = hermes_root(home).ok_or("Home directory is unavailable")?;
    let prof_home = hermes::profile_home(&root, provider).unwrap_or(root);
    write_hermes_config_memory_mode(&prof_home, mode)
}

// ─── File Operations: Create, Promote, Delete & Reset ───────────────────────────────

/// Creates a new instruction or rule file on disk and returns its path.
pub fn create_memory(
    input: &CreateAgentMemoryInput,
    workspace_root: Option<&Path>,
    home: Option<&Path>,
) -> Result<PathBuf, String> {
    let body = input.content.trim();
    if body.is_empty() {
        return Err("Memory content cannot be empty".into());
    }
    let clean_paths: Vec<String> = input.paths.iter().map(|p| p.trim().to_owned()).filter(|p| !p.is_empty()).collect();
    let desc = input.description.as_deref().map(str::trim).filter(|d| !d.is_empty());

    let (dest, formatted) = match (input.scope, input.target) {
        (McpScope::Workspace, AgentMemoryCreateTarget::AgentsMd) => {
            let ws = workspace_root.ok_or("Open a project to create workspace instructions")?;
            let dest = ws.join("AGENTS.md");
            let next = if dest.is_file() {
                let existing = std::fs::read_to_string(&dest).map_err(|e| e.to_string())?;
                format!("{}\n\n{body}\n", existing.trim_end())
            } else {
                format!("{body}\n")
            };
            (dest, next)
        }
        (McpScope::User, AgentMemoryCreateTarget::AgentsMd) => {
            let h = home.ok_or("Home directory is unavailable")?;
            let dest = h.join(".codex/AGENTS.md");
            let next = if dest.is_file() {
                let existing = std::fs::read_to_string(&dest).map_err(|e| e.to_string())?;
                format!("{}\n\n{body}\n", existing.trim_end())
            } else {
                format!("{body}\n")
            };
            (dest, next)
        }
        (scope, target) => {
            let slug = validate_slug(&input.name)?;
            let base = match scope {
                McpScope::Workspace => workspace_root.ok_or("Open a project to create workspace memory")?,
                McpScope::User => home.ok_or("Home directory is unavailable")?,
            };
            match target {
                AgentMemoryCreateTarget::ClaudeRule => {
                    let dest = base.join(".claude/rules").join(format!("{slug}.md"));
                    (dest, format_markdown_with_frontmatter(desc, "paths", &clean_paths, None, body))
                }
                AgentMemoryCreateTarget::CopilotInstruction => {
                    let dir = if scope == McpScope::Workspace {
                        base.join(".github/instructions")
                    } else {
                        base.join(".copilot/instructions")
                    };
                    let dest = dir.join(format!("{slug}.instructions.md"));
                    let globs = if clean_paths.is_empty() { vec!["**".into()] } else { clean_paths };
                    (dest, format_copilot_instruction(desc, &globs, body))
                }
                AgentMemoryCreateTarget::CursorRule => {
                    if scope != McpScope::Workspace {
                        return Err("Cursor `.mdc` rules live in a workspace (`.cursor/rules`)".into());
                    }
                    let dest = base.join(".cursor/rules").join(format!("{slug}.mdc"));
                    let always_apply = clean_paths.is_empty() && desc.is_none();
                    (dest, format_cursor_mdc(desc, &clean_paths, always_apply, body))
                }
                AgentMemoryCreateTarget::AgentsMd => unreachable!(),
            }
        }
    };

    if input.target != AgentMemoryCreateTarget::AgentsMd {
        // As New File: a rule of this name may be the user's own, so creating never replaces it.
        ide_vfs::create_file_bytes(&dest, formatted.as_bytes()).map_err(|e| e.message)?;
        return Ok(dest);
    }

    if let Some(parent) = dest.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    ide_vfs::save_file(&dest, formatted.as_bytes()).map_err(|e| e.message)?;
    Ok(dest)
}

/// Promotes a learned auto-memory note into `<workspace>/AGENTS.md`, optionally removing the
/// source note afterwards.
pub fn promote_memory(
    input: &PromoteAgentMemoryInput,
    entries: &[AgentMemoryEntry],
    workspace_root: &Path,
) -> Result<PathBuf, String> {
    let source = entries
        .iter()
        .find(|e| e.id == input.source_id)
        .ok_or_else(|| format!("Memory entry `{}` was not found", input.source_id))?;
    let raw = std::fs::read_to_string(&source.path.0).map_err(|e| e.to_string())?;
    let fm = Frontmatter::parse(&raw);
    let body = raw.get(fm.body..).unwrap_or(raw.as_str()).trim();
    if body.is_empty() {
        return Err("Source memory note is empty".into());
    }

    let dest = workspace_root.join("AGENTS.md");
    let heading = input
        .heading
        .as_deref()
        .map(str::trim)
        .filter(|h| !h.is_empty())
        .map(|h| if h.starts_with('#') { h.to_owned() } else { format!("## {h}") });
    let block = match heading {
        Some(h) => format!("{h}\n\n{body}\n"),
        None => format!("{body}\n"),
    };
    let next = if dest.is_file() {
        let existing = std::fs::read_to_string(&dest).map_err(|e| e.to_string())?;
        if existing.trim().is_empty() { block } else { format!("{}\n\n{block}", existing.trim_end()) }
    } else {
        block
    };
    ide_vfs::save_file(&dest, next.as_bytes()).map_err(|e| e.message)?;

    if input.remove_source && source.writable {
        let _ = std::fs::remove_file(&source.path.0);
    }
    Ok(dest)
}

/// Deletes a writable memory entry (learned auto-memory notes).
pub fn delete_memory(id: &str, entries: &[AgentMemoryEntry]) -> Result<(), String> {
    let entry = entries.iter().find(|e| e.id == id).ok_or_else(|| format!("Memory entry `{id}` was not found"))?;
    if !entry.writable {
        return Err("Curated instruction and rule files cannot be deleted here; open the file in the editor.".into());
    }
    match std::fs::remove_file(&entry.path.0) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e.to_string()),
    }
}

/// Clears local auto-memory files for `provider` (`claude`, `codex`, or `hermes`).
pub fn reset_provider_memory(provider: &str, workspaces: &[PathBuf], home: Option<&Path>) -> Result<u32, String> {
    let home = home.ok_or("Home directory is unavailable")?;
    let mut removed = 0u32;
    match provider_key(provider) {
        "claude" => {
            let dirs = claude_auto_memory_dirs(&home.join(".claude"), home, workspaces);
            // `autoMemoryDirectory` can name any folder.
            refuse_home_folder("Claude", &dirs, home)?;
            for dir in dirs {
                for f in resettable_notes(&dir) {
                    if std::fs::remove_file(f).is_ok() {
                        removed += 1;
                    }
                }
            }
        }
        "codex" => {
            let roots = [".codex/memories", ".codex/memories_v2"].map(|rel| home.join(rel));
            // Either folder may be a link.
            refuse_home_folder("Codex", &roots, home)?;
            for root in roots {
                for f in resettable_notes(&root) {
                    if std::fs::remove_file(f).is_ok() {
                        removed += 1;
                    }
                }
            }
        }
        "hermes" => {
            if let Some(root) = hermes_root(Some(home)) {
                let target_home = hermes::profile_home(&root, provider).unwrap_or(root);
                for fname in ["MEMORY.md", "USER.md"] {
                    let p = target_home.join("memories").join(fname);
                    if p.is_file() && std::fs::remove_file(p).is_ok() {
                        removed += 1;
                    }
                }
            }
        }
        other => return Err(format!("Local auto-memory reset is not supported for `{other}`")),
    }
    Ok(removed)
}

// ─── Internal Helpers: Parsing, Validation & Discovery ───────────────────────────────

/// In the home folder, or a folder above it, notes can't be told apart from the user's own files.
/// Every folder is checked before the first deletion, so a refused reset changes nothing.
fn refuse_home_folder(agent: &str, dirs: &[PathBuf], home: &Path) -> Result<(), String> {
    let real = |p: &Path| ide_core::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
    let real_home = real(home);
    match dirs.iter().find(|dir| real_home.starts_with(real(dir))) {
        Some(dir) => Err(format!(
            "{agent}'s memory folder `{}` contains your home folder, so nothing was deleted",
            dir.display()
        )),
        None => Ok(()),
    }
}

/// The notes a reset of the memory folder `dir` deletes. A link inside it leads to files that
/// aren't the agent's memory, so those stay; `dir` itself may be a link to where the notes live.
fn resettable_notes(dir: &Path) -> Vec<PathBuf> {
    // The walk is two levels deep, so checking each file's parent covers every folder under `dir`.
    let owned = |folder: &Path| folder == dir || std::fs::symlink_metadata(folder).is_ok_and(|m| m.is_dir());
    markdown_files(dir, 2).into_iter().filter(|f| f.parent().is_some_and(owned)).collect()
}

fn validate_slug(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim().trim_end_matches(".instructions.md").trim_end_matches(".mdc").trim_end_matches(".md");
    if trimmed.is_empty() || trimmed.len() > 80 {
        return Err("Memory name must be 1–80 characters (letters, digits, hyphens, or underscores)".into());
    }
    if trimmed.contains("..") || trimmed.contains('/') || trimmed.contains('\\') {
        return Err("Memory name must not contain path separators or `..`".into());
    }
    if !trimmed.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
        return Err(format!("Memory name `{trimmed}` may only contain ASCII letters, digits, `-`, or `_`"));
    }
    Ok(trimmed.to_owned())
}

fn format_markdown_with_frontmatter(
    description: Option<&str>,
    paths_key: &str,
    paths: &[String],
    category: Option<&str>,
    body: &str,
) -> String {
    if description.is_none() && paths.is_empty() && category.is_none() {
        return format!("{body}\n");
    }
    let mut out = String::from("---\n");
    if let Some(cat) = category {
        out.push_str(&format!("type: \"{}\"\n", cat.replace('"', "\\\"")));
    }
    if let Some(desc) = description {
        out.push_str(&format!("description: \"{}\"\n", desc.replace('"', "\\\"")));
    }
    if !paths.is_empty() {
        out.push_str(&format!("{paths_key}:\n"));
        for p in paths {
            out.push_str(&format!("  - \"{}\"\n", p.replace('"', "\\\"")));
        }
    }
    out.push_str("---\n\n");
    out.push_str(body);
    out.push('\n');
    out
}

fn format_copilot_instruction(description: Option<&str>, globs: &[String], body: &str) -> String {
    let mut out = String::from("---\n");
    if let Some(desc) = description {
        out.push_str(&format!("description: \"{}\"\n", desc.replace('"', "\\\"")));
    }
    let joined = globs.join(", ");
    out.push_str(&format!("applyTo: \"{}\"\n", joined.replace('"', "\\\"")));
    out.push_str("---\n\n");
    out.push_str(body);
    out.push('\n');
    out
}

fn format_cursor_mdc(description: Option<&str>, globs: &[String], always_apply: bool, body: &str) -> String {
    let mut out = String::from("---\n");
    if let Some(desc) = description {
        out.push_str(&format!("description: \"{}\"\n", desc.replace('"', "\\\"")));
    }
    if !globs.is_empty() {
        out.push_str(&format!("globs: {}\n", globs.join(", ")));
    }
    out.push_str(&format!("alwaysApply: {always_apply}\n---\n\n{body}\n"));
    out
}

fn claude_auto_memory_dirs(claude_home: &Path, home: &Path, workspaces: &[PathBuf]) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    let mut seen = HashSet::new();
    let mut push = |p: PathBuf| {
        if p.is_dir() {
            let canon = ide_core::canonicalize(&p).unwrap_or_else(|_| p.clone());
            if seen.insert(canon) {
                dirs.push(p);
            }
        }
    };

    // Custom `autoMemoryDirectory` in `~/.claude/settings.json`
    if let Ok(text) = std::fs::read_to_string(claude_home.join("settings.json"))
        && let Ok(val) = serde_json::from_str::<serde_json::Value>(&ide_core::jsonc::strip(&text))
        && let Some(raw_dir) = val.get("autoMemoryDirectory").and_then(serde_json::Value::as_str).map(str::trim)
        && !raw_dir.is_empty()
    {
        let resolved =
            if let Some(rest) = raw_dir.strip_prefix("~/") { home.join(rest) } else { PathBuf::from(raw_dir) };
        if resolved.is_absolute() {
            push(resolved);
        }
    }

    let projects_root = claude_home.join("projects");
    for ws in workspaces {
        let canon_ws = ide_core::canonicalize(ws).unwrap_or_else(|_| ws.clone());
        for candidate_ws in [ws.as_path(), canon_ws.as_path()] {
            let key = crate::native::claude::history::escape(candidate_ws);
            push(projects_root.join(key).join("memory"));
        }
    }
    dirs
}

fn active_codex_memory_dir(codex_home: &Path) -> Option<PathBuf> {
    let v2 = codex_home.join("memories_v2");
    if v2.is_dir() {
        return Some(v2);
    }
    let v1 = codex_home.join("memories");
    v1.is_dir().then_some(v1)
}

fn read_hermes_config_memory_mode(profile_home: &Path) -> Option<AutoMemoryMode> {
    let text = std::fs::read_to_string(profile_home.join("config.yaml")).ok()?;
    let mut in_memory = false;
    let mut mem_enabled: Option<bool> = None;
    let mut prof_enabled: Option<bool> = None;
    for line in text.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        if !line.starts_with([' ', '\t']) {
            in_memory = trimmed == "memory:";
            continue;
        }
        if !in_memory {
            continue;
        }
        if let Some(v) = trimmed.strip_prefix("memory_enabled:") {
            mem_enabled = parse_yaml_bool(v);
        } else if let Some(v) = trimmed.strip_prefix("user_profile_enabled:") {
            prof_enabled = parse_yaml_bool(v);
        }
    }
    match (mem_enabled, prof_enabled) {
        (Some(false), Some(false)) | (Some(false), None) => Some(AutoMemoryMode::Off),
        (Some(true), _) | (_, Some(true)) => Some(AutoMemoryMode::ReadWrite),
        _ => None,
    }
}

fn write_hermes_config_memory_mode(profile_home: &Path, mode: AutoMemoryMode) -> Result<(), String> {
    let enabled = match mode {
        AutoMemoryMode::Inherit => return Ok(()),
        AutoMemoryMode::ReadWrite | AutoMemoryMode::ReadOnly => true,
        AutoMemoryMode::Off => false,
    };
    std::fs::create_dir_all(profile_home).map_err(|e| e.to_string())?;
    let cfg_path = profile_home.join("config.yaml");
    let existing = match std::fs::read_to_string(&cfg_path) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => String::new(),
        read => read.map_err(|e| e.to_string())?,
    };
    let updated = upsert_hermes_memory_block(&existing, enabled);
    ide_vfs::save_file(&cfg_path, updated.as_bytes()).map_err(|e| e.message)?;
    Ok(())
}

fn upsert_hermes_memory_block(existing: &str, enabled: bool) -> String {
    let mut out = Vec::new();
    let mut in_memory = false;
    let mut saw_memory_section = false;
    let mut wrote_mem = false;
    let mut wrote_prof = false;

    for line in existing.lines() {
        let trimmed = line.trim();
        if !line.starts_with([' ', '\t']) && !trimmed.is_empty() && !trimmed.starts_with('#') {
            if in_memory {
                if !wrote_mem {
                    out.push(format!("  memory_enabled: {enabled}"));
                }
                if !wrote_prof {
                    out.push(format!("  user_profile_enabled: {enabled}"));
                }
            }
            in_memory = trimmed == "memory:";
            if in_memory {
                saw_memory_section = true;
            }
            out.push(line.to_owned());
            continue;
        }
        if in_memory {
            if trimmed.starts_with("memory_enabled:") {
                out.push(format!("  memory_enabled: {enabled}"));
                wrote_mem = true;
                continue;
            }
            if trimmed.starts_with("user_profile_enabled:") {
                out.push(format!("  user_profile_enabled: {enabled}"));
                wrote_prof = true;
                continue;
            }
        }
        out.push(line.to_owned());
    }

    if in_memory {
        if !wrote_mem {
            out.push(format!("  memory_enabled: {enabled}"));
        }
        if !wrote_prof {
            out.push(format!("  user_profile_enabled: {enabled}"));
        }
    } else if !saw_memory_section {
        if !out.is_empty() && !out.last().is_some_and(|l| l.is_empty()) {
            out.push(String::new());
        }
        out.push("memory:".into());
        out.push(format!("  memory_enabled: {enabled}"));
        out.push(format!("  user_profile_enabled: {enabled}"));
    }

    let mut joined = out.join("\n");
    joined.push('\n');
    joined
}

fn parse_yaml_bool(raw: &str) -> Option<bool> {
    let v = raw.split('#').next()?.trim().trim_matches(['"', '\'']);
    if v.eq_ignore_ascii_case("true") || v.eq_ignore_ascii_case("yes") {
        Some(true)
    } else if v.eq_ignore_ascii_case("false") || v.eq_ignore_ascii_case("no") {
        Some(false)
    } else {
        None
    }
}

fn parse_claude_auto_note(path: &Path, rel: &str) -> Option<AgentMemoryEntry> {
    let mut entry = parse_entry(path, rel, AgentMemorySource::ClaudeAuto, Some(AgentMemoryKind::AutoNote), true, None)?;
    if file_name(path).as_deref() == Some("MEMORY.md") {
        if entry.line_count > CLAUDE_MEMORY_INDEX_LINE_CAP || entry.byte_len > CLAUDE_MEMORY_INDEX_BYTE_CAP {
            entry.valid = false;
            entry.warnings.push(format!(
                "`MEMORY.md` exceeds Claude Code's startup limit ({} lines / {} bytes; cap is {CLAUDE_MEMORY_INDEX_LINE_CAP} lines or 25 KB)",
                entry.line_count, entry.byte_len
            ));
        } else if entry.line_count >= CLAUDE_MEMORY_INDEX_WARN_LINES || entry.byte_len >= CLAUDE_MEMORY_INDEX_WARN_BYTES
        {
            entry.warnings.push(format!(
                "`MEMORY.md` is near Claude Code's 200-line / 25 KB startup truncation cap ({} lines)",
                entry.line_count
            ));
        }
    }
    Some(entry)
}

fn parse_cursor_mdc(path: &Path, rel: &str) -> Option<AgentMemoryEntry> {
    let text = std::fs::read_to_string(path).ok()?;
    let meta = std::fs::metadata(path).ok()?;
    let fm = Frontmatter::parse(&text);
    let always_apply = fm.get("alwaysApply").is_some_and(|v| v.eq_ignore_ascii_case("true"));
    let paths = if always_apply { Vec::new() } else { parse_globs(&fm) };
    let kind = if always_apply { AgentMemoryKind::Instruction } else { AgentMemoryKind::Rule };
    let title = fm
        .get("name")
        .map(|n| strip_ansi(n).trim().to_owned())
        .filter(|n| !n.is_empty())
        .unwrap_or_else(|| rel.to_owned());
    let description = frontmatter_description(&fm, &text);
    let line_count = count_lines(&text);
    let byte_len = meta.len();
    let modified_ms = modified_millis(&meta);
    let mut warnings = Vec::new();
    if !always_apply && paths.is_empty() && fm.get("description").is_none_or(|d| d.trim().is_empty()) {
        warnings.push(
            "Manual Cursor rule (`alwaysApply: false` with no `globs` or `description`): only loads when `@`-mentioned"
                .into(),
        );
    }
    Some(AgentMemoryEntry {
        id: entry_id(AgentMemorySource::CursorWorkspace, rel),
        title,
        description,
        kind,
        source: AgentMemorySource::CursorWorkspace,
        also_in: Vec::new(),
        path: path.to_path_buf().into(),
        paths,
        category: None,
        approx_tokens: estimate_tokens(&text),
        line_count,
        byte_len,
        modified_ms,
        writable: false,
        valid: true,
        warnings,
        plugin_id: None,
        plugin_name: None,
    })
}

fn parse_entry(
    path: &Path,
    rel: &str,
    source: AgentMemorySource,
    forced_kind: Option<AgentMemoryKind>,
    writable: bool,
    import_boundary: Option<&Path>,
) -> Option<AgentMemoryEntry> {
    let text = std::fs::read_to_string(path).ok()?;
    let meta = std::fs::metadata(path).ok()?;
    let fm = Frontmatter::parse(&text);
    let paths = parse_globs(&fm);
    let kind =
        forced_kind.unwrap_or(if paths.is_empty() { AgentMemoryKind::Instruction } else { AgentMemoryKind::Rule });
    let title = fm
        .get("name")
        .map(|n| strip_ansi(n).trim().to_owned())
        .filter(|n| !n.is_empty())
        .unwrap_or_else(|| rel.to_owned());
    let description = frontmatter_description(&fm, &text);
    let category = fm
        .get("type")
        .or_else(|| fm.get("category"))
        .map(|c| strip_ansi(c).trim().to_owned())
        .filter(|c| !c.is_empty());
    let line_count = count_lines(&text);
    let byte_len = meta.len();
    let modified_ms = modified_millis(&meta);

    let mut warnings = Vec::new();
    if kind == AgentMemoryKind::Instruction && line_count > INSTRUCTION_WARN_LINES {
        warnings.push(format!(
            "{line_count} lines (over {INSTRUCTION_WARN_LINES}-line recommendation; consider moving procedures into path-scoped rules or skills)"
        ));
    }
    if let Some(boundary) = import_boundary
        && matches!(
            source,
            AgentMemorySource::Workspace
                | AgentMemorySource::ClaudeWorkspace
                | AgentMemorySource::ClaudeUser
                | AgentMemorySource::GithubWorkspace
                | AgentMemorySource::CopilotUser
        )
    {
        for broken in broken_imports(path, fm.body_text(&text), boundary) {
            warnings.push(format!("Unresolved `@{broken}` import"));
        }
    }

    Some(AgentMemoryEntry {
        id: entry_id(source, rel),
        title,
        description,
        kind,
        source,
        also_in: Vec::new(),
        path: path.to_path_buf().into(),
        paths,
        category,
        approx_tokens: estimate_tokens(&text),
        line_count,
        byte_len,
        modified_ms,
        writable,
        valid: true,
        warnings,
        plugin_id: None,
        plugin_name: None,
    })
}

/// Detects when a `CLAUDE.md` file contains only a single `@AGENTS.md` (or `@./AGENTS.md`)
/// import and no additional instructions, returning the canonical target path so the two
/// collapse into one unified row.
fn sole_import_target(path: &Path) -> Option<PathBuf> {
    let text = std::fs::read_to_string(path).ok()?;
    let trimmed = text.trim();
    if trimmed.lines().count() != 1 {
        return None;
    }
    let rel = trimmed.strip_prefix('@')?.trim();
    if rel.is_empty() || rel.contains(char::is_whitespace) {
        return None;
    }
    let target = path.parent()?.join(rel);
    ide_core::canonicalize(target).ok()
}

/// Checks `@path` imports outside Markdown fenced code blocks and inline code spans,
/// returning relative targets with a `.md` / `.mdc` / `.txt` / `.json` extension (or explicit `./` / `../`)
/// that do not exist on disk.
fn broken_imports(file_path: &Path, body: &str, _boundary: &Path) -> Vec<String> {
    let Some(base_dir) = file_path.parent() else { return Vec::new() };
    let mut missing = Vec::new();
    let mut seen = HashSet::new();
    let mut in_fence = false;

    for raw_line in body.lines() {
        let trimmed = raw_line.trim_start();
        if trimmed.starts_with("```") || trimmed.starts_with("~~~") {
            in_fence = !in_fence;
            continue;
        }
        if in_fence {
            continue;
        }
        for token in outside_inline_code_tokens(raw_line) {
            let Some(after_at) = token.strip_prefix('@') else { continue };
            let candidate = after_at.trim_end_matches([',', '.', ';', ')', ']']);
            if candidate.is_empty() || candidate.contains("://") || candidate.starts_with('~') {
                continue;
            }
            let looks_like_import = candidate.starts_with("./")
                || candidate.starts_with("../")
                || candidate.ends_with(".md")
                || candidate.ends_with(".mdc")
                || candidate.ends_with(".txt");
            if !looks_like_import {
                continue;
            }
            let resolved =
                if Path::new(candidate).is_absolute() { PathBuf::from(candidate) } else { base_dir.join(candidate) };
            if !resolved.exists() && seen.insert(candidate.to_owned()) {
                missing.push(candidate.to_owned());
            }
        }
    }
    missing
}

fn outside_inline_code_tokens(line: &str) -> Vec<&str> {
    let mut non_code = Vec::new();
    for (idx, part) in line.split('`').enumerate() {
        if idx % 2 == 0 {
            non_code.extend(part.split_whitespace());
        }
    }
    non_code
}

fn estimate_tokens(text: &str) -> u32 {
    let chars = text.chars().count();
    if chars == 0 { 0 } else { (chars.div_ceil(4)) as u32 }
}

fn count_lines(text: &str) -> u32 {
    if text.is_empty() { 0 } else { text.lines().count() as u32 }
}

fn modified_millis(meta: &std::fs::Metadata) -> Option<f64> {
    let mtime = meta.modified().ok()?;
    let dur = mtime.duration_since(std::time::UNIX_EPOCH).ok()?;
    Some(dur.as_millis() as f64)
}

fn monorepo_subdirs(root: &Path, max_depth: usize) -> Vec<PathBuf> {
    if max_depth == 0 {
        return Vec::new();
    }
    let mut out = Vec::new();
    for dir in sorted_entries(root) {
        let Some(name) = file_name(&dir) else { continue };
        if SKIP_MONOREPO_DIRS.contains(&name.as_str()) {
            continue;
        }
        let Ok(meta) = std::fs::symlink_metadata(&dir) else { continue };
        if !meta.file_type().is_dir() {
            continue;
        }
        let has_memory = dir.join("AGENTS.md").is_file()
            || dir.join("CLAUDE.md").is_file()
            || dir.join("GEMINI.md").is_file()
            || dir.join(".claude/rules").is_dir()
            || dir.join(".cursor/rules").is_dir();
        if has_memory {
            out.push(dir.clone());
        }
        if max_depth > 1 {
            out.extend(monorepo_subdirs(&dir, max_depth - 1));
        }
    }
    out
}

fn markdown_files(root: &Path, max_depth: usize) -> Vec<PathBuf> {
    files_matching_suffix(root, ".md", max_depth)
}

fn files_matching_suffix(root: &Path, suffix: &str, max_depth: usize) -> Vec<PathBuf> {
    if max_depth == 0 || !root.is_dir() {
        return Vec::new();
    }
    let mut out = Vec::new();
    for path in sorted_entries(root) {
        if path.is_dir() {
            if max_depth > 1 {
                out.extend(files_matching_suffix(&path, suffix, max_depth - 1));
            }
        } else if file_name(&path).is_some_and(|n| n.ends_with(suffix)) {
            out.push(path);
        }
    }
    out
}

fn sorted_entries(dir: &Path) -> Vec<PathBuf> {
    let mut paths: Vec<_> = std::fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .map(|e| e.path())
        .filter(|p| file_name(p).is_some_and(|n| !n.starts_with('.')))
        .collect();
    paths.sort();
    paths
}

fn file_name(path: &Path) -> Option<String> {
    path.file_name()?.to_str().map(str::to_owned)
}

fn rel_from(base: &Path, path: &Path) -> String {
    path.strip_prefix(base).unwrap_or(path).to_string_lossy().replace('\\', "/")
}

fn truncate(s: &str) -> String {
    match s.char_indices().nth(MAX_DESCRIPTION_CHARS) {
        Some((i, _)) => format!("{}…", s[..i].trim_end()),
        None => s.to_owned(),
    }
}

fn frontmatter_description(fm: &Frontmatter, text: &str) -> String {
    let raw =
        fm.get("description").map(|d| strip_ansi(d).trim().to_owned()).filter(|d| !d.is_empty()).unwrap_or_else(|| {
            fm.body_text(text)
                .lines()
                .map(strip_ansi)
                .map(|l| l.trim().trim_start_matches(['#', '-', '*']).trim().to_owned())
                .find(|l| !l.is_empty() && !l.starts_with("<!--"))
                .unwrap_or_default()
        });
    truncate(&raw)
}

fn parse_globs(meta: &Frontmatter) -> Vec<String> {
    for key in ["paths", "applyTo", "globs"] {
        if let Some(items) = meta.list(key) {
            let cleaned: Vec<String> =
                items.iter().map(|s| strip_ansi(s).trim().to_owned()).filter(|s| !s.is_empty()).collect();
            if !cleaned.is_empty() {
                return cleaned;
            }
        }
        if let Some(raw) = meta.get(key) {
            let trimmed = strip_ansi(raw);
            let inner = trimmed.trim().strip_prefix('[').and_then(|s| s.strip_suffix(']')).unwrap_or(trimmed.trim());
            let cleaned: Vec<String> =
                inner.split(',').map(|p| unquote(p.trim()).trim().to_owned()).filter(|p| !p.is_empty()).collect();
            if !cleaned.is_empty() {
                return cleaned;
            }
        }
    }
    Vec::new()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write(path: &Path, content: &str) {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).unwrap();
        }
        std::fs::write(path, content).unwrap();
    }

    #[test]
    fn discovers_multi_agent_memories_normalizes_globs_and_deduplicates_imports_and_symlinks() {
        let tmp = tempfile::tempdir().unwrap();
        let ws = tmp.path().join("repo");
        let home = tmp.path().join("home");

        write(&ws.join("AGENTS.md"), "# Repo Rules\nAlways run targeted tests first.\n");
        // Thin `@AGENTS.md` wrapper in `CLAUDE.md` collapses onto `AGENTS.md`.
        write(&ws.join("CLAUDE.md"), "@AGENTS.md\n");
        write(
            &ws.join(".claude/rules/api.md"),
            "---\npaths:\n  - \"crates/**/*.rs\"\n---\nValidate all RPC arguments.\n",
        );
        write(
            &ws.join(".github/instructions/ts.instructions.md"),
            "---\ndescription: \"TypeScript UI standards\"\napplyTo: \"src/**/*.ts, src/**/*.tsx\"\n---\nUse CSS modules.\n",
        );
        write(
            &ws.join(".cursor/rules/react.mdc"),
            "---\ndescription: React conventions\nglobs: src/features/**/*.tsx\nalwaysApply: false\n---\nPrefer named exports.\n",
        );
        write(&ws.join("GEMINI.md"), "Use concise summaries.\n");
        write(&ws.join("packages/sub/AGENTS.md"), "Subpackage build note.\n");

        // Claude auto-memory + near-cap `MEMORY.md`
        let escaped = crate::native::claude::history::escape(&ide_core::canonicalize(&ws).unwrap());
        let claude_mem = home.join(".claude/projects").join(escaped).join("memory");
        let long_index = (0..205).map(|i| format!("- item {i}")).collect::<Vec<_>>().join("\n");
        write(&claude_mem.join("MEMORY.md"), &long_index);
        write(
            &claude_mem.join("feedback_tests.md"),
            "---\ntype: feedback\ndescription: Run targeted vitest first\n---\nAvoid running full suite on single-file edits.\n",
        );

        // Codex auto-memory + Hermes profile memory + Gemini user instructions
        write(&home.join(".codex/memories/MEMORY.md"), "Codex consolidated index\n");
        write(&home.join(".codex/memories/rollout_summaries/r1.md"), "Rollout 1 summary\n");
        write(&home.join(".hermes/profile.yaml"), "display_name: default\n");
        write(&home.join(".hermes/memories/MEMORY.md"), "Hermes agent note\n");
        write(&home.join(".hermes/memories/USER.md"), "Hermes user profile\n");
        write(&home.join(".gemini/GEMINI.md"), "\x1b[31mPrefer dark mode mocks\x1b[0m\n");

        let found = discover_memories(std::slice::from_ref(&ws), Some(&home));

        // `CLAUDE.md` collapsed onto `AGENTS.md`
        let agents_md = found.iter().find(|e| e.id == "workspace::AGENTS.md").unwrap();
        assert!(agents_md.also_in.contains(&AgentMemorySource::ClaudeWorkspace));
        assert!(!found.iter().any(|e| e.id == "claudeWorkspace::CLAUDE.md"));

        // Glob normalization across Claude (`paths`), Copilot (`applyTo`), and Cursor (`globs`)
        let claude_rule = found.iter().find(|e| e.id == "claudeWorkspace::.claude/rules/api.md").unwrap();
        assert_eq!(claude_rule.kind, AgentMemoryKind::Rule);
        assert_eq!(claude_rule.paths, ["crates/**/*.rs"]);

        let copilot_rule =
            found.iter().find(|e| e.id == "githubWorkspace::.github/instructions/ts.instructions.md").unwrap();
        assert_eq!(copilot_rule.paths, ["src/**/*.ts", "src/**/*.tsx"]);
        assert_eq!(copilot_rule.description, "TypeScript UI standards");

        let cursor_rule = found.iter().find(|e| e.id == "cursorWorkspace::.cursor/rules/react.mdc").unwrap();
        assert_eq!(cursor_rule.kind, AgentMemoryKind::Rule);
        assert_eq!(cursor_rule.paths, ["src/features/**/*.tsx"]);

        // Monorepo subpackage discovered
        assert!(found.iter().any(|e| e.id == "workspace::packages/sub/AGENTS.md"));

        // Claude `MEMORY.md` cap warning & feedback category
        let claude_idx = found.iter().find(|e| e.id == "claudeAuto::MEMORY.md").unwrap();
        assert!(!claude_idx.valid);
        assert!(claude_idx.warnings.iter().any(|w| w.contains("exceeds Claude Code's startup limit")));
        let feedback = found.iter().find(|e| e.id == "claudeAuto::feedback_tests.md").unwrap();
        assert_eq!(feedback.category.as_deref(), Some("feedback"));
        assert!(feedback.writable);

        // ANSI stripped on the user's Gemini instructions
        let personal = found.iter().find(|e| e.id == "geminiUser::GEMINI.md").unwrap();
        assert_eq!(personal.description, "Prefer dark mode mocks");

        // Codex & Hermes discovered
        assert!(found.iter().any(|e| e.id == "codexAuto::MEMORY.md"));
        assert!(found.iter().any(|e| e.id == "hermesAuto::USER.md"));
    }

    #[test]
    fn broken_imports_ignore_markdown_code_fences_and_inline_spans() {
        let tmp = tempfile::tempdir().unwrap();
        let ws = tmp.path();
        write(&ws.join("docs/real.md"), "Real doc\n");
        write(
            &ws.join("CLAUDE.md"),
            "See @docs/real.md and `@docs/inline-ignored.md`.\n```md\n@docs/fence-ignored.md\n```\nAlso @docs/missing.md\n",
        );
        let found = discover_memories(&[ws.to_path_buf()], None);
        let entry = found.iter().find(|e| e.id == "claudeWorkspace::CLAUDE.md").unwrap();
        assert_eq!(entry.warnings, ["Unresolved `@docs/missing.md` import"]);
    }

    #[test]
    fn policy_resolution_enforces_workspace_trust_and_provider_capabilities() {
        let tmp = tempfile::tempdir().unwrap();
        let ws = tmp.path().join("ws");
        let home = tmp.path().join("home");
        write(&ws.join("AGENTS.md"), "Workspace instructions\n");
        write(&home.join(".hermes/profile.yaml"), "display_name: default\n");

        let entries = discover_memories(std::slice::from_ref(&ws), Some(&home));

        let mut ws_settings = AgentMemorySettings::default();
        ws_settings
            .providers
            .insert("claude".into(), crate::AgentProviderMemoryPolicy { auto_memory: AutoMemoryMode::ReadWrite });
        ws_settings
            .providers
            .insert("codex".into(), crate::AgentProviderMemoryPolicy { auto_memory: AutoMemoryMode::Off });

        let untrusted = MemoryPolicy {
            user: AgentMemorySettings::default(),
            workspace: ws_settings,
            workspace_trusted: false,
            workspace_roots: vec![ws.clone()],
        };
        let cat = resolve_catalog(entries.clone(), None, &untrusted, Some(&home));
        assert!(!cat.workspace_trusted);
        // Untrusted workspace cannot enable Claude auto-memory, but can turn Codex auto-memory off.
        let claude = cat.providers.iter().find(|p| p.provider == "claude").unwrap();
        assert_eq!((claude.mode, claude.origin), (AutoMemoryMode::Inherit, AgentMemoryOrigin::None));
        assert_eq!(claude.supported_modes, [AutoMemoryMode::Inherit, AutoMemoryMode::ReadWrite, AutoMemoryMode::Off]);
        let codex = cat.providers.iter().find(|p| p.provider == "codex").unwrap();
        assert_eq!((codex.mode, codex.origin), (AutoMemoryMode::Off, AgentMemoryOrigin::Workspace));
        let hermes = cat.providers.iter().find(|p| p.provider == "hermes").unwrap();
        assert!(hermes.native_config_only);
        assert_eq!((hermes.mode, hermes.origin), (AutoMemoryMode::ReadWrite, AgentMemoryOrigin::Native));

        // Session override wins in a trusted workspace, and unsupported modes are ignored.
        let trusted = MemoryPolicy { workspace_trusted: true, ..untrusted };
        let session_ro = AgentMemoryOverrides { auto_memory: Some(AutoMemoryMode::ReadOnly) };
        assert_eq!(
            resolve_provider_auto_memory("claude", Some(&session_ro), &trusted),
            (AutoMemoryMode::ReadWrite, AgentMemoryOrigin::Workspace)
        );
        assert_eq!(
            resolve_provider_auto_memory("codex", Some(&session_ro), &trusted),
            (AutoMemoryMode::ReadOnly, AgentMemoryOrigin::Session)
        );
        // External ACP adapters and unsupported providers never report OpenIDEA auto-memory control.
        assert!(supported_auto_memory_modes("claude-acp").is_empty());
        assert!(supported_auto_memory_modes("codex-acp").is_empty());
        assert!(supported_auto_memory_modes("copilot").is_empty());
        assert!(supported_auto_memory_modes("cursor").is_empty());
    }

    #[test]
    fn builds_delivery_only_for_native_claude_and_codex_and_keeps_hermes_explicit() {
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path().join("home");
        write(&home.join(".hermes/profile.yaml"), "display_name: default\n");

        // Claude: Inherit -> None, ReadWrite -> true, Off -> false, ReadOnly -> None
        assert_eq!(build_delivery("claude", AutoMemoryMode::Inherit), None);
        assert_eq!(build_delivery("claude", AutoMemoryMode::ReadOnly), None);
        assert_eq!(build_delivery("claude", AutoMemoryMode::ReadWrite).unwrap().claude_auto_memory, Some(true));
        assert_eq!(build_delivery("claude", AutoMemoryMode::Off).unwrap().claude_auto_memory, Some(false));

        // Codex: ReadWrite / ReadOnly / Off
        assert_eq!(build_delivery("codex", AutoMemoryMode::Inherit), None);
        let codex_ro = build_delivery("codex", AutoMemoryMode::ReadOnly).unwrap();
        assert_eq!(codex_ro.codex_use_memories, Some(true));
        assert_eq!(codex_ro.codex_generate_memories, Some(false));
        let codex_off = build_delivery("codex", AutoMemoryMode::Off).unwrap();
        assert_eq!(codex_off.codex_use_memories, Some(false));
        assert_eq!(codex_off.codex_generate_memories, Some(false));

        // Copilot, ACP, Hermes produce no session delivery and never touch Hermes config.yaml
        assert_eq!(build_delivery("copilot", AutoMemoryMode::Off), None);
        assert_eq!(build_delivery("acp", AutoMemoryMode::Off), None);
        assert_eq!(build_delivery("hermes", AutoMemoryMode::Off), None);
        assert!(!home.join(".hermes/config.yaml").exists());

        // Explicit Hermes toggle updates config.yaml directly and rejects unsupported modes
        assert!(set_hermes_auto_memory("hermes", AutoMemoryMode::ReadOnly, Some(&home)).is_err());
        set_hermes_auto_memory("hermes", AutoMemoryMode::Off, Some(&home)).unwrap();
        assert_eq!(read_hermes_config_memory_mode(&home.join(".hermes")), Some(AutoMemoryMode::Off));
    }

    /// A file size limit stands in for a full disk. It holds for a whole process, so the write
    /// runs in one of its own.
    #[test]
    #[cfg(unix)]
    fn a_failed_write_leaves_the_hermes_config_as_it_was() {
        const HOME: &str = "OPENIDEA_TEST_HERMES_CONFIG_HOME";
        let test = "memory::tests::a_failed_write_leaves_the_hermes_config_as_it_was";

        if let Some(home) = std::env::var_os(HOME) {
            set_hermes_auto_memory("hermes", AutoMemoryMode::Off, Some(Path::new(&home))).unwrap_err();
            return;
        }

        let tmp = tempfile::tempdir().unwrap();
        let config = tmp.path().join(".hermes/config.yaml");
        // As long as the limit allows where a block is 1 KB (512 bytes elsewhere): turning memory
        // off makes it longer.
        let mut before = String::from("memory:\n  memory_enabled: true\nmodel:\n  default: ");
        before.push_str(&"m".repeat(8 * 1024 - before.len() - 1));
        before.push('\n');
        write(&config, &before);

        let run = std::process::Command::new("sh")
            .args(["-c", r#"trap "" XFSZ; ulimit -f 8; exec "$0" --exact "$1""#])
            .arg(std::env::current_exe().unwrap())
            .arg(test)
            .env(HOME, tmp.path())
            .output()
            .unwrap();

        let output = String::from_utf8_lossy(&run.stdout);
        assert!(output.contains("1 passed"), "{output}");
        assert!(std::fs::read_to_string(&config).unwrap() == before, "config.yaml changed");
        assert_eq!(std::fs::read_dir(config.parent().unwrap()).unwrap().count(), 1, "no copy left behind");
    }

    #[test]
    fn a_hermes_config_that_is_not_utf8_is_not_replaced() {
        let tmp = tempfile::tempdir().unwrap();
        let config = tmp.path().join(".hermes/config.yaml");
        let before = b"# caf\xe9\nmodel:\n  default: hermes\n";
        std::fs::create_dir_all(config.parent().unwrap()).unwrap();
        std::fs::write(&config, before).unwrap();

        set_hermes_auto_memory("hermes", AutoMemoryMode::Off, Some(tmp.path())).unwrap_err();
        assert_eq!(std::fs::read(&config).unwrap(), before);
    }

    #[test]
    fn legacy_settings_and_overrides_deserialize_cleanly() {
        let legacy_settings: AgentMemorySettings = serde_json::from_str(
            r#"{
                "autoMemory": "readOnly",
                "providers": { "codex": { "autoMemory": "off" } },
                "entries": { "workspace::AGENTS.md": { "mode": "off" } }
            }"#,
        )
        .unwrap();
        assert_eq!(legacy_settings.providers["codex"].auto_memory, AutoMemoryMode::Off);

        let legacy_overrides: AgentMemoryOverrides = serde_json::from_str(
            r#"{
                "autoMemory": "off",
                "entries": { "workspace::AGENTS.md": "off" }
            }"#,
        )
        .unwrap();
        assert_eq!(legacy_overrides.auto_memory, Some(AutoMemoryMode::Off));
    }

    #[test]
    fn creating_a_rule_keeps_the_existing_file() {
        use AgentMemoryCreateTarget::{AgentsMd, ClaudeRule, CopilotInstruction, CursorRule};

        let tmp = tempfile::tempdir().unwrap();
        let ws = tmp.path().join("ws");
        let home = tmp.path().join("home");
        let create = |scope, target, name: &str| {
            let input = CreateAgentMemoryInput {
                scope,
                target,
                name: name.into(),
                description: None,
                paths: Vec::new(),
                content: "new text".into(),
            };
            create_memory(&input, Some(&ws), Some(&home))
        };

        for (scope, target, existing) in [
            (McpScope::Workspace, ClaudeRule, ws.join(".claude/rules/testing.md")),
            (McpScope::User, ClaudeRule, home.join(".claude/rules/testing.md")),
            (McpScope::Workspace, CopilotInstruction, ws.join(".github/instructions/testing.instructions.md")),
            (McpScope::Workspace, CursorRule, ws.join(".cursor/rules/testing.mdc")),
        ] {
            write(&existing, "mine");

            let error = create(scope, target, "testing").unwrap_err();
            assert!(error.contains("already exists"), "{error}");
            assert_eq!(std::fs::read_to_string(&existing).unwrap(), "mine");

            let created = create(scope, target, "testing-2").unwrap();
            assert!(std::fs::read_to_string(created).unwrap().contains("new text"));
        }

        write(&ws.join("AGENTS.md"), "mine");
        create(McpScope::Workspace, AgentsMd, "").unwrap();
        assert_eq!(std::fs::read_to_string(ws.join("AGENTS.md")).unwrap(), "mine\n\nnew text\n");
    }

    /// A file size limit stands in for a full disk. It holds for a whole process, so the writes
    /// run in one of their own.
    #[test]
    #[cfg(unix)]
    fn a_failed_write_leaves_agents_md_as_it_was() {
        const DIR: &str = "OPENIDEA_TEST_AGENTS_MD_DIR";
        let test = "memory::tests::a_failed_write_leaves_agents_md_as_it_was";
        let paths = |dir: &Path| (dir.join("ws"), dir.join("home"));

        if let Some(dir) = std::env::var_os(DIR) {
            let (ws, home) = paths(Path::new(&dir));
            for scope in [McpScope::Workspace, McpScope::User] {
                let input = CreateAgentMemoryInput {
                    scope,
                    target: AgentMemoryCreateTarget::AgentsMd,
                    name: String::new(),
                    description: None,
                    paths: Vec::new(),
                    content: "new text ".repeat(8192),
                };
                create_memory(&input, Some(&ws), Some(&home)).unwrap_err();
            }
            let input =
                PromoteAgentMemoryInput { source_id: "claudeAuto::long.md".into(), heading: None, remove_source: true };
            let found = discover_memories(std::slice::from_ref(&ws), Some(&home));
            let error = promote_memory(&input, &found, &ws).unwrap_err();
            assert!(!error.contains("not found"), "{error}");
            return;
        }

        let tmp = tempfile::tempdir().unwrap();
        let (ws, home) = paths(tmp.path());
        let files = [ws.join("AGENTS.md"), home.join(".codex/AGENTS.md")];
        for file in &files {
            write(file, "mine\n");
        }
        let escaped = crate::native::claude::history::escape(&ide_core::canonicalize(&ws).unwrap());
        let note = home.join(".claude/projects").join(escaped).join("memory/long.md");
        write(&note, &"a long note ".repeat(8192));

        let run = std::process::Command::new("sh")
            .args(["-c", r#"trap "" XFSZ; ulimit -f 8; exec "$0" --exact "$1""#])
            .arg(std::env::current_exe().unwrap())
            .arg(test)
            .env(DIR, tmp.path())
            .output()
            .unwrap();

        let output = String::from_utf8_lossy(&run.stdout);
        assert!(output.contains("1 passed"), "{output}");
        for file in &files {
            assert!(std::fs::read_to_string(file).unwrap() == "mine\n", "{} changed", file.display());
            assert_eq!(std::fs::read_dir(file.parent().unwrap()).unwrap().count(), 1, "no copy left behind");
        }
        assert!(note.exists());
    }

    #[test]
    fn create_promote_delete_and_reset_roundtrip() {
        let tmp = tempfile::tempdir().unwrap();
        let ws = tmp.path().join("ws");
        let home = tmp.path().join("home");
        std::fs::create_dir_all(&ws).unwrap();

        // Reject path traversal in a new rule's name
        assert!(
            create_memory(
                &CreateAgentMemoryInput {
                    scope: McpScope::Workspace,
                    target: AgentMemoryCreateTarget::ClaudeRule,
                    name: "../evil".into(),
                    description: None,
                    paths: Vec::new(),
                    content: "bad".into(),
                },
                Some(&ws),
                Some(&home),
            )
            .is_err()
        );

        // Simulate Claude auto-memory note and promote it into `AGENTS.md` with source cleanup
        let escaped = crate::native::claude::history::escape(&ide_core::canonicalize(&ws).unwrap());
        let note_path = home.join(".claude/projects").join(escaped).join("memory/feedback_lint.md");
        write(&note_path, "---\ntype: feedback\n---\nRun `pnpm lint` before pushing.\n");

        let found = discover_memories(std::slice::from_ref(&ws), Some(&home));
        let promoted = promote_memory(
            &PromoteAgentMemoryInput {
                source_id: "claudeAuto::feedback_lint.md".into(),
                heading: Some("Verification".into()),
                remove_source: true,
            },
            &found,
            &ws,
        )
        .unwrap();
        assert_eq!(promoted, ws.join("AGENTS.md"));
        assert!(!note_path.exists());
        let agents_text = std::fs::read_to_string(ws.join("AGENTS.md")).unwrap();
        assert!(agents_text.contains("## Verification\n\nRun `pnpm lint` before pushing."));

        // Curated `AGENTS.md` refuses `delete_memory`
        let found2 = discover_memories(std::slice::from_ref(&ws), Some(&home));
        assert!(delete_memory("workspace::AGENTS.md", &found2).is_err());

        // Provider reset clears Codex memories
        write(&home.join(".codex/memories/MEMORY.md"), "stale\n");
        assert_eq!(reset_provider_memory("codex", std::slice::from_ref(&ws), Some(&home)).unwrap(), 1);
        assert!(!home.join(".codex/memories/MEMORY.md").exists());
    }

    fn set_auto_memory_dir(home: &Path, dir: &str) {
        write(&home.join(".claude/settings.json"), &serde_json::json!({ "autoMemoryDirectory": dir }).to_string());
    }

    #[test]
    #[cfg(unix)]
    fn reset_leaves_files_behind_links() {
        use std::os::unix::fs::symlink;
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path().join("home");
        let outside = tmp.path().join("outside");
        let deeper = tmp.path().join("deeper");
        let notes = home.join("notes");
        set_auto_memory_dir(&home, "~/notes");
        write(&notes.join("MEMORY.md"), "note\n");
        write(&notes.join("topics/a.md"), "note\n");
        write(&outside.join("keep.md"), "keep\n");
        write(&outside.join("target.md"), "keep\n");
        write(&deeper.join("deep.md"), "keep\n");
        symlink(&deeper, outside.join("deeper")).unwrap();
        symlink(&outside, notes.join("linked")).unwrap();
        symlink(notes.join("linked"), notes.join("chained")).unwrap();
        symlink(&outside, notes.join("topics/nested")).unwrap();
        symlink(outside.join("target.md"), notes.join("target.md")).unwrap();

        assert_eq!(reset_provider_memory("claude", &[], Some(&home)).unwrap(), 3);
        for gone in ["MEMORY.md", "topics/a.md", "target.md"] {
            assert!(notes.join(gone).symlink_metadata().is_err(), "{gone} should be deleted");
        }
        for kept in [outside.join("keep.md"), outside.join("target.md"), deeper.join("deep.md")] {
            assert!(kept.is_file(), "{} should be kept", kept.display());
        }

        let codex = home.join(".codex/memories");
        write(&codex.join("MEMORY.md"), "note\n");
        symlink(&outside, codex.join("linked")).unwrap();
        assert_eq!(reset_provider_memory("codex", &[], Some(&home)).unwrap(), 1);
        assert!(outside.join("keep.md").is_file() && outside.join("target.md").is_file());

        // The memory folder itself may be a link: the notes live where it leads.
        let shared = tmp.path().join("shared");
        write(&shared.join("MEMORY.md"), "note\n");
        std::fs::remove_dir_all(&notes).unwrap();
        symlink(&shared, &notes).unwrap();
        assert_eq!(reset_provider_memory("claude", &[], Some(&home)).unwrap(), 1);
        assert!(!shared.join("MEMORY.md").exists());

        // An empty folder is not an error.
        assert_eq!(reset_provider_memory("claude", &[], Some(&home)).unwrap(), 0);
    }

    #[test]
    fn reset_refuses_the_home_folder() {
        let tmp = tempfile::tempdir().unwrap();
        let ws = tmp.path().join("ws");
        let home = tmp.path().join("home");
        std::fs::create_dir_all(&ws).unwrap();
        let escaped = crate::native::claude::history::escape(&ide_core::canonicalize(&ws).unwrap());
        let files = [
            home.join("README.md"),
            home.join("docs/a.md"),
            home.join(".claude/projects").join(escaped).join("memory/note.md"),
        ];
        for file in &files {
            write(file, "keep\n");
        }

        // The home folder itself and a folder above it.
        for dir in ["~/".to_owned(), tmp.path().to_string_lossy().into_owned()] {
            set_auto_memory_dir(&home, &dir);
            let result = reset_provider_memory("claude", std::slice::from_ref(&ws), Some(&home));
            assert!(result.is_err(), "{dir}: {result:?}");
            assert!(files.iter().all(|f| f.is_file()), "{dir}");
        }
    }

    #[test]
    #[cfg(unix)]
    fn reset_refuses_the_home_folder_under_another_spelling() {
        use std::os::unix::fs::symlink;
        let tmp = tempfile::tempdir().unwrap();
        let home = tmp.path().join("home");
        write(&home.join("README.md"), "keep\n");
        let link = tmp.path().join("link");
        symlink(&home, &link).unwrap();

        let mut spellings = vec![link.clone()];
        // A case-insensitive volume (the macOS default) opens the same folder under this name.
        let upper = tmp.path().join("HOME");
        if upper.is_dir() {
            spellings.push(upper);
        }
        for dir in &spellings {
            set_auto_memory_dir(&home, &dir.to_string_lossy());
            let result = reset_provider_memory("claude", &[], Some(&home));
            assert!(result.is_err(), "{}: {result:?}", dir.display());
            assert!(home.join("README.md").is_file(), "{}", dir.display());
        }

        // The home folder handed in through a link, the setting naming it directly.
        set_auto_memory_dir(&home, &home.to_string_lossy());
        assert!(reset_provider_memory("claude", &[], Some(&link)).is_err());
        assert!(home.join("README.md").is_file());

        // Codex's folder linking to the home folder.
        std::fs::create_dir_all(home.join(".codex")).unwrap();
        symlink(&home, home.join(".codex/memories_v2")).unwrap();
        write(&home.join(".codex/memories/MEMORY.md"), "note\n");
        assert!(reset_provider_memory("codex", &[], Some(&home)).is_err());
        assert!(home.join("README.md").is_file() && home.join(".codex/memories/MEMORY.md").is_file());
    }
}
