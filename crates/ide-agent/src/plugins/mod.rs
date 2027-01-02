//! Agent Plugins hub (`#6872`): native multi-harness bundle discovery, capability consent,
//! source labels for projected Skills/MCP/Memory views, marketplace browsing, and pinned
//! installation into each harness's own plugin store.

use std::collections::{BTreeMap, BTreeSet, HashSet, VecDeque};
use std::path::{Component, Path, PathBuf};

use ide_core::settings::{AgentMcpServer, AgentPluginEntryPolicy, AgentPluginSettings};
use ide_core::{CancellationToken, IdeError, IdeResult};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

use crate::EnvSecrets;
use crate::model::{
    AgentMarketplaceBrowseResult, AgentMarketplaceCandidate, AgentMarketplaceInfo, AgentMemoryEntry, AgentMemoryKind,
    AgentMemorySource, AgentPlugin, AgentPluginCapabilities, AgentPluginCatalog, AgentPluginConfigField,
    AgentPluginConfigFieldKind, AgentPluginFormat, AgentPluginInstallTarget, AgentPluginOrigin, AgentPluginPreview,
    AgentPluginSource, AgentPluginState, AgentSkillSource, InstallAgentPluginRequest, McpKeyValue, McpScope, McpServer,
};
use crate::skill_installer::{
    FetchedSubtree, ParsedSource, RepoRef, SkillSourceFetcher, fetch_and_scan_subtree, parse_source,
    scan_local_subtree, write_staged_subtree,
};

/// Maximum files allowed inside one installed agent plugin bundle.
pub const MAX_PLUGIN_FILES: usize = 512;
/// Maximum unpacked bytes allowed inside one installed agent plugin bundle (8 MiB).
pub const MAX_PLUGIN_BYTES: u64 = 8 << 20;

const SKIP_DIRS: &[&str] = &["node_modules", "target", "dist", "build", "out", "vendor", "coverage", ".git", ".idea"];

const MANIFEST_CANDIDATES: &[(&str, AgentPluginFormat)] = &[
    ("plugin.json", AgentPluginFormat::AgentPluginsV1),
    (".openidea/plugin.json", AgentPluginFormat::OpenIdea),
    (".claude-plugin/plugin.json", AgentPluginFormat::Claude),
    (".plugin/plugin.json", AgentPluginFormat::Copilot),
    (".github/plugin/plugin.json", AgentPluginFormat::Copilot),
    (".codex-plugin/plugin.json", AgentPluginFormat::Codex),
    ("gemini-extension.json", AgentPluginFormat::GeminiExtension),
];

const MARKETPLACE_MANIFEST_PATHS: &[&str] = &[
    "marketplace.json",
    ".claude-plugin/marketplace.json",
    ".plugin/marketplace.json",
    ".github/plugin/marketplace.json",
];

pub(crate) mod icons;
mod json_edit;
#[cfg(test)]
mod tests;

use icons::*;
use json_edit::*;

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstalledPluginProvenance {
    pub source_kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repo: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub git_ref: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tree_sha: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub commit_sha: Option<String>,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub subpath: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub local_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub marketplace: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub marketplace_source: Option<String>,
}

/// Policy inputs resolved for a project or global Settings window.
#[derive(Clone, Debug)]
pub struct PluginsPolicy {
    pub user: AgentPluginSettings,
    pub workspace: AgentPluginSettings,
    pub workspace_trusted: bool,
    pub workspace_roots: Vec<PathBuf>,
    /// Capability approvals ([`capability_approval_key`]) the user granted on this machine. Kept
    /// apart from settings, which only hold plugin configuration.
    pub approved_capabilities: BTreeSet<String>,
}

impl Default for PluginsPolicy {
    fn default() -> Self {
        Self {
            user: AgentPluginSettings::default(),
            workspace: AgentPluginSettings::default(),
            workspace_trusted: true,
            workspace_roots: Vec::new(),
            approved_capabilities: BTreeSet::new(),
        }
    }
}

/// Key recording that the user approved `plugin`'s current executable capabilities, or `None`
/// when the plugin has nothing to approve.
pub fn capability_approval_key(plugin: &AgentPlugin) -> Option<String> {
    let hash = plugin.capabilities.capability_hash.as_deref()?;
    Some(format!("{}#{hash}", plugin_policy_key(plugin)))
}

/// Skill root projected by an enabled agent plugin into `skills.rs`.
#[derive(Clone, Debug)]
pub struct ProjectedSkillRoot {
    pub dir: PathBuf,
    pub plugin_id: String,
    pub plugin_name: String,
    pub source: AgentSkillSource,
}

pub fn normalize_provider_id(provider: &str) -> &str {
    let base = provider.strip_suffix("-acp").unwrap_or(provider);
    match base {
        "claude-code" => "claude",
        "github-copilot" | "copilot-cli" => "copilot",
        "gemini-cli" => "gemini",
        "cursor-agent" => "cursor",
        _ if base == "hermes" || base.starts_with("hermes-") => "hermes",
        _ => base,
    }
}

/// Discovers native harness plugin bundles across workspace and user scopes.
/// A canonical path may appear once per harness/scope so each native config owns its toggle.
pub fn discover_plugins(workspaces: &[PathBuf], home: Option<&Path>) -> Vec<AgentPlugin> {
    let mut out: Vec<AgentPlugin> = Vec::new();
    let mut path_index: Vec<(PathBuf, AgentPluginSource, McpScope, Option<PathBuf>)> = Vec::new();

    let mut seen_ws: HashSet<PathBuf> = HashSet::new();
    let mut all_ws: Vec<PathBuf> = Vec::new();
    for ws in workspaces {
        let canon = ide_core::canonicalize(ws).unwrap_or_else(|_| ws.clone());
        if seen_ws.insert(canon) {
            all_ws.push(ws.clone());
        }
    }
    let base_ws = all_ws.clone();
    for ws in &base_ws {
        for sub in monorepo_plugin_subdirs(ws, 2) {
            let canon = ide_core::canonicalize(&sub).unwrap_or_else(|_| sub.clone());
            if seen_ws.insert(canon) {
                all_ws.push(sub);
            }
        }
    }

    let mut push = |mut plugin: AgentPlugin| {
        let canon = ide_core::canonicalize(&plugin.root_path.0).unwrap_or_else(|_| plugin.root_path.0.clone());
        plugin.root_path = canon.clone().into();
        let owner = plugin.workspace_root.as_ref().map(|root| root.0.clone());
        if path_index.iter().any(|(path, source, scope, workspace)| {
            path == &canon && *source == plugin.source && *scope == plugin.scope && *workspace == owner
        }) {
            return;
        }
        plugin.id = stable_plugin_id(&plugin);
        path_index.push((canon, plugin.source, plugin.scope, owner));
        out.push(plugin);
    };

    // Every harness keeps installed files in its user store; workspace rows are the user-store
    // plugins a workspace's native settings enable or disable.
    if let Some(home) = home {
        // GitHub Copilot (`~/.copilot/installed-plugins/*` + `config.json` / `settings.json`).
        for (dir, mkt, ext_enabled) in discover_copilot_plugins(&home.join(".copilot")) {
            if let Some(mut p) =
                inspect_plugin_dir(&dir, AgentPluginSource::CopilotUser, McpScope::User, mkt.as_deref(), true)
            {
                if let Some(en) = ext_enabled {
                    p.default_enabled = en;
                }
                push(p.clone());
                push_workspace_scoped_copies(&mut push, p, &all_ws, Some(home));
            }
        }

        // Copilot plugins a repository enables from a local marketplace, loaded live.
        for workspace in &all_ws {
            let repo_settings = workspace.join(".github/copilot/settings.json");
            for (key, enabled) in json_plugin_enabled_map(&repo_settings) {
                let Some((name, marketplace)) = key.rsplit_once('@') else { continue };
                let Some(dir) = copilot_live_plugin_dir_in(
                    &[repo_settings.clone(), home.join(".copilot/settings.json")],
                    name,
                    marketplace,
                ) else {
                    continue;
                };
                if let Some(mut p) = inspect_plugin_dir(
                    &dir,
                    AgentPluginSource::CopilotUser,
                    McpScope::Workspace,
                    Some(marketplace),
                    true,
                ) {
                    p.workspace_root = Some(workspace.clone().into());
                    p.default_enabled = enabled;
                    push(p);
                }
            }
        }

        // Claude Code (`~/.claude/plugins/installed_plugins.json` + `~/.claude/plugins/cache/*`).
        for discovered in discover_claude_plugins(&claude_config_dir(home)) {
            let ClaudeDiscoveredPlugin { dir, marketplace, enabled, scope, project_path } = discovered;
            if scope == McpScope::Workspace {
                for workspace in &all_ws {
                    if project_path.as_deref().is_some_and(|registered| {
                        ide_core::canonicalize(registered).unwrap_or_else(|_| registered.to_path_buf())
                            != ide_core::canonicalize(workspace).unwrap_or_else(|_| workspace.clone())
                    }) {
                        continue;
                    }
                    let Some(mut p) = inspect_plugin_dir(
                        &dir,
                        AgentPluginSource::ClaudeUser,
                        McpScope::Workspace,
                        marketplace.as_deref(),
                        true,
                    ) else {
                        continue;
                    };
                    let enabled = native_plugin_enabled(
                        AgentPluginSource::ClaudeUser,
                        McpScope::Workspace,
                        Some(home),
                        Some(workspace),
                        &p.name,
                        p.marketplace.as_deref(),
                    );
                    // A project install recorded for this workspace without an `enabledPlugins`
                    // entry is shown disabled, matching Claude Code, instead of being hidden.
                    match (enabled, project_path.is_some()) {
                        (Some(enabled), _) => p.default_enabled = enabled,
                        (None, true) => p.default_enabled = false,
                        (None, false) => continue,
                    }
                    p.workspace_root = Some(workspace.clone().into());
                    push(p);
                }
            } else if let Some(mut p) =
                inspect_plugin_dir(&dir, AgentPluginSource::ClaudeUser, McpScope::User, marketplace.as_deref(), true)
            {
                if let Some(en) = enabled.or_else(|| {
                    native_plugin_enabled(
                        AgentPluginSource::ClaudeUser,
                        McpScope::User,
                        Some(home),
                        None,
                        &p.name,
                        p.marketplace.as_deref(),
                    )
                }) {
                    p.default_enabled = en;
                }
                push(p.clone());
                push_workspace_scoped_copies(&mut push, p, &all_ws, Some(home));
            }
        }

        // OpenAI Codex (`~/.codex/plugins/cache/<marketplace>/<plugin>/<version>`).
        let codex_states = read_codex_plugin_states(&home.join(".codex/config.toml"));
        for (dir, mkt) in scan_versioned_plugin_container(&home.join(".codex/plugins/cache"), true) {
            if let Some(mut p) =
                inspect_plugin_dir(&dir, AgentPluginSource::CodexUser, McpScope::User, mkt.as_deref(), true)
            {
                if let Some(&en) = lookup_plugin_bool(&codex_states, &p.name, p.marketplace.as_deref()) {
                    p.default_enabled = en;
                }
                push(p.clone());
                push_workspace_scoped_copies(&mut push, p, &all_ws, Some(home));
            }
        }

        // Gemini CLI (`~/.gemini/extensions/*`).
        for dir in sorted_dirs(&home.join(".gemini/extensions")) {
            if let Some(mut p) = inspect_plugin_dir(&dir, AgentPluginSource::GeminiUser, McpScope::User, None, false) {
                p.default_enabled =
                    native_plugin_enabled(p.source, p.scope, Some(home), None, &p.name, p.marketplace.as_deref())
                        .unwrap_or(true);
                push(p.clone());
                push_workspace_scoped_copies(&mut push, p, &all_ws, Some(home));
            }
        }
    }

    out
}

fn push_workspace_scoped_copies(
    push: &mut impl FnMut(AgentPlugin),
    plugin: AgentPlugin,
    workspaces: &[PathBuf],
    home: Option<&Path>,
) {
    for workspace in workspaces {
        let Some(enabled) = native_plugin_enabled(
            plugin.source,
            McpScope::Workspace,
            home,
            Some(workspace),
            &plugin.name,
            plugin.marketplace.as_deref(),
        ) else {
            continue;
        };
        let mut scoped = plugin.clone();
        scoped.scope = McpScope::Workspace;
        scoped.workspace_root = Some(workspace.clone().into());
        scoped.default_enabled = enabled;
        push(scoped);
    }
}

fn source_slug(src: AgentPluginSource) -> &'static str {
    match src {
        AgentPluginSource::CopilotUser => "copilot",
        AgentPluginSource::ClaudeUser => "claude",
        AgentPluginSource::CodexUser => "codex",
        AgentPluginSource::GeminiUser => "gemini",
    }
}

fn source_for_harness(harness: &str) -> IdeResult<AgentPluginSource> {
    match normalize_provider_id(harness) {
        "claude" => Ok(AgentPluginSource::ClaudeUser),
        "copilot" => Ok(AgentPluginSource::CopilotUser),
        "codex" => Ok(AgentPluginSource::CodexUser),
        "gemini" => Ok(AgentPluginSource::GeminiUser),
        other => Err(IdeError::invalid(format!("Unsupported agent plugin harness `{other}`"))),
    }
}

fn supports_harness(formats: &[AgentPluginFormat], harness: &str) -> bool {
    match normalize_provider_id(harness) {
        "claude" => formats.contains(&AgentPluginFormat::Claude),
        "copilot" => {
            formats.contains(&AgentPluginFormat::Copilot)
                || formats.contains(&AgentPluginFormat::Claude)
                || formats.contains(&AgentPluginFormat::AgentPluginsV1)
        }
        "codex" => {
            formats.contains(&AgentPluginFormat::Codex)
                || formats.contains(&AgentPluginFormat::Claude)
                || formats.contains(&AgentPluginFormat::AgentPluginsV1)
        }
        "gemini" => formats.contains(&AgentPluginFormat::GeminiExtension),
        _ => false,
    }
}

/// The harness's plugin store; installs never write outside it.
fn native_store_root(source: AgentPluginSource, user_home: Option<&Path>) -> IdeResult<PathBuf> {
    let home = user_home.ok_or_else(|| IdeError::unavailable("Cannot locate user home directory"))?;
    Ok(home.join(match source {
        AgentPluginSource::ClaudeUser => return Ok(claude_config_dir(home).join("plugins/cache")),
        AgentPluginSource::CopilotUser => ".copilot/installed-plugins",
        AgentPluginSource::CodexUser => ".codex/plugins/cache",
        AgentPluginSource::GeminiUser => ".gemini/extensions",
    }))
}

/// A marketplace or plugin name used verbatim as one folder name, as the harness CLIs do.
fn store_segment(raw: &str, what: &str) -> IdeResult<String> {
    let name = raw.trim();
    let safe = !name.is_empty()
        && !matches!(name, "." | "..")
        && !name.starts_with('.')
        && !name.chars().any(|c| matches!(c, '/' | '\\' | ':') || c.is_control());
    if safe { Ok(name.to_owned()) } else { Err(IdeError::invalid(format!("Invalid {what} name `{name}`"))) }
}

fn native_plugin_dir(
    source: AgentPluginSource,
    user_home: Option<&Path>,
    marketplace: Option<&str>,
) -> IdeResult<PathBuf> {
    let store = native_store_root(source, user_home)?;
    let marketplace = marketplace.map(str::trim).filter(|m| !m.is_empty());
    Ok(match source {
        AgentPluginSource::ClaudeUser => store.join(store_segment(
            marketplace.ok_or_else(|| IdeError::invalid("Claude Code plugins require a named marketplace"))?,
            "marketplace",
        )?),
        AgentPluginSource::CopilotUser | AgentPluginSource::CodexUser => match marketplace {
            Some(m) => store.join(store_segment(m, "marketplace")?),
            None => store.join("_direct"),
        },
        AgentPluginSource::GeminiUser => store,
    })
}

fn plugin_native_key(plugin: &AgentPlugin) -> String {
    plugin
        .marketplace
        .as_deref()
        .filter(|m| !m.is_empty() && *m != "_direct")
        .map(|m| format!("{}@{m}", plugin.name))
        .unwrap_or_else(|| plugin.name.clone())
}

fn native_settings_path(
    source: AgentPluginSource,
    scope: McpScope,
    home: Option<&Path>,
    workspace_root: Option<&Path>,
) -> IdeResult<PathBuf> {
    let root = match scope {
        McpScope::User => home.ok_or_else(|| IdeError::unavailable("Cannot locate user home directory"))?,
        McpScope::Workspace => {
            workspace_root.ok_or_else(|| IdeError::invalid("Open a project to configure workspace agent plugins"))?
        }
    };
    Ok(match (source, scope) {
        (AgentPluginSource::ClaudeUser, McpScope::User) => claude_config_dir(root).join("settings.json"),
        (AgentPluginSource::ClaudeUser, McpScope::Workspace) => root.join(".claude/settings.json"),
        (AgentPluginSource::CopilotUser, McpScope::User) => root.join(".copilot/settings.json"),
        (AgentPluginSource::CopilotUser, McpScope::Workspace) => root.join(".github/copilot/settings.json"),
        (AgentPluginSource::CodexUser, McpScope::User) => root.join(".codex/config.toml"),
        (AgentPluginSource::CodexUser, McpScope::Workspace) => root.join(".codex/config.toml"),
        (AgentPluginSource::GeminiUser, _) => home
            .ok_or_else(|| IdeError::unavailable("Cannot locate user home directory"))?
            .join(".gemini/extensions/extension-enablement.json"),
    })
}

fn read_json_object(path: &Path) -> IdeResult<Map<String, Value>> {
    match std::fs::read_to_string(path) {
        Ok(text) => parse_jsonc(&text)
            .map_err(|e| IdeError::invalid(format!("Invalid {}: {e}", path.display())))?
            .as_object()
            .cloned()
            .ok_or_else(|| IdeError::invalid(format!("{} is not a JSON object", path.display()))),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Map::new()),
        Err(e) => Err(e.into()),
    }
}

fn set_json_plugin_enabled(path: &Path, key: &str, enabled: bool) -> IdeResult<()> {
    let mut text = match std::fs::read_to_string(path) {
        Ok(text) => text,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => "{}\n".to_owned(),
        Err(e) => return Err(e.into()),
    };
    set_json_object_value_member(&mut text, "enabledPlugins", key, if enabled { "true" } else { "false" })
        .map_err(|e| IdeError::invalid(format!("Invalid {}: {e}", path.display())))?;
    parse_jsonc(&text).map_err(|e| IdeError::invalid(format!("Invalid {} after update: {e}", path.display())))?;
    write_native_text(path, &text)
}

/// Adds `parent_key.key` only when it is missing, leaving a user's existing entry untouched.
fn set_json_object_member_if_absent(path: &Path, parent_key: &str, key: &str, value: &Value) -> IdeResult<()> {
    let existing = read_json_object(path)?;
    if existing.get(parent_key).and_then(Value::as_object).is_some_and(|parent| parent.contains_key(key)) {
        return Ok(());
    }
    set_json_object_member(path, parent_key, key, value)
}

fn set_json_object_member(path: &Path, parent_key: &str, key: &str, value: &Value) -> IdeResult<()> {
    let mut text = match std::fs::read_to_string(path) {
        Ok(text) => text,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => "{}\n".to_owned(),
        Err(e) => return Err(e.into()),
    };
    let serialized = serde_json::to_string_pretty(value).map_err(|e| IdeError::invalid(e.to_string()))?;
    set_json_object_value_member(&mut text, parent_key, key, &serialized)
        .map_err(|e| IdeError::invalid(format!("Invalid {}: {e}", path.display())))?;
    parse_jsonc(&text).map_err(|e| IdeError::invalid(format!("Invalid {} after update: {e}", path.display())))?;
    write_native_text(path, &text)
}

fn set_codex_plugin_enabled(path: &Path, key: &str, enabled: bool) -> IdeResult<()> {
    let text = match std::fs::read_to_string(path) {
        Ok(text) => text,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(e) => return Err(e.into()),
    };
    let mut document = if text.trim().is_empty() {
        toml_edit::DocumentMut::new()
    } else {
        text.parse::<toml_edit::DocumentMut>()
            .map_err(|e| IdeError::invalid(format!("Invalid {}: {e}", path.display())))?
    };
    let leading = take_comment_only_trivia(&mut document);
    if !document.contains_key("plugins") {
        let mut table = toml_edit::Table::new();
        table.set_implicit(true);
        document["plugins"] = toml_edit::Item::Table(table);
    }
    let plugins = document["plugins"]
        .as_table_mut()
        .ok_or_else(|| IdeError::invalid(format!("{} [plugins] is not a table", path.display())))?;
    if !plugins.contains_key(key) {
        plugins.insert(key, toml_edit::Item::Table(toml_edit::Table::new()));
    }
    let plugin = plugins[key]
        .as_table_mut()
        .ok_or_else(|| IdeError::invalid(format!("{} [plugins.{key}] is not a table", path.display())))?;
    plugin["enabled"] = toml_edit::value(enabled);
    write_native_text(path, &format!("{leading}{document}"))
}

fn gemini_scope_path(scope: McpScope, home: Option<&Path>, workspace_root: Option<&Path>) -> IdeResult<PathBuf> {
    match scope {
        McpScope::User => {
            home.ok_or_else(|| IdeError::unavailable("Cannot locate user home directory")).map(Path::to_path_buf)
        }
        McpScope::Workspace => workspace_root
            .ok_or_else(|| IdeError::invalid("Open a project to configure workspace agent plugins"))
            .map(Path::to_path_buf),
    }
}

fn gemini_enablement_rule(path: &Path, enabled: bool) -> String {
    let mut normalized = path.to_string_lossy().replace('\\', "/");
    if !normalized.starts_with('/') {
        normalized.insert(0, '/');
    }
    normalized = format!("{}/", normalized.trim_end_matches('/'));
    format!("{}{}*", if enabled { "" } else { "!" }, normalized)
}

fn gemini_rule_base(rule: &str) -> (String, bool, bool) {
    let (without_bang, disabled) = match rule.strip_prefix('!') {
        Some(value) => (value, true),
        None => (rule, false),
    };
    let (base, include_subdirs) = match without_bang.strip_suffix('*') {
        Some(value) => (value, true),
        None => (without_bang, false),
    };
    (base.to_owned(), disabled, include_subdirs)
}

/// Whether `extension-enablement.json` has a rule of the workspace's own (what
/// `gemini extensions enable/disable --scope workspace` writes there), as opposed to one it
/// inherits, such as the user-scope rule for the home folder.
fn gemini_workspace_owns_rule(path: &Path, name: &str, workspace: &Path) -> bool {
    let Ok(text) = std::fs::read_to_string(path) else { return false };
    let Ok(root) = parse_jsonc(&text) else { return false };
    let (own_base, _, _) = gemini_rule_base(&gemini_enablement_rule(workspace, true));
    root.get(name)
        .and_then(|e| e.get("overrides"))
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .any(|rule| gemini_rule_base(rule).0 == own_base)
}

fn read_gemini_plugin_enabled(path: &Path, name: &str, scope_path: &Path) -> Option<bool> {
    let text = std::fs::read_to_string(path).ok()?;
    let root = parse_jsonc(&text).ok()?;
    let overrides = root.get(name)?.get("overrides")?.as_array()?.iter().filter_map(Value::as_str);
    let current = format!("{}/", scope_path.to_string_lossy().replace('\\', "/").trim_end_matches('/'));
    let current = if current.starts_with('/') { current } else { format!("/{current}") };
    let mut enabled = true;
    let mut matched = false;
    for rule in overrides {
        let (base, disabled, include_subdirs) = gemini_rule_base(rule);
        let applies = if include_subdirs { current.starts_with(&base) } else { current == base };
        if applies {
            enabled = !disabled;
            matched = true;
        }
    }
    matched.then_some(enabled)
}

fn set_gemini_plugin_enabled(path: &Path, name: &str, enabled: bool, scope_path: &Path) -> IdeResult<()> {
    let mut root = read_json_object(path)?;
    let extension = root
        .entry(name.to_owned())
        .or_insert_with(|| json!({ "overrides": [] }))
        .as_object_mut()
        .ok_or_else(|| IdeError::invalid(format!("{}.{} is not an object", path.display(), name)))?;
    let overrides = extension
        .entry("overrides")
        .or_insert_with(|| json!([]))
        .as_array_mut()
        .ok_or_else(|| IdeError::invalid(format!("{}.{}.overrides is not an array", path.display(), name)))?;
    let rule = gemini_enablement_rule(scope_path, enabled);
    let (new_base, _, new_include_subdirs) = gemini_rule_base(&rule);
    overrides.retain(|value| {
        let Some(existing) = value.as_str() else { return true };
        let (base, _, include_subdirs) = gemini_rule_base(existing);
        if base == new_base {
            return false;
        }
        !(new_include_subdirs && include_subdirs && base.starts_with(&new_base))
    });
    overrides.push(json!(rule));
    let extension = root
        .get(name)
        .cloned()
        .ok_or_else(|| IdeError::invalid(format!("Missing Gemini extension state for `{name}`")))?;
    set_json_top_level_value(path, name, &extension)
}

/// Serializes read-modify-write edits of native harness configs within this process.
static NATIVE_CONFIG_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

fn native_config_guard() -> std::sync::MutexGuard<'static, ()> {
    NATIVE_CONFIG_LOCK.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// Writes an enabled/disabled value to the native configuration owned by the harness.
pub fn set_plugin_enabled(
    plugin: &AgentPlugin,
    enabled: bool,
    user_home: Option<&Path>,
    workspace_root: Option<&Path>,
) -> IdeResult<()> {
    let _guard = native_config_guard();
    set_plugin_enabled_locked(plugin, enabled, user_home, workspace_root)
}

fn set_plugin_enabled_locked(
    plugin: &AgentPlugin,
    enabled: bool,
    user_home: Option<&Path>,
    workspace_root: Option<&Path>,
) -> IdeResult<()> {
    // A workspace row is enabled in the workspace that discovered it, not the window's primary root.
    let workspace_root = plugin.workspace_root.as_ref().map(|root| root.0.as_path()).or(workspace_root);
    let path = native_settings_path(plugin.source, plugin.scope, user_home, workspace_root)?;
    match (plugin.source, plugin.scope) {
        (AgentPluginSource::GeminiUser, _) => {
            let scope_path = gemini_scope_path(plugin.scope, user_home, workspace_root)?;
            set_gemini_plugin_enabled(&path, &plugin.name, enabled, &scope_path)
        }
        (AgentPluginSource::CodexUser, _) => set_codex_plugin_enabled(&path, &plugin_native_key(plugin), enabled),
        (AgentPluginSource::ClaudeUser, _) => set_json_plugin_enabled(&path, &plugin_native_key(plugin), enabled),
        (AgentPluginSource::CopilotUser, McpScope::Workspace) => {
            let key = copilot_marketplace_key(plugin).ok_or_else(|| {
                IdeError::invalid("Copilot repository settings can only enable plugins from a marketplace")
            })?;
            set_json_plugin_enabled(&path, &key, enabled)
        }
        (AgentPluginSource::CopilotUser, McpScope::User) => {
            // Mirrors `copilot plugin enable/disable`: marketplace plugins keep `enabledPlugins` in
            // settings.json and their `installedPlugins` record in sync; direct installs only have the record.
            if let Some(key) = copilot_marketplace_key(plugin) {
                set_json_plugin_enabled(&path, &key, enabled)?;
            }
            let home = user_home.ok_or_else(|| IdeError::unavailable("Cannot locate user home directory"))?;
            let updated = set_copilot_installed_enabled(&home.join(".copilot/config.json"), plugin, enabled)?;
            if !updated && copilot_marketplace_key(plugin).is_none() {
                return Err(IdeError::not_found(format!(
                    "Copilot has no installed record for `{}`; reinstall it with Copilot",
                    plugin.name
                )));
            }
            Ok(())
        }
    }
}

/// Records a Copilot install the way `copilot plugin install` does: an `installedPlugins` entry
/// in `~/.copilot/config.json` and, for marketplace plugins, the marketplace in
/// `extraKnownMarketplaces`. A workspace install stays off globally and is enabled by the
/// repository's `.github/copilot/settings.json`.
fn register_copilot_plugin(
    plugin: &AgentPlugin,
    user_home: Option<&Path>,
    workspace_root: Option<&Path>,
    provenance: &InstalledPluginProvenance,
    enabled: bool,
) -> IdeResult<()> {
    let home = user_home.ok_or_else(|| IdeError::unavailable("Cannot locate user home directory"))?;
    let live = copilot_installs_live(
        plugin.source,
        &provenance.source_kind,
        provenance.marketplace.as_deref(),
        provenance.marketplace_source.as_deref(),
    );
    if !live {
        register_copilot_installed_record(home, plugin, provenance, enabled)?;
    }
    register_copilot_marketplace(plugin, user_home, workspace_root, provenance)
}

fn register_copilot_installed_record(
    home: &Path,
    plugin: &AgentPlugin,
    provenance: &InstalledPluginProvenance,
    enabled: bool,
) -> IdeResult<()> {
    let config = home.join(".copilot/config.json");
    let installed_source = match (provenance.source_kind.as_str(), &provenance.owner, &provenance.repo) {
        ("github", Some(owner), Some(repo)) => {
            let mut source = json!({ "source": "github", "repo": format!("{owner}/{repo}") });
            if !provenance.subpath.is_empty() {
                source["path"] = json!(provenance.subpath);
            }
            source
        }
        _ => json!({ "source": "local", "path": provenance.local_path.clone().unwrap_or_default() }),
    };
    let record = json!({
        "name": plugin.name,
        "marketplace": plugin.marketplace.as_deref().filter(|m| *m != "_direct").unwrap_or_default(),
        "version": plugin.version,
        "installed_at": jiff::Timestamp::now().to_string(),
        "cache_path": plugin.root_path.0,
        "installed_source": installed_source,
        "enabled": enabled && plugin.scope == McpScope::User,
    });
    let record_text = serde_json::to_string_pretty(&record).map_err(|e| IdeError::internal(e.to_string()))?;
    let mut text = match std::fs::read_to_string(&config) {
        Ok(text) => text,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => "{}\n".to_owned(),
        Err(e) => return Err(e.into()),
    };
    let invalid = |e: String| IdeError::invalid(format!("Invalid {}: {e}", config.display()));
    let newline = if text.contains("\r\n") { "\r\n" } else { "\n" };
    match installed_plugin_items(&text).map_err(invalid)? {
        None => {
            let root = json_object_info(&text, 0).map_err(invalid)?;
            let array = format!("[\n  {}\n]", indent_continuation_lines(&record_text, "  ", "\n"));
            insert_json_object_member(&mut text, &root, "installedPlugins", &array);
        }
        Some(items) => {
            // Replace this plugin's record in place (dropping duplicates), or append it; every
            // other record and comment in the array stays as it is.
            let matching: Vec<(usize, usize)> = items
                .iter()
                .copied()
                .filter(|(start, end)| {
                    parse_jsonc(&text[*start..*end]).is_ok_and(|r| copilot_record_matches(&r, plugin))
                })
                .collect();
            if let Some(&(first_start, first_end)) = matching.first() {
                // Extra matches come after the first, so each has a previous element whose end
                // starts the `,` separator to remove with it.
                for &(start, end) in matching.iter().skip(1).rev() {
                    let previous_end = items.iter().map(|(_, e)| *e).filter(|e| *e <= start).max().unwrap_or(start);
                    text.replace_range(previous_end..end, "");
                }
                let indent = line_indent_at(&text, first_start);
                text.replace_range(first_start..first_end, &indent_continuation_lines(&record_text, &indent, newline));
            } else if let Some(&(last_start, last_end)) = items.last() {
                let indent = line_indent_at(&text, last_start);
                let value = indent_continuation_lines(&record_text, &indent, newline);
                insert_json_item_after(&mut text, last_end, &format!("{newline}{indent}"), &value);
            } else {
                let root = json_object_info(&text, 0).map_err(invalid)?;
                let member =
                    root.member("installedPlugins").ok_or_else(|| invalid("missing installedPlugins".into()))?;
                let (close, _) = json_array_items(&text, member.start).map_err(invalid)?;
                let close_indent = line_indent_at(&text, member.start);
                let indent = format!("{close_indent}  ");
                let value = indent_continuation_lines(&record_text, &indent, newline);
                text.insert_str(close, &format!("{newline}{indent}{value}{newline}{close_indent}"));
            }
        }
    }
    parse_jsonc(&text).map_err(|e| invalid(format!("after update: {e}")))?;
    write_native_text(&config, &text)
}

fn register_copilot_marketplace(
    plugin: &AgentPlugin,
    user_home: Option<&Path>,
    workspace_root: Option<&Path>,
    provenance: &InstalledPluginProvenance,
) -> IdeResult<()> {
    if let Some(marketplace) = provenance.marketplace.as_deref().map(str::trim).filter(|m| !m.is_empty()) {
        let source = match (provenance.source_kind.as_str(), &provenance.owner, &provenance.repo) {
            ("github", Some(owner), Some(repo)) => json!({ "source": "github", "repo": format!("{owner}/{repo}") }),
            _ => {
                let path = provenance
                    .marketplace_source
                    .as_deref()
                    .map(PathBuf::from)
                    .map(|source| marketplace_root_dir(&source))
                    .ok_or_else(|| {
                        IdeError::invalid(format!(
                            "Cannot register Copilot marketplace `{marketplace}` without its source"
                        ))
                    })?;
                json!({ "source": "directory", "path": path.to_string_lossy() })
            }
        };
        let settings = native_settings_path(plugin.source, plugin.scope, user_home, workspace_root)?;
        set_json_object_member_if_absent(
            &settings,
            "extraKnownMarketplaces",
            marketplace,
            &json!({ "source": source }),
        )?;
    }
    Ok(())
}

/// The directory a marketplace manifest belongs to (`<root>/.claude-plugin/marketplace.json` → `<root>`).
fn marketplace_root_dir(source: &Path) -> PathBuf {
    if !source.is_file() {
        return source.to_path_buf();
    }
    let parent = source.parent().unwrap_or(source);
    for suffix in [".agents/plugins", ".github/plugin", ".claude-plugin", ".plugin"] {
        if parent.ends_with(suffix) {
            let depth = Path::new(suffix).components().count();
            return parent.ancestors().nth(depth).unwrap_or(parent).to_path_buf();
        }
    }
    parent.to_path_buf()
}

/// `name@marketplace`, the key Copilot uses for marketplace plugins in `enabledPlugins`.
fn copilot_marketplace_key(plugin: &AgentPlugin) -> Option<String> {
    plugin
        .marketplace
        .as_deref()
        .map(str::trim)
        .filter(|m| !m.is_empty() && *m != "_direct")
        .map(|m| format!("{}@{m}", plugin.name))
}

/// Whether a Copilot `installedPlugins` record is exactly this plugin: same cache path, or the same
/// name and marketplace (`""` for direct installs).
fn copilot_record_matches(record: &Value, plugin: &AgentPlugin) -> bool {
    if let Some(cache_path) = record.get("cache_path").and_then(Value::as_str) {
        let canon = ide_core::canonicalize(cache_path).unwrap_or_else(|_| PathBuf::from(cache_path));
        if canon == plugin.root_path.0 {
            return true;
        }
    }
    let marketplace = plugin.marketplace.as_deref().filter(|m| *m != "_direct").unwrap_or_default();
    record.get("name").and_then(Value::as_str) == Some(plugin.name.as_str())
        && record.get("marketplace").and_then(Value::as_str).unwrap_or_default() == marketplace
}

fn set_copilot_installed_enabled(config_path: &Path, plugin: &AgentPlugin, enabled: bool) -> IdeResult<bool> {
    let Ok(mut text) = std::fs::read_to_string(config_path) else { return Ok(false) };
    let invalid = |e: String| IdeError::invalid(format!("Invalid {}: {e}", config_path.display()));
    let Some(items) = installed_plugin_items(&text).map_err(invalid)? else { return Ok(false) };
    let mut updated = false;
    // Edit each matching record's `enabled` in place, last first so earlier offsets stay valid.
    for (start, end) in items.into_iter().rev() {
        let Ok(record) = parse_jsonc(&text[start..end]) else { continue };
        if !copilot_record_matches(&record, plugin) {
            continue;
        }
        let object = json_object_info(&text, start).map_err(invalid)?;
        let value = if enabled { "true" } else { "false" };
        match object.member("enabled") {
            Some(member) => text.replace_range(member.start..member.end, value),
            None => insert_json_object_member(&mut text, &object, "enabled", value),
        }
        updated = true;
    }
    if updated {
        parse_jsonc(&text).map_err(|e| invalid(format!("after update: {e}")))?;
        write_native_text(config_path, &text)?;
    }
    Ok(updated)
}

fn register_native_plugin(
    plugin: &AgentPlugin,
    user_home: Option<&Path>,
    workspace_root: Option<&Path>,
    provenance: &InstalledPluginProvenance,
    enabled: bool,
) -> IdeResult<()> {
    let _guard = native_config_guard();
    if plugin.source == AgentPluginSource::ClaudeUser {
        let home = user_home.ok_or_else(|| IdeError::unavailable("Cannot locate user home directory"))?;
        let path = claude_config_dir(home).join("plugins/installed_plugins.json");
        let mut root = read_json_object(&path)?;
        root.insert("version".to_owned(), json!(2));
        let plugins = root
            .entry("plugins")
            .or_insert_with(|| json!({}))
            .as_object_mut()
            .ok_or_else(|| IdeError::invalid(format!("{}.plugins is not an object", path.display())))?;
        let key = plugin_native_key(plugin);
        let scope = if plugin.scope == McpScope::Workspace { "project" } else { "user" };
        let installs = plugins.entry(key).or_insert_with(|| json!([]));
        let installs = installs
            .as_array_mut()
            .ok_or_else(|| IdeError::invalid(format!("{}.plugins entry is not an array", path.display())))?;
        let project_path = if plugin.scope == McpScope::Workspace {
            let workspace =
                workspace_root.ok_or_else(|| IdeError::invalid("Open a project to install workspace agent plugins"))?;
            Some(ide_core::canonicalize(workspace).unwrap_or_else(|_| workspace.to_path_buf()))
        } else {
            None
        };
        installs.retain(|entry| {
            entry.get("scope").and_then(Value::as_str) != Some(scope)
                || project_path.as_ref().is_some_and(|path| {
                    entry.get("projectPath").and_then(Value::as_str) != Some(path.to_string_lossy().as_ref())
                })
        });
        let timestamp = jiff::Timestamp::now().to_string();
        let mut record = json!({
            "installPath": plugin.root_path.0,
            "version": plugin.version,
            "scope": scope,
            "installedAt": timestamp,
            "lastUpdated": timestamp,
        });
        if let Some(commit_sha) = &provenance.commit_sha {
            record["gitCommitSha"] = json!(commit_sha);
        }
        if let Some(project_path) = project_path {
            record["projectPath"] = json!(project_path);
        }
        installs.push(record);
        let plugins = root.get("plugins").cloned().unwrap_or_else(|| json!({}));
        set_json_top_level_value(&path, "version", &json!(2))?;
        set_json_top_level_value(&path, "plugins", &plugins)?;
        if let Some(marketplace) = provenance.marketplace.as_deref() {
            let marketplace_source = match (
                provenance.source_kind.as_str(),
                provenance.marketplace_source.as_deref(),
                provenance.owner.as_deref(),
                provenance.repo.as_deref(),
            ) {
                ("github", _, Some(owner), Some(repo)) => Some(json!({
                    "source": "github",
                    "repo": format!("{owner}/{repo}")
                })),
                ("local", Some(source), _, _) => {
                    let source = PathBuf::from(source);
                    let source_kind = if source.is_file() { "file" } else { "directory" };
                    Some(json!({
                        "source": source_kind,
                        "path": source.to_string_lossy()
                    }))
                }
                _ => None,
            };
            let Some(marketplace_source) = marketplace_source else {
                return Err(IdeError::invalid(format!(
                    "Cannot register Claude marketplace `{marketplace}` without its source"
                )));
            };
            let settings = native_settings_path(plugin.source, plugin.scope, user_home, workspace_root)?;
            set_json_object_member(
                &settings,
                "extraKnownMarketplaces",
                marketplace,
                &json!({ "source": marketplace_source }),
            )?;
        }
    } else if plugin.source == AgentPluginSource::CopilotUser {
        register_copilot_plugin(plugin, user_home, workspace_root, provenance, enabled)?;
    }
    set_plugin_enabled_locked(plugin, enabled, user_home, workspace_root)
}

/// Resolves discovered plugins against Workspace Trust and native enablement.
pub fn resolve_plugins(
    discovered: Vec<AgentPlugin>,
    policy: &PluginsPolicy,
    _secrets: Option<&dyn EnvSecrets>,
) -> Vec<AgentPluginState> {
    let trusted = policy.workspace_trusted;
    discovered
        .into_iter()
        .map(|mut plugin| {
            let user_pol = lookup_entry_policy(&policy.user.entries, &plugin);
            let ws_pol = lookup_entry_policy(&policy.workspace.entries, &plugin);

            for field in &mut plugin.config_fields {
                if field.kind == AgentPluginConfigFieldKind::Secret {
                    field.value.clear();
                    field.has_secret = false;
                } else {
                    let val = ws_pol
                        .filter(|_| trusted)
                        .and_then(|p| p.config.get(&field.key))
                        .or_else(|| user_pol.and_then(|p| p.config.get(&field.key)))
                        .or(field.default_value.as_ref())
                        .cloned()
                        .unwrap_or_default();
                    field.value = val;
                }
            }

            if !trusted && plugin.scope == McpScope::Workspace {
                return AgentPluginState {
                    plugin,
                    enabled: false,
                    origin: AgentPluginOrigin::Trust,
                    consent_required: false,
                };
            }

            // A consent-requiring plugin without a computed hash can never match an approval.
            let consent_required = plugin.capabilities.requires_consent
                && !capability_approval_key(&plugin).is_some_and(|key| policy.approved_capabilities.contains(&key));
            let origin = if consent_required { AgentPluginOrigin::Consent } else { AgentPluginOrigin::None };

            AgentPluginState { enabled: plugin.default_enabled && !consent_required, plugin, origin, consent_required }
        })
        .collect()
}

/// Builds the full [`AgentPluginCatalog`] including discovered/configured marketplaces and projection counts.
pub fn resolve_catalog(
    discovered: Vec<AgentPlugin>,
    policy: &PluginsPolicy,
    home: Option<&Path>,
    _secrets: Option<&dyn EnvSecrets>,
) -> AgentPluginCatalog {
    let states = resolve_plugins(discovered, policy, _secrets);
    let mut projected_skills = 0u32;
    let mut projected_mcp_servers = 0u32;
    let mut projected_rules = 0u32;
    for s in &states {
        if s.enabled {
            projected_skills = projected_skills.saturating_add(s.plugin.capabilities.skill_count);
            projected_mcp_servers = projected_mcp_servers.saturating_add(s.plugin.capabilities.mcp_count);
            projected_rules = projected_rules.saturating_add(s.plugin.capabilities.rule_count);
        }
    }
    let marketplaces = discover_marketplaces(policy, home);
    AgentPluginCatalog { plugins: states, marketplaces, projected_skills, projected_mcp_servers, projected_rules }
}

/// Discovers configured and workspace-embedded marketplaces.
pub fn discover_marketplaces(policy: &PluginsPolicy, home: Option<&Path>) -> Vec<AgentMarketplaceInfo> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    let mut add = |source: String, scope: McpScope, discovered: bool, name_hint: Option<String>| {
        let trimmed = source.trim().to_owned();
        if trimmed.is_empty() || !seen.insert(trimmed.clone()) {
            return;
        }
        let name = name_hint.unwrap_or_else(|| marketplace_label_from_source(&trimmed));
        out.push(AgentMarketplaceInfo { id: trimmed.clone(), name, source: trimmed, scope, discovered });
    };

    for src in &policy.user.marketplaces {
        add(src.clone(), McpScope::User, false, None);
    }
    if policy.workspace_trusted {
        for src in &policy.workspace.marketplaces {
            add(src.clone(), McpScope::Workspace, false, None);
        }
        for ws in &policy.workspace_roots {
            for rel in MARKETPLACE_MANIFEST_PATHS {
                let candidate = ws.join(rel);
                if candidate.is_file() {
                    let name = read_marketplace_name(&candidate);
                    add(candidate.to_string_lossy().into_owned(), McpScope::Workspace, true, name);
                }
            }
            for src in read_extra_known_marketplaces(ws) {
                add(src, McpScope::Workspace, true, None);
            }
        }
    }
    if let Some(home) = home {
        // Claude's `known_marketplaces.json`
        if let Ok(text) = std::fs::read_to_string(claude_config_dir(home).join("plugins/known_marketplaces.json"))
            && let Ok(Value::Object(map)) = serde_json::from_str::<Value>(&ide_core::jsonc::strip(&text))
        {
            for (name, val) in map {
                if let Some(repo) = val.pointer("/source/repo").and_then(Value::as_str) {
                    add(repo.to_owned(), McpScope::User, true, Some(name));
                } else if let Some(loc) = val.get("installLocation").and_then(Value::as_str) {
                    add(loc.to_owned(), McpScope::User, true, Some(name));
                }
            }
        }
    }
    out
}

/// Returns skill directories projected by enabled agent plugins (optionally filtered for `provider`).
/// The rows whose enablement decides what a plugin contributes: a workspace override (a row from a
/// project's native settings) replaces the user-scope row of the same installed plugin, so a
/// plugin disabled for the workspace is not projected through its globally enabled row.
fn effective_projection_states(states: &[AgentPluginState]) -> impl Iterator<Item = &AgentPluginState> {
    let overridden: HashSet<(&'static str, PathBuf)> = states
        .iter()
        .filter(|state| state.plugin.scope == McpScope::Workspace)
        .map(|state| (source_slug(state.plugin.source), state.plugin.root_path.0.clone()))
        .collect();
    states.iter().filter(move |state| {
        state.enabled
            && !(state.plugin.scope == McpScope::User
                && overridden.contains(&(source_slug(state.plugin.source), state.plugin.root_path.0.clone())))
    })
}

pub fn projected_skill_roots(states: &[AgentPluginState], provider: Option<&str>) -> Vec<ProjectedSkillRoot> {
    let mut roots = Vec::new();
    for state in effective_projection_states(states) {
        if let Some(provider) = provider
            && !matches!(
                (state.plugin.source, normalize_provider_id(provider)),
                (AgentPluginSource::ClaudeUser, "claude")
                    | (AgentPluginSource::CopilotUser, "copilot")
                    | (AgentPluginSource::CodexUser, "codex")
                    | (AgentPluginSource::GeminiUser, "gemini")
            )
        {
            continue;
        }
        let skill_source = match state.plugin.source {
            AgentPluginSource::CopilotUser => AgentSkillSource::CopilotUser,
            _ => AgentSkillSource::Plugin,
        };
        for dir in collect_plugin_skill_dirs(&state.plugin.root_path.0) {
            roots.push(ProjectedSkillRoot {
                dir,
                plugin_id: state.plugin.id.clone(),
                plugin_name: state.plugin.display_name.clone(),
                source: skill_source,
            });
        }
    }
    roots
}

/// Workspace root used for `${CLAUDE_PROJECT_DIR}`/`${WORKSPACE_FOLDER}`: the workspace that owns
/// a workspace row, otherwise the primary root.
fn plugin_workspace_root<'a>(plugin: &'a AgentPlugin, roots: &'a [PathBuf]) -> Option<&'a Path> {
    plugin.workspace_root.as_ref().map(|root| root.0.as_path()).or_else(|| roots.first().map(PathBuf::as_path))
}

/// Returns inspectable MCP servers projected by enabled agent plugins. Native harnesses still
/// own execution and any secret userConfig resolution.
pub fn projected_mcp_servers(
    states: &[AgentPluginState],
    policy: &PluginsPolicy,
    home: Option<&Path>,
    _secrets: Option<&dyn EnvSecrets>,
) -> Vec<McpServer> {
    let mut out = Vec::new();
    for state in effective_projection_states(states) {
        let ws_root = plugin_workspace_root(&state.plugin, &policy.workspace_roots);
        let resolved_cfg = resolved_config_map(&state.plugin, policy, _secrets);
        let raw_servers = read_plugin_mcp_servers(
            &state.plugin.root_path.0,
            &state.plugin.id,
            home,
            ws_root,
            &state.plugin.config_fields,
            &resolved_cfg,
        );
        let scope = state.plugin.scope;
        for (name, srv) in raw_servers {
            if !srv.enabled {
                continue;
            }
            out.push(McpServer {
                id: format!("plugin:{}:{name}", state.plugin.id),
                name,
                scope,
                transport: srv.transport,
                enabled: true,
                command: srv.command,
                args: srv.args,
                env: srv.env.into_iter().map(|(name, value)| McpKeyValue { name, value }).collect(),
                url: srv.url,
                headers: srv.headers.into_iter().map(|(name, value)| McpKeyValue { name, value }).collect(),
                agents: srv.agents,
                unapproved: false,
                plugin_id: Some(state.plugin.id.clone()),
                plugin_name: Some(state.plugin.display_name.clone()),
                registry_name: None,
                registry_url: None,
            });
        }
    }
    out
}

/// Projects bundled Markdown rule / context files (`rules/*.md`, `rules/*.mdc`,
/// `com.github.copilot/rules/*.md`, `GEMINI.md`) from enabled agent plugins into `memory.rs`.
pub fn projected_memory_entries(states: &[AgentPluginState]) -> Vec<AgentMemoryEntry> {
    let mut out = Vec::new();
    for state in effective_projection_states(states) {
        let source = if state.plugin.scope == McpScope::Workspace {
            AgentMemorySource::Workspace
        } else {
            match state.plugin.source {
                AgentPluginSource::CopilotUser => AgentMemorySource::CopilotUser,
                AgentPluginSource::ClaudeUser => AgentMemorySource::ClaudeUser,
                AgentPluginSource::CodexUser => AgentMemorySource::CodexUser,
                AgentPluginSource::GeminiUser => AgentMemorySource::GeminiUser,
            }
        };
        for rule_path in collect_plugin_rule_files(&state.plugin.root_path.0) {
            let Ok(text) = std::fs::read_to_string(&rule_path) else { continue };
            let rel = rule_path
                .strip_prefix(&state.plugin.root_path.0)
                .ok()
                .map(|p| p.to_string_lossy().replace('\\', "/"))
                .unwrap_or_else(|| rule_path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default());
            let id = format!("plugin::{}::{rel}", state.plugin.id);
            let title = format!("{} · {rel}", state.plugin.name);
            let is_gemini = rel.eq_ignore_ascii_case("GEMINI.md") || rel.ends_with("/GEMINI.md");
            let kind = if is_gemini { AgentMemoryKind::Instruction } else { AgentMemoryKind::Rule };
            let line_count = text.lines().count() as u32;
            let byte_len = text.len() as u64;
            let approx_tokens = ((text.chars().count() as u32).saturating_add(3)) / 4;
            let paths = extract_frontmatter_globs(&text);
            let desc =
                first_body_summary(&text).unwrap_or_else(|| format!("Bundled in plugin `{}`", state.plugin.name));
            out.push(AgentMemoryEntry {
                id,
                title,
                description: desc,
                kind,
                source,
                also_in: Vec::new(),
                path: rule_path.into(),
                paths,
                category: None,
                approx_tokens,
                line_count,
                byte_len,
                modified_ms: None,
                writable: false,
                valid: true,
                warnings: Vec::new(),
                plugin_id: Some(state.plugin.id.clone()),
                plugin_name: Some(state.plugin.display_name.clone()),
            });
        }
    }
    out
}

/// Browses a marketplace or plugin repository (`owner/repo[#ref]`, GitHub URL, or local directory/manifest path).
pub fn browse_marketplace(
    fetcher: &dyn SkillSourceFetcher,
    source: &str,
    user_home: Option<&Path>,
    workspace_root: Option<&Path>,
    cancel: &CancellationToken,
) -> IdeResult<AgentMarketplaceBrowseResult> {
    let trimmed = source.trim();
    if trimmed.is_empty() {
        return Err(IdeError::invalid(
            "Enter a marketplace or repository such as `github/awesome-copilot`, `owner/repo`, or a local path",
        ));
    }

    // Local filesystem directory or `marketplace.json` path:
    if let Some(local_candidate) = resolve_local_source(trimmed, user_home, workspace_root)
        && local_candidate.exists()
    {
        return browse_local_marketplace(&local_candidate, trimmed, user_home, workspace_root);
    }

    let parsed = parse_source(trimmed)?;
    let git_ref = resolve_plugin_source_ref(fetcher, &parsed, cancel)?;
    let tree = fetcher.git_tree(RepoRef { owner: &parsed.owner, repo: &parsed.repo, git_ref: &git_ref }, cancel)?;

    let target = RepoRef { owner: &parsed.owner, repo: &parsed.repo, git_ref: &git_ref };
    let tree_paths: HashSet<&str> = tree.tree.iter().filter(|e| e.kind == "blob").map(|e| e.path.as_str()).collect();

    // 1. Check for a `marketplace.json` manifest in the repository (under `parsed.subpath` if given, or root).
    let sub_prefix = parsed.subpath.as_deref().map(|s| format!("{s}/")).unwrap_or_default();
    for mkt_rel in MARKETPLACE_MANIFEST_PATHS {
        let candidate_path = format!("{sub_prefix}{mkt_rel}");
        if let Some(entry) = tree.tree.iter().find(|e| e.kind == "blob" && e.path == candidate_path) {
            let bytes = fetcher.read_blob(target, &entry.path, &entry.sha, 2 << 20, cancel)?;
            let text = String::from_utf8(bytes).map_err(|_| IdeError::invalid("marketplace.json is not UTF-8"))?;
            let (mkt_name, candidates) = parse_marketplace_json_remote(
                &text,
                target,
                parsed.subpath.as_deref(),
                &tree_paths,
                user_home,
                workspace_root,
            )?;
            if !candidates.is_empty() {
                return Ok(AgentMarketplaceBrowseResult {
                    source: trimmed.to_owned(),
                    marketplace_name: mkt_name,
                    owner: Some(parsed.owner),
                    repo: Some(parsed.repo),
                    git_ref: Some(git_ref),
                    tree_sha: Some(tree.sha),
                    candidates,
                });
            }
        }
    }

    // 2. Fallback: scan the repository tree for direct plugin manifests (`plugin.json`, `.claude-plugin/plugin.json`, etc.).
    let mut plugin_roots: BTreeSet<String> = BTreeSet::new();
    for entry in &tree.tree {
        if entry.kind != "blob" {
            continue;
        }
        if !sub_prefix.is_empty() && !entry.path.starts_with(&sub_prefix) {
            continue;
        }
        for (manifest_rel, _) in MANIFEST_CANDIDATES {
            if entry.path == *manifest_rel {
                plugin_roots.insert(String::new());
            } else if let Some(dir) = entry.path.strip_suffix(&format!("/{manifest_rel}")) {
                plugin_roots.insert(dir.to_owned());
            }
        }
    }

    let mut candidates = Vec::new();
    for root_dir in plugin_roots {
        let prefix = if root_dir.is_empty() { String::new() } else { format!("{root_dir}/") };
        let mut name = root_dir
            .rsplit('/')
            .next()
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| sanitize_plugin_slug(&parsed.repo));
        let mut display_name = name.clone();
        let mut version = None;
        let mut description = String::new();
        let mut author = None;
        let mut keywords = Vec::new();
        let mut manifest_val: Option<Value> = None;

        for (manifest_rel, _) in MANIFEST_CANDIDATES {
            let p = format!("{prefix}{manifest_rel}");
            if let Some(entry) = tree.tree.iter().find(|e| e.kind == "blob" && e.path == p)
                && let Ok(bytes) = fetcher.read_blob(target, &entry.path, &entry.sha, 256 * 1024, cancel)
                && let Ok(val) = parse_jsonc(&String::from_utf8_lossy(&bytes))
            {
                if let Some(n) = val.get("name").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()) {
                    name = sanitize_plugin_slug(n);
                    display_name = n.to_owned();
                }
                if let Some(dn) = val
                    .get("displayName")
                    .or_else(|| val.pointer("/interface/displayName"))
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    display_name = dn.to_owned();
                }
                version = version.or_else(|| val.get("version").and_then(Value::as_str).map(str::to_owned));
                if description.is_empty()
                    && let Some(d) = val.get("description").and_then(Value::as_str)
                {
                    description = d.trim().to_owned();
                }
                author = author.or_else(|| extract_author(&val));
                if keywords.is_empty() {
                    keywords = extract_string_array(val.get("keywords"));
                }
                manifest_val = Some(val);
                break;
            }
        }

        let (icon_url, icon_dark_url) = resolve_remote_plugin_icons(
            manifest_val.as_ref(),
            Some((&parsed.owner, &parsed.repo, &git_ref, root_dir.as_str(), Some(&tree_paths))),
            None,
            Some(&parsed.owner),
        );

        let source_spec = if root_dir.is_empty() {
            format!("{}/{}#{git_ref}", parsed.owner, parsed.repo)
        } else {
            format!("{}/{}/{root_dir}#{git_ref}", parsed.owner, parsed.repo)
        };
        let (already_user, already_ws) = plugin_installed_anywhere(&name, None, user_home, workspace_root);
        candidates.push(AgentMarketplaceCandidate {
            name,
            display_name,
            version,
            description,
            author,
            marketplace: None,
            icon_url,
            icon_dark_url,
            source_spec,
            subpath: root_dir,
            keywords,
            already_installed_user: already_user,
            already_installed_workspace: already_ws,
        });
    }

    if candidates.is_empty() {
        return Err(IdeError::not_found(format!(
            "No marketplace.json or agent plugin manifests found in {}/{} ({git_ref})",
            parsed.owner, parsed.repo
        )));
    }

    Ok(AgentMarketplaceBrowseResult {
        source: trimmed.to_owned(),
        marketplace_name: format!("{}/{}", parsed.owner, parsed.repo),
        owner: Some(parsed.owner),
        repo: Some(parsed.repo),
        git_ref: Some(git_ref),
        tree_sha: Some(tree.sha),
        candidates,
    })
}

/// Previews an agent plugin from a GitHub `owner/repo[/subpath][#ref]` spec or a local folder path,
/// computing executable capabilities (`stdio_commands`, `hook_files`, `capability_hash`) and static scan warnings.
pub fn preview_plugin(
    fetcher: &dyn SkillSourceFetcher,
    source: &str,
    subpath_override: Option<&str>,
    marketplace: Option<&str>,
    user_home: Option<&Path>,
    workspace_root: Option<&Path>,
    cancel: &CancellationToken,
) -> IdeResult<AgentPluginPreview> {
    let trimmed = source.trim();
    if trimmed.is_empty() {
        return Err(IdeError::invalid("Provide a GitHub repository (`owner/repo`) or local plugin directory"));
    }

    if let Some(local_dir) = resolve_local_source(trimmed, user_home, workspace_root)
        && local_dir.exists()
    {
        let local_canon = ide_core::canonicalize(&local_dir)?;
        let target_dir = match subpath_override.filter(|s| !s.trim().is_empty()) {
            Some(sub) => contained_join(&local_canon, sub)?,
            None => local_canon.clone(),
        };
        let canon = ide_core::canonicalize(&target_dir)?;
        if !canon.starts_with(&local_canon) {
            return Err(IdeError::invalid("Plugin subpath escapes its local root"));
        }
        let scanned = scan_local_subtree(&canon, MAX_PLUGIN_FILES, MAX_PLUGIN_BYTES, "plugin")?;
        let marketplace_source = marketplace
            .and_then(|name| local_marketplace_source(&local_dir, name))
            .map(|path| path.to_string_lossy().into_owned());
        let inspected = inspect_fetched_subtree(
            &scanned,
            canon.file_name().and_then(|s| s.to_str()).unwrap_or("plugin"),
            None,
            &local_marketplace_entries(marketplace_source.as_deref())?,
        )?;
        let targets = plugin_install_targets(
            &inspected.name,
            inspected.version.as_deref(),
            None,
            &inspected.formats,
            marketplace,
            marketplace_source.as_deref(),
            user_home,
            workspace_root,
        );
        return Ok(AgentPluginPreview {
            source_kind: "local".into(),
            owner: None,
            repo: None,
            git_ref: None,
            tree_sha: Some(scanned.tree_sha.clone()),
            commit_sha: None,
            subpath: String::new(),
            local_path: Some(canon.to_string_lossy().into_owned()),
            marketplace: marketplace.map(str::to_owned),
            marketplace_source,
            name: inspected.name,
            display_name: inspected.display_name,
            version: inspected.version,
            description: inspected.description,
            icon_url: inspected.icon_url,
            icon_dark_url: inspected.icon_dark_url,
            formats: inspected.formats,
            capabilities: inspected.capabilities,
            files: scanned.files,
            scan_warnings: scanned.scan_warnings,
            targets,
        });
    }

    let parsed = parse_source(trimmed)?;
    let git_ref = resolve_plugin_source_ref(fetcher, &parsed, cancel)?;
    let subpath =
        subpath_override.filter(|s| !s.trim().is_empty()).map(str::to_owned).or(parsed.subpath).unwrap_or_default();
    let commit_sha =
        fetcher.git_commit_sha(RepoRef { owner: &parsed.owner, repo: &parsed.repo, git_ref: &git_ref }, cancel)?;
    // Pin the commit's real root tree, not `git_tree(commit_sha)`: GitHub's
    // `/git/trees/{ref}` endpoint echoes the requested ref in `sha`, so when the
    // ref is a commit SHA the response's `sha` is the commit, not its root tree.
    // `install_plugin` compares the previewed tree against `git_commit_tree_sha`,
    // which only matches when the preview pins the commit's actual root tree SHA.
    let root_tree_sha = fetcher.git_commit_tree_sha(&parsed.owner, &parsed.repo, &commit_sha, cancel)?;
    let target = RepoRef { owner: &parsed.owner, repo: &parsed.repo, git_ref: &commit_sha };
    let scanned = fetch_and_scan_subtree(
        fetcher,
        target,
        &subpath,
        Some(&root_tree_sha),
        MAX_PLUGIN_FILES,
        MAX_PLUGIN_BYTES,
        "plugin",
        cancel,
    )?;
    let fallback_name = subpath.rsplit('/').next().filter(|s| !s.is_empty()).unwrap_or(&parsed.repo);
    let entries = match marketplace {
        Some(_) => remote_marketplace_entries(fetcher, &parsed.owner, &parsed.repo, cancel)?,
        None => Vec::new(),
    };
    let inspected = inspect_fetched_subtree(
        &scanned,
        fallback_name,
        Some((&parsed.owner, &parsed.repo, &commit_sha, scanned.normalized_subpath.as_str())),
        &entries,
    )?;
    let targets = plugin_install_targets(
        &inspected.name,
        inspected.version.as_deref(),
        Some(&scanned.tree_sha),
        &inspected.formats,
        marketplace,
        marketplace.map(|_| trimmed),
        user_home,
        workspace_root,
    );

    Ok(AgentPluginPreview {
        source_kind: "github".into(),
        owner: Some(parsed.owner),
        repo: Some(parsed.repo),
        git_ref: Some(git_ref),
        tree_sha: Some(scanned.tree_sha),
        commit_sha: Some(commit_sha),
        subpath: scanned.normalized_subpath,
        local_path: None,
        marketplace: marketplace.map(str::to_owned),
        marketplace_source: marketplace.map(|_| trimmed.to_owned()),
        name: inspected.name,
        display_name: inspected.display_name,
        version: inspected.version,
        description: inspected.description,
        icon_url: inspected.icon_url,
        icon_dark_url: inspected.icon_dark_url,
        formats: inspected.formats,
        capabilities: inspected.capabilities,
        files: scanned.files,
        scan_warnings: scanned.scan_warnings,
        targets,
    })
}

/// Atomically installs a previewed agent plugin into the selected harness's native plugin directory,
/// enforcing static scan confirmation,
/// capability consent confirmation, and pinned `tree_sha` verification.
/// Returns `(installed_dir, capability_approval_key)`.
pub fn install_plugin(
    fetcher: &dyn SkillSourceFetcher,
    req: &InstallAgentPluginRequest,
    user_home: Option<&Path>,
    workspace_root: Option<&Path>,
    cancel: &CancellationToken,
) -> IdeResult<(PathBuf, Option<String>)> {
    let source = source_for_harness(&req.harness)?;
    if matches!(source, AgentPluginSource::ClaudeUser | AgentPluginSource::CodexUser)
        && req.marketplace.as_deref().is_none_or(|marketplace| marketplace.trim().is_empty())
    {
        return Err(IdeError::invalid(format!(
            "`{}` plugins must be installed from a named marketplace",
            normalize_provider_id(&req.harness)
        )));
    }
    if source == AgentPluginSource::CopilotUser
        && req.scope == McpScope::Workspace
        && req.marketplace.as_deref().is_none_or(|marketplace| marketplace.trim().is_empty())
    {
        return Err(IdeError::invalid("Copilot repository settings can only enable plugins from a marketplace"));
    }

    let (scanned, fallback_name, prov) = match req.source_kind.as_str() {
        "local" => {
            let raw_local = req
                .local_path
                .as_deref()
                .filter(|s| !s.trim().is_empty())
                .ok_or_else(|| IdeError::invalid("Missing local plugin folder path"))?;
            let local = resolve_local_source(raw_local.trim(), user_home, workspace_root).ok_or_else(|| {
                IdeError::invalid("Local plugin folders must be absolute, `~/…`, or `./…` relative to the project")
            })?;
            let canon = ide_core::canonicalize(local)?;
            let sub = scan_local_subtree(&canon, MAX_PLUGIN_FILES, MAX_PLUGIN_BYTES, "plugin")?;
            let pinned = req
                .tree_sha
                .as_deref()
                .filter(|s| !s.is_empty())
                .ok_or_else(|| IdeError::invalid("Preview the plugin again before installing it"))?;
            if pinned != sub.tree_sha {
                return Err(IdeError::invalid(
                    "The local plugin folder changed after preview; preview the plugin again before installing it",
                ));
            }
            let hint = canon.file_name().and_then(|s| s.to_str()).unwrap_or("plugin").to_owned();
            let prov = InstalledPluginProvenance {
                source_kind: "local".into(),
                owner: None,
                repo: None,
                git_ref: None,
                tree_sha: None,
                commit_sha: None,
                subpath: String::new(),
                local_path: Some(canon.to_string_lossy().into_owned()),
                marketplace: req.marketplace.clone(),
                marketplace_source: req.marketplace_source.clone(),
            };
            (sub, hint, prov)
        }
        "github" => {
            let owner = req.owner.as_deref().ok_or_else(|| IdeError::invalid("Missing GitHub owner"))?;
            let repo = req.repo.as_deref().ok_or_else(|| IdeError::invalid("Missing GitHub repository"))?;
            let git_ref = req.git_ref.as_deref().ok_or_else(|| IdeError::invalid("Missing Git ref"))?;
            let tree_sha = req
                .tree_sha
                .as_deref()
                .filter(|s| !s.is_empty())
                .ok_or_else(|| IdeError::invalid("Preview the plugin again before installing it"))?;
            let commit_sha = req
                .commit_sha
                .as_deref()
                .filter(|s| !s.is_empty())
                .ok_or_else(|| IdeError::invalid("Preview the plugin again before installing it"))?;
            // `git_ref` names the previewed branch/tag; content is pinned by commit and tree SHA,
            // and the commit must actually record the pinned tree.
            let commit_tree = fetcher.git_commit_tree_sha(owner, repo, commit_sha, cancel)?;
            if !commit_tree.eq_ignore_ascii_case(tree_sha) {
                return Err(IdeError::invalid(
                    "The previewed commit does not contain the pinned plugin tree; preview the plugin again",
                ));
            }
            let sub = fetch_and_scan_subtree(
                fetcher,
                RepoRef { owner, repo, git_ref: commit_sha },
                &req.subpath,
                Some(tree_sha),
                MAX_PLUGIN_FILES,
                MAX_PLUGIN_BYTES,
                "plugin",
                cancel,
            )?;
            let hint = sub.normalized_subpath.rsplit('/').next().filter(|s| !s.is_empty()).unwrap_or(repo).to_owned();
            let prov = InstalledPluginProvenance {
                source_kind: "github".into(),
                owner: Some(owner.to_owned()),
                repo: Some(repo.to_owned()),
                git_ref: Some(git_ref.to_owned()),
                tree_sha: Some(sub.tree_sha.clone()),
                commit_sha: Some(commit_sha.to_owned()),
                subpath: sub.normalized_subpath.clone(),
                local_path: None,
                marketplace: req.marketplace.clone(),
                marketplace_source: req.marketplace_source.clone(),
            };
            (sub, hint, prov)
        }
        other => return Err(IdeError::invalid(format!("Unsupported plugin source kind {other:?}"))),
    };

    if !scanned.scan_warnings.is_empty() && !req.confirm_warnings {
        return Err(IdeError::invalid(
            "Review and confirm the static security scan warnings before installing this plugin",
        ));
    }

    let entries = match (prov.marketplace.as_deref(), prov.owner.as_deref(), prov.repo.as_deref()) {
        (Some(_), Some(owner), Some(repo)) => remote_marketplace_entries(fetcher, owner, repo, cancel)?,
        (Some(_), ..) => local_marketplace_entries(prov.marketplace_source.as_deref())?,
        _ => Vec::new(),
    };
    let inspected = inspect_fetched_subtree(&scanned, &fallback_name, None, &entries)?;
    if let Some(reason) = plugin_install_blocker(
        source,
        &inspected.formats,
        req.marketplace.as_deref(),
        req.marketplace_source.as_deref(),
        user_home,
    ) {
        return Err(IdeError::invalid(reason));
    }
    let codex_marketplace_root = match (source, req.marketplace.as_deref()) {
        (AgentPluginSource::CodexUser, Some(marketplace)) => {
            codex_marketplace_registration(user_home, marketplace.trim(), req.marketplace_source.as_deref())
                .map_err(IdeError::invalid)?
        }
        _ => None,
    };
    if inspected.capabilities.requires_consent
        && (!req.approve_capabilities
            || req.approved_capability_hash.as_deref() != inspected.capabilities.capability_hash.as_deref())
    {
        return Err(IdeError::invalid(
            "Approve the commands this plugin runs before installing it; if they changed since the preview, preview it again",
        ));
    }

    let copilot_live =
        copilot_installs_live(source, &req.source_kind, req.marketplace.as_deref(), req.marketplace_source.as_deref());
    let home = user_home.ok_or_else(|| IdeError::unavailable("Cannot locate user home directory"))?;
    let target_container = native_plugin_dir(source, user_home, req.marketplace.as_deref())?;
    let (target_parent, folder_name) = match source {
        AgentPluginSource::ClaudeUser | AgentPluginSource::CodexUser => {
            let version = native_plugin_install_version(source, inspected.version.as_deref(), prov.tree_sha.as_deref());
            (target_container.join(store_segment(&inspected.name, "plugin")?), version)
        }
        AgentPluginSource::CopilotUser | AgentPluginSource::GeminiUser => {
            (target_container, store_segment(&inspected.name, "plugin")?)
        }
    };
    let final_dir = if copilot_live {
        PathBuf::from(prov.local_path.as_deref().unwrap_or_default())
    } else {
        // Anchored at home, so a symlinked store root (e.g. `~/.claude/plugins`) is refused too.
        let anchor = if target_parent.starts_with(home) { home.to_path_buf() } else { claude_config_dir(home) };
        std::fs::create_dir_all(&anchor)?;
        write_staged_subtree(
            &anchor,
            &target_parent,
            &folder_name,
            req.overwrite,
            "Plugin",
            &scanned.regular_files,
            &scanned.in_root_symlinks,
            &[],
        )?
    };

    // Re-inspect the installed directory on disk so `${PLUGIN_ROOT}` inside `stdio_commands`
    // produces the exact on-disk `capability_hash` that `resolve_plugins` checks!
    let installed =
        inspect_plugin_dir(&final_dir, source_for_harness(&req.harness)?, req.scope, req.marketplace.as_deref(), true);
    let Some(mut plugin) = installed else {
        if !copilot_live {
            let _ = std::fs::remove_dir_all(&final_dir);
        }
        return Err(IdeError::invalid(format!(
            "`{}` does not read the installed files as a plugin; nothing was registered",
            normalize_provider_id(&req.harness)
        )));
    };
    // The installed folder must run exactly what the preview showed and the user approved.
    if plugin.capabilities.capability_hash != inspected.folder_capability_hash {
        if !copilot_live {
            let _ = std::fs::remove_dir_all(&final_dir);
        }
        return Err(IdeError::invalid(
            "The installed plugin's executable capabilities differ from the preview; nothing was registered",
        ));
    }
    let approval_key = capability_approval_key(&plugin);
    if matches!(source, AgentPluginSource::ClaudeUser | AgentPluginSource::CodexUser) {
        plugin.version = Some(folder_name.clone());
    }
    if let (Some(root), Some(home), Some(marketplace)) =
        (&codex_marketplace_root, user_home, req.marketplace.as_deref())
    {
        register_codex_local_marketplace(home, marketplace.trim(), root)?;
    }
    register_native_plugin(&plugin, user_home, workspace_root, &prov, true)?;

    Ok((final_dir, approval_key))
}

/// Resolves a plugin source's Git ref. Explicit refs (`#ref`, `/tree/<ref>`) must exist; only the
/// ambiguous `@suffix` form falls back to the default branch, matching the skill installer.
fn resolve_plugin_source_ref(
    fetcher: &dyn SkillSourceFetcher,
    parsed: &ParsedSource,
    cancel: &CancellationToken,
) -> IdeResult<String> {
    if let Some(explicit) = parsed.explicit_ref.as_deref() {
        return Ok(explicit.to_owned());
    }
    if let Some(candidate) = parsed.ref_or_skill.as_deref()
        && fetcher.git_tree(RepoRef { owner: &parsed.owner, repo: &parsed.repo, git_ref: candidate }, cancel).is_ok()
    {
        return Ok(candidate.to_owned());
    }
    fetcher.default_branch(&parsed.owner, &parsed.repo, cancel)
}

fn native_plugin_install_version(source: AgentPluginSource, version: Option<&str>, tree_sha: Option<&str>) -> String {
    if let Some(version) = version.map(str::trim).filter(|version| valid_plugin_version_segment(version)) {
        return version.to_owned();
    }
    match source {
        AgentPluginSource::CodexUser => "local".to_owned(),
        AgentPluginSource::ClaudeUser => tree_sha
            .filter(|sha| sha.len() >= 12)
            .map(|sha| sha[..12].to_owned())
            .unwrap_or_else(|| "unknown".to_owned()),
        _ => unreachable!("only versioned plugin stores need a version"),
    }
}

fn valid_plugin_version_segment(version: &str) -> bool {
    !version.is_empty()
        && !matches!(version, "." | "..")
        && version.chars().all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_' | '.' | '+'))
}

// ---------------------------------------------------------------------------
// Internal inspection & helper functions
// ---------------------------------------------------------------------------

struct InspectedSubtreeMeta {
    name: String,
    display_name: String,
    version: Option<String>,
    description: String,
    icon_url: Option<String>,
    icon_dark_url: Option<String>,
    formats: Vec<AgentPluginFormat>,
    /// Includes what the plugin's marketplace entry adds.
    capabilities: AgentPluginCapabilities,
    /// The hash of what the plugin's folder alone runs, as [`inspect_plugin_dir`] computes it.
    folder_capability_hash: Option<String>,
}

fn inspect_fetched_subtree(
    scanned: &FetchedSubtree,
    fallback_name: &str,
    remote_repo: Option<(&str, &str, &str, &str)>,
    marketplace_entries: &[Value],
) -> IdeResult<InspectedSubtreeMeta> {
    let mut formats = Vec::new();
    let mut name: Option<String> = None;
    let mut display_name: Option<String> = None;
    let mut version: Option<String> = None;
    let mut description = String::new();
    let mut primary_manifest: Option<Value> = None;
    let mut native_harnesses = BTreeSet::new();

    let file_map: BTreeMap<String, &[u8]> =
        scanned.regular_files.iter().map(|(p, b, _)| (p.to_string_lossy().replace('\\', "/"), b.as_slice())).collect();
    let files = ScannedPluginFiles::new(&file_map, &scanned.in_root_symlinks);

    for (rel, fmt) in MANIFEST_CANDIDATES {
        let Some(bytes) = files.read(rel) else { continue };
        let Ok(val) = parse_jsonc(&String::from_utf8_lossy(&bytes)) else { continue };
        let actual_fmt = classify_manifest_format(rel, *fmt, &val);
        if !formats.contains(&actual_fmt) {
            formats.push(actual_fmt);
        }
        record_format_harness(actual_fmt, &val, &mut native_harnesses);
        if name.is_none() {
            name = val
                .get("name")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(sanitize_plugin_slug);
        }
        if display_name.is_none() {
            display_name = val
                .get("displayName")
                .or_else(|| val.pointer("/interface/displayName"))
                .or_else(|| val.get("name"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
        }
        if version.is_none() {
            version = val.get("version").and_then(Value::as_str).map(str::to_owned);
        }
        if description.is_empty()
            && let Some(d) = val.get("description").and_then(Value::as_str)
        {
            description = d.trim().to_owned();
        }
        if primary_manifest.is_none() {
            primary_manifest = Some(val);
        }
    }

    let plugin_name = name.clone().unwrap_or_else(|| sanitize_plugin_slug(fallback_name));
    let entries: Vec<&Value> = marketplace_entries
        .iter()
        .filter(|entry| {
            entry.get("name").and_then(Value::as_str).is_some_and(|name| sanitize_plugin_slug(name) == plugin_name)
        })
        .collect();
    let folder_capability_hash = resolve_executable_capabilities(&files, &[]).capability_hash;
    let executable = resolve_executable_capabilities(&files, &entries);
    native_harnesses.extend(executable.hook_harnesses.iter().cloned());

    let mut skill_names = Vec::new();
    let mut rule_count = 0u32;
    let mut subagent_count = 0u32;
    let mut command_count = 0u32;
    let mut has_lsp = false;
    let mut has_canvas_or_app = false;

    for rel in file_map.keys() {
        if rel == "SKILL.md" {
            skill_names.push(sanitize_plugin_slug(name.as_deref().unwrap_or(fallback_name)));
        } else if let Some(dir) = rel.strip_suffix("/SKILL.md")
            && let Some(folder) = dir.rsplit('/').next()
        {
            skill_names.push(folder.to_owned());
        } else if is_rule_rel_path(rel) {
            rule_count = rule_count.saturating_add(1);
        } else if is_subagent_rel_path(rel) {
            subagent_count = subagent_count.saturating_add(1);
            native_harnesses.insert(if rel.starts_with("com.github.copilot/") { "copilot" } else { "claude" }.into());
        } else if is_command_rel_path(rel) {
            command_count = command_count.saturating_add(1);
        } else if rel == ".lsp.json" || rel == "lsp.json" {
            has_lsp = true;
            native_harnesses.insert("claude".into());
        } else if COPILOT_LSP_FILES.contains(&rel.as_str()) {
            has_lsp = true;
            native_harnesses.insert("copilot".into());
        } else if rel == ".app.json" {
            has_canvas_or_app = true;
        }
    }
    skill_names.sort();
    skill_names.dedup();
    let ExecutableCapabilities {
        mcp_names,
        stdio_commands,
        lsp_commands,
        monitor_commands,
        extensions,
        hook_files,
        capability_hash,
        ..
    } = executable;
    if !extensions.is_empty() {
        has_canvas_or_app = true;
        native_harnesses.insert("copilot".into());
    }

    if formats.is_empty()
        && skill_names.is_empty()
        && mcp_names.is_empty()
        && rule_count == 0
        && hook_files.is_empty()
        && lsp_commands.is_empty()
        && monitor_commands.is_empty()
        && extensions.is_empty()
        && subagent_count == 0
        && command_count == 0
    {
        return Err(IdeError::invalid(
            "Selected directory does not contain an agent plugin manifest (`plugin.json`, `.claude-plugin/plugin.json`, etc.), skills, MCP configuration, hooks, subagents, or commands",
        ));
    }
    let requires_consent = capability_hash.is_some();

    let final_name = name.unwrap_or_else(|| sanitize_plugin_slug(fallback_name));
    let final_display = display_name.unwrap_or_else(|| final_name.clone());
    let (icon_url, icon_dark_url) = resolve_subtree_icons(primary_manifest.as_ref(), &file_map, remote_repo);

    Ok(InspectedSubtreeMeta {
        name: final_name,
        display_name: final_display,
        version,
        description,
        icon_url,
        icon_dark_url,
        formats,
        capabilities: AgentPluginCapabilities {
            skill_count: skill_names.len() as u32,
            skill_names,
            mcp_count: mcp_names.len() as u32,
            mcp_names: mcp_names.into_iter().collect(),
            rule_count,
            subagent_count,
            command_count,
            hook_files,
            stdio_commands,
            lsp_commands,
            monitor_commands,
            extensions,
            has_lsp,
            has_canvas_or_app,
            native_harnesses: native_harnesses.into_iter().collect(),
            capability_hash,
            requires_consent,
        },
        folder_capability_hash,
    })
}

/// Every plugin entry of the marketplace manifests below `source`, a marketplace folder or file.
fn local_marketplace_entries(source: Option<&str>) -> IdeResult<Vec<Value>> {
    let Some(source) = source.map(Path::new) else { return Ok(Vec::new()) };
    let files = if source.is_file() {
        vec![source.to_path_buf()]
    } else {
        MARKETPLACE_MANIFEST_PATHS.iter().map(|rel| source.join(rel)).filter(|path| path.is_file()).collect()
    };
    let mut out = Vec::new();
    for file in files {
        out.extend(marketplace_entries(&std::fs::read(file)?));
    }
    Ok(out)
}

/// [`local_marketplace_entries`] of a GitHub marketplace, on the branch an agent reads it from.
fn remote_marketplace_entries(
    fetcher: &dyn SkillSourceFetcher,
    owner: &str,
    repo: &str,
    cancel: &CancellationToken,
) -> IdeResult<Vec<Value>> {
    let branch = fetcher.default_branch(owner, repo, cancel)?;
    let target = RepoRef { owner, repo, git_ref: &branch };
    let tree = fetcher.git_tree(target, cancel)?;
    let mut out = Vec::new();
    for entry in tree.tree.iter().filter(|e| e.kind == "blob" && MARKETPLACE_MANIFEST_PATHS.contains(&e.path.as_str()))
    {
        out.extend(marketplace_entries(&fetcher.read_blob(target, &entry.path, &entry.sha, 2 << 20, cancel)?));
    }
    Ok(out)
}

fn marketplace_entries(manifest: &[u8]) -> Vec<Value> {
    parse_jsonc(&String::from_utf8_lossy(manifest))
        .ok()
        .and_then(|manifest| manifest.get("plugins").and_then(Value::as_array).cloned())
        .unwrap_or_default()
}

/// A plugin's files as capability resolution reads them: the scanned preview, or the installed
/// folder. Both follow symlinks that stay inside the plugin, as the agents do, so preview and
/// install resolve the same capabilities.
trait PluginFiles {
    /// The contents of `rel`, unless it is larger than [`MAX_CAPABILITY_FILE_BYTES`].
    fn read(&self, rel: &str) -> Option<Vec<u8>>;
    /// The digest of `rel`, whatever its size.
    fn digest(&self, rel: &str) -> Option<blake3::Hash>;
    /// Names in the folder `dir` (plugin-relative, `/`-separated), and whether each is a folder.
    fn list(&self, dir: &str) -> Vec<(String, bool)>;
    /// Where `rel` really is, as a key that is equal for two paths to the same place.
    fn real(&self, rel: &str) -> Option<String>;

    /// Files below `dir`, sorted.
    fn files_under(&self, dir: &str) -> Vec<String> {
        let mut out = Vec::new();
        let mut visited = 0;
        let mut queue = VecDeque::from([(dir.to_owned(), Vec::new())]);
        while let Some((dir, mut parents)) = queue.pop_front() {
            // A symlink may lead back to a folder this one is in.
            let Some(real) = self.real(&dir).filter(|real| !parents.contains(real)) else { continue };
            parents.push(real);
            let mut entries = self.list(&dir);
            entries.sort();
            for (name, is_dir) in entries {
                visited += 1;
                if visited > MAX_CAPABILITY_WALK_FILES {
                    out.sort();
                    return out;
                }
                let rel = format!("{dir}/{name}");
                if is_dir { queue.push_back((rel, parents.clone())) } else { out.push(rel) }
            }
        }
        out.sort();
        out
    }
}

struct ScannedPluginFiles<'a> {
    files: &'a BTreeMap<String, &'a [u8]>,
    /// In-root symlinks and their targets, relative to the link's folder.
    links: BTreeMap<String, String>,
}

impl<'a> ScannedPluginFiles<'a> {
    fn new(files: &'a BTreeMap<String, &'a [u8]>, symlinks: &[(PathBuf, PathBuf)]) -> Self {
        let text = |path: &Path| path.to_string_lossy().replace('\\', "/");
        Self { files, links: symlinks.iter().map(|(link, target)| (text(link), text(target))).collect() }
    }

    /// `rel` with every symlink on the way replaced by its target.
    fn resolve(&self, rel: &str) -> Option<String> {
        let mut pending: Vec<String> = rel.split('/').rev().map(str::to_owned).collect();
        let mut real: Vec<String> = Vec::new();
        let mut hops = 0;
        while let Some(part) = pending.pop() {
            match part.as_str() {
                "" | "." => continue,
                ".." => {
                    real.pop()?;
                    continue;
                }
                _ => real.push(part),
            }
            if let Some(target) = self.links.get(&real.join("/")) {
                hops += 1;
                if hops > 40 {
                    return None;
                }
                real.pop();
                pending.extend(target.split('/').rev().map(str::to_owned));
            }
        }
        Some(real.join("/"))
    }

    fn bytes(&self, rel: &str) -> Option<&'a [u8]> {
        self.files.get(&self.resolve(rel)?).copied()
    }
}

impl PluginFiles for ScannedPluginFiles<'_> {
    fn read(&self, rel: &str) -> Option<Vec<u8>> {
        self.bytes(rel).filter(|bytes| bytes.len() as u64 <= MAX_CAPABILITY_FILE_BYTES).map(<[u8]>::to_vec)
    }

    fn digest(&self, rel: &str) -> Option<blake3::Hash> {
        self.bytes(rel).map(blake3::hash)
    }

    fn real(&self, rel: &str) -> Option<String> {
        self.resolve(rel)
    }

    fn list(&self, dir: &str) -> Vec<(String, bool)> {
        let Some(real) = self.resolve(dir) else { return Vec::new() };
        let prefix = if real.is_empty() { real } else { format!("{real}/") };
        let mut out = BTreeMap::new();
        for rel in self.files.keys().chain(self.links.keys()) {
            let Some(rest) = rel.strip_prefix(&prefix) else { continue };
            if let Some((name, _)) = rest.split_once('/') {
                out.insert(name.to_owned(), true);
            } else if !self.links.contains_key(rel) || self.bytes(rel).is_some() {
                out.insert(rest.to_owned(), false);
            } else if let Some(target) = self.resolve(rel) {
                let inside = format!("{target}/");
                if target.is_empty() || self.files.keys().chain(self.links.keys()).any(|p| p.starts_with(&inside)) {
                    out.insert(rest.to_owned(), true);
                }
            }
        }
        out.into_iter().collect()
    }
}

struct DiskPluginFiles<'a>(&'a Path);

const MAX_CAPABILITY_FILE_BYTES: u64 = 1 << 20;
const MAX_CAPABILITY_WALK_FILES: usize = 2_000;

impl DiskPluginFiles<'_> {
    /// The real path of `rel` when it lies inside the plugin.
    fn resolve(&self, rel: &str) -> Option<PathBuf> {
        let rel = Path::new(rel);
        if rel.as_os_str().is_empty() || !rel.components().all(|c| matches!(c, Component::Normal(_))) {
            return None;
        }
        let root = ide_core::canonicalize(self.0).ok()?;
        let real = ide_core::canonicalize(root.join(rel)).ok()?;
        real.starts_with(&root).then_some(real)
    }

    fn regular_file(&self, rel: &str) -> Option<PathBuf> {
        self.resolve(rel).filter(|path| path.is_file())
    }
}

impl PluginFiles for DiskPluginFiles<'_> {
    fn read(&self, rel: &str) -> Option<Vec<u8>> {
        let path = self.regular_file(rel)?;
        let meta = std::fs::metadata(&path).ok()?;
        (meta.len() <= MAX_CAPABILITY_FILE_BYTES).then(|| std::fs::read(path).ok()).flatten()
    }

    fn digest(&self, rel: &str) -> Option<blake3::Hash> {
        let mut file = std::fs::File::open(self.regular_file(rel)?).ok()?;
        let mut hasher = blake3::Hasher::new();
        std::io::copy(&mut file, &mut hasher).ok()?;
        Some(hasher.finalize())
    }

    fn real(&self, rel: &str) -> Option<String> {
        self.resolve(rel).map(|path| path.to_string_lossy().into_owned())
    }

    fn list(&self, dir: &str) -> Vec<(String, bool)> {
        let Some(entries) = self.resolve(dir).and_then(|path| std::fs::read_dir(path).ok()) else { return Vec::new() };
        entries
            .filter_map(Result::ok)
            .filter_map(|entry| {
                let name = entry.file_name().to_str()?.to_owned();
                let file_type = entry.file_type().ok()?;
                if file_type.is_symlink() {
                    let real = self.resolve(&format!("{dir}/{name}"))?;
                    return (real.is_dir() || real.is_file()).then(|| (name, real.is_dir()));
                }
                (file_type.is_dir() || file_type.is_file()).then(|| (name, file_type.is_dir()))
            })
            .collect()
    }
}

/// Component files that declare something to run but could not be read as JSON (a packaged MCP
/// server, a URL, a broken or oversized file), with the digest of what is there.
type OpaqueFiles = BTreeMap<String, Option<blake3::Hash>>;

/// The JSON file a component declaration names. One that cannot be read is recorded in `opaque`;
/// the caller lists its name, so it needs approval too.
fn read_component(raw: &str, files: &dyn PluginFiles, opaque: &mut OpaqueFiles) -> Option<Value> {
    let rel = hook_token_relative_path(raw.trim().trim_start_matches('/'));
    let parsed = rel
        .as_deref()
        .and_then(|rel| files.read(rel))
        .and_then(|bytes| parse_jsonc(&String::from_utf8_lossy(&bytes)).ok());
    if parsed.is_none() {
        opaque.insert(raw.trim().to_owned(), rel.and_then(|rel| files.digest(&rel)));
    }
    parsed
}

/// The component file agents read at the fixed place `rel`, if the plugin has one.
fn read_default_component(
    rel: &str,
    files: &dyn PluginFiles,
    opaque: &mut OpaqueFiles,
    unreadable: &mut BTreeSet<String>,
) -> Option<Value> {
    files.digest(rel)?;
    let value = read_component(rel, files, opaque);
    if value.is_none() {
        unreadable.insert(rel.to_owned());
    }
    value
}

/// Language server files only Copilot CLI reads: of an Agent Plugins 1.0 plugin, of a legacy one,
/// and the place its reference suggests.
const COPILOT_LSP_FILES: [&str; 3] = ["com.github.copilot/lsp.json", ".github/lsp.json", "lsp-config/servers.json"];

/// Folders whose JavaScript modules Copilot CLI runs with Node.js.
const COPILOT_EXTENSION_DIRS: [&str; 2] = ["extensions", "com.github.copilot/extensions"];

/// What a manifest's `extensions` names as Copilot extension folders: a path, a list of them or
/// `{ "paths": … }`. In Agent Plugins 1.0 the field holds client data by namespace instead.
fn declared_extension_dirs(value: &Value, out: &mut BTreeSet<String>) {
    match value {
        Value::String(raw) => {
            out.insert(raw.trim().to_owned());
        }
        Value::Array(items) => items.iter().for_each(|item| declared_extension_dirs(item, out)),
        Value::Object(map) => {
            for nested in [map.get("paths"), map.get("com.github.copilot").and_then(|own| own.get("extensions"))] {
                nested.into_iter().for_each(|nested| declared_extension_dirs(nested, out));
            }
        }
        _ => {}
    }
}

/// Lists each extension in the folder `raw` by its path and pins every file of it.
fn collect_extensions(raw: &str, files: &dyn PluginFiles, out: &mut BTreeSet<String>, opaque: &mut OpaqueFiles) {
    let rel = hook_token_relative_path(raw).map(|rel| rel.trim_end_matches('/').to_owned());
    let mut found = rel.as_deref().map(|rel| files.files_under(rel)).unwrap_or_default();
    if let Some(rel) = rel.as_ref().filter(|rel| found.is_empty() && files.digest(rel).is_some()) {
        found.push(rel.clone());
    }
    for file in found {
        let dir = rel.as_deref().unwrap_or_default();
        let below = file.strip_prefix(dir).unwrap_or_default().trim_start_matches('/');
        let name = below.split('/').next().unwrap_or_default();
        out.insert(if name.is_empty() { dir.to_owned() } else { format!("{dir}/{name}") });
        let digest = files.digest(&file);
        opaque.insert(file, digest);
    }
}

/// What a plugin can execute, resolved identically for previews and installed folders.
struct ExecutableCapabilities {
    mcp_names: BTreeSet<String>,
    stdio_commands: Vec<String>,
    lsp_commands: Vec<String>,
    monitor_commands: Vec<String>,
    /// Copilot extensions, by path.
    extensions: Vec<String>,
    hook_files: Vec<String>,
    hook_harnesses: BTreeSet<String>,
    capability_hash: Option<String>,
}

/// `entries` are the plugin's entries in its marketplace: an agent adds their components to the
/// plugin's own.
fn resolve_executable_capabilities(files: &dyn PluginFiles, entries: &[&Value]) -> ExecutableCapabilities {
    let mut mcp_names = BTreeSet::new();
    let mut stdio_commands = BTreeSet::new();
    let mut lsp_commands = BTreeSet::new();
    let mut monitor_commands = BTreeSet::new();
    let mut hook_files = BTreeSet::new();
    let mut hook_harnesses = BTreeSet::new();
    let mut hook_contents: BTreeMap<String, Vec<u8>> = BTreeMap::new();
    let mut opaque = OpaqueFiles::new();

    let mut add_hook_file = |rel: String, hook_contents: &mut BTreeMap<String, Vec<u8>>| -> bool {
        let bytes = files.read(&rel);
        let digest = if bytes.is_none() { files.digest(&rel) } else { None };
        let found = bytes.is_some() || digest.is_some();
        if found {
            classify_hook_harness(&rel, &mut hook_harnesses);
            hook_files.insert(rel.clone());
        }
        if let Some(bytes) = bytes {
            hook_contents.insert(rel, bytes);
        } else if digest.is_some() {
            opaque.insert(rel, digest);
        }
        found
    };
    for rel in ["hooks.json", "hooks/hooks.json", "com.github.copilot/hooks/hooks.json"] {
        add_hook_file(rel.to_owned(), &mut hook_contents);
    }
    for rel in files.files_under("hooks").into_iter().filter(|rel| rel.ends_with(".json")) {
        add_hook_file(rel, &mut hook_contents);
    }
    let mut manifests = Vec::new();
    let mut unreadable_manifests = Vec::new();
    for (rel, _) in MANIFEST_CANDIDATES {
        let Some(digest) = files.digest(rel) else { continue };
        match files.read(rel).and_then(|bytes| parse_jsonc(&String::from_utf8_lossy(&bytes)).ok()) {
            Some(manifest) => manifests.push((*rel, manifest)),
            None => unreadable_manifests.push(((*rel).to_owned(), digest)),
        }
    }
    manifests.extend(entries.iter().map(|entry| ("marketplace.json", (*entry).clone())));
    let mut inline_hooks = Vec::new();
    let mut missing_hooks = Vec::new();
    for (rel, manifest) in &manifests {
        let (paths, objects) = manifest_hook_declarations(rel, manifest);
        for raw in paths {
            let found = hook_token_relative_path(&raw).is_some_and(|path| {
                let under = files.files_under(&path).into_iter().filter(|rel| rel.ends_with(".json"));
                let in_folder = under.map(|rel| add_hook_file(rel, &mut hook_contents)).filter(|found| *found).count();
                in_folder > 0 || add_hook_file(path, &mut hook_contents)
            });
            if !found {
                missing_hooks.push(raw);
            }
        }
        inline_hooks.extend(objects);
    }
    for raw in missing_hooks {
        hook_files.insert(raw.clone());
        opaque.insert(raw, None);
    }
    for (rel, digest) in unreadable_manifests {
        hook_files.insert(rel.clone());
        opaque.insert(rel, Some(digest));
    }
    for (_, manifest) in &manifests {
        if let Some(mcp) = manifest.get("mcpServers") {
            collect_in_memory_mcp_summary(mcp, files, &mut mcp_names, &mut stdio_commands, &mut opaque);
        }
        if let Some(lsp) = manifest.get("lspServers") {
            collect_lsp_commands(lsp, files, &mut lsp_commands, &mut opaque, &mut HashSet::new());
        }
        for monitors in [manifest.pointer("/experimental/monitors"), manifest.get("monitors")].into_iter().flatten() {
            collect_monitor_commands(monitors, files, &mut monitor_commands, &mut opaque, &mut HashSet::new());
        }
    }
    for rel in [".mcp.json", "mcp.json", ".github/mcp.json"] {
        if let Some(value) = read_default_component(rel, files, &mut opaque, &mut stdio_commands) {
            collect_in_memory_mcp_summary(&value, files, &mut mcp_names, &mut stdio_commands, &mut opaque);
        }
    }
    for rel in [".lsp.json", "lsp.json"].into_iter().chain(COPILOT_LSP_FILES) {
        if let Some(value) = read_default_component(rel, files, &mut opaque, &mut lsp_commands) {
            collect_lsp_commands(&value, files, &mut lsp_commands, &mut opaque, &mut HashSet::new());
        }
    }
    if let Some(value) = read_default_component("monitors/monitors.json", files, &mut opaque, &mut monitor_commands) {
        collect_monitor_commands(&value, files, &mut monitor_commands, &mut opaque, &mut HashSet::new());
    }
    let mut extensions = BTreeSet::new();
    for rel in COPILOT_EXTENSION_DIRS {
        collect_extensions(rel, files, &mut extensions, &mut opaque);
    }
    let mut declared = BTreeSet::new();
    for (_, manifest) in &manifests {
        manifest.get("extensions").into_iter().for_each(|value| declared_extension_dirs(value, &mut declared));
    }
    for raw in declared {
        let before = opaque.len();
        collect_extensions(&raw, files, &mut extensions, &mut opaque);
        // Outside the plugin or missing: listed by name, as Copilot CLI may still find it.
        if opaque.len() == before
            && !COPILOT_EXTENSION_DIRS.contains(&raw.trim_start_matches("./").trim_end_matches('/'))
        {
            opaque.insert(raw.clone(), None);
            extensions.insert(raw);
        }
    }
    if !monitor_commands.is_empty() {
        hook_harnesses.insert("claude".into());
    }
    for (label, bytes) in inline_hooks {
        hook_files.insert(label.clone());
        hook_contents.insert(label, bytes);
    }
    let mut referenced = BTreeSet::new();
    for bytes in hook_contents.values() {
        if let Ok(value) = parse_jsonc(&String::from_utf8_lossy(bytes)) {
            collect_hook_reference_paths(&value, &mut referenced);
        }
    }
    for rel in referenced {
        if hook_contents.contains_key(&rel) {
            continue;
        }
        if let Some(bytes) = files.read(&rel) {
            hook_contents.insert(rel, bytes);
        } else if let Some(digest) = files.digest(&rel) {
            opaque.insert(rel, Some(digest));
        }
    }
    let stdio_commands: Vec<String> = stdio_commands.into_iter().collect();
    let lsp_commands: Vec<String> = lsp_commands.into_iter().collect();
    let monitor_commands: Vec<String> = monitor_commands.into_iter().collect();
    let digests: Vec<(&str, &[u8])> =
        hook_contents.iter().map(|(rel, bytes)| (rel.as_str(), bytes.as_slice())).collect();
    let capability_hash = compute_capability_hash(&stdio_commands, &lsp_commands, &monitor_commands, &digests, &opaque);
    ExecutableCapabilities {
        mcp_names,
        stdio_commands,
        lsp_commands,
        monitor_commands,
        extensions: extensions.into_iter().collect(),
        hook_files: hook_files.into_iter().collect(),
        hook_harnesses,
        capability_hash,
    }
}

fn collect_in_memory_mcp_summary(
    val: &Value,
    files: &dyn PluginFiles,
    mcp_names: &mut BTreeSet<String>,
    stdio_commands: &mut BTreeSet<String>,
    opaque: &mut OpaqueFiles,
) {
    collect_in_memory_mcp_summary_inner(val, files, mcp_names, stdio_commands, opaque, &mut HashSet::new());
}

fn collect_in_memory_mcp_summary_inner(
    val: &Value,
    files: &dyn PluginFiles,
    mcp_names: &mut BTreeSet<String>,
    stdio_commands: &mut BTreeSet<String>,
    opaque: &mut OpaqueFiles,
    visited_files: &mut HashSet<String>,
) {
    match val {
        Value::String(rel) => {
            if !visited_files.insert(rel.trim().to_owned()) {
                return;
            }
            match read_component(rel, files, opaque) {
                Some(parsed) => {
                    collect_in_memory_mcp_summary_inner(
                        &parsed,
                        files,
                        mcp_names,
                        stdio_commands,
                        opaque,
                        visited_files,
                    );
                }
                None => {
                    stdio_commands.insert(rel.trim().to_owned());
                }
            }
        }
        Value::Array(items) => {
            for item in items {
                collect_in_memory_mcp_summary_inner(item, files, mcp_names, stdio_commands, opaque, visited_files);
            }
        }
        Value::Object(obj) => {
            let map = obj.get("mcpServers").or_else(|| obj.get("servers")).and_then(Value::as_object).unwrap_or(obj);
            for (name, entry) in map {
                let Some(srv_obj) = entry.as_object() else { continue };
                if srv_obj.get("command").is_none() && srv_obj.get("url").is_none() && srv_obj.get("httpUrl").is_none()
                {
                    continue;
                }
                mcp_names.insert(name.clone());
                // Claude Code runs it in a shell to get the request headers of a remote server.
                if let Some(helper) = srv_obj.get("headersHelper").filter(|helper| !helper.is_null()) {
                    stdio_commands.insert(format!("{name}: headersHelper {}", scalar_capability_value(helper)));
                }
                if let Some(cmd) =
                    srv_obj.get("command").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty())
                {
                    let args = extract_string_array(srv_obj.get("args"));
                    let env = srv_obj
                        .get("env")
                        .and_then(Value::as_object)
                        .into_iter()
                        .flatten()
                        .map(|(key, value)| format!("{}={}", key, scalar_capability_value(value)))
                        .collect::<Vec<_>>()
                        .join(" ");
                    let mut parts = vec![cmd.to_owned()];
                    parts.extend(args);
                    if !env.is_empty() {
                        parts.push(format!("env:{env}"));
                    }
                    let line = format!("{name}: {}", parts.join(" "));
                    stdio_commands.insert(line);
                }
            }
        }
        _ => {}
    }
}

/// `name: command args env:K=V` for each language server a `.lsp.json` file, a manifest's
/// `lspServers` value (an object, a path to such a file, or a list of either) declares.
fn collect_lsp_commands(
    val: &Value,
    files: &dyn PluginFiles,
    out: &mut BTreeSet<String>,
    opaque: &mut OpaqueFiles,
    visited_files: &mut HashSet<String>,
) {
    match val {
        Value::String(rel) => {
            if !visited_files.insert(rel.trim().to_owned()) {
                return;
            }
            match read_component(rel, files, opaque) {
                Some(parsed) => {
                    collect_lsp_commands(&parsed, files, out, opaque, visited_files);
                }
                None => {
                    out.insert(rel.trim().to_owned());
                }
            }
        }
        Value::Array(items) => {
            for item in items {
                collect_lsp_commands(item, files, out, opaque, visited_files);
            }
        }
        Value::Object(obj) => {
            if let Some(nested) = obj.get("lspServers") {
                collect_lsp_commands(nested, files, out, opaque, visited_files);
                return;
            }
            for (name, entry) in obj {
                let args = extract_string_array(entry.get("args"));
                let env = entry
                    .get("env")
                    .and_then(Value::as_object)
                    .into_iter()
                    .flatten()
                    .map(|(key, value)| format!("{}={}", key, scalar_capability_value(value)))
                    .collect::<Vec<_>>()
                    .join(" ");
                // Copilot CLI takes a script per shell instead of `command`.
                for (key, shell) in [("command", None), ("bash", Some("bash")), ("powershell", Some("powershell"))] {
                    let Some(cmd) = entry.get(key).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty())
                    else {
                        continue;
                    };
                    let mut parts: Vec<String> = shell.into_iter().chain([cmd]).map(str::to_owned).collect();
                    parts.extend(args.iter().cloned());
                    if !env.is_empty() {
                        parts.push(format!("env:{env}"));
                    }
                    out.insert(format!("{name}: {}", parts.join(" ")));
                }
            }
        }
        _ => {}
    }
}

/// `name: command` for each background monitor in a `monitors` list, or in the file it names.
fn collect_monitor_commands(
    val: &Value,
    files: &dyn PluginFiles,
    out: &mut BTreeSet<String>,
    opaque: &mut OpaqueFiles,
    visited_files: &mut HashSet<String>,
) {
    match val {
        Value::String(rel) => {
            if !visited_files.insert(rel.trim().to_owned()) {
                return;
            }
            match read_component(rel, files, opaque) {
                Some(parsed) => collect_monitor_commands(&parsed, files, out, opaque, visited_files),
                None => {
                    out.insert(rel.trim().to_owned());
                }
            }
        }
        Value::Array(items) => {
            for item in items {
                collect_monitor_commands(item, files, out, opaque, visited_files);
            }
        }
        Value::Object(obj) => {
            if let Some(command) = obj.get("command") {
                let name = obj.get("name").and_then(Value::as_str).unwrap_or("monitor");
                out.insert(format!("{name}: {}", scalar_capability_value(command)));
            }
        }
        _ => {}
    }
}

fn scalar_capability_value(value: &Value) -> String {
    match value {
        Value::String(value) => value.clone(),
        Value::Null => "null".into(),
        Value::Bool(value) => value.to_string(),
        Value::Number(value) => value.to_string(),
        _ => value.to_string(),
    }
}

const PLUGIN_ROOT_PLACEHOLDERS: [&str; 10] = [
    "${CLAUDE_PLUGIN_ROOT}",
    "${PLUGIN_ROOT}",
    "${COPILOT_PLUGIN_ROOT}",
    "${CURSOR_PLUGIN_ROOT}",
    "${extensionPath}",
    "$CLAUDE_PLUGIN_ROOT",
    "$PLUGIN_ROOT",
    "$COPILOT_PLUGIN_ROOT",
    "$CURSOR_PLUGIN_ROOT",
    "%CLAUDE_PLUGIN_ROOT%",
];

/// Maps a hook command token to a plugin-relative path, expanding plugin-root placeholders.
fn hook_token_relative_path(token: &str) -> Option<String> {
    let mut clean: String = token.chars().filter(|c| !matches!(c, '\'' | '"' | '`' | ';' | ',' | '(' | ')')).collect();
    clean = clean.replace("${/}", "/").replace('\\', "/");
    for placeholder in PLUGIN_ROOT_PLACEHOLDERS {
        if let Some(rest) = clean.strip_prefix(placeholder) {
            clean = rest.trim_start_matches('/').to_owned();
            break;
        }
    }
    let rel = clean.trim_start_matches("./");
    (!rel.is_empty()
        && !rel.contains("://")
        && !rel.contains('$')
        && Path::new(rel).components().all(|c| matches!(c, Component::Normal(_))))
    .then(|| rel.to_owned())
}

fn collect_hook_reference_paths(value: &Value, out: &mut BTreeSet<String>) {
    match value {
        Value::String(raw) => {
            for token in raw.split(|c: char| c.is_ascii_whitespace() || c == '=') {
                if let Some(rel) = hook_token_relative_path(token) {
                    out.insert(rel);
                }
            }
        }
        Value::Array(items) => {
            for item in items {
                collect_hook_reference_paths(item, out);
            }
        }
        Value::Object(map) => {
            for value in map.values() {
                collect_hook_reference_paths(value, out);
            }
        }
        _ => {}
    }
}

/// Inspects a plugin directory on disk and builds an [`AgentPlugin`] when valid.
pub fn inspect_plugin_dir(
    dir: &Path,
    source: AgentPluginSource,
    scope: McpScope,
    marketplace_hint: Option<&str>,
    allow_manifestless: bool,
) -> Option<AgentPlugin> {
    if !dir.is_dir() {
        return None;
    }
    let folder_name = dir.file_name()?.to_str()?;
    if folder_name.starts_with('.') {
        return None;
    }

    let mut formats = Vec::new();
    let mut primary_manifest: Option<PathBuf> = None;
    let mut name: Option<String> = None;
    let mut display_name: Option<String> = None;
    let mut version: Option<String> = None;
    let mut description = String::new();
    let mut author: Option<String> = None;
    let mut homepage: Option<String> = None;
    let mut repository: Option<String> = None;
    let mut license: Option<String> = None;
    let mut default_enabled = true;
    let mut warnings = Vec::new();
    let mut config_fields: Vec<AgentPluginConfigField> = Vec::new();
    let mut seen_cfg_keys: HashSet<String> = HashSet::new();
    let mut native_harnesses: BTreeSet<String> = BTreeSet::new();
    let mut has_lsp = false;
    let mut has_canvas_or_app = false;

    for (rel, candidate_fmt) in MANIFEST_CANDIDATES {
        let candidate_path = dir.join(rel);
        if !candidate_path.is_file() {
            continue;
        }
        let Ok(raw) = std::fs::read_to_string(&candidate_path) else {
            warnings.push(format!("Could not read `{rel}`"));
            continue;
        };
        let Ok(val) = parse_jsonc(&raw) else {
            warnings.push(format!("Invalid JSON in `{rel}`"));
            continue;
        };
        let actual_fmt = classify_manifest_format(rel, *candidate_fmt, &val);
        if primary_manifest.is_none() {
            primary_manifest = Some(candidate_path);
        }
        if !formats.contains(&actual_fmt) {
            formats.push(actual_fmt);
        }
        record_format_harness(actual_fmt, &val, &mut native_harnesses);

        if name.is_none() {
            name = val.get("name").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).map(str::to_owned);
        }
        if display_name.is_none() {
            display_name = val
                .get("displayName")
                .or_else(|| val.pointer("/interface/displayName"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
        }
        if version.is_none() {
            version =
                val.get("version").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).map(str::to_owned);
        }
        if description.is_empty()
            && let Some(d) = val.get("description").and_then(Value::as_str)
        {
            description = d.trim().to_owned();
        }
        if author.is_none() {
            author = extract_author(&val);
        }
        if homepage.is_none() {
            homepage =
                val.get("homepage").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).map(str::to_owned);
        }
        if repository.is_none() {
            repository = extract_repo_url(&val);
        }
        if license.is_none() {
            license =
                val.get("license").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).map(str::to_owned);
        }
        if let Some(de) = val.get("defaultEnabled").and_then(Value::as_bool) {
            default_enabled = de;
        }
        if val.get("lspServers").is_some() {
            has_lsp = true;
            native_harnesses.insert("claude".into());
        }
        if val.get("extensions").is_some_and(Value::is_string) || val.pointer("/extensions/com.openai/apps").is_some() {
            has_canvas_or_app = true;
            if val.get("extensions").is_some_and(Value::is_string) {
                native_harnesses.insert("copilot".into());
            }
            if val.pointer("/extensions/com.openai/apps").is_some() {
                native_harnesses.insert("codex".into());
            }
        }
        extract_manifest_config_fields(&val, &mut config_fields, &mut seen_cfg_keys);
    }

    let marketplace = marketplace_hint.filter(|m| !m.is_empty() && *m != "_direct").map(str::to_owned);

    // Discover bundled skills + approximate token budget:
    let mut skill_names = Vec::new();
    let mut approx_tokens = 0u32;
    for skill_root in collect_plugin_skill_dirs(dir) {
        if skill_root == dir && dir.join("SKILL.md").is_file() {
            if let Ok(text) = std::fs::read_to_string(dir.join("SKILL.md")) {
                let s_name = name.clone().unwrap_or_else(|| sanitize_plugin_slug(folder_name));
                approx_tokens = approx_tokens.saturating_add(estimate_skill_header_tokens(&text));
                skill_names.push(s_name);
            }
        } else {
            for sub in sorted_dirs(&skill_root) {
                let md = sub.join("SKILL.md");
                if md.is_file() {
                    if let Some(sn) = sub.file_name().and_then(|n| n.to_str()) {
                        skill_names.push(sn.to_owned());
                    }
                    if let Ok(text) = std::fs::read_to_string(&md) {
                        approx_tokens = approx_tokens.saturating_add(estimate_skill_header_tokens(&text));
                    }
                } else {
                    // Category subfolder (`<category>/<name>/SKILL.md`)
                    for cat_sub in sorted_dirs(&sub) {
                        let cat_md = cat_sub.join("SKILL.md");
                        if cat_md.is_file() {
                            if let Some(sn) = cat_sub.file_name().and_then(|n| n.to_str()) {
                                skill_names.push(sn.to_owned());
                            }
                            if let Ok(text) = std::fs::read_to_string(&cat_md) {
                                approx_tokens = approx_tokens.saturating_add(estimate_skill_header_tokens(&text));
                            }
                        }
                    }
                }
            }
        }
    }
    skill_names.sort();
    skill_names.dedup();

    // Discover bundled MCP servers (with default config values for token & stdio command summary):
    let raw_mcp = read_plugin_mcp_servers(dir, folder_name, None, None, &config_fields, &BTreeMap::new());
    let mut mcp_names = Vec::new();
    for srv_name in raw_mcp.keys() {
        mcp_names.push(srv_name.clone());
        approx_tokens = approx_tokens.saturating_add(180);
    }
    // Executable capabilities come from the same resolution a preview uses, so an approval given
    // at install time matches what the installed folder runs.
    let executable = resolve_executable_capabilities(&DiskPluginFiles(dir), &[]);
    native_harnesses.extend(executable.hook_harnesses.iter().cloned());

    // Rules, subagents, commands, hooks, LSP, apps:
    let rule_files = collect_plugin_rule_files(dir);
    for rf in &rule_files {
        if let Ok(t) = std::fs::read_to_string(rf) {
            approx_tokens = approx_tokens.saturating_add(((t.chars().count() as u32).saturating_add(3)) / 4);
        }
    }
    let claude_subagents = count_files_with_exts(&dir.join("agents"), &["md"]);
    let copilot_subagents = count_files_with_exts(&dir.join("com.github.copilot/agents"), &["md"]);
    let subagent_count = claude_subagents + copilot_subagents;
    if claude_subagents > 0 {
        native_harnesses.insert("claude".into());
    }
    if copilot_subagents > 0 {
        native_harnesses.insert("copilot".into());
    }
    let command_count = count_files_with_exts(&dir.join("commands"), &["md", "toml", "txt"])
        + count_files_with_exts(&dir.join("com.github.copilot/commands"), &["md"]);

    let hook_rel_names = executable.hook_files.clone();

    if dir.join(".lsp.json").is_file() || dir.join("lsp.json").is_file() {
        has_lsp = true;
        native_harnesses.insert("claude".into());
    }
    if dir.join(".app.json").is_file() {
        has_canvas_or_app = true;
        native_harnesses.insert("codex".into());
    }
    if COPILOT_LSP_FILES.iter().any(|rel| dir.join(rel).is_file()) {
        has_lsp = true;
        native_harnesses.insert("copilot".into());
    }
    if !executable.extensions.is_empty() {
        has_canvas_or_app = true;
        native_harnesses.insert("copilot".into());
    }

    if formats.is_empty() {
        if !allow_manifestless
            || (skill_names.is_empty()
                && mcp_names.is_empty()
                && rule_files.is_empty()
                && hook_rel_names.is_empty()
                && executable.lsp_commands.is_empty()
                && executable.monitor_commands.is_empty()
                && executable.extensions.is_empty()
                && subagent_count == 0
                && command_count == 0)
        {
            return None;
        }
        formats.push(AgentPluginFormat::Copilot);
    }

    let capability_hash = executable.capability_hash.clone();
    let requires_consent = capability_hash.is_some();

    let resolved_name = name.unwrap_or_else(|| sanitize_plugin_slug(folder_name));
    let resolved_display = display_name.unwrap_or_else(|| resolved_name.clone());
    let readme_path: Option<ide_core::IpcPath> =
        ["README.md", "readme.md", "Readme.md"].into_iter().map(|f| dir.join(f)).find(|p| p.is_file()).map(Into::into);

    let id = plugin_base_id(&resolved_name, marketplace.as_deref());

    if description.is_empty()
        && let Some(rp) = readme_path.as_ref()
        && let Ok(rt) = std::fs::read_to_string(&rp.0)
    {
        description = first_body_summary(&rt).unwrap_or_default();
    }

    let valid = warnings.is_empty();
    Some(AgentPlugin {
        id,
        name: resolved_name,
        display_name: resolved_display,
        version,
        description,
        author,
        homepage,
        repository,
        license,
        marketplace,
        source,
        scope,
        workspace_root: None,
        also_in: Vec::new(),
        formats,
        root_path: dir.to_path_buf().into(),
        manifest_path: primary_manifest.map(Into::into),
        readme_path,
        default_enabled,
        approx_tokens,
        capabilities: AgentPluginCapabilities {
            skill_count: skill_names.len() as u32,
            skill_names,
            mcp_count: mcp_names.len() as u32,
            mcp_names,
            rule_count: rule_files.len() as u32,
            subagent_count,
            command_count,
            hook_files: hook_rel_names,
            stdio_commands: executable.stdio_commands,
            lsp_commands: executable.lsp_commands,
            monitor_commands: executable.monitor_commands,
            extensions: executable.extensions,
            has_lsp,
            has_canvas_or_app,
            native_harnesses: native_harnesses.into_iter().collect(),
            capability_hash,
            requires_consent,
        },
        config_fields,
        valid,
        warnings,
    })
}

fn compute_capability_hash(
    stdio_commands: &[String],
    lsp_commands: &[String],
    monitor_commands: &[String],
    hooks: &[(&str, &[u8])],
    opaque: &OpaqueFiles,
) -> Option<String> {
    if stdio_commands.is_empty()
        && lsp_commands.is_empty()
        && monitor_commands.is_empty()
        && hooks.is_empty()
        && opaque.is_empty()
    {
        return None;
    }
    let mut hasher = blake3::Hasher::new();
    hasher.update(b"openidea-agent-plugin-caps-v1\0");
    let mut sorted_cmds = stdio_commands.to_vec();
    sorted_cmds.sort();
    for cmd in sorted_cmds {
        hasher.update(b"mcp:");
        hasher.update(cmd.as_bytes());
        hasher.update(b"\0");
    }
    // Only added when present, so the hash of a plugin without language servers stays as approved before.
    let mut sorted_lsp = lsp_commands.to_vec();
    sorted_lsp.sort();
    for cmd in sorted_lsp {
        hasher.update(b"lsp:");
        hasher.update(cmd.as_bytes());
        hasher.update(b"\0");
    }
    for (rel, bytes) in hooks {
        hasher.update(b"hook:");
        hasher.update(rel.as_bytes());
        hasher.update(b":");
        hasher.update(bytes);
        hasher.update(b"\0");
    }
    for cmd in monitor_commands {
        hasher.update(b"monitor:");
        hasher.update(cmd.as_bytes());
        hasher.update(b"\0");
    }
    for (rel, digest) in opaque {
        hasher.update(b"file:");
        hasher.update(rel.as_bytes());
        hasher.update(b"\0");
        if let Some(digest) = digest {
            hasher.update(digest.as_bytes());
        }
        hasher.update(b"\0");
    }
    Some(hasher.finalize().to_hex().to_string())
}

fn classify_manifest_format(rel: &str, candidate: AgentPluginFormat, val: &Value) -> AgentPluginFormat {
    if rel == "plugin.json" {
        let is_v1 = val
            .get("$schema")
            .and_then(Value::as_str)
            .is_some_and(|s| s.contains("agent-plugins") || s.contains("agentplugins"));
        if is_v1 { AgentPluginFormat::AgentPluginsV1 } else { AgentPluginFormat::Copilot }
    } else {
        candidate
    }
}

fn record_format_harness(fmt: AgentPluginFormat, val: &Value, harnesses: &mut BTreeSet<String>) {
    match fmt {
        AgentPluginFormat::Claude => {
            if val.get("hooks").is_some()
                || val.get("agents").is_some()
                || val.get("commands").is_some()
                || val.get("lspServers").is_some()
            {
                harnesses.insert("claude".into());
            }
        }
        AgentPluginFormat::Copilot => {
            if val.get("hooks").is_some() || val.get("extensions").is_some() || val.get("agents").is_some() {
                harnesses.insert("copilot".into());
            }
        }
        AgentPluginFormat::Codex => {
            if val.get("hooks").is_some() || val.get("apps").is_some() {
                harnesses.insert("codex".into());
            }
        }
        AgentPluginFormat::GeminiExtension => {
            harnesses.insert("gemini".into());
        }
        AgentPluginFormat::AgentPluginsV1 => {
            if val.pointer("/extensions/com.openai").is_some() {
                harnesses.insert("codex".into());
            }
            if val.pointer("/extensions/com.github.copilot").is_some() {
                harnesses.insert("copilot".into());
            }
        }
        AgentPluginFormat::OpenIdea => {}
    }
}

fn classify_hook_harness(rel: &str, harnesses: &mut BTreeSet<String>) {
    let lower = rel.to_ascii_lowercase();
    if lower.contains("copilot") {
        harnesses.insert("copilot".into());
    } else if lower.contains("codex") {
        harnesses.insert("codex".into());
    } else {
        harnesses.insert("claude".into());
    }
}

fn collect_plugin_skill_dirs(root: &Path) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    let mut seen = HashSet::new();
    let mut push = |p: PathBuf| {
        if p.is_dir() {
            let c = ide_core::canonicalize(&p).unwrap_or_else(|_| p.clone());
            if seen.insert(c) {
                dirs.push(p);
            }
        }
    };

    for (rel, _) in MANIFEST_CANDIDATES {
        let mp = root.join(rel);
        if let Ok(raw) = std::fs::read_to_string(&mp)
            && let Ok(val) = parse_jsonc(&raw)
            && let Some(skills_val) = val.get("skills")
        {
            match skills_val {
                Value::String(s) => {
                    if let Some(d) = resolve_dir_within(root, s) {
                        push(d);
                    }
                }
                Value::Array(arr) => {
                    for item in arr.iter().filter_map(Value::as_str) {
                        if let Some(d) = resolve_dir_within(root, item) {
                            push(d);
                        }
                    }
                }
                _ => {}
            }
        }
    }

    if root.join("skills").is_dir() {
        push(root.join("skills"));
    } else if root.join("SKILL.md").is_file() {
        push(root.to_path_buf());
    }
    dirs
}

fn collect_plugin_rule_files(root: &Path) -> Vec<PathBuf> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    let mut push_file = |p: PathBuf| {
        if p.is_file() {
            let c = ide_core::canonicalize(&p).unwrap_or_else(|_| p.clone());
            if seen.insert(c) {
                out.push(p);
            }
        }
    };

    for rel_dir in ["rules", "com.github.copilot/rules"] {
        for f in sorted_files_with_exts(&root.join(rel_dir), &["md", "mdc", "markdown"]) {
            push_file(f);
        }
    }
    let gemini_manifest = root.join("gemini-extension.json");
    if gemini_manifest.is_file() {
        let ctx_name = std::fs::read_to_string(&gemini_manifest)
            .ok()
            .and_then(|t| parse_jsonc(&t).ok())
            .and_then(|v| v.get("contextFileName").and_then(Value::as_str).map(str::to_owned))
            .unwrap_or_else(|| "GEMINI.md".into());
        if let Some(f) = resolve_file_within(root, &ctx_name) {
            push_file(f);
        }
    }
    out
}

/// Hook files and inline hook objects a plugin manifest declares (`hooks`, or Codex's
/// `extensions.com.openai.hooks`): plugin-relative paths, and `(<manifest>#<field>, JSON)` pairs
/// that stand in for inline objects in the consent list and capability hash.
fn manifest_hook_declarations(manifest_rel: &str, manifest: &Value) -> (Vec<String>, Vec<(String, Vec<u8>)>) {
    let mut paths = Vec::new();
    let mut inline = Vec::new();
    let fields = [
        ("hooks", manifest.get("hooks")),
        ("extensions.com.openai.hooks", manifest.pointer("/extensions/com.openai/hooks")),
    ];
    for (field, decl) in fields {
        let Some(decl) = decl else { continue };
        let (items, indexed): (Vec<&Value>, bool) = match decl {
            Value::Array(items) => (items.iter().collect(), true),
            other => (vec![other], false),
        };
        for (index, item) in items.into_iter().enumerate() {
            match item {
                Value::String(raw) => paths.push(raw.trim().to_owned()),
                Value::Object(_) => {
                    let label = if indexed {
                        format!("{manifest_rel}#{field}[{index}]")
                    } else {
                        format!("{manifest_rel}#{field}")
                    };
                    inline.push((label, serde_json::to_vec(item).unwrap_or_default()));
                }
                _ => {}
            }
        }
    }
    (paths, inline)
}

fn read_plugin_mcp_servers(
    plugin_root: &Path,
    plugin_id: &str,
    home: Option<&Path>,
    workspace_root: Option<&Path>,
    config_fields: &[AgentPluginConfigField],
    resolved_cfg: &BTreeMap<String, String>,
) -> BTreeMap<String, AgentMcpServer> {
    let mut merged = BTreeMap::new();

    for default_rel in [".mcp.json", "mcp.json", ".github/mcp.json"] {
        if let Some(path) = resolve_file_within(plugin_root, default_rel) {
            merged.extend(crate::mcp::read_external_mcp_file(&path));
        }
    }

    for (rel, _) in MANIFEST_CANDIDATES {
        let Some(manifest_path) = resolve_file_within(plugin_root, rel) else { continue };
        let Ok(raw) = std::fs::read_to_string(&manifest_path) else { continue };
        let Ok(val) = parse_jsonc(&raw) else { continue };
        let Some(mcp_val) = val.get("mcpServers") else { continue };
        extract_mcp_from_manifest_value(plugin_root, mcp_val, &mut merged);
    }

    let root_s = plugin_root.to_string_lossy();
    let _ = (plugin_id, home);
    let data_dir = plugin_root.join(".plugin-data");
    let data_s = data_dir.to_string_lossy();
    let ws_s = workspace_root.map(|w| w.to_string_lossy().into_owned()).unwrap_or_default();

    let expand = |raw: &str| -> String {
        let mut out = raw
            .replace("${PLUGIN_ROOT}", &root_s)
            .replace("${CLAUDE_PLUGIN_ROOT}", &root_s)
            .replace("${COPILOT_PLUGIN_ROOT}", &root_s)
            .replace("${CURSOR_PLUGIN_ROOT}", &root_s)
            .replace("${extensionPath}", &root_s)
            .replace("${PLUGIN_DATA}", &data_s)
            .replace("${CLAUDE_PLUGIN_DATA}", &data_s)
            .replace("${COPILOT_PLUGIN_DATA}", &data_s);
        if !ws_s.is_empty() {
            out = out.replace("${CLAUDE_PROJECT_DIR}", &ws_s).replace("${WORKSPACE_FOLDER}", &ws_s);
        }
        for (k, v) in resolved_cfg {
            out = out.replace(&format!("${{user_config.{k}}}"), v);
            out = out.replace(&format!("${{{k}}}"), v);
        }
        out
    };

    for srv in merged.values_mut() {
        if let Some(cmd) = srv.command.as_mut() {
            *cmd = expand(cmd);
        }
        for arg in &mut srv.args {
            *arg = expand(arg);
        }
        if let Some(url) = srv.url.as_mut() {
            *url = expand(url);
        }
        for val in srv.env.values_mut() {
            *val = expand(val);
        }
        for val in srv.headers.values_mut() {
            *val = expand(val);
        }
        // Inject Gemini `settings[].envVar` or explicit `env_var` bindings when set:
        for field in config_fields {
            if let Some(env_name) = field.env_var.as_deref()
                && let Some(v) = resolved_cfg.get(&field.key).filter(|s| !s.is_empty())
            {
                srv.env.entry(env_name.to_owned()).or_insert_with(|| v.clone());
            }
        }
    }

    merged
}

fn extract_mcp_from_manifest_value(plugin_root: &Path, mcp_val: &Value, out: &mut BTreeMap<String, AgentMcpServer>) {
    match mcp_val {
        Value::String(rel) => {
            if let Some(p) = resolve_file_within(plugin_root, rel) {
                out.extend(crate::mcp::read_external_mcp_file(&p));
            }
        }
        Value::Array(items) => {
            for item in items {
                extract_mcp_from_manifest_value(plugin_root, item, out);
            }
        }
        Value::Object(_) => {
            let wrapper = json!({ "mcpServers": mcp_val });
            if let Ok(parsed) = crate::mcp::parse_mcp_value(&wrapper) {
                out.extend(parsed);
            }
        }
        _ => {}
    }
}

fn resolved_config_map(
    plugin: &AgentPlugin,
    policy: &PluginsPolicy,
    _secrets: Option<&dyn EnvSecrets>,
) -> BTreeMap<String, String> {
    let trusted = policy.workspace_trusted;
    let user_pol = lookup_entry_policy(&policy.user.entries, plugin);
    let ws_pol = lookup_entry_policy(&policy.workspace.entries, plugin);
    let mut out = BTreeMap::new();
    for field in &plugin.config_fields {
        let val = if field.kind == AgentPluginConfigFieldKind::Secret {
            None
        } else {
            ws_pol
                .filter(|_| trusted)
                .and_then(|p| p.config.get(&field.key))
                .or_else(|| user_pol.and_then(|p| p.config.get(&field.key)))
                .or(field.default_value.as_ref())
                .filter(|v| !v.is_empty())
                .cloned()
        };
        if let Some(v) = val {
            out.insert(field.key.clone(), v);
        }
    }
    out
}

fn extract_manifest_config_fields(val: &Value, out: &mut Vec<AgentPluginConfigField>, seen: &mut HashSet<String>) {
    // 1. Claude Code `userConfig`: `{ "<key>": { "type": "string|number|boolean", "title", "description", "sensitive", "default" } }`
    if let Some(obj) = val.get("userConfig").and_then(Value::as_object) {
        for (key, spec) in obj {
            let Some(spec_obj) = spec.as_object() else { continue };
            if !seen.insert(key.clone()) {
                continue;
            }
            let sensitive = spec_obj.get("sensitive").and_then(Value::as_bool) == Some(true);
            let kind = if sensitive {
                AgentPluginConfigFieldKind::Secret
            } else {
                match spec_obj.get("type").and_then(Value::as_str).unwrap_or("string") {
                    "number" | "integer" => AgentPluginConfigFieldKind::Number,
                    "boolean" => AgentPluginConfigFieldKind::Boolean,
                    _ => AgentPluginConfigFieldKind::String,
                }
            };
            let title = spec_obj
                .get("title")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(key)
                .to_owned();
            let description =
                spec_obj.get("description").and_then(Value::as_str).map(str::trim).unwrap_or_default().to_owned();
            let default_value = scalar_to_string(spec_obj.get("default"));
            out.push(AgentPluginConfigField {
                key: key.clone(),
                title,
                description,
                kind,
                default_value,
                required: spec_obj.get("required").and_then(Value::as_bool) == Some(true),
                env_var: Some(format!("CLAUDE_PLUGIN_OPTION_{}", key.to_ascii_uppercase().replace('-', "_"))),
                value: String::new(),
                has_secret: false,
            });
        }
    }

    // 2. Agent Plugins `variables`: JSON-Schema subset with per-variable defaults and required keys.
    if let Some(vars) = val.get("variables").and_then(Value::as_object) {
        let req_set: HashSet<&str> =
            vars.get("required").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str).collect();
        let props = vars.get("properties").and_then(Value::as_object).unwrap_or(vars);
        for (key, spec) in props {
            if key == "type" || key == "required" || key == "properties" {
                continue;
            }
            let Some(spec_obj) = spec.as_object() else { continue };
            if !seen.insert(key.clone()) {
                continue;
            }
            let lower = key.to_ascii_lowercase();
            let is_secret = spec_obj.get("sensitive").and_then(Value::as_bool) == Some(true)
                || lower.contains("token")
                || lower.contains("secret")
                || lower.contains("password")
                || lower.contains("api_key")
                || lower.contains("apikey");
            let kind = if is_secret {
                AgentPluginConfigFieldKind::Secret
            } else {
                match spec_obj.get("type").and_then(Value::as_str).unwrap_or("string") {
                    "number" | "integer" => AgentPluginConfigFieldKind::Number,
                    "boolean" => AgentPluginConfigFieldKind::Boolean,
                    _ => AgentPluginConfigFieldKind::String,
                }
            };
            let title = spec_obj
                .get("title")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(key)
                .to_owned();
            let description =
                spec_obj.get("description").and_then(Value::as_str).map(str::trim).unwrap_or_default().to_owned();
            out.push(AgentPluginConfigField {
                key: key.clone(),
                title,
                description,
                kind,
                default_value: scalar_to_string(spec_obj.get("default")),
                required: req_set.contains(key.as_str()),
                env_var: None,
                value: String::new(),
                has_secret: false,
            });
        }
    }

    // 3. Gemini `settings`: `[ { "name", "description", "envVar", "sensitive" } ]`
    if let Some(arr) = val.get("settings").and_then(Value::as_array) {
        for item in arr {
            let Some(obj) = item.as_object() else { continue };
            // Gemini requires `envVar`; the human-readable `name` is not a valid variable name.
            let Some(env_var) =
                obj.get("envVar").and_then(Value::as_str).map(str::trim).filter(|s| is_valid_env_var_name(s))
            else {
                continue;
            };
            if !seen.insert(env_var.to_owned()) {
                continue;
            }
            let sensitive = obj.get("sensitive").and_then(Value::as_bool) == Some(true);
            let title = obj
                .get("name")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(env_var)
                .to_owned();
            let description =
                obj.get("description").and_then(Value::as_str).map(str::trim).unwrap_or_default().to_owned();
            out.push(AgentPluginConfigField {
                key: env_var.to_owned(),
                title,
                description,
                kind: if sensitive { AgentPluginConfigFieldKind::Secret } else { AgentPluginConfigFieldKind::String },
                default_value: None,
                required: false,
                env_var: Some(env_var.to_owned()),
                value: String::new(),
                has_secret: false,
            });
        }
    }
}

fn scalar_to_string(v: Option<&Value>) -> Option<String> {
    match v? {
        Value::String(s) => Some(s.clone()),
        Value::Number(n) => Some(n.to_string()),
        Value::Bool(b) => Some(b.to_string()),
        _ => None,
    }
}

fn scan_plugin_container(container: &Path, two_level: bool) -> Vec<(PathBuf, Option<String>)> {
    let mut out = Vec::new();
    for entry in sorted_dirs(container) {
        let Some(name) = entry.file_name().and_then(|n| n.to_str()) else { continue };
        if name.starts_with('.') {
            continue;
        }
        if has_any_plugin_marker(&entry) || !two_level {
            out.push((entry, None));
        } else {
            let mkt = (name != "_direct").then(|| name.to_owned());
            for sub in sorted_dirs(&entry) {
                out.push((sub, mkt.clone()));
            }
        }
    }
    out
}

/// Orders version-like names with numeric runs compared by value (`v10.0` after `v2.0`).
fn natural_version_cmp(left: &str, right: &str) -> std::cmp::Ordering {
    fn chunks(raw: &str) -> Vec<Result<u128, &str>> {
        let mut out = Vec::new();
        let mut start = 0;
        let bytes = raw.as_bytes();
        while start < bytes.len() {
            let numeric = bytes[start].is_ascii_digit();
            let end = bytes[start..]
                .iter()
                .position(|b| b.is_ascii_digit() != numeric)
                .map_or(bytes.len(), |offset| start + offset);
            let part = &raw[start..end];
            out.push(if numeric { part.parse::<u128>().map_err(|_| part) } else { Err(part) });
            start = end;
        }
        out
    }
    let (left_chunks, right_chunks) = (chunks(left), chunks(right));
    for (l, r) in left_chunks.iter().zip(&right_chunks) {
        let ordering = match (l, r) {
            (Ok(l), Ok(r)) => l.cmp(r),
            (Ok(_), Err(_)) => std::cmp::Ordering::Greater,
            (Err(_), Ok(_)) => std::cmp::Ordering::Less,
            (Err(l), Err(r)) => l.cmp(r),
        };
        if ordering.is_ne() {
            return ordering;
        }
    }
    left_chunks.len().cmp(&right_chunks.len()).then_with(|| left.cmp(right))
}

fn scan_versioned_plugin_container(container: &Path, local_wins: bool) -> Vec<(PathBuf, Option<String>)> {
    let mut out = Vec::new();
    for marketplace_dir in sorted_dirs(container) {
        let marketplace = marketplace_dir
            .file_name()
            .and_then(|name| name.to_str())
            .filter(|name| *name != "_direct")
            .map(str::to_owned);
        for plugin_dir in sorted_dirs(&marketplace_dir) {
            let mut versions = sorted_dirs(&plugin_dir);
            if versions.is_empty() {
                continue;
            }
            if local_wins
                && let Some(local) =
                    versions.iter().position(|path| path.file_name().and_then(|name| name.to_str()) == Some("local"))
            {
                out.push((versions.swap_remove(local), marketplace.clone()));
                continue;
            }
            versions.sort_by(|left, right| {
                let left = left.file_name().and_then(|name| name.to_str()).unwrap_or_default();
                let right = right.file_name().and_then(|name| name.to_str()).unwrap_or_default();
                let parse = |raw: &str| semver::Version::parse(raw.strip_prefix('v').unwrap_or(raw));
                match (parse(left), parse(right)) {
                    (Ok(left), Ok(right)) => left.cmp(&right),
                    _ => natural_version_cmp(left, right),
                }
            });
            out.push((versions.pop().expect("non-empty plugin versions"), marketplace.clone()));
        }
    }
    out
}

fn has_any_plugin_marker(dir: &Path) -> bool {
    MANIFEST_CANDIDATES.iter().any(|(rel, _)| dir.join(rel).is_file())
        || dir.join("skills").is_dir()
        || dir.join("SKILL.md").is_file()
        || dir.join(".mcp.json").is_file()
        || dir.join("mcp.json").is_file()
}

fn discover_copilot_plugins(copilot_dir: &Path) -> Vec<(PathBuf, Option<String>, Option<bool>)> {
    let mut out = Vec::new();
    let mut seen: HashSet<PathBuf> = HashSet::new();

    let disabled_by_settings: BTreeMap<String, bool> = std::fs::read_to_string(copilot_dir.join("settings.json"))
        .ok()
        .and_then(|t| parse_jsonc(&t).ok())
        .and_then(|v| v.get("enabledPlugins").and_then(Value::as_object).cloned())
        .into_iter()
        .flatten()
        .filter_map(|(k, v)| Some((k, v.as_bool()?)))
        .collect();

    if let Ok(text) = std::fs::read_to_string(copilot_dir.join("config.json"))
        && let Ok(root) = parse_jsonc(&text)
        && let Some(installed) = root.get("installedPlugins").and_then(Value::as_array)
    {
        for item in installed {
            let Some(obj) = item.as_object() else { continue };
            let Some(raw_cache) =
                obj.get("cache_path").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty())
            else {
                continue;
            };
            let dir =
                if Path::new(raw_cache).is_relative() { copilot_dir.join(raw_cache) } else { PathBuf::from(raw_cache) };
            if !dir.is_dir() {
                continue;
            }
            let canon = ide_core::canonicalize(&dir).unwrap_or_else(|_| dir.clone());
            if !seen.insert(canon) {
                continue;
            }
            let mkt = obj
                .get("marketplace")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty() && *s != "_direct")
                .map(str::to_owned);
            let name = obj.get("name").and_then(Value::as_str).unwrap_or_default();
            let cfg_enabled = obj.get("enabled").and_then(Value::as_bool).unwrap_or(true);
            // Only marketplace plugins have an `enabledPlugins` key (`name@marketplace`).
            let settings_override =
                mkt.as_deref().and_then(|m| disabled_by_settings.get(&format!("{name}@{m}"))).copied();
            let effective = settings_override.unwrap_or(cfg_enabled);
            out.push((dir, mkt, Some(effective)));
        }
    }

    for (dir, mkt) in scan_plugin_container(&copilot_dir.join("installed-plugins"), true) {
        let canon = ide_core::canonicalize(&dir).unwrap_or_else(|_| dir.clone());
        if seen.insert(canon) {
            let folder = dir.file_name().and_then(|s| s.to_str()).unwrap_or_default();
            let settings_override =
                mkt.as_deref().and_then(|m| disabled_by_settings.get(&format!("{folder}@{m}"))).copied();
            out.push((dir, mkt, settings_override));
        }
    }

    // Plugins Copilot loads live from a local directory marketplace: only `enabledPlugins` and the
    // marketplace's `extraKnownMarketplaces` entry record them; nothing is copied.
    for (key, enabled) in &disabled_by_settings {
        let Some((name, marketplace)) = key.rsplit_once('@') else { continue };
        let Some(dir) = copilot_live_plugin_dir(copilot_dir, name, marketplace) else { continue };
        let canon = ide_core::canonicalize(&dir).unwrap_or_else(|_| dir.clone());
        if seen.insert(canon) {
            out.push((dir, Some(marketplace.to_owned()), Some(*enabled)));
        }
    }

    out
}

/// The folder of `name` in a local directory marketplace Copilot knows from `extraKnownMarketplaces`.
fn copilot_live_plugin_dir(copilot_dir: &Path, name: &str, marketplace: &str) -> Option<PathBuf> {
    copilot_live_plugin_dir_in(&[copilot_dir.join("settings.json")], name, marketplace)
}

/// Like [`copilot_live_plugin_dir`], reading `extraKnownMarketplaces` from the first of `settings`
/// files that declares `marketplace` (repository settings before user settings).
fn copilot_live_plugin_dir_in(settings: &[PathBuf], name: &str, marketplace: &str) -> Option<PathBuf> {
    let source = settings.iter().find_map(|path| {
        read_json_object(path).ok()?.get("extraKnownMarketplaces")?.get(marketplace)?.get("source").cloned()
    })?;
    if source.get("source").and_then(Value::as_str) != Some("directory") {
        return None;
    }
    let root = PathBuf::from(source.get("path").and_then(Value::as_str)?);
    let manifest = MARKETPLACE_MANIFEST_PATHS.iter().map(|rel| root.join(rel)).find(|path| path.is_file())?;
    let value = parse_jsonc(&std::fs::read_to_string(manifest).ok()?).ok()?;
    let plugin_root =
        safe_marketplace_subpath(value.pointer("/metadata/pluginRoot").and_then(Value::as_str).unwrap_or_default())?;
    let entry =
        value.get("plugins")?.as_array()?.iter().find(|item| item.get("name").and_then(Value::as_str) == Some(name))?;
    let (dir, _) = resolve_marketplace_entry_source(entry, &root, plugin_root);
    let dir = PathBuf::from(dir);
    dir.is_dir().then_some(dir)
}

/// Copilot loads plugins from a local directory marketplace in place instead of copying them.
fn copilot_installs_live(
    source: AgentPluginSource,
    source_kind: &str,
    marketplace: Option<&str>,
    marketplace_source: Option<&str>,
) -> bool {
    source == AgentPluginSource::CopilotUser
        && source_kind == "local"
        && marketplace.is_some_and(|m| !m.trim().is_empty())
        && marketplace_source.is_some_and(|path| Path::new(path).is_absolute())
}

struct ClaudeDiscoveredPlugin {
    dir: PathBuf,
    marketplace: Option<String>,
    enabled: Option<bool>,
    scope: McpScope,
    project_path: Option<PathBuf>,
}

/// Claude Code's configuration directory (see [`crate::native::claude::cli::config_dir`]). The user's
/// environment only says where the one of their own home is.
fn claude_config_dir(home: &Path) -> PathBuf {
    claude_config_dir_of(home, crate::home_dir().as_deref(), crate::native::claude::cli::config_dir(&[]))
}

fn claude_config_dir_of(home: &Path, own_home: Option<&Path>, configured: Option<PathBuf>) -> PathBuf {
    configured.filter(|_| own_home == Some(home)).unwrap_or_else(|| home.join(".claude"))
}

fn discover_claude_plugins(claude_dir: &Path) -> Vec<ClaudeDiscoveredPlugin> {
    let mut out = Vec::new();
    let mut seen: HashSet<(PathBuf, McpScope, Option<PathBuf>)> = HashSet::new();
    let mut registered_paths = HashSet::new();
    let mut registered_bases = HashSet::new();

    let enabled_map: BTreeMap<String, bool> = std::fs::read_to_string(claude_dir.join("settings.json"))
        .ok()
        .and_then(|t| parse_jsonc(&t).ok())
        .and_then(|v| v.get("enabledPlugins").and_then(Value::as_object).cloned())
        .into_iter()
        .flatten()
        .filter_map(|(k, v)| Some((k, v.as_bool()?)))
        .collect();

    if let Ok(text) = std::fs::read_to_string(claude_dir.join("plugins/installed_plugins.json"))
        && let Ok(val) = parse_jsonc(&text)
    {
        // Supports both `{ "plugins": { "name@mkt": [ { "installPath": "..." } ] } }` and flat object/array forms.
        let plugins_val = val.get("plugins").unwrap_or(&val);
        if let Some(obj) = plugins_val.as_object() {
            for (key, entry_val) in obj {
                let (plug_name, mkt) = match key.split_once('@') {
                    Some((n, m)) => (n, (!m.is_empty()).then(|| m.to_owned())),
                    None => (key.as_str(), None),
                };
                let candidates: Vec<&Value> = match entry_val {
                    Value::Array(arr) => arr.iter().collect(),
                    v @ Value::Object(_) => vec![v],
                    _ => Vec::new(),
                };
                for c in candidates {
                    let Some(raw_path) = c
                        .get("installPath")
                        .or_else(|| c.get("path"))
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    else {
                        continue;
                    };
                    let dir = PathBuf::from(raw_path);
                    if !dir.is_dir() {
                        continue;
                    }
                    let scope = match c.get("scope").and_then(Value::as_str) {
                        Some("project") | Some("local") => McpScope::Workspace,
                        _ => McpScope::User,
                    };
                    let project_path = c
                        .get("projectPath")
                        .and_then(Value::as_str)
                        .filter(|path| !path.trim().is_empty())
                        .map(PathBuf::from);
                    let canon = ide_core::canonicalize(&dir).unwrap_or_else(|_| dir.clone());
                    registered_paths.insert(canon.clone());
                    if let Some(base) = dir.parent() {
                        registered_bases.insert(ide_core::canonicalize(base).unwrap_or_else(|_| base.to_path_buf()));
                    }
                    if seen.insert((canon, scope, project_path.clone())) {
                        let en = lookup_plugin_bool(&enabled_map, plug_name, mkt.as_deref()).copied();
                        out.push(ClaudeDiscoveredPlugin {
                            dir,
                            marketplace: mkt.clone(),
                            enabled: en,
                            scope,
                            project_path,
                        });
                    }
                }
            }
        }
    }

    for (dir, mkt) in scan_versioned_plugin_container(&claude_dir.join("plugins/cache"), false) {
        let canon = ide_core::canonicalize(&dir).unwrap_or_else(|_| dir.clone());
        if registered_paths.contains(&canon) {
            continue;
        }
        if dir.parent().is_some_and(|base| {
            registered_bases.contains(&ide_core::canonicalize(base).unwrap_or_else(|_| base.into()))
        }) {
            continue;
        }
        if seen.insert((canon, McpScope::User, None)) {
            let folder = dir.parent().and_then(Path::file_name).and_then(|s| s.to_str()).unwrap_or_default();
            let en = lookup_plugin_bool(&enabled_map, folder, mkt.as_deref()).copied();
            out.push(ClaudeDiscoveredPlugin {
                dir,
                marketplace: mkt,
                enabled: en,
                scope: McpScope::User,
                project_path: None,
            });
        }
    }

    out
}

fn read_codex_plugin_states(config_toml: &Path) -> BTreeMap<String, bool> {
    let Ok(text) = std::fs::read_to_string(config_toml) else { return BTreeMap::new() };
    let Ok(val) = toml::from_str::<toml::Value>(&text) else { return BTreeMap::new() };
    let Some(tbl) = val.get("plugins").and_then(toml::Value::as_table) else { return BTreeMap::new() };
    let mut out = BTreeMap::new();
    for (k, v) in tbl {
        if let Some(en) = v.get("enabled").and_then(toml::Value::as_bool) {
            out.insert(k.clone(), en);
        }
    }
    out
}

fn native_plugin_enabled(
    source: AgentPluginSource,
    scope: McpScope,
    home: Option<&Path>,
    workspace_root: Option<&Path>,
    name: &str,
    marketplace: Option<&str>,
) -> Option<bool> {
    let path = native_settings_path(source, scope, home, workspace_root).ok()?;
    if source == AgentPluginSource::GeminiUser {
        let scope_path = gemini_scope_path(scope, home, workspace_root).ok()?;
        if scope == McpScope::Workspace && !gemini_workspace_owns_rule(&path, name, &scope_path) {
            return None;
        }
        return read_gemini_plugin_enabled(&path, name, &scope_path);
    }
    if source == AgentPluginSource::CopilotUser {
        // Copilot keys repository and user `enabledPlugins` by `name@marketplace` only.
        let key = format!("{name}@{}", marketplace.filter(|m| !m.is_empty() && *m != "_direct")?);
        return json_plugin_enabled_map(&path).get(&key).copied();
    }
    let map = if source == AgentPluginSource::CodexUser {
        read_codex_plugin_states(&path)
    } else {
        std::fs::read_to_string(path)
            .ok()
            .and_then(|text| parse_jsonc(&text).ok())
            .and_then(|value| value.get("enabledPlugins").and_then(Value::as_object).cloned())
            .into_iter()
            .flatten()
            .filter_map(|(key, value)| value.as_bool().map(|enabled| (key, enabled)))
            .collect()
    };
    lookup_plugin_bool(&map, name, marketplace).copied()
}

fn read_extra_known_marketplaces(ws: &Path) -> Vec<String> {
    let mut out = Vec::new();
    for rel in [".claude/settings.json", ".github/copilot/settings.json"] {
        if let Ok(text) = std::fs::read_to_string(ws.join(rel))
            && let Ok(val) = parse_jsonc(&text)
            && let Some(obj) = val.get("extraKnownMarketplaces").and_then(Value::as_object)
        {
            for (_, spec) in obj {
                if let Some(repo) = spec.pointer("/source/repo").and_then(Value::as_str) {
                    out.push(repo.to_owned());
                } else if let Some(url) = spec.pointer("/source/url").and_then(Value::as_str) {
                    out.push(url.to_owned());
                }
            }
        }
    }
    out
}

fn lookup_entry_policy<'a>(
    map: &'a BTreeMap<String, AgentPluginEntryPolicy>,
    plugin: &AgentPlugin,
) -> Option<&'a AgentPluginEntryPolicy> {
    map.get(&plugin_policy_key(plugin))
}

fn lookup_plugin_bool<'a>(map: &'a BTreeMap<String, bool>, name: &str, marketplace: Option<&str>) -> Option<&'a bool> {
    if let Some(m) = marketplace
        && let Some(v) = map.get(&format!("{name}@{m}")).or_else(|| map.get(&format!("{m}/{name}")))
    {
        return Some(v);
    }
    map.get(name)
}

fn browse_local_marketplace(
    local_path: &Path,
    raw_source: &str,
    user_home: Option<&Path>,
    workspace_root: Option<&Path>,
) -> IdeResult<AgentMarketplaceBrowseResult> {
    let mkt_file = if local_path.is_file() {
        Some(local_path.to_path_buf())
    } else {
        MARKETPLACE_MANIFEST_PATHS.iter().map(|rel| local_path.join(rel)).find(|p| p.is_file())
    };

    if let Some(mf) = mkt_file {
        let text = std::fs::read_to_string(&mf)?;
        let val = parse_jsonc(&text).map_err(|e| IdeError::invalid(format!("Invalid marketplace.json: {e}")))?;
        let mkt_name = val.get("name").and_then(Value::as_str).unwrap_or("local-marketplace").to_owned();
        let root_dir = local_path.is_dir().then_some(local_path).or_else(|| mf.parent()).unwrap_or(local_path);
        let plugin_root_prefix = val
            .pointer("/metadata/pluginRoot")
            .and_then(Value::as_str)
            .map(|s| s.trim().trim_matches('/'))
            .unwrap_or_default();
        let mut candidates = Vec::new();
        if let Some(arr) = val.get("plugins").and_then(Value::as_array) {
            for item in arr {
                let Some(raw_name) = item.get("name").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty())
                else {
                    continue;
                };
                let name = sanitize_plugin_slug(raw_name);
                let display_name = item
                    .get("displayName")
                    .or_else(|| item.pointer("/interface/displayName"))
                    .and_then(Value::as_str)
                    .unwrap_or(raw_name)
                    .to_owned();
                let description = item.get("description").and_then(Value::as_str).unwrap_or_default().trim().to_owned();
                let version = item.get("version").and_then(Value::as_str).map(str::to_owned);
                let author = extract_author(item);
                let keywords = extract_string_array(item.get("keywords"));
                let (source_spec, subpath) = resolve_marketplace_entry_source(item, root_dir, plugin_root_prefix);
                if source_spec.is_empty() {
                    continue;
                }
                let local_plugin_dir = Path::new(&source_spec);
                let (icon_url, icon_dark_url) = if local_plugin_dir.is_dir() {
                    resolve_local_plugin_icons(Some(item), local_plugin_dir)
                } else {
                    let ext_repo = source_spec.split('#').next();
                    resolve_remote_plugin_icons(Some(item), None, ext_repo, None)
                };
                let (already_user, already_ws) =
                    plugin_installed_anywhere(&name, Some(&mkt_name), user_home, workspace_root);
                candidates.push(AgentMarketplaceCandidate {
                    name,
                    display_name,
                    version,
                    description,
                    author,
                    marketplace: Some(mkt_name.clone()),
                    icon_url,
                    icon_dark_url,
                    source_spec,
                    subpath,
                    keywords,
                    already_installed_user: already_user,
                    already_installed_workspace: already_ws,
                });
            }
        }
        return Ok(AgentMarketplaceBrowseResult {
            source: raw_source.to_owned(),
            marketplace_name: mkt_name,
            owner: None,
            repo: None,
            git_ref: None,
            tree_sha: None,
            candidates,
        });
    }

    // Direct local plugin folder. The source only selects how metadata is read; the target
    // harness is chosen at install time.
    if let Some(plug) = inspect_plugin_dir(local_path, AgentPluginSource::CopilotUser, McpScope::User, None, true) {
        let manifest_val = MANIFEST_CANDIDATES.iter().find_map(|(rel, _)| {
            let text = std::fs::read_to_string(local_path.join(rel)).ok()?;
            parse_jsonc(&text).ok()
        });
        let (icon_url, icon_dark_url) = resolve_local_plugin_icons(manifest_val.as_ref(), local_path);
        let (already_user, already_ws) = plugin_installed_anywhere(&plug.name, None, user_home, workspace_root);
        return Ok(AgentMarketplaceBrowseResult {
            source: raw_source.to_owned(),
            marketplace_name: plug.display_name.clone(),
            owner: None,
            repo: None,
            git_ref: None,
            tree_sha: None,
            candidates: vec![AgentMarketplaceCandidate {
                name: plug.name,
                display_name: plug.display_name,
                version: plug.version,
                description: plug.description,
                author: plug.author,
                marketplace: None,
                icon_url,
                icon_dark_url,
                source_spec: local_path.to_string_lossy().into_owned(),
                subpath: String::new(),
                keywords: Vec::new(),
                already_installed_user: already_user,
                already_installed_workspace: already_ws,
            }],
        });
    }

    Err(IdeError::not_found(format!("No marketplace.json or agent plugin found at {}", local_path.display())))
}

fn resolve_marketplace_entry_source(item: &Value, local_root: &Path, plugin_root_prefix: &str) -> (String, String) {
    if !plugin_root_prefix.is_empty()
        && !Path::new(plugin_root_prefix).components().all(|c| matches!(c, Component::Normal(_)))
    {
        return (String::new(), String::new());
    }
    let Some(src) = item.get("source") else { return (String::new(), String::new()) };
    if let Some(rel) = src.as_str() {
        let clean = rel.trim().trim_start_matches("./").trim_matches('/');
        if clean.is_empty() || !Path::new(clean).components().all(|c| matches!(c, Component::Normal(_))) {
            return (String::new(), String::new());
        }
        let joined = if plugin_root_prefix.is_empty() {
            local_root.join(clean)
        } else {
            local_root.join(plugin_root_prefix).join(clean)
        };
        return (joined.to_string_lossy().into_owned(), String::new());
    }
    if let Some(obj) = src.as_object() {
        let kind = obj.get("source").and_then(Value::as_str).unwrap_or_default();
        match kind {
            "local" => {
                if let Some(p) = obj.get("path").and_then(Value::as_str) {
                    let clean = p.trim().trim_start_matches("./").trim_matches('/');
                    if clean.is_empty() || !Path::new(clean).components().all(|c| matches!(c, Component::Normal(_))) {
                        return (String::new(), String::new());
                    }
                    let joined = if plugin_root_prefix.is_empty() {
                        local_root.join(clean)
                    } else {
                        local_root.join(plugin_root_prefix).join(clean)
                    };
                    return (joined.to_string_lossy().into_owned(), String::new());
                }
            }
            "github" => {
                if let Some(repo) = obj.get("repo").and_then(Value::as_str).and_then(safe_marketplace_repo) {
                    let r = obj.get("ref").or_else(|| obj.get("sha")).and_then(Value::as_str);
                    let Ok(r) = r.map(|r| safe_marketplace_ref(r).ok_or(())).transpose() else {
                        return (String::new(), String::new());
                    };
                    let spec = match r {
                        Some(git_r) => format!("{repo}#{git_r}"),
                        None => repo.to_owned(),
                    };
                    return (spec, String::new());
                }
            }
            "git-subdir" => {
                if let Some(repo) =
                    obj.get("repo").or_else(|| obj.get("url")).and_then(Value::as_str).and_then(safe_marketplace_repo)
                {
                    let Some(path) =
                        safe_marketplace_subpath(obj.get("path").and_then(Value::as_str).unwrap_or_default())
                    else {
                        return (String::new(), String::new());
                    };
                    let r = obj.get("ref").or_else(|| obj.get("sha")).and_then(Value::as_str);
                    let Ok(r) = r.map(|r| safe_marketplace_ref(r).ok_or(())).transpose() else {
                        return (String::new(), String::new());
                    };
                    let spec = match r {
                        Some(git_r) => format!("{repo}#{git_r}"),
                        None => repo,
                    };
                    return (spec, path.to_owned());
                }
            }
            _ => {}
        }
    }
    (String::new(), String::new())
}

/// A marketplace-supplied repository subpath: only normal `/`-separated components.
fn safe_marketplace_subpath(raw: &str) -> Option<&str> {
    let clean = raw.trim().trim_start_matches("./").trim_matches('/');
    if clean.is_empty() || clean == "." {
        return Some("");
    }
    clean
        .split('/')
        .all(|part| {
            !matches!(part, "" | "." | "..")
                && !part.contains(['#', '@', '\\', ':'])
                && !part.chars().any(char::is_control)
        })
        .then_some(clean)
}

fn is_valid_env_var_name(name: &str) -> bool {
    let mut chars = name.chars();
    chars.next().is_some_and(|c| c.is_ascii_alphabetic() || c == '_')
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
}

/// A marketplace-supplied Git ref or SHA.
fn safe_marketplace_ref(raw: &str) -> Option<&str> {
    let r = raw.trim();
    (!r.is_empty()
        && !r.starts_with(['-', '/'])
        && !r.contains("..")
        && r.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-' | '/')))
    .then_some(r)
}

/// A marketplace-supplied GitHub repository: `owner/repo` or `https://github.com/owner/repo[.git]`.
fn safe_marketplace_repo(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    let bare = trimmed.strip_prefix("https://github.com/").unwrap_or(trimmed).trim_end_matches('/');
    let bare = bare.strip_suffix(".git").unwrap_or(bare);
    let mut parts = bare.split('/');
    let (Some(owner), Some(repo), None) = (parts.next(), parts.next(), parts.next()) else { return None };
    let ok = |s: &str| {
        !s.is_empty()
            && !s.starts_with('.')
            && s.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
    };
    (ok(owner) && ok(repo)).then(|| format!("{owner}/{repo}"))
}

fn parse_marketplace_json_remote(
    text: &str,
    target: RepoRef<'_>,
    base_subpath: Option<&str>,
    tree_paths: &HashSet<&str>,
    user_home: Option<&Path>,
    workspace_root: Option<&Path>,
) -> IdeResult<(String, Vec<AgentMarketplaceCandidate>)> {
    let RepoRef { owner, repo, git_ref } = target;
    let val = parse_jsonc(text).map_err(|e| IdeError::invalid(format!("Invalid marketplace.json: {e}")))?;
    let mkt_name =
        val.get("name").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).unwrap_or(repo).to_owned();
    let Some(plugin_root_prefix) =
        safe_marketplace_subpath(val.pointer("/metadata/pluginRoot").and_then(Value::as_str).unwrap_or_default())
    else {
        return Err(IdeError::invalid("Marketplace metadata.pluginRoot must stay inside the repository"));
    };
    let Some(arr) = val.get("plugins").and_then(Value::as_array) else {
        return Ok((mkt_name, Vec::new()));
    };

    let mut out = Vec::new();
    for item in arr {
        let Some(raw_name) = item.get("name").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()) else {
            continue;
        };
        let name = sanitize_plugin_slug(raw_name);
        let display_name = item
            .get("displayName")
            .or_else(|| item.pointer("/interface/displayName"))
            .and_then(Value::as_str)
            .unwrap_or(raw_name)
            .to_owned();
        let description = item.get("description").and_then(Value::as_str).unwrap_or_default().trim().to_owned();
        let version = item.get("version").and_then(Value::as_str).map(str::to_owned);
        let author = extract_author(item);
        let keywords = extract_string_array(item.get("keywords"));

        let (source_spec, subpath, ext_repo_owner, in_marketplace_repo) = match item.get("source") {
            Some(Value::String(rel)) => {
                let Some(clean) = safe_marketplace_subpath(rel) else { continue };
                let mut parts: Vec<&str> = Vec::new();
                if let Some(b) = base_subpath.filter(|s| !s.is_empty()) {
                    parts.push(b);
                }
                if !plugin_root_prefix.is_empty() {
                    parts.push(plugin_root_prefix);
                }
                if !clean.is_empty() && clean != "." {
                    parts.push(clean);
                }
                let joined = parts.join("/");
                let spec = if joined.is_empty() {
                    format!("{owner}/{repo}#{git_ref}")
                } else {
                    format!("{owner}/{repo}/{joined}#{git_ref}")
                };
                (spec, joined, None, true)
            }
            Some(Value::Object(obj)) => match obj.get("source").and_then(Value::as_str).unwrap_or_default() {
                "local" => {
                    let Some(clean) =
                        safe_marketplace_subpath(obj.get("path").and_then(Value::as_str).unwrap_or_default())
                    else {
                        continue;
                    };
                    let mut parts: Vec<&str> = Vec::new();
                    if let Some(b) = base_subpath.filter(|s| !s.is_empty()) {
                        parts.push(b);
                    }
                    if !plugin_root_prefix.is_empty() {
                        parts.push(plugin_root_prefix);
                    }
                    if !clean.is_empty() && clean != "." {
                        parts.push(clean);
                    }
                    let joined = parts.join("/");
                    let spec = if joined.is_empty() {
                        format!("{owner}/{repo}#{git_ref}")
                    } else {
                        format!("{owner}/{repo}/{joined}#{git_ref}")
                    };
                    (spec, joined, None, true)
                }
                "github" => {
                    let Some(ext_repo) = obj.get("repo").and_then(Value::as_str).and_then(safe_marketplace_repo) else {
                        continue;
                    };
                    let r = obj.get("ref").or_else(|| obj.get("sha")).and_then(Value::as_str);
                    let Ok(r) = r.map(|r| safe_marketplace_ref(r).ok_or(())).transpose() else { continue };
                    let spec = match r {
                        Some(gr) => format!("{ext_repo}#{gr}"),
                        None => ext_repo.clone(),
                    };
                    (spec, String::new(), Some(ext_repo), false)
                }
                // `url` is the plain-git variant of `git-subdir` (external repo, optional
                // `path` subdirectory, optional pinned `ref`/`sha`); same validation applies.
                "url" | "git-subdir" => {
                    let Some(ext_repo) = obj
                        .get("repo")
                        .or_else(|| obj.get("url"))
                        .and_then(Value::as_str)
                        .and_then(safe_marketplace_repo)
                    else {
                        continue;
                    };
                    let Some(sub) =
                        safe_marketplace_subpath(obj.get("path").and_then(Value::as_str).unwrap_or_default())
                    else {
                        continue;
                    };
                    let sub = sub.to_owned();
                    let r = obj.get("ref").or_else(|| obj.get("sha")).and_then(Value::as_str);
                    let Ok(r) = r.map(|r| safe_marketplace_ref(r).ok_or(())).transpose() else { continue };
                    let spec = match r {
                        Some(gr) => format!("{ext_repo}#{gr}"),
                        None => ext_repo.clone(),
                    };
                    (spec, sub, Some(ext_repo), false)
                }
                _ => continue,
            },
            _ => continue,
        };

        let in_repo_ctx = in_marketplace_repo.then_some((owner, repo, git_ref, subpath.as_str(), Some(tree_paths)));
        let (icon_url, icon_dark_url) =
            resolve_remote_plugin_icons(Some(item), in_repo_ctx, ext_repo_owner.as_deref(), Some(owner));

        let (already_user, already_ws) = plugin_installed_anywhere(&name, Some(&mkt_name), user_home, workspace_root);
        out.push(AgentMarketplaceCandidate {
            name,
            display_name,
            version,
            description,
            author,
            marketplace: Some(mkt_name.clone()),
            icon_url,
            icon_dark_url,
            source_spec,
            subpath,
            keywords,
            already_installed_user: already_user,
            already_installed_workspace: already_ws,
        });
    }

    Ok((mkt_name, out))
}

const INSTALL_SOURCES: [AgentPluginSource; 4] = [
    AgentPluginSource::ClaudeUser,
    AgentPluginSource::CopilotUser,
    AgentPluginSource::CodexUser,
    AgentPluginSource::GeminiUser,
];

/// Whether `source` records `name` (from `marketplace`) for the user and for `workspace_root`.
fn plugin_installed_in(
    source: AgentPluginSource,
    name: &str,
    marketplace: Option<&str>,
    user_home: Option<&Path>,
    workspace_root: Option<&Path>,
) -> (bool, bool) {
    let marketplace = marketplace.map(str::trim).filter(|m| !m.is_empty() && *m != "_direct");
    let key = marketplace.map(|m| format!("{name}@{m}"));
    match source {
        AgentPluginSource::ClaudeUser => {
            let (Some(home), Some(key)) = (user_home, key) else { return (false, false) };
            let records = read_json_object(&claude_config_dir(home).join("plugins/installed_plugins.json"))
                .ok()
                .and_then(|root| root.get("plugins").and_then(|p| p.get(&key)).and_then(Value::as_array).cloned())
                .unwrap_or_default();
            let user = records.iter().any(|r| r.get("scope").and_then(Value::as_str) == Some("user"));
            let workspace = workspace_root.is_some_and(|ws| {
                let ws = ide_core::canonicalize(ws).unwrap_or_else(|_| ws.to_path_buf());
                records.iter().any(|r| {
                    r.get("scope").and_then(Value::as_str) == Some("project")
                        && r.get("projectPath")
                            .and_then(Value::as_str)
                            .is_some_and(|p| ide_core::canonicalize(p).unwrap_or_else(|_| PathBuf::from(p)) == ws)
                })
            });
            (user, workspace)
        }
        AgentPluginSource::CopilotUser => {
            let user = user_home.is_some_and(|home| {
                let records = read_json_object(&home.join(".copilot/config.json"))
                    .ok()
                    .and_then(|root| root.get("installedPlugins").and_then(Value::as_array).cloned())
                    .unwrap_or_default();
                records.iter().any(|r| {
                    r.get("name").and_then(Value::as_str) == Some(name)
                        && r.get("marketplace").and_then(Value::as_str).unwrap_or_default() == marketplace.unwrap_or("")
                }) || key
                    .as_ref()
                    .is_some_and(|k| json_plugin_enabled_map(&home.join(".copilot/settings.json")).contains_key(k))
            });
            let workspace = workspace_root.zip(key.as_ref()).is_some_and(|(ws, k)| {
                json_plugin_enabled_map(&ws.join(".github/copilot/settings.json")).contains_key(k)
            });
            (user, workspace)
        }
        AgentPluginSource::CodexUser => {
            let Some(key) = key else { return (false, false) };
            let user =
                user_home.is_some_and(|h| read_codex_plugin_states(&h.join(".codex/config.toml")).contains_key(&key));
            let workspace = workspace_root
                .is_some_and(|w| read_codex_plugin_states(&w.join(".codex/config.toml")).contains_key(&key));
            (user, workspace)
        }
        AgentPluginSource::GeminiUser => {
            let Some(home) = user_home else { return (false, false) };
            let installed = home.join(".gemini/extensions").join(name).is_dir();
            let workspace = installed
                && workspace_root.is_some_and(|ws| {
                    gemini_workspace_owns_rule(&home.join(".gemini/extensions/extension-enablement.json"), name, ws)
                });
            (installed, workspace)
        }
    }
}

/// Whether any harness records `name` from `marketplace` (marketplace browse badges).
fn plugin_installed_anywhere(
    name: &str,
    marketplace: Option<&str>,
    user_home: Option<&Path>,
    workspace_root: Option<&Path>,
) -> (bool, bool) {
    INSTALL_SOURCES.iter().fold((false, false), |(user, ws), source| {
        let (u, w) = plugin_installed_in(*source, name, marketplace, user_home, workspace_root);
        (user || u, ws || w)
    })
}

fn harness_manifest_hint(source: AgentPluginSource) -> &'static str {
    match source {
        AgentPluginSource::ClaudeUser => "Claude Code reads `.claude-plugin/plugin.json`",
        AgentPluginSource::CopilotUser => {
            "Copilot reads `plugin.json`, `.plugin/plugin.json`, `.github/plugin/plugin.json`, or `.claude-plugin/plugin.json`"
        }
        AgentPluginSource::CodexUser => {
            "Codex reads `.codex-plugin/plugin.json`, `.claude-plugin/plugin.json`, or an Agent Plugins `plugin.json`"
        }
        AgentPluginSource::GeminiUser => "Gemini CLI reads `gemini-extension.json`",
    }
}

/// Why `source` cannot install this plugin, if it cannot.
fn plugin_install_blocker(
    source: AgentPluginSource,
    formats: &[AgentPluginFormat],
    marketplace: Option<&str>,
    marketplace_source: Option<&str>,
    user_home: Option<&Path>,
) -> Option<String> {
    if !supports_harness(formats, source_slug(source)) {
        return Some(harness_manifest_hint(source).to_owned());
    }
    let marketplace = marketplace.map(str::trim).filter(|m| !m.is_empty());
    match source {
        AgentPluginSource::ClaudeUser if marketplace.is_none() => {
            Some("Claude Code installs plugins only from a named marketplace".to_owned())
        }
        AgentPluginSource::CodexUser => match marketplace {
            None => Some("Codex installs plugins only from a named marketplace".to_owned()),
            Some(m) => codex_marketplace_registration(user_home, m, marketplace_source).err(),
        },
        _ => None,
    }
}

/// Per-harness install eligibility and existing installs for a previewed plugin.
#[allow(clippy::too_many_arguments)]
fn plugin_install_targets(
    name: &str,
    version: Option<&str>,
    tree_sha: Option<&str>,
    formats: &[AgentPluginFormat],
    marketplace: Option<&str>,
    marketplace_source: Option<&str>,
    user_home: Option<&Path>,
    workspace_root: Option<&Path>,
) -> Vec<AgentPluginInstallTarget> {
    INSTALL_SOURCES
        .iter()
        .map(|&source| {
            let reason = plugin_install_blocker(source, formats, marketplace, marketplace_source, user_home);
            let (installed_user, installed_workspace) =
                plugin_installed_in(source, name, marketplace, user_home, workspace_root);
            let workspace_supported =
                source != AgentPluginSource::CopilotUser || marketplace.is_some_and(|m| !m.trim().is_empty());
            let source_kind =
                if marketplace_source.is_some_and(|path| Path::new(path).is_absolute()) { "local" } else { "github" };
            let overwrite_required = !copilot_installs_live(source, source_kind, marketplace, marketplace_source)
                && native_install_dir(source, name, version, tree_sha, user_home, marketplace)
                    .is_some_and(|dir| std::fs::symlink_metadata(dir).is_ok());
            AgentPluginInstallTarget {
                harness: source_slug(source).to_owned(),
                supported: reason.is_none(),
                reason,
                workspace_supported,
                installed_user,
                installed_workspace,
                overwrite_required,
            }
        })
        .collect()
}

/// Folder an install of `name` would occupy in `source`'s user store.
fn native_install_dir(
    source: AgentPluginSource,
    name: &str,
    version: Option<&str>,
    tree_sha: Option<&str>,
    user_home: Option<&Path>,
    marketplace: Option<&str>,
) -> Option<PathBuf> {
    let container = native_plugin_dir(source, user_home, marketplace).ok()?;
    let slug = store_segment(name, "plugin").ok()?;
    Some(match source {
        AgentPluginSource::ClaudeUser | AgentPluginSource::CodexUser => {
            container.join(&slug).join(native_plugin_install_version(source, version, tree_sha))
        }
        AgentPluginSource::CopilotUser | AgentPluginSource::GeminiUser => container.join(slug),
    })
}

fn read_codex_marketplaces(config: &Path) -> BTreeSet<String> {
    std::fs::read_to_string(config)
        .ok()
        .and_then(|text| text.parse::<toml_edit::DocumentMut>().ok())
        .and_then(|doc| {
            doc.get("marketplaces")
                .and_then(|m| m.as_table_like())
                .map(|t| t.iter().map(|(k, _)| k.to_owned()).collect())
        })
        .unwrap_or_default()
}

/// A local Codex marketplace root (`.agents/plugins/marketplace.json` or
/// `.claude-plugin/marketplace.json`, the manifests `codex plugin marketplace add` accepts) and its manifest.
fn codex_local_marketplace_root(source: &Path) -> Option<(PathBuf, PathBuf)> {
    let root = if source.is_file() {
        let parent = source.parent()?;
        if parent.ends_with(".agents/plugins") {
            parent.parent()?.parent()?.to_path_buf()
        } else if parent.ends_with(".claude-plugin") {
            parent.parent()?.to_path_buf()
        } else {
            return None;
        }
    } else {
        source.to_path_buf()
    };
    [".agents/plugins/marketplace.json", ".claude-plugin/marketplace.json"]
        .iter()
        .map(|rel| root.join(rel))
        .find(|manifest| manifest.is_file())
        .map(|manifest| (root, manifest))
}

/// How Codex finds `marketplace`: already in `~/.codex/config.toml` (`Ok(None)`), or a local
/// marketplace root to register the way `codex plugin marketplace add <path>` does (`Ok(Some(root))`).
fn codex_marketplace_registration(
    user_home: Option<&Path>,
    marketplace: &str,
    marketplace_source: Option<&str>,
) -> Result<Option<PathBuf>, String> {
    let home = user_home.ok_or_else(|| "Cannot locate user home directory".to_owned())?;
    if read_codex_marketplaces(&home.join(".codex/config.toml")).contains(marketplace) {
        return Ok(None);
    }
    let local = marketplace_source
        .map(PathBuf::from)
        .filter(|path| path.is_absolute())
        .and_then(|path| codex_local_marketplace_root(&path));
    match local {
        Some((root, manifest)) if read_marketplace_name(&manifest).as_deref() == Some(marketplace) => Ok(Some(root)),
        _ => Err(format!(
            "Codex installs only from marketplaces it knows; add `{marketplace}` with `codex plugin marketplace add` first"
        )),
    }
}

/// Registers a local marketplace in `~/.codex/config.toml` exactly as `codex plugin marketplace add <path>` does.
fn register_codex_local_marketplace(home: &Path, marketplace: &str, root: &Path) -> IdeResult<()> {
    let path = home.join(".codex/config.toml");
    let text = match std::fs::read_to_string(&path) {
        Ok(text) => text,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(e) => return Err(e.into()),
    };
    let mut document = text
        .parse::<toml_edit::DocumentMut>()
        .map_err(|e| IdeError::invalid(format!("Invalid {}: {e}", path.display())))?;
    let leading = take_comment_only_trivia(&mut document);
    let marketplaces = document
        .entry("marketplaces")
        .or_insert_with(|| {
            let mut table = toml_edit::Table::new();
            table.set_implicit(true);
            toml_edit::Item::Table(table)
        })
        .as_table_mut()
        .ok_or_else(|| IdeError::invalid(format!("{} [marketplaces] is not a table", path.display())))?;
    if marketplaces.contains_key(marketplace) {
        return Ok(());
    }
    let mut entry = toml_edit::Table::new();
    entry["source_type"] = toml_edit::value("local");
    entry["source"] = toml_edit::value(root.to_string_lossy().as_ref());
    marketplaces.insert(marketplace, toml_edit::Item::Table(entry));
    write_native_text(&path, &format!("{leading}{document}"))
}

/// A TOML file holding only comments parses them as trailing trivia, which `toml_edit` would
/// print after newly added tables; take it so it can stay at the top.
fn take_comment_only_trivia(document: &mut toml_edit::DocumentMut) -> String {
    if !document.as_table().is_empty() {
        return String::new();
    }
    let trailing = document.trailing().as_str().unwrap_or_default().to_owned();
    document.set_trailing("");
    trailing
}

fn json_plugin_enabled_map(path: &Path) -> BTreeMap<String, bool> {
    std::fs::read_to_string(path)
        .ok()
        .and_then(|text| parse_jsonc(&text).ok())
        .and_then(|value| value.get("enabledPlugins").and_then(Value::as_object).cloned())
        .into_iter()
        .flatten()
        .filter_map(|(key, value)| value.as_bool().map(|enabled| (key, enabled)))
        .collect()
}

fn read_marketplace_name(path: &Path) -> Option<String> {
    let text = std::fs::read_to_string(path).ok()?;
    let val = parse_jsonc(&text).ok()?;
    val.get("name").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).map(str::to_owned)
}

fn marketplace_label_from_source(source: &str) -> String {
    let clean = source.split('#').next().unwrap_or(source).trim_end_matches('/').trim_end_matches(".json");
    clean.rsplit('/').next().filter(|s| !s.is_empty()).unwrap_or(source).to_owned()
}

/// Resolves a local plugin/marketplace path: absolute, `~/…`, or `./`/`../` relative to the
/// project. Bare relative text (e.g. `owner/repo`) is never treated as a local path, and nothing
/// resolves against the IDE process's working directory.
fn resolve_local_source(raw: &str, home: Option<&Path>, workspace_root: Option<&Path>) -> Option<PathBuf> {
    if let Some(rest) = raw.strip_prefix("~/").or_else(|| raw.strip_prefix("~\\")) {
        return home.map(|h| h.join(rest));
    }
    let path = Path::new(raw);
    if path.is_absolute() {
        return Some(path.to_path_buf());
    }
    let explicit_relative = ["./", "../", ".\\", "..\\"].iter().any(|prefix| raw.starts_with(prefix));
    if explicit_relative { workspace_root.map(|root| root.join(raw)) } else { None }
}

fn contained_join(root: &Path, raw: &str) -> IdeResult<PathBuf> {
    let rel = Path::new(raw.trim());
    if rel.as_os_str().is_empty() || !rel.components().all(|c| matches!(c, Component::Normal(_))) {
        return Err(IdeError::invalid("Plugin subpath must stay inside the local root"));
    }
    Ok(root.join(rel))
}

fn local_marketplace_source(start: &Path, marketplace: &str) -> Option<PathBuf> {
    let start = ide_core::canonicalize(start).ok()?;
    if start.is_file() {
        return read_marketplace_name(&start).filter(|name| name == marketplace).map(|_| start);
    }
    start.ancestors().find_map(|dir| {
        MARKETPLACE_MANIFEST_PATHS
            .iter()
            .map(|relative| dir.join(relative))
            .find(|path| path.is_file() && read_marketplace_name(path).as_deref() == Some(marketplace))
            .map(|_| dir.to_path_buf())
    })
}

fn plugin_base_id(name: &str, marketplace: Option<&str>) -> String {
    match marketplace.map(str::trim).filter(|m| !m.is_empty()) {
        Some(m) => format!("{}@{m}", sanitize_plugin_slug(name)),
        None => sanitize_plugin_slug(name),
    }
}

/// A row's id: harness, scope, `name@marketplace`, and a digest of the installed folder and the
/// owning workspace, so ids never depend on discovery order and a stale id cannot reach another
/// owner's row.
fn stable_plugin_id(plugin: &AgentPlugin) -> String {
    let mut hasher = blake3::Hasher::new();
    hasher.update(plugin.root_path.0.to_string_lossy().as_bytes());
    hasher.update(b"\0");
    if let Some(root) = &plugin.workspace_root {
        hasher.update(root.0.to_string_lossy().as_bytes());
    }
    let scope = match plugin.scope {
        McpScope::User => "user",
        McpScope::Workspace => "workspace",
    };
    format!(
        "{}:{scope}:{}#{}",
        source_slug(plugin.source),
        plugin_base_id(&plugin.name, plugin.marketplace.as_deref()),
        &hasher.finalize().to_hex()[..10]
    )
}

/// Stable `agents.plugins.entries` key (`<harness>:<plugin>@<marketplace>`). Unlike
/// [`AgentPlugin::id`], it does not depend on discovery order or on which other plugins exist.
pub fn plugin_policy_key(plugin: &AgentPlugin) -> String {
    format!("{}:{}", source_slug(plugin.source), plugin_base_id(&plugin.name, plugin.marketplace.as_deref()))
}

pub fn sanitize_plugin_slug(raw: &str) -> String {
    let mut out = String::new();
    for ch in raw.chars() {
        if ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' || ch == '.' {
            out.push(ch.to_ascii_lowercase());
        } else if !out.ends_with('-') {
            out.push('-');
        }
        if out.len() >= 64 {
            break;
        }
    }
    let trimmed = out.trim_matches(['-', '.']);
    if trimmed.is_empty() { "plugin".into() } else { trimmed.to_owned() }
}

fn parse_jsonc(raw: &str) -> Result<Value, serde_json::Error> {
    serde_json::from_str(&ide_core::jsonc::strip(raw))
}

fn extract_author(val: &Value) -> Option<String> {
    if let Some(s) = val.get("author").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()) {
        return Some(s.to_owned());
    }
    val.pointer("/author/name")
        .or_else(|| val.pointer("/owner/name"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
}

fn extract_repo_url(val: &Value) -> Option<String> {
    if let Some(s) = val.get("repository").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()) {
        return Some(s.to_owned());
    }
    val.pointer("/repository/url").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).map(str::to_owned)
}

fn extract_string_array(v: Option<&Value>) -> Vec<String> {
    v.and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|x| x.as_str().map(str::trim).filter(|s| !s.is_empty()).map(str::to_owned))
        .collect()
}

fn resolve_file_within(base_dir: &Path, candidate: &str) -> Option<PathBuf> {
    let clean = candidate.trim().trim_start_matches("./").trim_start_matches('/');
    if clean.is_empty() {
        return None;
    }
    let rel = Path::new(clean);
    if !rel.components().all(|c| matches!(c, Component::Normal(_))) {
        return None;
    }
    let joined = base_dir.join(rel);
    let base_canon = ide_core::canonicalize(base_dir).ok()?;
    let target_canon = ide_core::canonicalize(&joined).ok()?;
    (target_canon.starts_with(&base_canon) && target_canon.is_file()).then_some(joined)
}

fn resolve_dir_within(base_dir: &Path, candidate: &str) -> Option<PathBuf> {
    let clean = candidate.trim().trim_start_matches("./").trim_matches('/');
    if clean.is_empty() || clean == "." {
        return Some(base_dir.to_path_buf());
    }
    let rel = Path::new(clean);
    if !rel.components().all(|c| matches!(c, Component::Normal(_))) {
        return None;
    }
    let joined = base_dir.join(rel);
    let base_canon = ide_core::canonicalize(base_dir).ok()?;
    let target_canon = ide_core::canonicalize(&joined).ok()?;
    (target_canon.starts_with(&base_canon) && target_canon.is_dir()).then_some(joined)
}

fn sorted_dirs(parent: &Path) -> Vec<PathBuf> {
    let Ok(rd) = std::fs::read_dir(parent) else { return Vec::new() };
    let mut dirs: Vec<PathBuf> = rd.filter_map(Result::ok).map(|e| e.path()).filter(|p| p.is_dir()).collect();
    dirs.sort();
    dirs
}

fn sorted_files_with_exts(dir: &Path, exts: &[&str]) -> Vec<PathBuf> {
    let Ok(rd) = std::fs::read_dir(dir) else { return Vec::new() };
    let mut files: Vec<PathBuf> = rd
        .filter_map(Result::ok)
        .map(|e| e.path())
        .filter(|p| {
            p.is_file()
                && p.extension()
                    .and_then(|e| e.to_str())
                    .is_some_and(|ext| exts.iter().any(|x| ext.eq_ignore_ascii_case(x)))
        })
        .collect();
    files.sort();
    files
}

fn count_files_with_exts(dir: &Path, exts: &[&str]) -> u32 {
    sorted_files_with_exts(dir, exts).len() as u32
}

fn is_rule_rel_path(rel: &str) -> bool {
    let is_rule_dir = rel.starts_with("rules/") || rel.starts_with("com.github.copilot/rules/");
    let is_ext = rel.ends_with(".md") || rel.ends_with(".mdc") || rel.ends_with(".markdown");
    (is_rule_dir && is_ext) || rel.eq_ignore_ascii_case("GEMINI.md")
}

fn is_subagent_rel_path(rel: &str) -> bool {
    (rel.starts_with("agents/") || rel.starts_with("com.github.copilot/agents/")) && rel.ends_with(".md")
}

fn is_command_rel_path(rel: &str) -> bool {
    (rel.starts_with("commands/") || rel.starts_with("com.github.copilot/commands/"))
        && (rel.ends_with(".md") || rel.ends_with(".toml") || rel.ends_with(".txt"))
}

fn estimate_skill_header_tokens(markdown: &str) -> u32 {
    // Agents see a skill's frontmatter name + description in the system prompt (~60-200 tokens per skill).
    let header_chars = markdown.chars().take(600).count() as u32;
    (header_chars.saturating_add(3) / 4).max(32)
}

fn extract_frontmatter_globs(markdown: &str) -> Vec<String> {
    let text = markdown.strip_prefix('\u{feff}').unwrap_or(markdown);
    let Some(after) = text.strip_prefix("---\n").or_else(|| text.strip_prefix("---\r\n")) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    let mut in_list = false;
    for raw_line in after.lines() {
        let line = raw_line.trim_end_matches('\r');
        if matches!(line.trim(), "---" | "...") {
            break;
        }
        if in_list {
            let trimmed = line.trim();
            if let Some(item) = trimmed.strip_prefix('-').map(str::trim) {
                let clean = item.trim_matches(['"', '\'']).trim();
                if !clean.is_empty() {
                    out.push(clean.to_owned());
                }
                continue;
            } else if !trimmed.is_empty() && !line.starts_with([' ', '\t']) {
                in_list = false;
            }
        }
        if let Some((k, v)) = line.split_once(':') {
            let key = k.trim().to_ascii_lowercase();
            if matches!(key.as_str(), "paths" | "applyto" | "globs") {
                let val = v.trim();
                if val.is_empty() {
                    in_list = true;
                } else {
                    let clean = val.trim_matches(['[', ']', '"', '\'']);
                    for part in clean.split(',') {
                        let p = part.trim().trim_matches(['"', '\'']).trim();
                        if !p.is_empty() {
                            out.push(p.to_owned());
                        }
                    }
                }
            }
        }
    }
    out
}

fn first_body_summary(markdown: &str) -> Option<String> {
    let text = markdown.strip_prefix('\u{feff}').unwrap_or(markdown);
    let body = if let Some(after) = text.strip_prefix("---\n").or_else(|| text.strip_prefix("---\r\n")) {
        after.split_once("\n---\n").or_else(|| after.split_once("\r\n---\r\n")).map(|(_, b)| b).unwrap_or(after)
    } else {
        text
    };
    for line in body.lines() {
        let trimmed = line.trim().trim_start_matches('#').trim();
        if !trimmed.is_empty() && !trimmed.starts_with("![") && !trimmed.starts_with("```") {
            let capped: String = trimmed.chars().take(160).collect();
            return Some(capped);
        }
    }
    None
}

fn monorepo_plugin_subdirs(root: &Path, max_depth: usize) -> Vec<PathBuf> {
    if max_depth == 0 {
        return Vec::new();
    }
    let mut out = Vec::new();
    for dir in sorted_dirs(root) {
        let Some(name) = dir.file_name().and_then(|s| s.to_str()) else { continue };
        if SKIP_DIRS.contains(&name) || name == ".openidea" {
            continue;
        }
        if [".claude/plugins", ".github/plugins", ".codex/plugins", ".cursor/plugins", ".gemini/extensions"]
            .iter()
            .any(|rel| dir.join(rel).is_dir())
        {
            out.push(dir.clone());
        }
        if max_depth > 1 {
            out.extend(monorepo_plugin_subdirs(&dir, max_depth - 1));
        }
    }
    out
}
