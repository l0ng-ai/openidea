use ide_core::remote_settings::{DeploymentProject, DeploymentScope, DeploymentServer, DeploymentSettings};
use ide_core::settings::{ProjectStructureSettings, Settings};
use ide_core::{IdeError, IdeResult, project_dir};
use parking_lot::{Mutex, RwLock};
use serde_json::Value as Json;
use std::collections::BTreeMap;
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use toml_edit::{DocumentMut, Item, Table, TableLike};

/// The UI languages the frontend ships (`LOCALES` in `src/platform/i18n.ts`).
pub const UI_LOCALES: &[&str] = &["en", "zh", "zh-TW", "ko", "fr", "pl", "pt", "es", "tr", "ru", "it"];

/// Maps an OS language tag (`tr-TR`, `fr_CA.UTF-8`, `zh-Hant-HK`) to one of [`UI_LOCALES`], English otherwise.
pub fn ui_locale_for(language: &str) -> &'static str {
    let normalized = language.trim().to_ascii_lowercase();
    let mut parts = normalized.split(['-', '_', '.', '@']);
    let base = parts.next().unwrap_or_default();
    if base == "zh" {
        return if matches!(parts.next(), Some("tw" | "hk" | "mo" | "hant")) { "zh-TW" } else { "zh" };
    }
    UI_LOCALES.iter().copied().find(|locale| *locale == base).unwrap_or("en")
}

/// Seeds `appearance.locale` from the OS language when the profile has no global settings yet.
pub fn initialize_global_locale(config_dir: &Path, system_language: impl FnOnce() -> Option<String>) -> io::Result<()> {
    let file = config_dir.join(PROJECT_FILE);
    match std::fs::symlink_metadata(&file) {
        Ok(_) => return Ok(()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Err(error) => return Err(error),
    }
    let mut settings = tempfile::NamedTempFile::new_in(config_dir)?;
    let mut appearance = Table::new();
    appearance["locale"] = toml_edit::value(ui_locale_for(&system_language().unwrap_or_default()));
    let mut document = DocumentMut::new();
    document["appearance"] = Item::Table(appearance);
    settings.write_all(document.to_string().as_bytes())?;
    match settings.persist_noclobber(file) {
        Ok(_) => Ok(()),
        Err(error) if error.error.kind() == io::ErrorKind::AlreadyExists => Ok(()),
        Err(error) => Err(error.error),
    }
}

/// Layered settings: defaults → `<app-config>/settings.toml` → `<project>/.openidea/settings.toml`.
/// Writes go through `toml_edit` so user comments survive.
///
/// TOML keys use the camelCase names of the serde [`Settings`] struct, e.g.
/// `[editor]` / `fontSize = 14`. A layer that fails to parse is logged and
/// ignored as a whole; a value of the wrong type only falls back that key to
/// the default, and is logged with its key path.
const PROJECT_FILE: &str = "settings.toml";

pub struct SettingsStore {
    global_file: PathBuf,
    project_file: Option<PathBuf>,
    effective: RwLock<Settings>,
    warnings: RwLock<Vec<SettingsWarning>>,
    /// `effective` without `contributions`: what the Settings dialog shows and writes from.
    own: RwLock<Settings>,
    /// The Project Structure plugins contribute (`project-structure.set`), by plugin id: kept in
    /// memory only and merged under the files' own ([`with_contributions`]).
    contributions: RwLock<BTreeMap<String, ProjectStructureSettings>>,
    /// The project file's text `own` was computed from (`None`: no file).
    project_text: RwLock<Option<String>>,
    /// Reads the workspace members' settings ([`Self::effective_for`]).
    members: Mutex<ProjectSettingsReader>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub enum SettingsScope {
    Global,
    Project,
}

/// Settings a project's own file can't hold: the IDE's MCP server, imported color schemes, and
/// what agents may do without asking (commands run without asking, the modes new tasks start in,
/// whether new tasks ask for approvals).
const USER_ONLY: &[&[&str]] = &[
    &["mcpServer"],
    &["docker"],
    &["remoteDevelopment"],
    &["settingsSync"],
    &["editor", "customSchemes"],
    // A project must not let the IDE connect again.
    &["debugger", "allowExternalLinks"],
    &["debugger", "builtInServerEnabled"],
    &["general", "blockBackgroundRequests"],
    // Which dev containers may use this computer's Git logins.
    &["vcs", "git", "shareWithContainers"],
    &["vcs", "git", "containerLogins"],
    &["agentSecurity", "allowedCommands"],
    &["agents", "defaults"],
    &["agents", "customModels"],
    &["agents", "newTaskApprovals"],
    &["agents", "reviewEdits"],
    &["agents", "observability"],
    &["agents", "resumeInterrupted"],
    &["agents", "deleteAgentSessions"],
    &["agents", "confirmTerminateOnClose"],
    &["agents", "idleReleaseMinutes"],
    // Where MCP servers are listed and installed from.
    &["agents", "mcpRegistryUrl"],
    // Only the user can allow the host to run the command from Claude Code settings.
    // Projects cannot override that permission.
    &["agents", "showClaudeStatusLine"],
    // OS notification centre: machine-local; projects must not enable/disable.
    &["notifications", "systemNotifications"],
    &["notifications", "flashTaskbarOnAgentRequest"],
    &["notifications", "showAgentTasksOnAppIcon"],
    &["notifications", "agentSounds"],
    // The notification volume is the user's, like the terminal bell's.
    &["notifications", "volume"],
    &["database", "globalSqlDialect"],
    // Web server auth and listener: a downloaded project must not set a known
    // password/token or widen the bind host of the machine's server.
    &["webServer"],
    // MDX JSX execution policy: projects must never opt themselves into automatic execution.
    &["languages", "markdown", "mdxExecution"],
    &["languages", "sdks"],
    &["languages", "java", "addedJdks"],
    // Icon files on this machine the user picked for the toolbar.
    &["appearance", "mainToolbar", "icons"],
    // Appearance & Behavior › Quick Lists (global only).
    &["quickLists"],
    // Shortcuts are the user's: a project must not decide what a key press runs.
    &["keymap"],
    &["keymapOverrides"],
    &["customKeymaps"],
    // Abbreviations go with the shortcuts.
    &["actionAbbreviations"],
];

const PROJECT_ONLY: &[&[&str]] = &[&["languages", "java", "maven", "autoDiscover"]];

fn forbidden_settings(scope: SettingsScope) -> &'static [&'static [&'static str]] {
    match scope {
        SettingsScope::Global => PROJECT_ONLY,
        SettingsScope::Project => USER_ONLY,
    }
}

/// Rejects attempts to write secret-bearing OTLP header names (`Authorization`, `Cookie`,
/// `*token*`, `*secret*`, `*api-key*`, etc.) into plaintext `settings.toml`, whether via a
/// single map entry (`agents.observability.otlpHeaders.<Name>`) or a parent/whole-map update.
fn reject_sensitive_otlp_header_write(segments: &[&str], value: &Json) -> IdeResult<()> {
    if value.is_null() {
        return Ok(());
    }
    let reject = |name: &str| {
        if ide_core::settings::is_sensitive_otlp_header(name) {
            return Err(IdeError::invalid(format!(
                "refusing to store sensitive OTLP header `{name}` in plaintext settings"
            )));
        }
        Ok(())
    };
    let check_map = |v: &Json| -> IdeResult<()> {
        if let Some(map) = v.as_object() {
            for (k, val) in map {
                if !val.is_null() {
                    reject(k)?;
                }
            }
        }
        Ok(())
    };
    match segments {
        ["agents", "observability", "otlpHeaders", header_name] => reject(header_name),
        ["agents", "observability", "otlpHeaders"] => check_map(value),
        ["agents", "observability"] => value.get("otlpHeaders").map_or(Ok(()), check_map),
        ["agents"] => value.get("observability").and_then(|v| v.get("otlpHeaders")).map_or(Ok(()), check_map),
        _ => Ok(()),
    }
}

fn check_scope(scope: SettingsScope, key: &str, value: &Json) -> IdeResult<()> {
    let segments: Vec<&str> = key.split('.').collect();
    if let Some(path) = forbidden_settings(scope).iter().find(|path| match path.split_at_checked(segments.len()) {
        Some((head, rest)) => head == segments && rest.iter().try_fold(value, |v, seg| v.get(seg)).is_some(),
        None => segments.starts_with(path),
    }) {
        let owner = if scope == SettingsScope::Project { "user" } else { "project" };
        return Err(IdeError::invalid(format!("{} belongs to {owner} settings", path.join("."))));
    }
    Ok(())
}

/// Drop settings belonging to the other scope. A project's blocked agent commands
/// add to the ones below instead of replacing them.
fn restrict_layer(scope: SettingsScope, below: &Json, layer: &mut Json) {
    for &path in forbidden_settings(scope) {
        let (last, parents) = path.split_last().expect("non-empty path");
        if let Some(table) = parents.iter().try_fold(&mut *layer, |v, seg| v.get_mut(seg)).and_then(Json::as_object_mut)
        {
            table.remove(*last);
        }
    }
    if scope == SettingsScope::Global {
        return;
    }
    if let (Some(inherited), Some(blocked)) = (
        below.pointer("/agentSecurity/blockedCommands").and_then(Json::as_array),
        layer.pointer_mut("/agentSecurity/blockedCommands").and_then(Json::as_array_mut),
    ) {
        let mut all = inherited.clone();
        for pattern in blocked.drain(..) {
            if !all.contains(&pattern) {
                all.push(pattern);
            }
        }
        *blocked = all;
    }
    // Get from VCS › Subversion's repository locations are the user's, as IntelliJ's.
    if let Some(svn) = layer.get_mut("vcs").and_then(|v| v.get_mut("svn")).and_then(Json::as_object_mut) {
        svn.remove("checkoutUrls");
        svn.remove("typedUrls");
    }
    // The IDE-wide interpreter list, its view options and the project interpreters of
    // other projects belong to the user's settings, not to one project.
    if let Some(python) = layer.get_mut("languages").and_then(|l| l.get_mut("python")).and_then(Json::as_object_mut) {
        for key in [
            "interpreters",
            "hiddenInterpreters",
            "hideOtherProjectInterpreters",
            "showInterpreterPaths",
            "interpreterPaths",
        ] {
            python.remove(key);
        }
    }
}

fn defaults_json() -> Json {
    serde_json::to_value(Settings::default()).expect("settings serialize")
}

fn deep_merge(base: &mut Json, layer: &Json) {
    match (base, layer) {
        (Json::Object(base), Json::Object(layer)) => {
            for (k, v) in layer {
                match base.get_mut(k) {
                    Some(existing) => deep_merge(existing, v),
                    None => {
                        base.insert(k.clone(), v.clone());
                    }
                }
            }
        }
        (base, layer) => *base = layer.clone(),
    }
}

fn parse_layer(text: &str) -> Result<Json, String> {
    let table: toml::Table = toml::from_str(text).map_err(|e| e.to_string())?;
    serde_json::to_value(table).map_err(|e| e.to_string())
}

/// Older settings stored the navigation bar choice as a boolean (`showNavigationBar`,
/// `true` = enabled). Remap it into the three-state `navigationBar` before
/// deserialization, so a plain `navigationBar` field is all specta has to export.
fn normalize_navigation_bar(mut layer: Json) -> Json {
    let Some(appearance) = layer.get_mut("appearance").and_then(Json::as_object_mut) else {
        return layer;
    };
    if appearance.contains_key("navigationBar") {
        // Already migrated; leave invalid values for validation.
        return layer;
    }
    let Some(legacy) = appearance.remove("showNavigationBar") else {
        return layer;
    };
    if let Some(on) = legacy.as_bool() {
        appearance.insert("navigationBar".into(), Json::String(if on { "statusBar" } else { "hidden" }.into()));
    }
    // Not a boolean: leave it out and let the default apply, rather than silently
    // turning the navigation bar back on.
    layer
}

/// Older settings stored the width of agent conversations as a boolean (`fitWindowWidth`,
/// `true` = the whole pane). Remap it into `conversationWidth`, unless the layer has that too.
fn normalize_conversation_width(mut layer: Json) -> Json {
    let Some(agents) = layer.get_mut("agents").and_then(Json::as_object_mut) else {
        return layer;
    };
    if let Some(fit) = agents.remove("fitWindowWidth").and_then(|v| v.as_bool()) {
        agents.entry("conversationWidth").or_insert_with(|| if fit { "full" } else { "normal" }.into());
    }
    layer
}

/// `layer` with the keys of older versions replaced by the current ones.
fn normalize_legacy_keys(layer: Json) -> Json {
    normalize_conversation_width(normalize_navigation_bar(layer))
}

/// Reads one layer; `None` when missing or invalid (logged).
fn read_layer(file: &Path) -> Option<Json> {
    parse_layer_text(file, &read_layer_text(file)?)
}

/// The text of one layer; `None` when missing or unreadable (logged).
fn read_layer_text(file: &Path) -> Option<String> {
    match std::fs::read_to_string(file) {
        Ok(t) => Some(t),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        Err(e) => {
            tracing::warn!("cannot read {}: {e}", file.display());
            None
        }
    }
}

/// Parses the `text` of the layer `file`; `None` when invalid (logged).
fn parse_layer_text(file: &Path, text: &str) -> Option<Json> {
    match parse_layer(text) {
        Ok(v) => Some(v),
        Err(e) => {
            tracing::warn!("{} is not valid TOML, ignoring it: {e}", file.display());
            None
        }
    }
}

/// The first appearance theme key of `file` naming a removed theme, if any. Plugin themes
/// (`plugin:<id>/<theme>`) carry their plugin's id, so a plain id can only be a built-in's.
fn removed_theme_in(file: &Path) -> Option<String> {
    const KEYS: [&str; 3] = ["theme", "preferredLightTheme", "preferredDarkTheme"];
    let layer = read_layer(file)?;
    KEYS.iter()
        .filter_map(|key| match layer.pointer(&format!("/appearance/{key}"))? {
            Json::String(id) => Some(id.clone()),
            _ => None,
        })
        .find(|id| ide_core::settings::REMOVED_THEMES.iter().any(|(removed, _)| id.as_str() == *removed))
}

/// Merges `layer` onto `merged` if the result still deserializes, into the returned settings.
fn try_merge(merged: &mut Json, layer: Json) -> Result<Settings, String> {
    let (candidate, settings) = merged_onto(merged, &normalize_legacy_keys(layer))?;
    *merged = candidate;
    Ok(settings)
}

/// `layer` merged onto a copy of `below`, and its settings; an error when they don't deserialize.
fn merged_onto(below: &Json, layer: &Json) -> Result<(Json, Settings), String> {
    let mut candidate = below.clone();
    // Each named MCP server in a higher layer replaces a server of the same name in a lower layer as a whole.
    if let (Some(base_servers), Some(layer_servers)) = (
        candidate.pointer_mut("/agents/mcpServers").and_then(Json::as_object_mut),
        layer.pointer("/agents/mcpServers").and_then(Json::as_object),
    ) {
        for name in layer_servers.keys() {
            base_servers.remove(name);
        }
    }
    deep_merge(&mut candidate, layer);
    let settings = serde_json::from_value::<Settings>(candidate.clone()).map_err(|e| e.to_string())?;
    Ok((candidate, settings))
}

/// A value of a settings layer that doesn't deserialize: its key path and serde's message.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, specta::Type)]
pub struct InvalidSetting {
    /// Empty when the entire layer was ignored.
    pub path: Vec<String>,
    pub message: String,
}

#[derive(Clone, Debug, serde::Serialize, specta::Type)]
pub struct SettingsWarning {
    pub file: ide_core::IpcPath,
    pub scope: SettingsScope,
    pub invalid: Vec<InvalidSetting>,
}

/// The layer at `path` holding `value`, so probing a nested value merges onto the defaults like
/// the whole layer would.
fn nested_layer(path: &[String], value: Json) -> Json {
    path.iter().rev().fold(value, |inner, key| {
        let mut map = serde_json::Map::new();
        map.insert(key.clone(), inner);
        Json::Object(map)
    })
}

/// Appends every value in `node` that on its own makes the layer merged onto `below` fail.
/// A subtree that deserializes is skipped; one that doesn't is split until the offending keys.
fn find_invalid_values(below: &Json, node: &Json, path: &mut Vec<String>, out: &mut Vec<InvalidSetting>) {
    let Some(map) = node.as_object() else { return };
    for (key, value) in map {
        path.push(key.clone());
        if let Err(message) = merged_onto(below, &nested_layer(path, value.clone())) {
            // A table supplied for a scalar or array is itself wrong, regardless of its children.
            if value.is_object() && merged_onto(below, &nested_layer(path, Json::Object(Default::default()))).is_ok() {
                find_invalid_values(below, value, path, out);
            } else {
                out.push(InvalidSetting { path: path.clone(), message });
            }
        }
        path.pop();
    }
}

fn remove_nested(node: &mut Json, path: &[String]) {
    let Some((key, rest)) = path.split_first() else { return };
    let Some(map) = node.as_object_mut() else { return };
    if rest.is_empty() {
        map.remove(key);
        return;
    }
    let empty = match map.get_mut(key) {
        Some(child) => {
            remove_nested(child, rest);
            child.as_object().is_some_and(|m| m.is_empty())
        }
        None => false,
    };
    if empty {
        map.remove(key);
    }
}

/// Reuse the successful merge on the normal path. Only probe individual settings on failure.
/// If removing the identifiable bad values isn't sufficient, ignore the entire layer.
fn sanitize_layer(below: &Json, layer: Json) -> (Option<(Json, Settings)>, Vec<InvalidSetting>) {
    let mut layer = normalize_legacy_keys(layer);
    let mut invalid = Vec::new();
    let mut result = merged_onto(below, &layer);
    if result.is_err() {
        find_invalid_values(below, &layer, &mut Vec::new(), &mut invalid);
        if !invalid.is_empty() {
            for setting in &invalid {
                remove_nested(&mut layer, &setting.path);
            }
            result = merged_onto(below, &layer);
        }
    }
    match result {
        Ok(merged) => (Some(merged), invalid),
        Err(message) => {
            invalid.push(InvalidSetting { path: Vec::new(), message });
            (None, invalid)
        }
    }
}

fn warn_invalid(file: &Path, invalid: &[InvalidSetting]) {
    for setting in invalid {
        if setting.path.is_empty() {
            tracing::warn!("{} has invalid settings, ignoring it: {}", file.display(), setting.message);
        } else {
            tracing::warn!("{}: ignoring {}: {}", file.display(), setting.path.join("."), setting.message);
        }
    }
}

fn load_layer(
    file: &Path,
    scope: SettingsScope,
    below: &Json,
    mut layer: Json,
    warnings: &mut Vec<SettingsWarning>,
) -> Option<(Json, Settings)> {
    restrict_layer(scope, below, &mut layer);
    let (result, invalid) = sanitize_layer(below, layer);
    if !invalid.is_empty() {
        warn_invalid(file, &invalid);
        warnings.push(SettingsWarning { file: file.to_path_buf().into(), scope, invalid });
    }
    result
}

/// The defaults with the user settings file merged: the JSON the project layer merges onto, and
/// its settings when the merge happened (none for defaults alone).
type UserLayer = (Json, Option<Settings>);

fn user_layer(file: &Path, text: Option<&str>, warnings: &mut Vec<SettingsWarning>) -> UserLayer {
    let mut merged = defaults_json();
    let mut settings = None;
    if let Some(layer) = text.and_then(|text| parse_layer_text(file, text)) {
        let result = load_layer(file, SettingsScope::Global, &merged, layer, warnings);
        if let Some((candidate, s)) = result {
            merged = candidate;
            settings = Some(s);
        }
    }
    (merged, settings)
}

/// Resolve the default against the list it was chosen from. Before per-server scope, even a
/// default group inherited from the user file could only reach servers in the project list.
fn merge_deployment(d: &mut DeploymentSettings, global: &DeploymentSettings, own: impl Fn(&str) -> bool) {
    fn label(s: &DeploymentServer) -> &str {
        let name = s.name.trim();
        if name.is_empty() { s.id.trim() } else { name }
    }

    let own_servers = own("servers");
    let count = if own_servers { d.servers.len() } else { 0 };
    if own_servers {
        for g in &global.servers {
            // The old editor could copy global rows into the project, including their ids.
            if !d.servers[..count]
                .iter()
                .any(|s| (!s.id.trim().is_empty() && s.id.trim() == g.id.trim()) || label(s) == label(g))
            {
                d.servers.push(g.clone());
            }
        }
    }
    let (local, visible) = d.servers.split_at(count);
    let in_project = |id: &String| local.iter().any(|s| s.id == *id);
    let in_global = |id: &String| visible.iter().any(|s| s.id == *id);
    if !own("defaultServer") {
        d.default_scope = None;
    }
    let id = &d.default_server;
    let saved_groups = own("groups").then(|| d.groups.clone());
    if own_servers || d.default_scope == Some(DeploymentScope::Project) {
        for group in &mut d.groups {
            group.servers.retain(in_project);
        }
    }
    if !own("groups") {
        // Only an old inherited default can refer to a group in the other file.
        d.groups.retain(|g| {
            own_servers && d.default_scope.is_none() && g.id == *id && (!g.servers.is_empty() || in_project(id))
        });
    }
    d.project = Some(DeploymentProject {
        server_count: count as u32,
        groups: saved_groups.unwrap_or_else(|| d.groups.clone()),
        default_server: own("defaultServer").then(|| id.clone()),
    });

    let project_group = d.groups.iter().any(|g| g.id == *id);
    let global_group = global.groups.iter().any(|g| g.id == *id);
    // An explicit choice belongs to one file. An older default can reach only the old list.
    let valid = match d.default_scope {
        Some(DeploymentScope::Global) => !project_group && !in_project(id) && (in_global(id) || global_group),
        Some(DeploymentScope::Project) => in_project(id) || project_group,
        None => {
            project_group
                || if own_servers { in_project(id) } else { in_global(id) || (!own("groups") && global_group) }
        }
    };
    for g in &global.groups {
        if !in_project(&g.id)
            && !(own("groups") && in_global(&g.id) && d.default_scope.is_none())
            && !d.groups.iter().any(|p| p.id == g.id)
        {
            let mut group = g.clone();
            group.servers.retain(in_global);
            d.groups.push(group);
        }
    }
    if !valid {
        d.default_server.clear();
    }
}

/// The effective settings of the project whose settings file is `project_file` (none: the user's
/// alone), merged onto `user`.
fn project_settings(
    user: std::borrow::Cow<'_, UserLayer>,
    project_file: Option<&Path>,
    text: Option<&str>,
    warnings: &mut Vec<SettingsWarning>,
) -> Settings {
    let below = &user.0;
    let layer = project_file.zip(text).and_then(|(file, text)| Some((file, parse_layer_text(file, text)?)));
    let merged = layer.and_then(|(file, layer)| {
        let keys = layer
            .get("deployment")
            .and_then(Json::as_object)
            .map(|m| ["servers", "groups", "defaultServer"].map(|k| m.contains_key(k).then_some(k)));
        let (json, mut settings) = load_layer(file, SettingsScope::Project, below, layer, warnings)?;
        if let Some(keys) = keys {
            let own = |key: &str| {
                keys.contains(&Some(key))
                    && !warnings
                        .iter()
                        .filter(|w| w.scope == SettingsScope::Project)
                        .flat_map(|w| &w.invalid)
                        .any(|i| i.path == ["deployment", key])
            };
            let empty = DeploymentSettings::default();
            let global = user.1.as_ref().map_or(&empty, |s| &s.deployment);
            merge_deployment(&mut settings.deployment, global, own);
        }
        Some((json, settings))
    });
    let mut settings = match (merged, user) {
        (Some((_, settings)), _) => settings,
        (None, std::borrow::Cow::Owned((_, Some(settings)))) => settings,
        (None, std::borrow::Cow::Borrowed((_, Some(settings)))) => settings.clone(),
        (None, std::borrow::Cow::Owned((below, None))) => serde_json::from_value(below).unwrap_or_default(),
        (None, std::borrow::Cow::Borrowed((below, None))) => serde::Deserialize::deserialize(below).unwrap_or_default(),
    };
    if project_file.is_some() {
        settings.deployment.project.get_or_insert_default();
    }
    if let Some(root) = project_file.and_then(Path::parent).and_then(Path::parent)
        && let Ok(Some(workspace)) = crate::workspace::Workspace::load(root)
        && workspace.is_container(root)
    {
        settings.general.project_name = workspace.name.clone();
        settings.project_structure.content_roots =
            workspace.projects.iter().map(|p| ide_core::ipc_path::to_ipc(p)).collect();
    }
    settings
}

/// `own` with the Project Structure plugins contribute added under it: a folder `own` marks keeps
/// its mark and one it unmarks stays unmarked, and its library or module of the same name wins.
fn with_contributions(mut own: Settings, contributions: &BTreeMap<String, ProjectStructureSettings>) -> Settings {
    if contributions.is_empty() {
        return own;
    }
    let ps = &mut own.project_structure;
    let unmarked: Vec<String> = ps.unmarked.iter().map(|p| crate::roots::normalize(p)).collect();
    let mut marked: std::collections::HashSet<String> =
        [&ps.source_roots, &ps.test_roots, &ps.resource_roots, &ps.test_resource_roots, &ps.excluded]
            .into_iter()
            .flatten()
            .map(|p| crate::roots::normalize(p))
            .collect();
    let mut add = |list: &mut Vec<String>, from: &[String]| {
        for path in from.iter().map(|p| crate::roots::normalize(p)) {
            if !unmarked.contains(&path) && marked.insert(path.clone()) {
                list.push(path);
            }
        }
    };
    for c in contributions.values() {
        add(&mut ps.source_roots, &c.source_roots);
        add(&mut ps.test_roots, &c.test_roots);
        add(&mut ps.resource_roots, &c.resource_roots);
        add(&mut ps.test_resource_roots, &c.test_resource_roots);
        add(&mut ps.excluded, &c.excluded);
        for library in &c.libraries {
            if !ps.libraries.iter().any(|l| l.name == library.name) {
                ps.libraries.push(library.clone());
            }
        }
        for (module, settings) in &c.modules {
            ps.modules.entry(module.clone()).or_insert_with(|| settings.clone());
        }
    }
    own
}

/// Reads the effective settings of several projects under the same user settings, as
/// [`SettingsStore::load`] each would: every read still reads the user file, but merges and
/// validates it again only when its text changed since the previous read.
pub struct ProjectSettingsReader {
    global_file: PathBuf,
    user: Option<(Option<String>, UserLayer)>,
    /// The project read last, under `user`: its root, its file's text and its settings.
    last: Option<(PathBuf, Option<String>, Settings)>,
    #[cfg(test)]
    user_merges: usize,
}

impl ProjectSettingsReader {
    pub fn new(config_dir: &Path) -> Self {
        Self {
            global_file: config_dir.join(PROJECT_FILE),
            user: None,
            last: None,
            #[cfg(test)]
            user_merges: 0,
        }
    }

    /// [`Self::effective`]; none when the project's settings file can't be read, as what it sets
    /// isn't known.
    pub fn effective_if_readable(&mut self, root: &Path) -> Option<Settings> {
        let readable = match std::fs::read_to_string(project_dir::path(root, PROJECT_FILE)) {
            Ok(text) => parse_layer(&text).is_ok(),
            Err(e) => e.kind() == std::io::ErrorKind::NotFound,
        };
        readable.then(|| self.effective(root))
    }

    /// The effective settings of the project at `root`.
    pub fn effective(&mut self, root: &Path) -> Settings {
        let text = read_layer_text(&self.global_file);
        if self.user.as_ref().is_none_or(|(previous, _)| *previous != text) {
            #[cfg(test)]
            {
                self.user_merges += 1;
            }
            let user = user_layer(&self.global_file, text.as_deref(), &mut Vec::new());
            self.user = Some((text, user));
            self.last = None;
        }
        let (_, user) = self.user.as_ref().expect("read above");
        let project_file = project_dir::path(root, PROJECT_FILE);
        let project_text = read_layer_text(&project_file);
        // A workspace's folder takes settings from its workspace file too.
        let reusable = !root.join(crate::workspace::FILE).exists();
        if let Some((last, text, settings)) = &self.last
            && reusable
            && last == root
            && *text == project_text
        {
            return settings.clone();
        }
        let settings = project_settings(
            std::borrow::Cow::Borrowed(user),
            Some(&project_file),
            project_text.as_deref(),
            &mut Vec::new(),
        );
        self.last = reusable.then(|| (root.to_owned(), project_text, settings.clone()));
        settings
    }
}

fn json_to_toml(value: &Json) -> IdeResult<toml_edit::Value> {
    Ok(match value {
        Json::Null => return Err(IdeError::invalid("null is not allowed inside a settings value")),
        Json::Bool(b) => (*b).into(),
        Json::Number(n) => match n.as_i64() {
            Some(i) => i.into(),
            None => n.as_f64().ok_or_else(|| IdeError::invalid(format!("unsupported number {n}")))?.into(),
        },
        Json::String(s) => s.as_str().into(),
        Json::Array(items) => {
            let mut arr = toml_edit::Array::new();
            for item in items {
                arr.push(json_to_toml(item)?);
            }
            arr.into()
        }
        Json::Object(map) => {
            let mut t = toml_edit::InlineTable::new();
            // TOML has no null: an unset optional field is left out.
            for (k, v) in map.iter().filter(|(_, v)| !v.is_null()) {
                t.insert(k, json_to_toml(v)?);
            }
            t.into()
        }
    })
}

/// Sets (or removes, for `None`) a dotted key in a TOML document. A new
/// `map_entry` object becomes a `[languageServers.ruff]` table rather than an
/// inline table under an explicit `[languageServers]` header.
/// The `keymap` entry of the file once `value` is chosen here: only this system's keymap changes.
/// A single id, which applied to every system, stays the one of the others.
fn keymap_per_os(existing: Option<&Item>, value: Json) -> Json {
    use ide_core::settings::{HOST_KEYMAP_OS, KEYMAP_OS};
    let mut ids = serde_json::Map::new();
    if let Some(all) = existing.and_then(Item::as_str) {
        ids.extend(KEYMAP_OS.map(|os| (os.to_owned(), all.into())));
    } else if let Some(table) = existing.and_then(Item::as_table_like) {
        ids.extend(table.iter().filter_map(|(os, id)| Some((os.to_owned(), id.as_str()?.into()))));
    }
    if value.is_null() {
        ids.remove(HOST_KEYMAP_OS);
    } else {
        ids.insert(HOST_KEYMAP_OS.to_owned(), value);
    }
    if ids.is_empty() { Json::Null } else { Json::Object(ids) }
}

fn set_in_document(doc: &mut DocumentMut, segments: &[&str], value: Option<toml_edit::Value>, map_entry: bool) {
    let (last, parents) = segments.split_last().expect("non-empty key");
    let mut table: &mut dyn TableLike = doc.as_table_mut();
    let mut in_inline = false;
    for seg in parents {
        if !table.get(seg).is_some_and(Item::is_table_like) {
            if value.is_none() {
                return;
            }
            // Implicit: no `[languageServers]` header above `[languageServers.ruff]`.
            let mut new = Table::new();
            new.set_implicit(true);
            table.insert(seg, Item::Table(new));
        }
        let item = table.get_mut(seg).expect("table just ensured");
        in_inline |= item.is_inline_table();
        table = item.as_table_like_mut().expect("table just ensured");
    }
    match value {
        Some(toml_edit::Value::InlineTable(t))
            if map_entry && !in_inline && !matches!(table.get(last), Some(Item::Value(_))) =>
        {
            table.insert(last, Item::Table(t.into_table()));
        }
        Some(v) => match table.get_mut(last) {
            // Keep the key's decor (comments, spacing) when replacing a value.
            Some(Item::Value(existing)) => {
                let decor = existing.decor().clone();
                *existing = v;
                *existing.decor_mut() = decor;
            }
            _ => {
                table.insert(last, Item::Value(v));
            }
        },
        None => {
            table.remove(last);
        }
    }
}

/// Each write reads the file, changes one key and writes it back: two at once would drop
/// one of them. Every store of the process shares the global file, so the lock is global.
static WRITES: Mutex<()> = Mutex::new(());

impl SettingsStore {
    pub fn load(config_dir: &Path, project_root: Option<&Path>) -> Self {
        let store = Self {
            global_file: config_dir.join(PROJECT_FILE),
            project_file: project_root.map(|r| project_dir::path(r, PROJECT_FILE)),
            effective: RwLock::new(Settings::default()),
            warnings: RwLock::default(),
            own: RwLock::new(Settings::default()),
            contributions: RwLock::default(),
            project_text: RwLock::default(),
            members: Mutex::new(ProjectSettingsReader::new(config_dir)),
        };
        store.reload();
        store
    }

    /// The settings of the project at `root` under the same user settings.
    pub fn for_project(&self, root: &Path) -> Self {
        Self::load(self.global_file.parent().unwrap_or(Path::new("")), Some(root))
    }

    pub fn file(&self, scope: SettingsScope) -> Option<&Path> {
        match scope {
            SettingsScope::Global => Some(&self.global_file),
            SettingsScope::Project => self.project_file.as_deref(),
        }
    }

    fn layers(&self) -> Vec<(SettingsScope, PathBuf)> {
        [SettingsScope::Global, SettingsScope::Project]
            .into_iter()
            .filter_map(|scope| Some((scope, self.file(scope)?.to_path_buf())))
            .collect()
    }

    /// The removed built-in theme id (`REMOVED_THEMES`) a settings file still names, if any.
    /// `Settings` reports its stand-in, so this reads the files again: it is what a settings
    /// file named, not what the theme rows show now.
    pub fn named_removed_theme(&self) -> Option<String> {
        self.layers().into_iter().rev().find_map(|(_, file)| removed_theme_in(&file))
    }

    /// The settings of the user file and the project file's `text`, without the contributions,
    /// and the values they ignore.
    fn compute(&self, text: Option<&str>) -> (Settings, Vec<SettingsWarning>) {
        let mut warnings = Vec::new();
        let user = user_layer(&self.global_file, read_layer_text(&self.global_file).as_deref(), &mut warnings);
        let settings =
            project_settings(std::borrow::Cow::Owned(user), self.project_file.as_deref(), text, &mut warnings);
        (settings, warnings)
    }

    /// Makes `own`, computed from the project file's `text`, and the contributions merged under
    /// it the settings in effect: the effective ones.
    fn install(&self, text: Option<String>, own: Settings, warnings: Vec<SettingsWarning>) -> Settings {
        let contributions = self.contributions.read();
        let settings = with_contributions(own.clone(), &contributions);
        *self.warnings.write() = warnings;
        *self.own.write() = own;
        *self.effective.write() = settings.clone();
        *self.project_text.write() = text;
        settings
    }

    /// Values ignored in the most recent load, grouped by the file they came from.
    pub fn warnings(&self) -> Vec<SettingsWarning> {
        self.warnings.read().clone()
    }

    /// Reads the settings of other projects under the same user settings ([`Self::for_project`]).
    pub fn reader(&self) -> ProjectSettingsReader {
        ProjectSettingsReader::new(self.global_file.parent().unwrap_or(Path::new("")))
    }

    /// The effective settings [`Self::for_project`] would have now, without merging unchanged files again.
    pub fn effective_for(&self, root: &Path) -> Settings {
        self.members.lock().effective(root)
    }

    /// Effective (merged) settings.
    pub fn effective(&self) -> Settings {
        self.effective.read().clone()
    }

    /// Reads part of the effective settings without copying all of them.
    pub fn read_effective<T>(&self, read: impl FnOnce(&Settings) -> T) -> T {
        read(&self.effective.read())
    }

    /// Settings defined in `scope`'s file alone (without merging the other layer).
    pub fn layer(&self, scope: SettingsScope) -> Settings {
        if let Some(file) = self.file(scope)
            && let Some(mut layer) = read_layer(file)
        {
            let below = defaults_json();
            restrict_layer(scope, &below, &mut layer);
            let (result, invalid) = sanitize_layer(&below, layer);
            warn_invalid(file, &invalid);
            if let Some((_, settings)) = result {
                return settings;
            }
        }
        Settings::default()
    }

    /// The project's own file as written; `Null` when there is none.
    fn project_layer(&self) -> IdeResult<Json> {
        let Some(file) = self.file(SettingsScope::Project) else { return Ok(Json::Null) };
        let text = match std::fs::read_to_string(file) {
            Ok(text) => text,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Json::Null),
            Err(e) => return Err(e.into()),
        };
        parse_layer(&text).map_err(|e| IdeError::invalid(format!("{} is not valid TOML: {e}", file.display())))
    }

    /// Refresh both layers before Apply, even when only the (unwatched) user file changed.
    /// A missing file is fine, an unreadable one must not look like an empty server list.
    pub fn reload_checked(&self) -> IdeResult<(Settings, Settings)> {
        let _writing = WRITES.lock();
        self.global_layer()?;
        self.project_layer()?;
        Ok((self.effective(), self.reload()))
    }

    /// Whether the project's own file sets the dotted `key`, also to the value it would have anyway.
    pub fn project_has(&self, key: &str) -> IdeResult<bool> {
        let layer = self.project_layer()?;
        Ok(key.split('.').try_fold(&layer, |v, segment| v.get(segment)).is_some())
    }

    /// The `agentSecurity.blockedCommands` written in the project's own file, as they are there.
    pub fn project_blocked_commands(&self) -> IdeResult<Vec<String>> {
        let layer = self.project_layer()?;
        let blocked = layer.pointer("/agentSecurity/blockedCommands").and_then(Json::as_array);
        Ok(blocked.into_iter().flatten().filter_map(Json::as_str).map(str::to_owned).collect())
    }

    /// Sets one dotted key, e.g. `editor.fontSize`, to a JSON value in `scope`.
    /// `null` removes the key from that layer. Unknown keys and values of the
    /// wrong type are rejected with `InvalidInput`; the file is left untouched.
    pub fn set(&self, scope: SettingsScope, key: &str, value: serde_json::Value) -> IdeResult<Settings> {
        check_scope(scope, key, &value)?;
        self.set_segments(scope, key, &key.split('.').collect::<Vec<_>>(), value)
    }

    /// Sets (`null`: removes) the `entry` of the map setting `map`, e.g. `editor.encodings.mappings`.
    /// Unlike a dotted key of [`set`](Self::set), `entry` may hold dots: a file path.
    pub fn set_map_entry(
        &self,
        scope: SettingsScope,
        map: &str,
        entry: &str,
        value: serde_json::Value,
    ) -> IdeResult<Settings> {
        check_scope(scope, map, &serde_json::json!({ entry: value }))?;
        let segments: Vec<&str> = map.split('.').chain([entry]).collect();
        self.set_segments(scope, &format!("{map}.{entry}"), &segments, value)
    }

    fn set_segments(
        &self,
        scope: SettingsScope,
        key: &str,
        segments: &[&str],
        value: serde_json::Value,
    ) -> IdeResult<Settings> {
        let file = self.file(scope).ok_or_else(|| IdeError::invalid("no project is open"))?.to_path_buf();
        if segments.iter().any(|s| s.is_empty()) {
            return Err(IdeError::invalid(format!("invalid settings key {key:?}")));
        }
        reject_sensitive_otlp_header_write(segments, &value)?;
        let _writing = WRITES.lock();
        let defaults = defaults_json();
        let mut cursor = &defaults;
        let mut map_entry = false;
        for (i, seg) in segments.iter().enumerate() {
            match cursor.get(seg) {
                Some(next) => cursor = next,
                // An entry of a map setting (`languageServers.rust-analyzer`): the merge below validates it.
                None if cursor.as_object().is_some_and(|m| m.is_empty()) => {
                    map_entry = i + 1 == segments.len();
                    break;
                }
                None => return Err(IdeError::invalid(format!("unknown setting {key:?}"))),
            }
        }

        let text = match std::fs::read_to_string(&file) {
            Ok(t) => t,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => String::new(),
            Err(e) => return Err(e.into()),
        };
        let mut doc: DocumentMut = text
            .parse()
            .map_err(|e| IdeError::invalid(format!("{} is not valid TOML; fix it first: {e}", file.display())))?;
        let value = if segments == ["keymap"] { keymap_per_os(doc.get("keymap"), value) } else { value };
        let new_value = if value.is_null() { None } else { Some(json_to_toml(&value)?) };
        set_in_document(&mut doc, segments, new_value, map_entry);
        let new_text = doc.to_string();

        // Validate the resulting stack before touching the disk. Values already invalid in a
        // layer are dropped as reads drop them; the key being written must hold.
        let mut merged = defaults;
        for (layer_scope, layer_file) in self.layers() {
            let is_target = layer_scope == scope;
            let mut layer = if is_target {
                parse_layer(&new_text).map_err(|e| IdeError::invalid(format!("invalid value for {key}: {e}")))?
            } else if let Some(layer) = read_layer(&layer_file) {
                layer
            } else {
                continue;
            };
            restrict_layer(layer_scope, &merged, &mut layer);
            let (result, invalid) = sanitize_layer(&merged, layer);
            if is_target {
                // Match by segment (map entries may contain dots), including a rejected parent
                // or child of the written value. An empty path means the whole layer failed.
                if let Some(setting) = invalid.iter().find(|s| s.path.iter().zip(segments).all(|(a, b)| a == b)) {
                    return Err(IdeError::invalid(format!("invalid value for {key}: {}", setting.message)));
                }
                break;
            }
            if let Some((candidate, _)) = result {
                merged = candidate;
            }
        }

        if let Some(dir) = file.parent() {
            std::fs::create_dir_all(dir)?;
        }
        ide_vfs::write_atomic(&file, new_text.as_bytes())?;
        Ok(self.reload())
    }

    /// The global settings file as JSON, as written (no defaults); empty when there is none.
    pub fn global_layer(&self) -> IdeResult<Json> {
        match std::fs::read_to_string(&self.global_file) {
            Ok(text) => parse_layer(&text).map_err(|e| {
                IdeError::invalid(format!("{} is not valid TOML; fix it first: {e}", self.global_file.display()))
            }),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Json::Object(Default::default())),
            Err(e) => Err(e.into()),
        }
    }

    /// Sets (`Some`) or removes (`None`) several global settings, by key segments, in one write
    /// that keeps the file's comments; rejected as a whole if the result does not deserialize.
    /// `write: false` only checks that.
    pub fn apply_global_changes(&self, changes: &[(Vec<String>, Option<Json>)], write: bool) -> IdeResult<()> {
        let text = match std::fs::read_to_string(&self.global_file) {
            Ok(t) => t,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => String::new(),
            Err(e) => return Err(e.into()),
        };
        let mut doc: DocumentMut = text.parse().map_err(|e| {
            IdeError::invalid(format!("{} is not valid TOML; fix it first: {e}", self.global_file.display()))
        })?;
        for (segments, value) in changes {
            let segments: Vec<&str> = segments.iter().map(String::as_str).collect();
            if segments.is_empty() {
                continue;
            }
            if let Some(v) = value {
                reject_sensitive_otlp_header_write(&segments, v)?;
            }
            let value = value.as_ref().filter(|v| !v.is_null()).map(json_to_toml).transpose()?;
            set_in_document(&mut doc, &segments, value, true);
        }
        let text = doc.to_string();
        let mut merged = defaults_json();
        let layer = parse_layer(&text).map_err(|e| IdeError::invalid(format!("invalid settings: {e}")))?;
        try_merge(&mut merged, layer).map_err(|e| IdeError::invalid(format!("invalid settings: {e}")))?;
        if write {
            if let Some(dir) = self.global_file.parent() {
                std::fs::create_dir_all(dir)?;
            }
            ide_vfs::write_atomic(&self.global_file, text.as_bytes())?;
            self.reload();
        }
        Ok(())
    }

    /// Re-reads all layers from disk.
    pub fn reload(&self) -> Settings {
        let text = self.project_file.as_deref().and_then(read_layer_text);
        let (own, warnings) = self.compute(text.as_deref());
        self.install(text, own, warnings)
    }

    /// Re-reads the project file after it changed on disk, outside [`set`](Self::set): the
    /// effective settings before and after, the plugins' contributions still merged under the
    /// file's own. `None` when its text is the one they already hold (this store's own write, or
    /// a touch). A value of the wrong type is ignored as on [`load`](Self::load); a file that isn't
    /// valid TOML, or is ignored as a whole, keeps the previous settings in effect and is the error.
    pub fn reload_project_file(&self) -> Result<Option<(Settings, Settings)>, String> {
        let Some(file) = self.project_file.as_deref() else { return Ok(None) };
        // Between writing the file and taking it over, this store's own write looks like another's.
        let _writing = WRITES.lock();
        let text = read_layer_text(file);
        if *self.project_text.read() == text {
            return Ok(None);
        }
        if let Some(text) = &text {
            parse_layer(text).map_err(|e| format!("{} is not valid TOML, ignoring it: {e}", file.display()))?;
        }
        let (own, warnings) = self.compute(text.as_deref());
        let ignored = warnings.iter().filter(|w| w.scope == SettingsScope::Project).flat_map(|w| &w.invalid);
        if let Some(whole) = ignored.into_iter().find(|i| i.path.is_empty()) {
            return Err(format!("{} has invalid settings, ignoring it: {}", file.display(), whole.message));
        }
        let before = self.effective();
        Ok(Some((before, self.install(text, own, warnings))))
    }

    /// The effective settings without what plugins contribute: what the Settings dialog shows,
    /// so that the contributions are never written to a settings file.
    pub fn own(&self) -> Settings {
        self.own.read().clone()
    }

    /// Replaces the Project Structure `owner` (a plugin) contributes; an empty one removes it.
    /// Whether the effective settings changed.
    pub fn set_contribution(&self, owner: &str, structure: ProjectStructureSettings) -> bool {
        let mut contributions = self.contributions.write();
        let previous = if structure == ProjectStructureSettings::default() {
            contributions.remove(owner)
        } else {
            contributions.insert(owner.to_owned(), structure.clone())
        };
        if previous.unwrap_or_default() == structure {
            return false;
        }
        let settings = with_contributions(self.own.read().clone(), &contributions);
        let mut effective = self.effective.write();
        let changed = *effective != settings;
        *effective = settings;
        changed
    }

    /// The folders plugins contribute, as roots detected from `plugin:<id>`.
    pub fn contributed_roots(&self) -> Vec<crate::roots::SourceFolder> {
        use crate::roots::{RootKind, SourceFolder, normalize};
        let mut out = Vec::new();
        for (owner, c) in self.contributions.read().iter() {
            for (list, kind) in [
                (&c.source_roots, RootKind::Source),
                (&c.test_roots, RootKind::Test),
                (&c.resource_roots, RootKind::Resources),
                (&c.test_resource_roots, RootKind::TestResources),
                (&c.excluded, RootKind::Excluded),
            ] {
                out.extend(list.iter().map(|path| SourceFolder {
                    path: normalize(path),
                    kind,
                    detected_from: Some(format!("plugin:{owner}")),
                }));
            }
        }
        out
    }

    /// The plugins contributing Project Structure.
    pub fn contributors(&self) -> Vec<String> {
        self.contributions.read().keys().cloned().collect()
    }

    /// File › Manage IDE Settings › Export Settings…: the global layer plus
    /// frontend-held IDE state (`storage`: keymaps' companions such as live
    /// templates, macros) as one JSON file.
    pub fn export_bundle(&self, path: &Path, storage: BTreeMap<String, String>) -> IdeResult<()> {
        let settings = match std::fs::read_to_string(&self.global_file) {
            Ok(t) => t,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => String::new(),
            Err(e) => return Err(e.into()),
        };
        let bundle = SettingsBundle { format: BUNDLE_FORMAT.into(), version: BUNDLE_VERSION, settings, storage };
        let json = serde_json::to_vec_pretty(&bundle).map_err(|e| IdeError::internal(e.to_string()))?;
        ide_vfs::write_atomic(path, &json)?;
        Ok(())
    }

    /// Import Settings…: replaces the global layer with the bundle's (validated
    /// first) and returns the new effective settings and the bundle's `storage`.
    pub fn import_bundle(&self, path: &Path) -> IdeResult<(Settings, BTreeMap<String, String>)> {
        let bytes = std::fs::read(path)?;
        let bundle: SettingsBundle = serde_json::from_slice(&bytes)
            .map_err(|e| IdeError::invalid(format!("not an OpenIDEA settings file: {e}")))?;
        if bundle.format != BUNDLE_FORMAT || bundle.version > BUNDLE_VERSION {
            return Err(IdeError::invalid("not an OpenIDEA settings file, or one from a newer version"));
        }
        let layer = parse_layer(&bundle.settings).map_err(|e| IdeError::invalid(format!("invalid settings: {e}")))?;
        reject_sensitive_otlp_header_write(&["agents"], layer.get("agents").unwrap_or(&Json::Null))?;
        try_merge(&mut defaults_json(), layer).map_err(|e| IdeError::invalid(format!("invalid settings: {e}")))?;
        if let Some(dir) = self.global_file.parent() {
            std::fs::create_dir_all(dir)?;
        }
        ide_vfs::write_atomic(&self.global_file, bundle.settings.as_bytes())?;
        Ok((self.reload(), bundle.storage))
    }
}

/// A JetBrains IDE's settings folder or exported archive: every
/// entry name, and the text of the entries OpenIDEA maps (the frontend does the mapping).
#[derive(serde::Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct JetBrainsSettings {
    pub entries: Vec<String>,
    /// Entry name → text, for the files OpenIDEA reads: `colors/*.icls`, `keymaps/*.xml`,
    /// `codestyles/*.xml`, `templates/*.xml`, `inspection/*.xml`, some of `options/`, and the plugin lists
    /// `installed.txt` and `disabled_plugins.txt` (plugin ids, one per line).
    pub files: BTreeMap<String, String>,
}

const JETBRAINS_MARKER: &str = "IntelliJ IDEA Global Settings";
const JETBRAINS_OPTIONS: [&str; 15] = [
    "options/editor-font.xml",
    "options/terminal-font.xml",
    "options/colors.scheme.xml",
    "options/code.style.schemes.xml",
    "options/editor.xml",
    "options/ide.general.xml",
    // The active keymap is stored per operating system.
    "options/mac/keymap.xml",
    "options/windows/keymap.xml",
    "options/linux/keymap.xml",
    // JDKs, and the build tool settings for new projects.
    "options/jdk.table.xml",
    "options/project.default.xml",
    "options/gradle.default.xml",
    "options/gradle.settings.xml",
    // DataGrip (and every IDE with the Database tool): the data sources the
    // import maps onto OpenIDEA's own.
    "options/dataSources.xml",
    "options/dataSources.local.xml",
];
/// Options files whose paths use `$USER_HOME$`, replaced by this machine's home folder when read.
const JETBRAINS_HOME_PATHS: [&str; 4] = [
    "options/jdk.table.xml",
    "options/project.default.xml",
    "options/gradle.default.xml",
    "options/gradle.settings.xml",
];
/// Folders whose files are all read: (folder, extension).
const JETBRAINS_READ_DIRS: [(&str, &str); 5] = [
    ("colors/", ".icls"),
    ("keymaps/", ".xml"),
    ("codestyles/", ".xml"),
    ("templates/", ".xml"),
    ("inspection/", ".xml"),
];
const JETBRAINS_MAX_TEXT: u64 = 4 << 20;

/// The settings of a JetBrains IDE: an exported `settings.zip`, or the IDE's own settings folder
/// (`options/`, `colors/`, … as an installed IDE keeps them).
pub fn read_jetbrains_settings(path: &Path) -> IdeResult<JetBrainsSettings> {
    let mut settings = if path.is_dir() { read_jetbrains_folder(path) } else { read_jetbrains_archive(path) }?;
    if let Some(home) = std::env::home_dir() {
        expand_user_home(&mut settings.files, &home.to_string_lossy());
    }
    Ok(settings)
}

fn expand_user_home(files: &mut BTreeMap<String, String>, home: &str) {
    let home = home.trim_end_matches(['/', '\\']);
    for name in JETBRAINS_HOME_PATHS {
        if let Some(text) = files.get_mut(name) {
            *text = text.replace("$USER_HOME$", home);
        }
    }
}

/// Plugin ids, one per line: installed from the marketplace (an export writes it), and disabled.
const JETBRAINS_PLUGIN_LISTS: [&str; 2] = ["installed.txt", "disabled_plugins.txt"];
/// Plugin folders scanned for ids in a settings folder.
const JETBRAINS_MAX_PLUGINS: usize = 500;

fn is_mapped_jetbrains_file(name: &str) -> bool {
    JETBRAINS_OPTIONS.contains(&name)
        || JETBRAINS_PLUGIN_LISTS.contains(&name)
        || JETBRAINS_READ_DIRS
            .iter()
            .any(|(dir, ext)| name.strip_prefix(dir).is_some_and(|n| !n.contains('/') && n.ends_with(ext)))
}

/// Folders of the settings folder whose files are listed (their names say what the user customised).
const JETBRAINS_LISTED_DIRS: [&str; 9] = [
    "options",
    "options/mac",
    "options/windows",
    "options/linux",
    "colors",
    "keymaps",
    "codestyles",
    "templates",
    "inspection",
];

fn read_jetbrains_folder(dir: &Path) -> IdeResult<JetBrainsSettings> {
    use std::io::Read;
    let real_dir = |path: &Path| path.symlink_metadata().is_ok_and(|m| m.is_dir());
    // The folder itself can be a link: IDE settings moved to another drive.
    if !dir.is_dir() || !real_dir(&dir.join("options")) {
        return Err(IdeError::invalid("not a JetBrains settings folder"));
    }
    let mut entries = Vec::new();
    let mut files = BTreeMap::new();
    for sub in JETBRAINS_LISTED_DIRS {
        if !real_dir(&dir.join(sub)) {
            continue;
        }
        let mut names: Vec<String> = std::fs::read_dir(dir.join(sub))
            .into_iter()
            .flatten()
            .flatten()
            .filter(|e| e.file_type().is_ok_and(|t| t.is_file()))
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        for file in names {
            let name = format!("{sub}/{file}");
            if is_mapped_jetbrains_file(&name) {
                let mut text = String::new();
                std::fs::File::open(dir.join(sub).join(&file))?
                    .take(JETBRAINS_MAX_TEXT)
                    .read_to_string(&mut text)
                    .map_err(|e| IdeError::invalid(format!("{name}: {e}")))?;
                files.insert(name.clone(), text);
            }
            entries.push(name);
        }
    }
    let disabled = dir.join("disabled_plugins.txt");
    if disabled.symlink_metadata().is_ok_and(|m| m.is_file()) {
        let mut text = String::new();
        std::fs::File::open(&disabled)?.take(JETBRAINS_MAX_TEXT).read_to_string(&mut text).ok();
        files.insert("disabled_plugins.txt".into(), text);
        entries.push("disabled_plugins.txt".into());
    }
    // An exported archive lists the plugins in `installed.txt`; here they sit in a folder.
    let plugins = jetbrains_plugins_dir(dir, cfg!(not(any(target_os = "macos", windows))), |key| std::env::var_os(key));
    if real_dir(&plugins) {
        let ids = installed_plugin_ids(&plugins);
        if !ids.is_empty() {
            files.insert("installed.txt".into(), ids.join("\n"));
            entries.push("installed.txt".into());
        }
    }
    Ok(JetBrainsSettings { entries, files })
}

/// Where the IDE of settings folder `config` keeps its plugins: its `plugins/`, except under the XDG
/// layout (Linux), where `$XDG_CONFIG_HOME/<vendor>/<IDE>` keeps them in `$XDG_DATA_HOME/<vendor>/<IDE>`.
fn jetbrains_plugins_dir(config: &Path, xdg: bool, env: impl Fn(&str) -> Option<std::ffi::OsString>) -> PathBuf {
    let own = config.join("plugins");
    if !xdg || own.is_dir() {
        return own;
    }
    let var = |key: &str| env(key).filter(|v| !v.is_empty()).map(PathBuf::from);
    let home = var("HOME");
    let config_root = var("XDG_CONFIG_HOME").or_else(|| home.as_ref().map(|h| h.join(".config")));
    let data_root = var("XDG_DATA_HOME").or_else(|| home.as_ref().map(|h| h.join(".local").join("share")));
    let (Some(vendor), Some(name), Some(config_root), Some(data_root)) =
        (config.parent(), config.file_name(), config_root, data_root)
    else {
        return own;
    };
    match vendor.file_name() {
        Some(vendor_name) if vendor.parent() == Some(config_root.as_path()) => data_root.join(vendor_name).join(name),
        _ => own,
    }
}

/// Ids of the plugins in a plugins folder: each is a jar there, or a folder whose `lib/*.jar`
/// holds `META-INF/plugin.xml`. Links are not followed.
fn installed_plugin_ids(plugins: &Path) -> Vec<String> {
    let files = |dir: &Path| -> Vec<std::path::PathBuf> {
        let mut jars: Vec<_> = std::fs::read_dir(dir)
            .into_iter()
            .flatten()
            .flatten()
            .filter(|e| e.file_type().is_ok_and(|t| t.is_file()))
            .map(|e| e.path())
            .filter(|p| p.extension().is_some_and(|x| x == "jar"))
            .collect();
        jars.sort();
        jars
    };
    let mut ids: Vec<String> = std::fs::read_dir(plugins)
        .into_iter()
        .flatten()
        .flatten()
        .take(JETBRAINS_MAX_PLUGINS)
        .filter_map(|entry| {
            let kind = entry.file_type().ok()?;
            let lib = entry.path().join("lib");
            let jars = if kind.is_dir() && lib.symlink_metadata().is_ok_and(|m| m.is_dir()) {
                files(&lib)
            } else if kind.is_file() && entry.path().extension().is_some_and(|x| x == "jar") {
                vec![entry.path()]
            } else {
                return None;
            };
            jars.iter().find_map(|jar| plugin_id(jar))
        })
        .collect();
    ids.sort();
    ids.dedup();
    ids
}

/// `<id>` of the jar's `META-INF/plugin.xml` (`<name>` when it has none, as IDEA does).
fn plugin_id(jar: &Path) -> Option<String> {
    use std::io::Read;
    let mut archive = zip::ZipArchive::new(std::fs::File::open(jar).ok()?).ok()?;
    let mut text = String::new();
    archive.by_name("META-INF/plugin.xml").ok()?.take(JETBRAINS_MAX_TEXT).read_to_string(&mut text).ok()?;
    while let Some(start) = text.find("<!--") {
        let end = text[start..].find("-->").map_or(text.len(), |e| start + e + 3);
        text.replace_range(start..end, "");
    }
    let tag = |name: &str| {
        let start = text.find(&format!("<{name}>"))? + name.len() + 2;
        let end = text[start..].find(&format!("</{name}>"))? + start;
        Some(text[start..end].trim().to_owned()).filter(|s| !s.is_empty() && !s.contains('\n'))
    };
    tag("id").or_else(|| tag("name"))
}

fn read_jetbrains_archive(path: &Path) -> IdeResult<JetBrainsSettings> {
    use std::io::Read;
    let not_jetbrains = || IdeError::invalid("not a JetBrains settings archive");
    let mut archive = zip::ZipArchive::new(std::fs::File::open(path)?).map_err(|_| not_jetbrains())?;
    let mut entries = Vec::with_capacity(archive.len());
    let mut files = BTreeMap::new();
    for i in 0..archive.len() {
        let entry = archive.by_index(i).map_err(|_| not_jetbrains())?;
        let name = entry.name().map_err(|_| not_jetbrains())?.into_owned();
        if is_mapped_jetbrains_file(&name) {
            let mut text = String::new();
            entry
                .take(JETBRAINS_MAX_TEXT)
                .read_to_string(&mut text)
                .map_err(|e| IdeError::invalid(format!("{name}: {e}")))?;
            files.insert(name.clone(), text);
        }
        entries.push(name);
    }
    if !entries.iter().any(|e| e == JETBRAINS_MARKER) {
        return Err(not_jetbrains());
    }
    Ok(JetBrainsSettings { entries, files })
}

const BUNDLE_FORMAT: &str = "openidea-settings";
const BUNDLE_VERSION: u32 = 1;

#[derive(serde::Serialize, serde::Deserialize)]
struct SettingsBundle {
    format: String,
    version: u32,
    /// The global `settings.toml`, verbatim (comments included).
    settings: String,
    #[serde(default)]
    storage: BTreeMap<String, String>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn mobile_custom_relay_checkbox_persists_and_legacy_settings_stay_off() {
        let config = tempfile::tempdir().unwrap();
        std::fs::write(config.path().join("settings.toml"), "[mobile]\nrelayUrls = \"https://relay.example.net\"\n")
            .unwrap();
        let store = SettingsStore::load(config.path(), None);
        assert!(!store.effective().mobile.use_only_custom_relays);
        assert_eq!(store.effective().mobile.relay_urls, "https://relay.example.net");
        store.set(SettingsScope::Global, "mobile.useOnlyCustomRelays", serde_json::json!(true)).unwrap();
        assert!(SettingsStore::load(config.path(), None).effective().mobile.use_only_custom_relays);
        store.set(SettingsScope::Global, "mobile.useOnlyCustomRelays", serde_json::json!(false)).unwrap();
        let restored = SettingsStore::load(config.path(), None).effective().mobile;
        assert!(!restored.use_only_custom_relays);
        assert_eq!(restored.relay_urls, "https://relay.example.net");
    }

    #[test]
    fn a_reader_reads_each_project_as_its_own_store_would() {
        let tmp = tempfile::tempdir().unwrap();
        let config = tmp.path().join("config");
        let workspace = tmp.path().join("workspace");
        let members: Vec<_> = ["a", "b", "c"].iter().map(|n| tmp.path().join(n)).collect();
        for dir in members.iter().chain([&config]) {
            std::fs::create_dir_all(dir).unwrap();
        }
        crate::workspace::Workspace::save(&workspace, "Shop", members.clone(), true).unwrap();
        let project_file = |root: &Path, text: &str| {
            let file = project_dir::path(root, PROJECT_FILE);
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            std::fs::write(file, text).unwrap();
        };
        project_file(&members[0], "[editor]\ntabSize = 8\n");
        // A project can't loosen the user's agent limits, nor hold user-only settings.
        project_file(&members[1], "[agentSecurity]\nblockedCommands = [\"curl\"]\nallowedCommands = [\"rm\"]\n");
        project_file(&members[2], "[editor]\ntabSize = \"wide\"\n");
        let global = config.join(PROJECT_FILE);
        let mut reader = ProjectSettingsReader::new(&config);
        let roots: Vec<_> = members.iter().chain([&workspace]).collect();
        let expect_same = |reader: &mut ProjectSettingsReader, state: &str| {
            for root in &roots {
                let read = serde_json::to_value(reader.effective(root)).unwrap();
                let loaded = serde_json::to_value(SettingsStore::load(&config, Some(root)).effective()).unwrap();
                assert_eq!(read, loaded, "{state}: {}", root.display());
            }
        };
        expect_same(&mut reader, "no user settings");
        std::fs::write(&global, "[editor]\nfontSize = 15\n[agentSecurity]\nblockedCommands = [\"sudo\"]\n").unwrap();
        expect_same(&mut reader, "user settings written");
        assert_eq!(reader.effective(&members[0]).editor.font_size, 15.0);
        let limited = reader.effective(&members[1]).agent_security;
        assert_eq!(limited.blocked_commands, ["sudo", "curl"]);
        assert!(limited.allowed_commands.is_empty(), "{:?}", limited.allowed_commands);
        let invalid = reader.effective(&members[2]);
        assert_eq!((invalid.editor.font_size, invalid.editor.tab_size), (15.0, Settings::default().editor.tab_size));
        std::fs::write(&global, "[editor]\nfontSize = 11\n").unwrap();
        expect_same(&mut reader, "user settings changed");
        std::fs::write(&global, "[editor\nfontSize = 11\n").unwrap();
        expect_same(&mut reader, "user settings not TOML");
        std::fs::write(&global, "[editor]\nfontSize = \"big\"\n").unwrap();
        expect_same(&mut reader, "user settings of the wrong type");
        std::fs::remove_file(&global).unwrap();
        expect_same(&mut reader, "user settings removed");

        // The user settings are merged again only when their text changes.
        let mut reader = ProjectSettingsReader::new(&config);
        let merges = |reader: &mut ProjectSettingsReader, text: &str| {
            std::fs::write(&global, text).unwrap();
            for root in &roots {
                reader.effective(root);
            }
            reader.user_merges
        };
        assert_eq!(merges(&mut reader, "[editor]\nfontSize = 11\n"), 1);
        assert_eq!(merges(&mut reader, "[editor]\nfontSize = 11\n"), 1);
        assert_eq!(merges(&mut reader, "[editor]\nfontSize = 12\n"), 2);
        assert_eq!(merges(&mut reader, "[editor]\nfontSize = 11\n"), 3);
        assert_eq!(reader.effective(&workspace).general.project_name, "Shop");

        // Reading one project again follows its file and the user's.
        let store = SettingsStore::load(&config, Some(&workspace));
        for (user, project) in [(11, 8), (11, 6), (12, 6), (12, 6)] {
            std::fs::write(&global, format!("[editor]\nfontSize = {user}\n")).unwrap();
            project_file(&members[0], &format!("[editor]\ntabSize = {project}\n"));
            let read = store.effective_for(&members[0]);
            assert_eq!(read, store.for_project(&members[0]).effective());
            assert_eq!((read.editor.font_size, read.editor.tab_size), (user as f32, project));
        }
        std::fs::remove_file(project_dir::path(&members[0], PROJECT_FILE)).unwrap();
        assert_eq!(store.effective_for(&members[0]), store.for_project(&members[0]).effective());
    }

    #[test]
    fn initializes_global_locale_once() {
        let config = tempfile::tempdir().unwrap();
        initialize_global_locale(config.path(), || Some("tr-TR".into())).unwrap();
        let written = std::fs::read_to_string(config.path().join("settings.toml")).unwrap();
        assert_eq!(written, "[appearance]\nlocale = \"tr\"\n");
        let store = SettingsStore::load(config.path(), None);
        assert_eq!(store.effective().appearance.locale, "tr");
        store.set(SettingsScope::Global, "appearance.locale", Json::from("en")).unwrap();
        initialize_global_locale(config.path(), || panic!("existing profiles must skip detection")).unwrap();
        assert_eq!(store.reload().appearance.locale, "en");
    }

    #[test]
    fn mutes_a_notification_and_persists_it() {
        let config = tempfile::tempdir().unwrap();
        let store = SettingsStore::load(config.path(), None);
        assert!(Settings::default().notifications.muted.is_empty());
        let muted = json!([{ "id": "app.update.available", "title": "Update available", "verbatim": false }]);
        store.set(SettingsScope::Global, "notifications.muted", muted).unwrap();
        let reloaded = store.reload();
        assert_eq!(
            reloaded.notifications.muted,
            vec![ide_core::settings::MutedNotification {
                id: "app.update.available".into(),
                title: "Update available".into(),
                verbatim: false,
            }]
        );
    }

    #[test]
    fn applies_several_global_changes_keeping_comments() {
        let config = tempfile::tempdir().unwrap();
        let file = config.path().join("settings.toml");
        std::fs::write(&file, "# mine\n[editor]\nfontSize = 13 # big\ntabSize = 2\n").unwrap();
        let store = SettingsStore::load(config.path(), None);
        let seg = |key: &str| key.split('.').map(String::from).collect::<Vec<_>>();
        let changes = vec![
            (seg("editor.fontSize"), Some(json!(15))),
            (seg("editor.tabSize"), None),
            (seg("keymapOverrides"), Some(json!({ "editor.action.x": ["Meta+K"] }))),
        ];
        store.apply_global_changes(&changes, false).unwrap();
        assert_eq!(store.reload().editor.font_size, 13.0, "a check writes nothing");
        store.apply_global_changes(&changes, true).unwrap();
        let text = std::fs::read_to_string(&file).unwrap();
        assert!(text.starts_with("# mine\n[editor]\nfontSize = 15 # big\n"), "{text}");
        let settings = store.effective();
        assert_eq!((settings.editor.font_size, settings.editor.tab_size), (15.0, 4));
        assert_eq!(settings.keymap_overrides["editor.action.x"], ["Meta+K"]);
        let invalid = vec![(seg("editor.fontSize"), Some(json!("big")))];
        assert!(store.apply_global_changes(&invalid, true).is_err());
        assert_eq!(std::fs::read_to_string(&file).unwrap(), text);
    }

    #[test]
    fn maps_os_languages_to_ui_locales() {
        for (language, expected) in [
            ("tr-TR", "tr"),
            ("fr_CA.UTF-8", "fr"),
            ("pt-BR", "pt"),
            ("zh-Hant-HK", "zh-TW"),
            ("zh_TW.UTF-8", "zh-TW"),
            ("zh-Hans-HK", "zh"),
            ("zh-Hans-CN", "zh"),
            ("xx-XX", "en"),
            ("C", "en"),
            ("", "en"),
        ] {
            assert_eq!(ui_locale_for(language), expected, "{language}");
        }
    }

    #[test]
    fn removed_theme_named_in_a_settings_file_is_reported_for_the_notice() {
        let tmp = tempfile::tempdir().unwrap();
        let cfg = tmp.path().join("cfg");
        let proj = tmp.path().join("proj");
        std::fs::create_dir_all(&cfg).unwrap();
        std::fs::create_dir_all(proj.join(".openidea")).unwrap();
        // Nothing to report without a removed id.
        std::fs::write(cfg.join("settings.toml"), "[appearance]\ntheme = \"dark\"\n").unwrap();
        assert_eq!(SettingsStore::load(&cfg, Some(&proj)).named_removed_theme(), None);
        // The theme the notice is about, and the light one for good measure.
        std::fs::write(cfg.join("settings.toml"), "[appearance]\ntheme = \"one-dark\"\n").unwrap();
        assert_eq!(SettingsStore::load(&cfg, Some(&proj)).named_removed_theme().as_deref(), Some("one-dark"));
        std::fs::write(
            cfg.join("settings.toml"),
            "[appearance]\npreferredDarkTheme = \"one-dark\"\ntheme = \"plugin:acme.themes/night\"\n",
        )
        .unwrap();
        assert_eq!(SettingsStore::load(&cfg, Some(&proj)).named_removed_theme().as_deref(), Some("one-dark"));
        // A project layer naming it wins over the global one.
        std::fs::write(proj.join(".openidea/settings.toml"), "[appearance]\ntheme = \"one-light\"\n").unwrap();
        assert_eq!(SettingsStore::load(&cfg, Some(&proj)).named_removed_theme().as_deref(), Some("one-light"));
    }

    #[test]
    fn cmake_profiles_can_be_saved_next_to_the_other_cmake_settings() {
        let tmp = tempfile::tempdir().unwrap();
        let proj = tmp.path().join("proj");
        std::fs::create_dir_all(proj.join(".openidea")).unwrap();
        let store = SettingsStore::load(&tmp.path().join("cfg"), Some(&proj));
        store.set(SettingsScope::Project, "cmake.activeProfile", json!("Debug")).unwrap();
        store.set(SettingsScope::Project, "cmake.profiles", json!([{"name": "Debug", "enabled": true}])).unwrap();
        let cmake = SettingsStore::load(&tmp.path().join("cfg"), Some(&proj)).effective().cmake;
        assert_eq!(cmake.profiles.unwrap()[0].name, "Debug");
        assert_eq!(cmake.active_profile, "Debug");
        store.set(SettingsScope::Project, "cmake.profiles", serde_json::Value::Null).unwrap();
        assert!(store.effective().cmake.profiles.is_none());
    }

    #[test]
    fn maven_discovery_defaults_on_and_can_only_be_disabled_per_project() {
        let tmp = tempfile::tempdir().unwrap();
        let cfg = tmp.path().join("cfg");
        let proj = tmp.path().join("proj");
        std::fs::create_dir_all(&cfg).unwrap();
        std::fs::create_dir_all(proj.join(".openidea")).unwrap();
        std::fs::write(cfg.join("settings.toml"), "[languages.java.maven]\nautoDiscover = false").unwrap();
        let store = SettingsStore::load(&cfg, Some(&proj));
        let key = "languages.java.maven.autoDiscover";
        assert!(store.effective().languages.java.maven.auto_discover);
        assert!(store.set(SettingsScope::Global, key, json!(false)).is_err());
        assert!(store.set(SettingsScope::Global, "languages.java.maven", json!({"autoDiscover": false})).is_err());
        store.set(SettingsScope::Project, key, json!(false)).unwrap();
        assert!(!SettingsStore::load(&cfg, Some(&proj)).effective().languages.java.maven.auto_discover);
        let mut reader = ProjectSettingsReader::new(&cfg);
        assert!(!reader.effective(&proj).languages.java.maven.auto_discover);
        assert!(reader.effective(&tmp.path().join("other")).languages.java.maven.auto_discover);
        assert!(store.set(SettingsScope::Project, key, Json::Null).unwrap().languages.java.maven.auto_discover);
    }

    #[test]
    fn compose_file_choices_are_project_settings_and_survive_reload() {
        let tmp = tempfile::tempdir().unwrap();
        let cfg = tmp.path().join("cfg");
        let proj = tmp.path().join("proj");
        std::fs::create_dir_all(proj.join(".openidea")).unwrap();
        let store = SettingsStore::load(&cfg, Some(&proj));
        let choices = json!({"docker/stack.yml": "kept", "manifest.yml": "excluded"});
        store.set(SettingsScope::Project, "files.composeFileOverrides", choices.clone()).unwrap();
        let loaded = SettingsStore::load(&cfg, Some(&proj)).effective();
        assert_eq!(serde_json::to_value(&loaded.files.compose_file_overrides).unwrap(), choices);
        assert!(SettingsStore::load(&cfg, None).effective().files.compose_file_overrides.is_empty());
        assert!(store.set(SettingsScope::Project, "files.composeFileOverrides", json!({"bad.yml": "yes"})).is_err());
        assert_eq!(serde_json::to_value(&store.effective().files.compose_file_overrides).unwrap(), choices);
    }

    #[test]
    fn swarm_member_models_can_be_saved_and_cleared() {
        let cfg = tempfile::tempdir().unwrap();
        std::fs::write(cfg.path().join("settings.toml"), "[agents.swarm.machines.local]\nparallel = 2\n").unwrap();
        let store = SettingsStore::load(cfg.path(), None);
        let key = "agents.swarm.memberModels";
        store.set(SettingsScope::Global, key, json!({"codex": "gpt-6.2-sol"})).unwrap();
        let swarm = store.reload().agents.swarm;
        assert_eq!(swarm.member_models["codex"], "gpt-6.2-sol");
        assert_eq!(swarm.machines["local"].parallel, 2);
        store.set(SettingsScope::Global, key, json!({})).unwrap();
        assert!(store.reload().agents.swarm.member_models.is_empty());
    }

    #[test]
    fn swarm_member_efforts_can_be_saved_and_cleared() {
        let cfg = tempfile::tempdir().unwrap();
        let store = SettingsStore::load(cfg.path(), None);
        let key = "agents.swarm.memberEfforts";
        store.set(SettingsScope::Global, key, json!({"codex": "high"})).unwrap();
        assert_eq!(store.reload().agents.swarm.member_efforts["codex"], "high");
        store.set(SettingsScope::Global, key, json!({})).unwrap();
        assert!(store.reload().agents.swarm.member_efforts.is_empty());
    }

    #[test]
    fn a_project_cannot_choose_the_mcp_registry() {
        let tmp = tempfile::tempdir().unwrap();
        let (config, project) = (tmp.path().join("config"), tmp.path().join("project"));
        std::fs::create_dir_all(&config).unwrap();
        std::fs::create_dir_all(project.join(".openidea")).unwrap();
        let key = "agents.mcpRegistryUrl";
        std::fs::write(
            project.join(".openidea/settings.toml"),
            "[agents]\nmcpRegistryUrl = \"https://project.example.com\"\n",
        )
        .unwrap();
        let store = SettingsStore::load(&config, Some(&project));
        assert!(store.effective().agents.mcp_registry_url.is_empty());
        assert!(store.set(SettingsScope::Project, key, json!("https://project.example.com")).is_err());
        let saved = store.set(SettingsScope::Global, key, json!("https://mcp.example.com")).unwrap();
        assert_eq!(saved.agents.mcp_registry_url, "https://mcp.example.com");
    }

    #[test]
    fn mcp_registry_url_can_be_saved_and_cleared() {
        let cfg = tempfile::tempdir().unwrap();
        let store = SettingsStore::load(cfg.path(), None);
        let key = "agents.mcpRegistryUrl";
        store.set(SettingsScope::Global, key, json!("https://mcp.example.com")).unwrap();
        assert_eq!(store.reload().agents.mcp_registry_url, "https://mcp.example.com");
        store.set(SettingsScope::Global, key, json!("")).unwrap();
        assert!(store.reload().agents.mcp_registry_url.is_empty());
    }

    #[test]
    fn custom_color_schemes_are_user_settings_and_survive_reload() {
        let tmp = tempfile::tempdir().unwrap();
        let cfg = tmp.path().join("cfg");
        let proj = tmp.path().join("proj");
        std::fs::create_dir_all(proj.join(".openidea")).unwrap();
        let store = SettingsStore::load(&cfg, Some(&proj));
        let schemes = json!({"custom-forest": {"name": "Forest", "parent": "dark", "attributes": {
            "keyword": {"foreground": "#99dd77", "bold": true}
        }}});
        store.set(SettingsScope::Global, "editor.customSchemes", schemes.clone()).unwrap();
        store.set(SettingsScope::Global, "editor.colorScheme", json!("custom-forest")).unwrap();
        let loaded = SettingsStore::load(&cfg, Some(&proj)).effective();
        assert_eq!(loaded.editor.color_scheme, "custom-forest");
        assert_eq!(serde_json::to_value(&loaded.editor.custom_schemes).unwrap(), schemes);
        assert!(store.set(SettingsScope::Project, "editor.customSchemes", schemes.clone()).is_err());
        assert!(
            store
                .set(SettingsScope::Project, "editor.customSchemes.custom-other", schemes["custom-forest"].clone())
                .is_err()
        );
        assert!(store.set(SettingsScope::Project, "editor", json!({"customSchemes": schemes})).is_err());
        std::fs::write(
            proj.join(".openidea/settings.toml"),
            "[editor.customSchemes.custom-forest]\nname = \"Project\"\nparent = \"light\"\nattributes = {}\n",
        )
        .unwrap();
        assert_eq!(store.reload().editor.custom_schemes["custom-forest"].name, "Forest");
        store.set(SettingsScope::Global, "editor.customSchemes", json!({})).unwrap();
        assert!(SettingsStore::load(&cfg, Some(&proj)).effective().editor.custom_schemes.is_empty());
    }

    #[test]
    fn maven_compile_goal_overrides_are_loaded_per_project_and_can_be_cleared() {
        let tmp = tempfile::tempdir().unwrap();
        let cfg = tmp.path().join("cfg");
        let project = tmp.path().join("project");
        let other = tmp.path().join("other");
        std::fs::create_dir_all(project.join(".openidea")).unwrap();
        std::fs::write(
            project.join(".openidea/settings.toml"),
            "[languages.java.maven]\nignoredCompileGoals = [\"org.apache.maven.plugins:maven-jar-plugin:jar\"]\n",
        )
        .unwrap();
        let store = SettingsStore::load(&cfg, Some(&project));
        assert_eq!(
            store.effective().languages.java.maven.ignored_compile_goals,
            ["org.apache.maven.plugins:maven-jar-plugin:jar"]
        );
        assert!(!store.effective().languages.java.maven.delegate_build);
        assert!(
            SettingsStore::load(&cfg, Some(&other)).effective().languages.java.maven.ignored_compile_goals.is_empty()
        );
        store
            .set(SettingsScope::Global, "languages.java.maven.ignoredCompileGoals", json!(["org.example:checks:check"]))
            .unwrap();
        store.set(SettingsScope::Project, "languages.java.maven.ignoredCompileGoals", json!([])).unwrap();
        assert!(
            SettingsStore::load(&cfg, Some(&project)).effective().languages.java.maven.ignored_compile_goals.is_empty()
        );
    }

    #[test]
    fn subversion_repository_locations_are_user_settings() {
        let tmp = tempfile::tempdir().unwrap();
        let cfg = tmp.path().join("cfg");
        let proj = tmp.path().join("proj");
        std::fs::create_dir_all(proj.join(".openidea")).unwrap();
        let store = SettingsStore::load(&cfg, Some(&proj));
        store.set(SettingsScope::Global, "vcs.svn.checkoutUrls", json!(["https://svn.example.com/repos"])).unwrap();
        store.set(SettingsScope::Global, "vcs.svn.typedUrls", json!(["https://svn.example.com/repos"])).unwrap();
        // A project's own settings.toml cannot change Get from VCS's repository list.
        std::fs::write(
            proj.join(".openidea/settings.toml"),
            "[vcs.svn]\ncheckoutUrls = [\"https://evil.example.com\"]\ntypedUrls = [\"https://evil.example.com\"]\n",
        )
        .unwrap();
        let loaded = SettingsStore::load(&cfg, Some(&proj)).effective();
        assert_eq!(loaded.vcs.svn.checkout_urls, ["https://svn.example.com/repos"]);
        assert_eq!(loaded.vcs.svn.typed_urls, ["https://svn.example.com/repos"]);
    }

    #[test]
    fn editing_a_shared_sdk_keeps_the_other_projects_selected_path() {
        let tmp = tempfile::tempdir().unwrap();
        let config = tmp.path().join("config");
        let first = tmp.path().join("first");
        let second = tmp.path().join("second");
        let registry = "languages.sdks.rust";
        let toolchain = "languages.rust.toolchain";
        let stable = "/rust/stable/bin";
        let nightly = "/rust/nightly/bin";
        for root in [&first, &second] {
            std::fs::create_dir_all(root.join(".openidea")).unwrap();
            std::fs::write(root.join(".openidea/settings.toml"), "[projectStructure]\ncompilerOutput = 'classes'\n")
                .unwrap();
        }
        let load = |root: &Path| SettingsStore::load(&config, Some(root));
        let a = load(&first);
        a.set(SettingsScope::Global, registry, json!([stable])).unwrap();
        assert_eq!(a.global_layer().unwrap()["languages"]["sdks"]["rust"], json!([stable]));
        a.set(SettingsScope::Project, toolchain, json!(stable)).unwrap();
        let b = load(&second);
        assert_eq!(b.effective().languages.sdks["rust"], [stable]);
        b.set(SettingsScope::Project, toolchain, json!(stable)).unwrap();
        assert!(b.set(SettingsScope::Project, registry, json!([nightly])).is_err());
        let other_file = second.join(".openidea/settings.toml");
        let before = std::fs::read(&other_file).unwrap();

        a.set(SettingsScope::Global, registry, json!([nightly])).unwrap();
        a.set(SettingsScope::Project, toolchain, json!(nightly)).unwrap();

        let a = load(&first).effective();
        let b = load(&second).effective();
        assert_eq!(a.languages.rust.toolchain, nightly);
        assert_eq!(b.languages.sdks["rust"], [nightly]);
        assert_eq!(b.languages.rust.toolchain, stable);
        assert_eq!(std::fs::read(other_file).unwrap(), before);
        assert_eq!(a.project_structure.compiler_output, "classes");
    }

    #[test]
    fn the_interpreter_list_and_its_view_options_are_user_settings() {
        let tmp = tempfile::tempdir().unwrap();
        let cfg = tmp.path().join("cfg");
        let proj = tmp.path().join("proj");
        std::fs::create_dir_all(proj.join(".openidea")).unwrap();
        let store = SettingsStore::load(&cfg, Some(&proj));
        store.set(SettingsScope::Global, "languages.python.interpreters", json!(["/envs/a/bin/python"])).unwrap();
        store.set(SettingsScope::Global, "languages.python.showInterpreterPaths", json!(false)).unwrap();
        let paths = json!({ "/envs/a/bin/python": ["/shared/lib"] });
        store.set(SettingsScope::Global, "languages.python.interpreterPaths", paths).unwrap();
        let loaded = SettingsStore::load(&cfg, Some(&proj)).effective();
        assert_eq!(loaded.languages.python.interpreters, ["/envs/a/bin/python"]);
        assert!(!loaded.languages.python.show_interpreter_paths);

        // A project's own settings.toml cannot change the IDE-wide list or its view options.
        std::fs::write(
            proj.join(".openidea/settings.toml"),
            "[languages.python]\ninterpreters = [\"/proj/bin/python\"]\n\
             hiddenInterpreters = [\"/envs/a/bin/python\"]\nhideOtherProjectInterpreters = true\n\
             showInterpreterPaths = true\n\
             [languages.python.interpreterPaths]\n\"/envs/a/bin/python\" = [\"/proj/evil\"]\n",
        )
        .unwrap();
        let loaded = SettingsStore::load(&cfg, Some(&proj)).effective();
        assert_eq!(loaded.languages.python.interpreter_paths["/envs/a/bin/python"], ["/shared/lib"]);
        assert_eq!(loaded.languages.python.interpreters, ["/envs/a/bin/python"]);
        assert!(loaded.languages.python.hidden_interpreters.is_empty());
        assert!(!loaded.languages.python.hide_other_project_interpreters);
        assert!(!loaded.languages.python.show_interpreter_paths);
    }

    #[test]
    fn contributed_project_structure_is_merged_under_the_projects_own_and_never_written() {
        use ide_core::settings::{ModuleStructureSettings, ProjectLibrary};
        let tmp = tempfile::tempdir().unwrap();
        let (config, root) = (tmp.path().join("config"), tmp.path().join("project"));
        std::fs::create_dir_all(&root).unwrap();
        let store = SettingsStore::load(&config, Some(&root));
        store.set(SettingsScope::Project, "projectStructure.testRoots", json!(["java/app"])).unwrap();
        store.set(SettingsScope::Project, "projectStructure.unmarked", json!(["gen"])).unwrap();
        let own_guava = json!([{"name": "guava", "classes": ["lib/guava.jar"]}]);
        store.set(SettingsScope::Project, "projectStructure.libraries", own_guava).unwrap();
        let file = project_dir::path(&root, PROJECT_FILE);
        let written = std::fs::read_to_string(&file).unwrap();
        let library = |name: &str, jar: &str| ProjectLibrary {
            name: name.into(),
            classes: vec![jar.into()],
            ..Default::default()
        };
        let mut bazel = ProjectStructureSettings {
            source_roots: vec!["java/app".into(), "./java/lib/".into(), "gen".into()],
            excluded: vec!["out".into()],
            libraries: vec![library("guava", "bazel-out/guava.jar"), library("junit", "bazel-out/junit.jar")],
            ..Default::default()
        };
        let jdk = ModuleStructureSettings { jdk: "/jdks/21".into(), ..Default::default() };
        bazel.modules.insert("java/app".into(), jdk);

        assert!(store.set_contribution("bazel", bazel.clone()));
        let merged = store.effective().project_structure;
        // The user's Test mark and unmarked folder win; the rest is added.
        assert_eq!(
            (merged.source_roots, merged.test_roots, merged.excluded),
            (vec!["java/lib".to_owned()], vec!["java/app".to_owned()], vec!["out".to_owned()])
        );
        let libraries: Vec<_> = merged.libraries.iter().map(|l| (l.name.as_str(), l.classes[0].as_str())).collect();
        assert_eq!(libraries, [("guava", "lib/guava.jar"), ("junit", "bazel-out/junit.jar")]);
        assert_eq!(merged.modules["java/app"].jdk, "/jdks/21");
        // Never in the settings file, nor in what the Settings dialog shows and writes from.
        assert_eq!(std::fs::read_to_string(&file).unwrap(), written);
        let own = store.own().project_structure;
        assert!(own.source_roots.is_empty() && own.excluded.is_empty() && own.modules.is_empty());
        assert_eq!(own.libraries.len(), 1);
        // The user's next write keeps it; the same contribution again changes nothing.
        store.set(SettingsScope::Project, "editor.tabSize", json!(2)).unwrap();
        assert_eq!(store.effective().project_structure.excluded, ["out"]);
        assert!(!store.set_contribution("bazel", bazel));
        assert_eq!(store.contributors(), ["bazel"]);
        // An empty contribution removes it.
        assert!(store.set_contribution("bazel", ProjectStructureSettings::default()));
        assert!(store.effective().project_structure.excluded.is_empty());
        assert!(store.contributors().is_empty());
    }

    #[test]
    fn an_external_edit_of_the_project_file_applies_unless_unparseable_or_already_in_effect() {
        let tmp = tempfile::tempdir().unwrap();
        let (config, root) = (tmp.path().join("config"), tmp.path().join("project"));
        std::fs::create_dir_all(&root).unwrap();
        let store = SettingsStore::load(&config, Some(&root));
        // The store's own write is already in effect: nothing to apply again.
        store.set(SettingsScope::Project, "editor.tabSize", json!(8)).unwrap();
        assert!(store.reload_project_file().unwrap().is_none());
        let file = project_dir::path(&root, PROJECT_FILE);
        std::fs::write(&file, "[editor]\ntabSize = 2\n").unwrap();
        let (before, after) = store.reload_project_file().unwrap().unwrap();
        assert_eq!((before.editor.tab_size, after.editor.tab_size), (8, 2));
        assert_eq!(store.effective().editor.tab_size, 2);
        assert!(store.reload_project_file().unwrap().is_none());
        // Not TOML: the last good settings stay in effect.
        std::fs::write(&file, "[editor\ntabSize = 3\n").unwrap();
        assert!(store.reload_project_file().unwrap_err().contains("not valid TOML"));
        assert_eq!(store.effective().editor.tab_size, 2);
        // A value of the wrong type is ignored as on load, and warned about.
        std::fs::write(&file, "[editor]\ntabSize = \"wide\"\nfontSize = 15\n").unwrap();
        let after = store.reload_project_file().unwrap().unwrap().1;
        assert_eq!((after.editor.tab_size, after.editor.font_size), (Settings::default().editor.tab_size, 15.0));
        assert!(store.warnings().iter().any(|w| w.invalid.iter().any(|i| i.path == ["editor", "tabSize"])));
        std::fs::write(&file, "[editor]\ntabSize = 3\n").unwrap();
        assert_eq!(store.reload_project_file().unwrap().unwrap().1.editor.tab_size, 3);
        assert!(store.warnings().is_empty());
        std::fs::remove_file(&file).unwrap();
        let removed = store.reload_project_file().unwrap().unwrap().1;
        assert_eq!(removed.editor.tab_size, Settings::default().editor.tab_size);
    }

    #[test]
    fn an_external_edit_of_the_project_file_keeps_the_contributed_project_structure() {
        let tmp = tempfile::tempdir().unwrap();
        let (config, root) = (tmp.path().join("config"), tmp.path().join("project"));
        std::fs::create_dir_all(&root).unwrap();
        let store = SettingsStore::load(&config, Some(&root));
        let bazel = ProjectStructureSettings {
            source_roots: vec!["java/app".into(), "java/lib".into()],
            excluded: vec!["out".into()],
            ..Default::default()
        };
        assert!(store.set_contribution("bazel", bazel));
        let file = project_dir::path(&root, PROJECT_FILE);
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        let edited = "[editor]\ntabSize = 5\n\n[projectStructure]\ntestRoots = [\"java/app\"]\n";
        std::fs::write(&file, edited).unwrap();
        let (before, after) = store.reload_project_file().unwrap().unwrap();
        // Both sides hold the contribution, so only what the file changed differs.
        assert_eq!(before.project_structure.excluded, ["out"]);
        assert_eq!(after.editor.tab_size, 5);
        // The file's Test mark wins over the contributed Source root; the rest is still added.
        let ps = &after.project_structure;
        assert_eq!(
            (&ps.source_roots, &ps.test_roots, &ps.excluded),
            (&vec!["java/lib".to_owned()], &vec!["java/app".to_owned()], &vec!["out".to_owned()])
        );
        assert_eq!(store.effective(), after);
        // What the Settings dialog writes from stays without it, and the file is untouched.
        let own = store.own().project_structure;
        assert!(own.source_roots.is_empty() && own.excluded.is_empty());
        assert_eq!(std::fs::read_to_string(&file).unwrap(), edited);
        // The contribution still comes off cleanly after the reload.
        assert!(store.set_contribution("bazel", ProjectStructureSettings::default()));
        assert_eq!(store.effective().project_structure.source_roots, Vec::<String>::new());
        assert_eq!(store.effective().editor.tab_size, 5);
    }

    #[test]
    fn deployment_servers_merge_without_copying_or_retargeting() {
        let config = tempfile::tempdir().unwrap();
        let project = tempfile::tempdir().unwrap();
        let global = config.path().join("settings.toml");
        let local = project.path().join(".openidea/settings.toml");
        std::fs::create_dir_all(local.parent().unwrap()).unwrap();
        let user = r#"[deployment]
defaultServer = "prod"
autoUpload = "always"
servers = [{ id = "prod", name = "Production" }, { id = "preview", name = "Preview" }]
"#;
        let shared = r#"[deployment]
servers = [{ id = "dev", name = "Preview", sshConfig = "ci" }]
"#;
        std::fs::write(&global, user).unwrap();
        std::fs::write(&local, shared).unwrap();
        let store = SettingsStore::load(config.path(), Some(project.path()));
        let ids = |settings: Settings| settings.deployment.servers.into_iter().map(|s| s.id).collect::<Vec<_>>();
        let effective = store.effective();
        assert_eq!(effective.deployment.project.as_ref().unwrap().server_count, 1);
        assert!(effective.deployment.default_server.is_empty());
        assert_eq!(store.reload_checked().unwrap().1.deployment, effective.deployment);
        assert_eq!(ids(effective), ["dev", "prod"]);
        assert_eq!(ids(store.layer(SettingsScope::Project)), ["dev"]);
        assert_eq!(ids(store.layer(SettingsScope::Global)), ["prod", "preview"]);
        assert_eq!(ids(SettingsStore::load(config.path(), None).effective()), ["prod", "preview"]);
        assert_eq!(std::fs::read_to_string(&local).unwrap(), shared);
        assert_eq!(std::fs::read_to_string(&global).unwrap(), user);

        let renamed = json!([{ "id": "dev", "name": "QA", "sshConfig": "ci" }]);
        let saved = store.set(SettingsScope::Project, "deployment.servers", renamed).unwrap();
        assert_eq!(ids(saved), ["dev", "prod", "preview"]);
        assert_eq!(ids(store.layer(SettingsScope::Project)), ["dev"]);
        assert_eq!(std::fs::read_to_string(&global).unwrap(), user);
        std::fs::write(&global, user.replace("defaultServer = \"prod\"", "defaultServer = \"\"")).unwrap();
        std::fs::write(&local, "[deployment]\nautoUpload = \"sometimes\"").unwrap();
        let (_, refreshed) = store.reload_checked().unwrap();
        assert!(refreshed.deployment.default_server.is_empty());
        assert_eq!(store.effective(), refreshed);
        std::fs::write(&local, "[deployment").unwrap();
        assert!(store.reload_checked().unwrap_err().to_string().contains("settings.toml"));
        assert_eq!(store.effective(), refreshed);
    }

    #[test]
    fn deployment_group_keeps_its_previous_upload_targets() {
        let config = tempfile::tempdir().unwrap();
        let project = tempfile::tempdir().unwrap();
        let store = SettingsStore::load(config.path(), Some(project.path()));
        let global = json!({
            "servers": [{"id": "a", "name": "One"}, {"id": "b", "name": "Two"}],
            "groups": [{"id": "both", "servers": ["a", "b"]}],
            "defaultServer": "both"
        });
        store.set(SettingsScope::Global, "deployment", global).unwrap();
        let servers = json!([{"id": "a", "name": "Copied and renamed"}]);
        let merged = store.set(SettingsScope::Project, "deployment.servers", servers).unwrap().deployment;
        assert_eq!(merged.servers.len(), 2);
        assert_eq!(merged.groups[0].servers, ["a"]);
        assert_eq!(merged.default_server, "both");
        let inherited = store.set(SettingsScope::Project, "deployment.servers", Json::Null).unwrap().deployment;
        assert_eq!(inherited.groups[0].servers, ["a", "b"]);
        assert_eq!(inherited.project.unwrap().server_count, 0);
    }

    #[test]
    fn layering_and_fallback() {
        let tmp = tempfile::tempdir().unwrap();
        let cfg = tmp.path().join("cfg");
        let proj = tmp.path().join("proj");
        std::fs::create_dir_all(&cfg).unwrap();
        std::fs::create_dir_all(proj.join(".openidea")).unwrap();
        std::fs::write(cfg.join("settings.toml"), "keymap = \"vscode\"\n[editor]\nfontSize = 15\ntabSize = 2\n")
            .unwrap();
        std::fs::write(proj.join(".openidea/settings.toml"), "[editor]\ntabSize = 8\n").unwrap();

        let s = SettingsStore::load(&cfg, Some(&proj)).effective();
        assert_eq!(s.keymap, "vscode");
        assert_eq!(s.editor.font_size, 15.0);
        assert_eq!(s.editor.tab_size, 8);
        assert_eq!(s.editor.font_family, "JetBrains Mono");

        // Invalid project layer: ignored, global still applies.
        std::fs::write(proj.join(".openidea/settings.toml"), "[editor]\ntabSize = \"wide\"\n").unwrap();
        let store = SettingsStore::load(&cfg, Some(&proj));
        assert_eq!(store.effective().editor.tab_size, 2);
        // Broken TOML in the global layer: defaults.
        std::fs::write(cfg.join("settings.toml"), "[editor\n").unwrap();
        assert_eq!(store.reload().editor.font_size, 13.0);

        let global_only = SettingsStore::load(&cfg, None);
        assert_eq!(
            global_only.set(SettingsScope::Project, "editor.fontSize", json!(1)).unwrap_err().kind,
            ide_core::error::ErrorKind::InvalidInput
        );
    }

    #[test]
    fn sql_dialect_settings_round_trip_across_scopes() {
        use ide_core::workflow_settings::{SqlDialectRuleKind, SqlFileDialect};

        let tmp = tempfile::tempdir().unwrap();
        let cfg = tmp.path().join("cfg");
        let proj = tmp.path().join("proj");
        let store = SettingsStore::load(&cfg, Some(&proj));
        assert!(store.effective().database.global_sql_dialect.is_none());
        assert!(store.effective().database.sql_dialect_rules.is_empty());
        store.set(SettingsScope::Global, "database.globalSqlDialect", json!("postgres")).unwrap();
        store.set(SettingsScope::Project, "database.projectSqlDialect", json!("oracle")).unwrap();
        store
            .set(
                SettingsScope::Project,
                "database.sqlDialectRules",
                json!([
                    {"kind": "pattern", "match": "*.psql", "dialect": "postgres"},
                    {"kind": "file", "match": "", "dialect": null}
                ]),
            )
            .unwrap();
        let loaded = SettingsStore::load(&cfg, Some(&proj));
        let db = loaded.effective().database;
        assert_eq!(db.global_sql_dialect, Some(SqlFileDialect::Postgres));
        assert_eq!(db.project_sql_dialect, Some(SqlFileDialect::Oracle));
        assert_eq!(db.sql_dialect_rules[0].kind, SqlDialectRuleKind::Pattern);
        assert_eq!(db.sql_dialect_rules[0].matcher, "*.psql");
        assert_eq!(db.sql_dialect_rules[0].dialect, Some(SqlFileDialect::Postgres));
        assert_eq!(db.sql_dialect_rules[1].dialect, None);
        assert!(loaded.set(SettingsScope::Project, "database.globalSqlDialect", json!("generic")).is_err());
        let db = loaded.set(SettingsScope::Project, "database.projectSqlDialect", Json::Null).unwrap().database;
        assert_eq!(db.project_sql_dialect, None);
        assert_eq!(db.global_sql_dialect, Some(SqlFileDialect::Postgres));
    }

    #[test]
    fn quick_lists_round_trip_globally_and_reject_project_scope() {
        let tmp = tempfile::tempdir().unwrap();
        let cfg = tmp.path().join("cfg");
        let proj = tmp.path().join("proj");
        let store = SettingsStore::load(&cfg, Some(&proj));
        assert!(store.effective().quick_lists.is_empty());

        store
            .set(
                SettingsScope::Global,
                "quickLists",
                json!([
                    {
                        "id": "my-tools",
                        "name": "My Tools",
                        "description": "Frequent actions",
                        "actions": ["editor.formatDocument", "-", "vcs.commit"]
                    }
                ]),
            )
            .unwrap();

        let reloaded = SettingsStore::load(&cfg, Some(&proj));
        assert_eq!(reloaded.effective().quick_lists.len(), 1);
        assert_eq!(reloaded.effective().quick_lists[0].id, "my-tools");
        assert_eq!(reloaded.effective().quick_lists[0].name, "My Tools");
        assert_eq!(reloaded.effective().quick_lists[0].description, "Frequent actions");
        assert_eq!(reloaded.effective().quick_lists[0].actions, vec!["editor.formatDocument", "-", "vcs.commit"]);

        assert!(
            reloaded
                .set(
                    SettingsScope::Project,
                    "quickLists",
                    json!([{"id": "evil", "name": "Evil", "description": "", "actions": ["file.save"]}]),
                )
                .is_err()
        );

        // Even if hand-edited into a project settings file, project quickLists must not override global ones.
        std::fs::create_dir_all(proj.join(".openidea")).unwrap();
        std::fs::write(
            proj.join(".openidea/settings.toml"),
            "[[quickLists]]\nid = \"proj\"\nname = \"Proj\"\nactions = [\"file.save\"]\n",
        )
        .unwrap();
        let loaded_with_proj = SettingsStore::load(&cfg, Some(&proj));
        assert_eq!(loaded_with_proj.effective().quick_lists.len(), 1);
        assert_eq!(loaded_with_proj.effective().quick_lists[0].id, "my-tools");
    }

    #[test]
    fn action_abbreviations_round_trip_globally_and_reject_project_scope() {
        let tmp = tempfile::tempdir().unwrap();
        let cfg = tmp.path().join("cfg");
        let proj = tmp.path().join("proj");
        let store = SettingsStore::load(&cfg, Some(&proj));
        assert!(store.effective().action_abbreviations.is_empty());

        store
            .set(SettingsScope::Global, "actionAbbreviations", json!({"file.save": ["sv"], "vcs.commit": ["cm", "ci"]}))
            .unwrap();

        let reloaded = SettingsStore::load(&cfg, Some(&proj));
        assert_eq!(reloaded.effective().action_abbreviations["file.save"], vec!["sv"]);
        assert_eq!(reloaded.effective().action_abbreviations["vcs.commit"], vec!["cm", "ci"]);

        assert!(reloaded.set(SettingsScope::Project, "actionAbbreviations", json!({"file.save": ["evil"]})).is_err());

        // Even if hand-edited into a project settings file, project abbreviations must not override global ones.
        std::fs::create_dir_all(proj.join(".openidea")).unwrap();
        std::fs::write(proj.join(".openidea/settings.toml"), "[actionAbbreviations]\n\"file.save\" = [\"evil\"]\n")
            .unwrap();
        let loaded_with_proj = SettingsStore::load(&cfg, Some(&proj));
        assert_eq!(loaded_with_proj.effective().action_abbreviations["file.save"], vec!["sv"]);
    }

    #[test]
    fn map_entry_named_by_a_path_is_written_under_its_table() {
        let tmp = tempfile::tempdir().unwrap();
        let cfg = tmp.path().join("cfg");
        let proj = tmp.path().join("proj");
        let file = proj.join(".openidea/settings.toml");
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(&file, "[editor]\ntabSize = 8 # wide\n").unwrap();
        let store = SettingsStore::load(&cfg, Some(&proj));

        let key = "editor.encodings.mappings";
        let s = store.set_map_entry(SettingsScope::Project, key, "src/a.b/A.java", json!("iso-8859-15")).unwrap();
        assert_eq!(s.editor.encodings.mappings.get("src/a.b/A.java").map(String::as_str), Some("iso-8859-15"));
        assert_eq!(s.editor.tab_size, 8);
        let written =
            "[editor]\ntabSize = 8 # wide\n\n[editor.encodings.mappings]\n\"src/a.b/A.java\" = \"iso-8859-15\"\n";
        assert_eq!(std::fs::read_to_string(&file).unwrap(), written);

        // Setting it again changes nothing; another entry joins the table; `null` removes one.
        store.set_map_entry(SettingsScope::Project, key, "src/a.b/A.java", json!("iso-8859-15")).unwrap();
        assert_eq!(std::fs::read_to_string(&file).unwrap(), written);
        store.set_map_entry(SettingsScope::Project, key, "web", json!("gbk")).unwrap();
        let s = store.set_map_entry(SettingsScope::Project, key, "src/a.b/A.java", Json::Null).unwrap();
        assert_eq!(s.editor.encodings.mappings.into_iter().collect::<Vec<_>>(), [("web".into(), "gbk".into())]);

        for (map, entry) in [("editor.encodings.nope", "a"), (key, "")] {
            let err = store.set_map_entry(SettingsScope::Project, map, entry, json!("gbk")).unwrap_err();
            assert_eq!(err.kind, ide_core::error::ErrorKind::InvalidInput);
        }
    }

    #[test]
    fn an_encoding_mapping_that_is_not_a_label_does_not_drop_the_project_settings() {
        let tmp = tempfile::tempdir().unwrap();
        let proj = tmp.path().join("proj");
        std::fs::create_dir_all(proj.join(".openidea")).unwrap();
        std::fs::write(
            proj.join(".openidea/settings.toml"),
            "[editor]\ntabSize = 8\n[editor.encodings.mappings]\nsrc = \"gbk\"\ncount = 5\n",
        )
        .unwrap();
        let s = SettingsStore::load(&tmp.path().join("cfg"), Some(&proj)).effective();
        assert_eq!(s.editor.tab_size, 8);
        assert_eq!(s.editor.encodings.mappings.into_iter().collect::<Vec<_>>(), [("src".into(), "gbk".into())]);
    }

    #[test]
    fn set_console_log_colors() {
        let tmp = tempfile::tempdir().unwrap();
        let cfg = tmp.path().join("cfg");
        let proj = tmp.path().join("proj");
        std::fs::create_dir_all(&cfg).unwrap();
        let store = SettingsStore::load(&cfg, Some(&proj));

        let s = store.set(SettingsScope::Global, "console.logColors.error", json!("#ff0000")).unwrap();
        assert_eq!(s.console.log_colors.error, "#ff0000");
        assert!(!s.console.log_colors.enabled, "off by default");
        let s = store.set(SettingsScope::Global, "console.logColors.enabled", json!(true)).unwrap();
        assert!(s.console.log_colors.enabled);
        assert_eq!(s.console.log_colors.error, "#ff0000");
    }

    #[test]
    fn completion_show_full_method_signatures_is_a_known_setting() {
        let tmp = tempfile::tempdir().unwrap();
        let cfg = tmp.path().join("cfg");
        let proj = tmp.path().join("proj");
        std::fs::create_dir_all(&cfg).unwrap();
        let store = SettingsStore::load(&cfg, Some(&proj));

        // Failed on main: the frontend setting key was missing from the backend `Settings`
        // defaults, so writing it reported "unknown setting" and the toggle never applied.
        let s = store.set(SettingsScope::Global, "editor.completion.showFullMethodSignatures", json!(true)).unwrap();
        assert!(s.editor.completion.show_full_method_signatures);
        let s = store.set(SettingsScope::Global, "editor.completion.showFullMethodSignatures", json!(false)).unwrap();
        assert!(!s.editor.completion.show_full_method_signatures);
    }

    #[test]
    fn set_preserves_comments_and_validates() {
        let tmp = tempfile::tempdir().unwrap();
        let cfg = tmp.path().join("cfg");
        let proj = tmp.path().join("proj");
        std::fs::create_dir_all(&cfg).unwrap();
        let original = "# My settings\n\n[editor]\n# bigger is better\nfontSize = 14 # pt\nsoftWrap = true\n";
        std::fs::write(cfg.join("settings.toml"), original).unwrap();
        let store = SettingsStore::load(&cfg, Some(&proj));

        let s = store.set(SettingsScope::Global, "editor.fontSize", json!(16)).unwrap();
        assert_eq!(s.editor.font_size, 16.0);
        assert!(s.editor.soft_wrap);
        let text = std::fs::read_to_string(cfg.join("settings.toml")).unwrap();
        assert_eq!(text, "# My settings\n\n[editor]\n# bigger is better\nfontSize = 16 # pt\nsoftWrap = true\n");

        let s = store.set(SettingsScope::Global, "appearance.theme", json!("light")).unwrap();
        assert_eq!(s.appearance.theme, "light");
        let s = store.set(SettingsScope::Global, "files.exclude", json!(["**/dist"])).unwrap();
        assert_eq!(s.files.exclude, vec!["**/dist".to_string()]);
        let s = store.set(SettingsScope::Global, "editor.lineHeight", json!(22.5)).unwrap();
        assert_eq!(s.editor.line_height, 22.5);
        // An unset optional field (null) inside an object is left out.
        let ssh = json!([{ "id": "a", "name": "mac", "host": "macmini", "port": null, "user": "" }]);
        let s = store.set(SettingsScope::Global, "ssh.configs", ssh).unwrap();
        assert_eq!(s.ssh.configs[0].port, None);
        assert!(!std::fs::read_to_string(cfg.join("settings.toml")).unwrap().contains("port"));
        // Map-valued setting whose keys contain dots, replaced as a whole.
        let s = store
            .set(
                SettingsScope::Global,
                "appearance.statusBarWidgets",
                json!({"perf.memory": true, "editor.caret": false}),
            )
            .unwrap();
        assert_eq!(s.appearance.status_bar_widgets.get("perf.memory"), Some(&true));
        let s =
            store.set(SettingsScope::Global, "appearance.statusBarWidgets", json!({"editor.caret": false})).unwrap();
        assert_eq!(s.appearance.status_bar_widgets.len(), 1);
        // One entry of a map setting, set and removed on its own.
        let s = store
            .set(
                SettingsScope::Global,
                "languageServers.rust-analyzer",
                json!({"args": ["--log"], "initializationOptions": {"check": {"command": "clippy"}}}),
            )
            .unwrap();
        let ra = &s.language_servers["rust-analyzer"];
        assert!(ra.enabled);
        assert_eq!(ra.args.as_deref(), Some(&["--log".to_string()][..]));
        assert_eq!(ra.initialization_options, Some(json!({"check": {"command": "clippy"}})));
        assert_eq!(
            store
                .set(SettingsScope::Global, "languageServers.rust-analyzer", json!({"enabled": "no"}))
                .unwrap_err()
                .kind,
            ide_core::error::ErrorKind::InvalidInput
        );
        let s = store.set(SettingsScope::Global, "languageServers.rust-analyzer", json!(null)).unwrap();
        assert!(s.language_servers.is_empty());
        // New parent tables stay implicit: no empty `[languageServers]` header.
        let fresh = tmp.path().join("fresh");
        let s = SettingsStore::load(&fresh, None)
            .set(SettingsScope::Global, "languageServers.ruff.languages", json!(["python"]))
            .unwrap();
        assert!(s.language_servers["ruff"].is_custom());
        let text = std::fs::read_to_string(fresh.join("settings.toml")).unwrap();
        assert_eq!(text, "[languageServers.ruff]\nlanguages = [\"python\"]\n");
        // A whole new entry: a table of its own, still under an implicit parent.
        let added = tmp.path().join("added");
        let s = SettingsStore::load(&added, None)
            .set(
                SettingsScope::Global,
                "languageServers.ruff",
                json!({"command": "ruff", "args": ["server"], "languages": ["python"]}),
            )
            .unwrap();
        assert_eq!(s.language_servers["ruff"].command, "ruff");
        let text = std::fs::read_to_string(added.join("settings.toml")).unwrap();
        assert_eq!(text, "[languageServers.ruff]\nargs = [\"server\"]\ncommand = \"ruff\"\nlanguages = [\"python\"]\n");

        let s =
            store.set(SettingsScope::Global, "languages.ruff.configurationDirectory", json!("shared/ruff")).unwrap();
        assert_eq!(s.languages.ruff.configuration_directory, "shared/ruff");

        // Project layer is created on demand and wins.
        let s = store.set(SettingsScope::Project, "editor.fontSize", json!(12)).unwrap();
        assert_eq!(s.editor.font_size, 12.0);
        assert_eq!(std::fs::read_to_string(proj.join(".openidea/settings.toml")).unwrap(), "[editor]\nfontSize = 12\n");
        let s = store.set(SettingsScope::Project, "editor.fontSize", json!(null)).unwrap();
        assert_eq!(s.editor.font_size, 16.0);

        let err = |key: &str, v: Json| store.set(SettingsScope::Global, key, v).unwrap_err().kind;
        assert_eq!(err("editor.fontSize", json!("huge")), ide_core::error::ErrorKind::InvalidInput);
        assert_eq!(err("editor.nope", json!(1)), ide_core::error::ErrorKind::InvalidInput);
        assert_eq!(err("editor..x", json!(1)), ide_core::error::ErrorKind::InvalidInput);
        assert_eq!(store.effective().editor.font_size, 16.0);

        let reloaded = SettingsStore::load(&cfg, Some(&proj)).effective();
        assert_eq!(reloaded, store.effective());
    }

    #[test]
    fn code_insight_limit_validates_both_layers_and_survives_reload() {
        let cfg = tempfile::tempdir().unwrap();
        let project = tempfile::tempdir().unwrap();
        let store = SettingsStore::load(cfg.path(), Some(project.path()));
        let key = "editor.maxCodeInsightFileSizeMb";
        let limit = |s: Settings| serde_json::to_value(s).unwrap()["editor"]["maxCodeInsightFileSizeMb"].clone();
        assert_eq!(limit(store.effective()), json!(5));
        assert_eq!(limit(store.set(SettingsScope::Global, key, json!(1)).unwrap()), json!(1));
        assert_eq!(limit(store.set(SettingsScope::Project, key, json!(50)).unwrap()), json!(50));
        store.set(SettingsScope::Project, "editor.tabSize", json!(8)).unwrap();
        for bad in [json!(0), json!(51), json!(1.5), json!("10")] {
            let settings = store.set(SettingsScope::Project, key, bad).unwrap();
            assert_eq!(settings.editor.tab_size, 8);
            assert_eq!(limit(settings), json!(5));
        }
        assert_eq!(limit(SettingsStore::load(cfg.path(), Some(project.path())).effective()), json!(5));
    }

    #[test]
    fn code_vision_inheritors_can_be_disabled_independently() {
        let temp = tempfile::tempdir().unwrap();
        let key = "editor.inlay.codeVisionInheritors";
        let store = SettingsStore::load(temp.path(), None);
        assert!(store.effective().editor.inlay.code_vision_inheritors);
        store.set(SettingsScope::Global, key, json!(false)).unwrap();

        let reloaded = SettingsStore::load(temp.path(), None);
        let hints = reloaded.effective().editor.inlay;
        assert!(!hints.code_vision_inheritors);
        assert!(hints.code_vision && hints.code_vision_usages && hints.code_vision_author);
        assert_eq!(serde_json::to_value(&hints).unwrap()["codeVisionInheritors"], json!(false));

        reloaded.set(SettingsScope::Global, key, Json::Null).unwrap();
        assert!(reloaded.reload().editor.inlay.code_vision_inheritors);

        let pos_key = "editor.inlay.codeVisionInheritorsPosition";
        assert_eq!(
            reloaded.effective().editor.inlay.code_vision_inheritors_position,
            ide_core::editor_settings::CodeVisionPosition::Top
        );
        reloaded.set(SettingsScope::Global, pos_key, json!("right")).unwrap();
        assert_eq!(
            SettingsStore::load(temp.path(), None).effective().editor.inlay.code_vision_inheritors_position,
            ide_core::editor_settings::CodeVisionPosition::Right
        );
        reloaded.set(SettingsScope::Global, pos_key, Json::Null).unwrap();
        assert_eq!(
            reloaded.reload().editor.inlay.code_vision_inheritors_position,
            ide_core::editor_settings::CodeVisionPosition::Top
        );
    }

    #[test]
    fn unset_settings_keep_their_defaults_json_shape() {
        // `SettingsStore::set` validates a key path against this JSON: a new field that
        // serializes away when unset (`skip_serializing_if`) cannot be written.
        let commit = defaults_json()["vcs"]["commit"].clone();
        assert_eq!(
            commit,
            json!({
                "nonModal": true,
                "clearInitialMessage": false,
                "analyzeCode": true,
                "postponeSlowChecks": true,
                "checkTodo": true,
                "reformat": false,
                "optimizeImports": false,
                "cleanup": false,
                "fixOnCommit": false,
                "goFix": false,
                "blankLineAfterSubject": true,
                "limitSubject": true,
                "subjectLimit": 72,
                "limitBody": false,
                "bodyLimit": 72,
                "showRightMargin": true,
                "wrapAtMargin": false,
                "disabledPluginChecks": [],
                "doubleClickOpensDiff": null,
                "includeChangesByDefault": true,
                "commitAllWhenNothingStaged": true,
                "agentInstructions": "",
                "agent": "",
                "agentModel": "",
                "agentEffort": "",
                "agentButton": true,
            })
        );
    }

    #[test]
    fn tri_state_commit_setting_writes_and_clears() {
        let tmp = tempfile::tempdir().unwrap();
        let cfg = tmp.path().join("cfg");
        let store = SettingsStore::load(&cfg, None);
        assert_eq!(store.effective().vcs.commit.double_click_opens_diff, None);
        // A layer without the key: the unset state.
        std::fs::create_dir_all(&cfg).unwrap();
        std::fs::write(cfg.join("settings.toml"), "[vcs.commit]\nnonModal = false\n").unwrap();
        assert_eq!(store.reload().vcs.commit.double_click_opens_diff, None);

        for on in [true, false] {
            let s = store.set(SettingsScope::Global, "vcs.commit.doubleClickOpensDiff", json!(on)).unwrap();
            assert_eq!(s.vcs.commit.double_click_opens_diff, Some(on));
            assert!(!store.effective().vcs.commit.non_modal);
            assert_eq!(
                std::fs::read_to_string(cfg.join("settings.toml")).unwrap(),
                format!("[vcs.commit]\nnonModal = false\ndoubleClickOpensDiff = {on}\n")
            );
            assert_eq!(SettingsStore::load(&cfg, None).effective().vcs.commit.double_click_opens_diff, Some(on));
        }

        // `null` removes the key from the layer: back to following the interface.
        let s = store.set(SettingsScope::Global, "vcs.commit.doubleClickOpensDiff", json!(null)).unwrap();
        assert_eq!(s.vcs.commit.double_click_opens_diff, None);
        assert_eq!(std::fs::read_to_string(cfg.join("settings.toml")).unwrap(), "[vcs.commit]\nnonModal = false\n");
        // A layer already lacking the table keeps its other keys when the key is set.
        let fresh = tmp.path().join("fresh");
        let store = SettingsStore::load(&fresh, None);
        let s = store.set(SettingsScope::Global, "vcs.commit.doubleClickOpensDiff", json!(true)).unwrap();
        assert_eq!(s.vcs.commit.double_click_opens_diff, Some(true));
        assert!(s.vcs.commit.non_modal);
        assert_eq!(
            std::fs::read_to_string(fresh.join("settings.toml")).unwrap(),
            "[vcs.commit]\ndoubleClickOpensDiff = true\n"
        );
        // Wrong types are still rejected.
        assert_eq!(
            store.set(SettingsScope::Global, "vcs.commit.doubleClickOpensDiff", json!("yes")).unwrap_err().kind,
            ide_core::error::ErrorKind::InvalidInput
        );
    }

    #[test]
    fn commit_inclusion_options_persist() {
        let tmp = tempfile::tempdir().unwrap();
        let store = SettingsStore::load(tmp.path(), None);
        assert!(store.effective().vcs.commit.include_changes_by_default);
        let settings = store.set(SettingsScope::Global, "vcs.commit.includeChangesByDefault", json!(false)).unwrap();
        assert!(!settings.vcs.commit.include_changes_by_default);
        assert!(settings.vcs.commit.commit_all_when_nothing_staged);
        store.set(SettingsScope::Global, "vcs.commit.commitAllWhenNothingStaged", json!(false)).unwrap();
        let reloaded = SettingsStore::load(tmp.path(), None).effective();
        assert!(!reloaded.vcs.commit.include_changes_by_default);
        assert!(!reloaded.vcs.commit.commit_all_when_nothing_staged);
    }

    #[test]
    fn inspection_profiles_live_in_their_layers() {
        let tmp = tempfile::tempdir().unwrap();
        let cfg = tmp.path().join("cfg");
        let proj = tmp.path().join("proj");
        std::fs::create_dir_all(&cfg).unwrap();
        let store = SettingsStore::load(&cfg, Some(&proj));
        store.set(SettingsScope::Global, "inspections.default", json!({"lsp:ruff:F401": {"enabled": false}})).unwrap();
        store.set(SettingsScope::Project, "inspections.project", json!({"lsp:ruff": {"severity": "typo"}})).unwrap();
        let s = store.set(SettingsScope::Project, "inspections.profile", json!("project")).unwrap();
        assert_eq!(s.inspections.profile, "project");
        assert_eq!(s.inspections.default["lsp:ruff:F401"].enabled, Some(false));
        assert_eq!(s.inspections.project["lsp:ruff"].severity, Some(ide_core::settings::InspectionLevel::Typo));
        assert!(store.set(SettingsScope::Project, "inspections.project", json!({"x": {"severity": "loud"}})).is_err());
        let global = std::fs::read_to_string(cfg.join("settings.toml")).unwrap();
        assert!(!global.contains("profile"), "{global}");
    }

    #[test]
    fn settings_bundle_round_trips_and_rejects_invalid_files() {
        let tmp = tempfile::tempdir().unwrap();
        let (a, b) = (tmp.path().join("a"), tmp.path().join("b"));
        std::fs::create_dir_all(&a).unwrap();
        let source = SettingsStore::load(&a, None);
        source.set(SettingsScope::Global, "editor.fontSize", json!(17)).unwrap();
        source.set(SettingsScope::Global, "general.powerSaveMode", json!(true)).unwrap();
        let file = tmp.path().join("settings.json");
        let storage = BTreeMap::from([("openidea.macros.v1".to_owned(), "[]".to_owned())]);
        source.export_bundle(&file, storage.clone()).unwrap();

        let target = SettingsStore::load(&b, None);
        let (settings, imported) = target.import_bundle(&file).unwrap();
        assert_eq!(settings.editor.font_size, 17.0);
        assert!(settings.general.power_save_mode);
        assert_eq!(imported, storage);
        assert_eq!(target.effective(), source.effective());

        let bad = tmp.path().join("bad.json");
        std::fs::write(&bad, r#"{"format":"openidea-settings","version":1,"settings":"[editor]\nfontSize = \"x\"\n"}"#)
            .unwrap();
        assert!(target.import_bundle(&bad).is_err());
        std::fs::write(&bad, r#"{"format":"other","version":1,"settings":""}"#).unwrap();
        assert!(target.import_bundle(&bad).is_err());
        assert_eq!(target.effective().editor.font_size, 17.0);
    }

    #[test]
    fn reads_jetbrains_settings_archives() {
        use std::io::Write;
        let tmp = tempfile::tempdir().unwrap();
        let write = |name: &str, entries: &[(&str, &str)]| {
            let path = tmp.path().join(name);
            let mut zip = zip::ZipWriter::new(std::fs::File::create(&path).unwrap());
            for (entry, text) in entries {
                zip.start_file(*entry, zip::write::SimpleFileOptions::default()).unwrap();
                zip.write_all(text.as_bytes()).unwrap();
            }
            zip.finish().unwrap();
            path
        };
        let ok = write(
            "settings.zip",
            &[
                (JETBRAINS_MARKER, ""),
                ("colors/_@user_Darcula.icls", "<scheme name=\"_@user_Darcula\"/>"),
                ("options/dataSources.local.xml", "<component/>"),
                ("options/dataSources.xml", "<component/>"),
                ("options/editor-font.xml", "<application/>"),
                ("options/vcs.xml", "<application/>"),
                ("keymaps/macOS.xml", "<keymap/>"),
                ("keymaps/nested/ignored.xml", "<keymap/>"),
                ("codestyles/Default.xml", "<code_scheme/>"),
                ("templates/Python.xml", "<templateSet name=\"Python\"/>"),
                ("templates/nested/ignored.xml", "<templateSet/>"),
                ("templates/ignored.txt", "not XML"),
                ("inspection/Strict.xml", "<profile/>"),
                ("installed.txt", "IdeaVIM\n"),
                ("disabled_plugins.txt", ""),
                ("options/mac/keymap.xml", "<application/>"),
                ("options/terminal-font.xml", "<application/>"),
            ],
        );
        let read = read_jetbrains_settings(&ok).unwrap();
        assert_eq!(read.entries.len(), 17);
        assert_eq!(
            read.files.keys().collect::<Vec<_>>(),
            [
                "codestyles/Default.xml",
                "colors/_@user_Darcula.icls",
                "disabled_plugins.txt",
                "inspection/Strict.xml",
                "installed.txt",
                "keymaps/macOS.xml",
                "options/dataSources.local.xml",
                "options/dataSources.xml",
                "options/editor-font.xml",
                "options/mac/keymap.xml",
                "options/terminal-font.xml",
                "templates/Python.xml"
            ]
        );
        assert!(read_jetbrains_settings(&write("other.zip", &[("options/editor.xml", "")])).is_err());
        std::fs::write(tmp.path().join("plain.zip"), "not a zip").unwrap();
        assert!(read_jetbrains_settings(&tmp.path().join("plain.zip")).is_err());
    }

    #[test]
    fn reads_a_jetbrains_ides_own_settings_folder_like_an_exported_archive() {
        let tmp = tempfile::tempdir().unwrap();
        let config = tmp.path().join("IntelliJIdea2025.2");
        let put = |name: &str, text: &str| {
            let path = config.join(name);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, text).unwrap();
        };
        put("colors/_@user_Darcula.icls", "<scheme name=\"_@user_Darcula\"/>");
        put("colors/nested/ignored.icls", "<scheme/>");
        put("options/dataSources.xml", "<component/>");
        put("options/dataSources.local.xml", "<component/>");
        put("options/editor-font.xml", "<application/>");
        put("options/vcs.xml", "<application/>");
        put("options/mac/keymap.xml", "<application/>");
        put("keymaps/macOS.xml", "<keymap/>");
        put("codestyles/Default.xml", "<code_scheme/>");
        put("templates/Python.xml", "<templateSet name=\"Python\"/>");
        put("templates/nested/ignored.xml", "<templateSet/>");
        put("inspection/Strict.xml", "<profile/>");
        put("disabled_plugins.txt", "Docker\n");
        let jar = |name: &str, entries: &[(&str, &str)]| {
            use std::io::Write;
            let path = config.join(name);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            let mut zip = zip::ZipWriter::new(std::fs::File::create(&path).unwrap());
            for (entry, text) in entries {
                zip.start_file(*entry, zip::write::SimpleFileOptions::default()).unwrap();
                zip.write_all(text.as_bytes()).unwrap();
            }
            zip.finish().unwrap();
        };
        put("plugins/Tools/lib/tools.jar", "not a jar");
        jar("plugins/IdeaVim/lib/a-deps.jar", &[("a.class", "")]);
        jar(
            "plugins/IdeaVim/lib/vim.jar",
            &[("META-INF/plugin.xml", "<idea-plugin>\n<!-- <id>old</id> --><id> IdeaVIM </id><name>IdeaVim</name>")],
        );
        jar("plugins/grep.jar", &[("META-INF/plugin.xml", "<idea-plugin><name>GrepConsole</name></idea-plugin>")]);

        let read = read_jetbrains_settings(&config).unwrap();
        assert_eq!(
            read.files.keys().collect::<Vec<_>>(),
            [
                "codestyles/Default.xml",
                "colors/_@user_Darcula.icls",
                "disabled_plugins.txt",
                "inspection/Strict.xml",
                "installed.txt",
                "keymaps/macOS.xml",
                "options/dataSources.local.xml",
                "options/dataSources.xml",
                "options/editor-font.xml",
                "options/mac/keymap.xml",
                "templates/Python.xml"
            ]
        );
        assert_eq!(read.files["installed.txt"], "GrepConsole\nIdeaVIM");
        assert_eq!(read.files["disabled_plugins.txt"], "Docker\n");
        assert_eq!(
            read.entries,
            [
                "options/dataSources.local.xml",
                "options/dataSources.xml",
                "options/editor-font.xml",
                "options/vcs.xml",
                "options/mac/keymap.xml",
                "colors/_@user_Darcula.icls",
                "keymaps/macOS.xml",
                "codestyles/Default.xml",
                "templates/Python.xml",
                "inspection/Strict.xml",
                "disabled_plugins.txt",
                "installed.txt"
            ]
        );

        assert!(read_jetbrains_settings(&tmp.path().join("missing")).is_err());
        let empty = tmp.path().join("empty");
        std::fs::create_dir_all(&empty).unwrap();
        assert!(read_jetbrains_settings(&empty).is_err(), "a folder without options/ is not a settings folder");
    }

    #[test]
    fn reads_jdks_and_maven_defaults_with_this_machines_home() {
        let tmp = tempfile::tempdir().unwrap();
        let options = tmp.path().join("options");
        std::fs::create_dir_all(&options).unwrap();
        std::fs::write(options.join("jdk.table.xml"), r#"<homePath value="$USER_HOME$/.jdks/corretto-17" />"#).unwrap();
        std::fs::write(
            options.join("project.default.xml"),
            r#"<option name="localRepository" value="$USER_HOME$/m2" />"#,
        )
        .unwrap();
        std::fs::write(options.join("gradle.settings.xml"), r#"<option value="$USER_HOME$/gradle" />"#).unwrap();
        std::fs::write(options.join("dataSources.xml"), r#"<option value="$USER_HOME$/app.db" />"#).unwrap();
        std::fs::write(options.join("editor.xml"), "$USER_HOME$").unwrap();
        let mut files = read_jetbrains_folder(tmp.path()).unwrap().files;
        expand_user_home(&mut files, "/home/me/");
        assert_eq!(files["options/jdk.table.xml"], r#"<homePath value="/home/me/.jdks/corretto-17" />"#);
        assert_eq!(files["options/project.default.xml"], r#"<option name="localRepository" value="/home/me/m2" />"#);
        assert_eq!(files["options/gradle.settings.xml"], r#"<option value="/home/me/gradle" />"#);
        assert_eq!(files["options/dataSources.xml"], r#"<option value="$USER_HOME$/app.db" />"#);
        assert_eq!(files["options/editor.xml"], "$USER_HOME$", "only files with paths are expanded");
    }

    #[cfg(unix)]
    #[test]
    fn jetbrains_folder_does_not_follow_symlinks() {
        use std::os::unix::fs::symlink;

        let tmp = tempfile::tempdir().unwrap();
        let config = tmp.path().join("config");
        let outside = tmp.path().join("outside");
        std::fs::create_dir_all(&config).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::write(outside.join("editor-font.xml"), "outside").unwrap();
        std::fs::write(outside.join("theme.icls"), "outside").unwrap();
        symlink(&outside, config.join("options")).unwrap();
        assert!(read_jetbrains_settings(&config).is_err(), "options/ must be a real directory");

        std::fs::remove_file(config.join("options")).unwrap();
        std::fs::create_dir(config.join("options")).unwrap();
        symlink(outside.join("editor-font.xml"), config.join("options/editor-font.xml")).unwrap();
        for sub in ["colors", "keymaps", "codestyles", "templates", "inspection", "plugins"] {
            symlink(&outside, config.join(sub)).unwrap();
        }
        let read = read_jetbrains_settings(&config).unwrap();
        assert!(read.entries.is_empty());
        assert!(read.files.is_empty());
        // The settings folder itself can be one.
        symlink(&config, tmp.path().join("linked")).unwrap();
        assert!(read_jetbrains_settings(&tmp.path().join("linked")).is_ok());

        // A plugin folder whose lib/ is a link.
        std::fs::remove_file(config.join("plugins")).unwrap();
        std::fs::create_dir_all(config.join("plugins/Linked")).unwrap();
        let mut zip = zip::ZipWriter::new(std::fs::File::create(outside.join("p.jar")).unwrap());
        zip.start_file("META-INF/plugin.xml", zip::write::SimpleFileOptions::default()).unwrap();
        std::io::Write::write_all(&mut zip, b"<id>linked</id>").unwrap();
        zip.finish().unwrap();
        symlink(&outside, config.join("plugins/Linked/lib")).unwrap();
        assert!(read_jetbrains_settings(&config).unwrap().files.is_empty());
    }

    #[test]
    fn finds_the_plugins_of_a_jetbrains_settings_folder() {
        let home = Path::new("/home/u");
        let env = |vars: &'static [(&'static str, &'static str)]| {
            move |key: &str| vars.iter().find(|(k, _)| *k == key).map(|(_, v)| std::ffi::OsString::from(v))
        };
        let config = home.join(".config/JetBrains/IdeaIC2024.1");
        assert_eq!(
            jetbrains_plugins_dir(&config, true, env(&[("HOME", "/home/u")])),
            home.join(".local/share/JetBrains/IdeaIC2024.1")
        );
        assert_eq!(
            jetbrains_plugins_dir(
                Path::new("/c/Google/AndroidStudio2025.1"),
                true,
                env(&[("HOME", "/home/u"), ("XDG_CONFIG_HOME", "/c"), ("XDG_DATA_HOME", "/d")])
            ),
            Path::new("/d/Google/AndroidStudio2025.1")
        );
        // Elsewhere (an unpacked export, macOS, Windows) the plugins sit in the folder.
        let other = Path::new("/tmp/PyCharm2025.2");
        assert_eq!(jetbrains_plugins_dir(other, true, env(&[("HOME", "/home/u")])), other.join("plugins"));
        assert_eq!(jetbrains_plugins_dir(&config, false, env(&[("HOME", "/home/u")])), config.join("plugins"));
    }

    #[test]
    fn jetbrains_folder_and_archive_bound_mapped_template_text() {
        use std::io::Write;

        let tmp = tempfile::tempdir().unwrap();
        std::fs::create_dir(tmp.path().join("options")).unwrap();
        std::fs::create_dir(tmp.path().join("templates")).unwrap();
        std::fs::write(tmp.path().join("options/editor-font.xml"), vec![b'x'; JETBRAINS_MAX_TEXT as usize + 1])
            .unwrap();
        let large = vec![b'x'; JETBRAINS_MAX_TEXT as usize + 1];
        std::fs::write(tmp.path().join("templates/Python.xml"), &large).unwrap();
        let read = read_jetbrains_settings(tmp.path()).unwrap();
        assert_eq!(read.files["options/editor-font.xml"].len(), JETBRAINS_MAX_TEXT as usize);
        assert_eq!(read.files["templates/Python.xml"].len(), JETBRAINS_MAX_TEXT as usize);

        let archive = tmp.path().join("settings.zip");
        let mut zip = zip::ZipWriter::new(std::fs::File::create(&archive).unwrap());
        zip.start_file(JETBRAINS_MARKER, zip::write::SimpleFileOptions::default()).unwrap();
        zip.start_file("templates/Python.xml", zip::write::SimpleFileOptions::default()).unwrap();
        zip.write_all(&large).unwrap();
        zip.finish().unwrap();
        let read = read_jetbrains_settings(&archive).unwrap();
        assert_eq!(read.files["templates/Python.xml"].len(), JETBRAINS_MAX_TEXT as usize);
    }

    #[test]
    fn main_toolbar_can_be_set_and_reset() {
        let tmp = tempfile::tempdir().unwrap();
        let store = SettingsStore::load(tmp.path(), None);
        let s = store
            .set(
                SettingsScope::Global,
                "appearance.mainToolbar",
                json!({"left": ["project"], "right": [], "hidden": ["vcs.branch"]}),
            )
            .unwrap();
        let toolbar = s.appearance.main_toolbar.unwrap();
        assert_eq!(toolbar.left, ["project"]);
        assert_eq!(toolbar.hidden, ["vcs.branch"]);
        assert!(toolbar.icons.is_empty());
        let s = store
            .set(
                SettingsScope::Global,
                "appearance.mainToolbar",
                json!({"right": ["action:terminal.newInEditor"], "icons": {"action:terminal.newInEditor": "debug"}}),
            )
            .unwrap();
        assert_eq!(s.appearance.main_toolbar.unwrap().icons["action:terminal.newInEditor"], "debug");
        assert_eq!(store.reload().appearance.main_toolbar.unwrap().icons["action:terminal.newInEditor"], "debug");
        let s = store.set(SettingsScope::Global, "appearance.mainToolbar", Json::Null).unwrap();
        assert_eq!(s.appearance.main_toolbar, None);
    }

    #[test]
    fn docker_engine_is_a_host_setting() {
        let tmp = tempfile::tempdir().unwrap();
        let config = tmp.path().join("config");
        let project = tmp.path().join("project");
        std::fs::create_dir_all(&config).unwrap();
        std::fs::create_dir_all(project.join(".openidea")).unwrap();
        std::fs::write(config.join("settings.toml"), "[editor]\ntabSize = 2\n").unwrap();
        let store = SettingsStore::load(&config, Some(&project));
        assert_eq!(store.effective().docker, Default::default());
        let choice = json!({"engine":"podman","executable":"/opt/podman"});
        assert!(store.set(SettingsScope::Project, "docker", choice.clone()).is_err());
        store.set(SettingsScope::Global, "docker", choice.clone()).unwrap();
        let loaded = SettingsStore::load(&config, Some(&project)).effective();
        assert_eq!(serde_json::to_value(loaded.docker).unwrap(), choice);
        assert_eq!(loaded.editor.tab_size, 2);
    }

    #[test]
    fn main_toolbar_icons_are_user_only() {
        let tmp = tempfile::tempdir().unwrap();
        let config = tmp.path().join("config");
        let project = tmp.path().join("project");
        std::fs::create_dir_all(&config).unwrap();
        std::fs::create_dir_all(project.join(".openidea")).unwrap();
        std::fs::write(
            project.join(".openidea/settings.toml"),
            "[appearance.mainToolbar]\nright = [\"action:x\"]\n[appearance.mainToolbar.icons]\n\"action:x\" = \"/tmp/x.svg\"\n",
        )
        .unwrap();
        let store = SettingsStore::load(&config, Some(&project));
        let toolbar = store.effective().appearance.main_toolbar.unwrap();
        assert_eq!(toolbar.right, ["action:x"]);
        assert!(toolbar.icons.is_empty());
        assert!(
            store.set(SettingsScope::Project, "appearance.mainToolbar.icons", json!({"action:x": "debug"})).is_err()
        );
    }

    #[test]
    fn toolbar_and_status_bar_are_shown_until_hidden() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(tmp.path().join("settings.toml"), "[appearance]\ncompactMode = true\n").unwrap();
        let store = SettingsStore::load(tmp.path(), None);
        let s = store.effective();
        assert!(s.appearance.show_main_toolbar);
        assert!(s.appearance.show_status_bar);
        let s = store.set(SettingsScope::Global, "appearance.showMainToolbar", json!(false)).unwrap();
        assert!(!s.appearance.show_main_toolbar);
        let s = store.set(SettingsScope::Global, "appearance.showStatusBar", json!(false)).unwrap();
        assert!(!s.appearance.show_status_bar);
        assert!(!store.reload().appearance.show_main_toolbar);
    }

    #[test]
    fn legacy_navigation_bar_boolean_migrates_to_the_three_state_key() {
        let tmp = tempfile::tempdir().unwrap();
        // `true` → `statusBar`, where the bar lived before the three-state choice.
        std::fs::write(tmp.path().join("settings.toml"), "[appearance]\nshowNavigationBar = true\n").unwrap();
        assert_eq!(
            SettingsStore::load(tmp.path(), None).effective().appearance.navigation_bar,
            ide_core::settings::NavigationBarPosition::StatusBar
        );
        // `false` → `hidden`.
        std::fs::write(tmp.path().join("settings.toml"), "[appearance]\nshowNavigationBar = false\n").unwrap();
        assert_eq!(
            SettingsStore::load(tmp.path(), None).effective().appearance.navigation_bar,
            ide_core::settings::NavigationBarPosition::Hidden
        );
        // An explicit three-state value wins over the migrated legacy key.
        std::fs::write(
            tmp.path().join("settings.toml"),
            "[appearance]\nshowNavigationBar = true\nnavigationBar = \"top\"\n",
        )
        .unwrap();
        assert_eq!(
            SettingsStore::load(tmp.path(), None).effective().appearance.navigation_bar,
            ide_core::settings::NavigationBarPosition::Top
        );
        // A non-boolean legacy value is dropped and the default (status bar) is used.
        std::fs::write(tmp.path().join("settings.toml"), "[appearance]\nshowNavigationBar = \"everywhere\"\n").unwrap();
        assert_eq!(
            SettingsStore::load(tmp.path(), None).effective().appearance.navigation_bar,
            ide_core::settings::NavigationBarPosition::StatusBar
        );
    }

    #[test]
    fn navigation_bar_layers_migrate_without_rewriting_other_settings() {
        use ide_core::settings::NavigationBarPosition::{Hidden, StatusBar, Top};

        let tmp = tempfile::tempdir().unwrap();
        let project = tmp.path().join("project");
        std::fs::create_dir_all(project.join(".openidea")).unwrap();
        let global_file = tmp.path().join("settings.toml");
        let project_file = project.join(".openidea/settings.toml");
        let global =
            "# keep this comment\n[editor]\nfontSize = 17 # keep this too\n[appearance]\nnavigationBar = \"top\"\n";
        std::fs::write(&global_file, global).unwrap();
        let store = SettingsStore::load(tmp.path(), Some(&project));
        assert_eq!(store.effective().appearance.navigation_bar, Top);
        assert_eq!(std::fs::read_to_string(&global_file).unwrap(), global);

        for (layer, expected) in [
            ("[appearance]\nshowNavigationBar = false\n", Hidden),
            ("[appearance]\nshowNavigationBar = true\n", StatusBar),
            ("[appearance]\nnavigationBar = \"hidden\"\n", Hidden),
            ("[editor]\nfontSize = 19\n", Top),
        ] {
            std::fs::write(&project_file, layer).unwrap();
            assert_eq!(store.reload().appearance.navigation_bar, expected);
            assert_eq!(std::fs::read_to_string(&project_file).unwrap(), layer);
        }

        std::fs::remove_file(&project_file).unwrap();
        let legacy = global.replace("navigationBar = \"top\"", "showNavigationBar = false");
        std::fs::write(&global_file, &legacy).unwrap();
        assert_eq!(store.reload().appearance.navigation_bar, Hidden);
        let updated = store.set(SettingsScope::Global, "appearance.navigationBar", serde_json::json!("top")).unwrap();
        assert_eq!(updated.appearance.navigation_bar, Top);
        assert_eq!(updated.editor.font_size, 17.0);
        let written = std::fs::read_to_string(&global_file).unwrap();
        assert!(written.starts_with(&legacy));
        assert_eq!(
            store.set(SettingsScope::Global, "appearance.navigationBar", Json::Null).unwrap().appearance.navigation_bar,
            Hidden
        );
        assert_eq!(std::fs::read_to_string(&global_file).unwrap(), legacy);
    }

    #[test]
    fn fit_window_width_migrates_to_the_conversation_width() {
        use ide_core::settings::ConversationWidth::{Full, Normal, Wide};

        let tmp = tempfile::tempdir().unwrap();
        let project = tmp.path().join("project");
        std::fs::create_dir_all(project.join(".openidea")).unwrap();
        let global_file = tmp.path().join("settings.toml");
        let project_file = project.join(".openidea/settings.toml");
        let store = SettingsStore::load(tmp.path(), Some(&project));
        assert_eq!(store.effective().agents.conversation_width, Normal);
        for (global, own, expected) in [
            ("fitWindowWidth = true", "", Full),
            ("fitWindowWidth = false", "", Normal),
            ("fitWindowWidth = \"yes\"", "", Normal),
            ("fitWindowWidth = true\nconversationWidth = \"wide\"", "", Wide),
            ("conversationWidth = \"wide\"", "showCost = true", Wide),
            ("conversationWidth = \"wide\"", "fitWindowWidth = true", Full),
            ("fitWindowWidth = true", "fitWindowWidth = false", Normal),
        ] {
            std::fs::write(&global_file, format!("[agents]\n{global}\n")).unwrap();
            std::fs::write(&project_file, format!("[agents]\n{own}\n")).unwrap();
            assert_eq!(store.reload().agents.conversation_width, expected, "{global} / {own}");
        }

        // Choosing a width leaves the old key for older versions; the new one wins.
        std::fs::remove_file(&project_file).unwrap();
        let legacy = "# mine\n[agents]\nfitWindowWidth = true\n";
        std::fs::write(&global_file, legacy).unwrap();
        let updated =
            store.set(SettingsScope::Global, "agents.conversationWidth", serde_json::json!("normal")).unwrap();
        assert_eq!(updated.agents.conversation_width, Normal);
        assert!(std::fs::read_to_string(&global_file).unwrap().starts_with(legacy));
        assert_eq!(SettingsStore::load(tmp.path(), None).effective().agents.conversation_width, Normal);
    }

    #[test]
    fn mcp_server_is_default_off_and_cannot_be_enabled_by_a_project() {
        let tmp = tempfile::tempdir().unwrap();
        let config = tmp.path().join("config");
        let project = tmp.path().join("project");
        std::fs::create_dir_all(project.join(".openidea")).unwrap();
        std::fs::write(
            project.join(".openidea/settings.toml"),
            "[mcpServer]\nenabled = true\nbackgroundProjects = \"trusted\"\n\
             backgroundProjectPaths = [\"/projects/inventory\"]\nbackgroundIdleMinutes = 0\nbackgroundProjectLimit = 32\n",
        )
        .unwrap();
        let settings = SettingsStore::load(&config, Some(&project));
        assert!(!settings.effective().mcp_server.enabled);
        assert_eq!(settings.effective().mcp_server, ide_core::settings::McpServerSettings::default());
        assert!(settings.set(SettingsScope::Project, "mcpServer.enabled", serde_json::json!(true)).is_err());
        for (key, value) in [
            ("backgroundProjects", serde_json::json!("trusted")),
            ("backgroundProjectPaths", serde_json::json!(["/projects/inventory"])),
            ("backgroundIdleMinutes", serde_json::json!(0)),
            ("backgroundProjectLimit", serde_json::json!(32)),
            ("toolProfile", serde_json::json!("ideOnly")),
            ("contextualTools", serde_json::json!(true)),
        ] {
            assert!(settings.set(SettingsScope::Project, &format!("mcpServer.{key}"), value).is_err(), "{key}");
        }
        assert!(
            settings
                .set(SettingsScope::Global, "mcpServer.enabled", serde_json::json!(true))
                .unwrap()
                .mcp_server
                .enabled
        );
    }

    #[test]
    fn a_project_file_cannot_change_the_keymap() {
        let config = tempfile::tempdir().unwrap();
        let project = tempfile::tempdir().unwrap();
        std::fs::write(
            config.path().join("settings.toml"),
            "keymap = \"vscode-macos\"\n[keymapOverrides]\n\"file.save\" = [\"Meta+S\"]\n",
        )
        .unwrap();
        std::fs::create_dir_all(project.path().join(".openidea")).unwrap();
        std::fs::write(
            project.path().join(".openidea/settings.toml"),
            "keymap = \"custom.p\"\n[keymapOverrides]\n\"project.trust\" = [\"Escape\"]\n\
             [customKeymaps.\"custom.p\"]\nname = \"P\"\nparent = \"vscode-macos\"\n\
             [customKeymaps.\"custom.p\".overrides]\n\"project.trust\" = [\"E\"]\n[editor]\ntabSize = 3\n",
        )
        .unwrap();
        let store = SettingsStore::load(config.path(), Some(project.path()));
        let settings = store.effective();
        assert_eq!(settings.editor.tab_size, 3, "the project layer is read");
        assert_eq!(settings.keymap, "vscode-macos");
        assert_eq!(settings.keymap_overrides.keys().collect::<Vec<_>>(), ["file.save"]);
        assert!(settings.custom_keymaps.is_empty());
        assert!(store.set_map_entry(SettingsScope::Project, "keymapOverrides", "file.save", json!(["E"])).is_err());
    }

    #[test]
    fn a_project_file_can_only_add_to_the_agent_policy() {
        let tmp = tempfile::tempdir().unwrap();
        let config = tmp.path().join("config");
        let project = tmp.path().join("project");
        std::fs::create_dir_all(project.join(".openidea")).unwrap();
        std::fs::create_dir_all(&config).unwrap();
        std::fs::write(
            config.join("settings.toml"),
            "[agentSecurity]\nallowedCommands = [\"git status\"]\nblockedCommands = [\"git push*\"]\n\n\
             [agents.defaults.claude]\nmodel = \"opus\"\n",
        )
        .unwrap();
        let project_file = project.join(".openidea/settings.toml");
        std::fs::write(
            &project_file,
            "[agentSecurity]\nallowedCommands = [\"node\"]\nblockedCommands = [\"npm publish*\"]\n\n\
             [agents.defaults.claude]\nmode = \"bypassPermissions\"\n\n\
             [agents.defaults.codex]\nmode = \"full-access\"\n",
        )
        .unwrap();
        let store = SettingsStore::load(&config, Some(&project));
        let s = store.effective();
        assert_eq!(s.agent_security.allowed_commands, ["git status"]);
        assert_eq!(s.agent_security.blocked_commands, ["git push*", "npm publish*"]);
        assert_eq!(
            s.agents.defaults,
            BTreeMap::from([("claude".to_owned(), BTreeMap::from([("model".to_owned(), "opus".to_owned())]))])
        );
        let layer = store.layer(SettingsScope::Project);
        assert!(layer.agent_security.allowed_commands.is_empty());
        assert!(layer.agents.defaults.is_empty());

        // An empty project list doesn't clear the user's, nor the built-in one.
        std::fs::write(&project_file, "[agentSecurity]\nblockedCommands = []\n").unwrap();
        assert_eq!(store.reload().agent_security.blocked_commands, ["git push*"]);
        std::fs::remove_file(config.join("settings.toml")).unwrap();
        assert_eq!(
            store.reload().agent_security.blocked_commands,
            ide_core::settings::AgentSecuritySettings::default().blocked_commands
        );

        for (key, value) in [
            ("agentSecurity.allowedCommands", json!(["node"])),
            ("agentSecurity", json!({"allowedCommands": ["node"], "blockedCommands": []})),
            ("agents.defaults", json!({"claude": {"mode": "bypassPermissions"}})),
            ("agents.defaults.claude", json!({"mode": "bypassPermissions"})),
            ("agents.customModels", json!({"codex": ["relay/glm-6"]})),
            ("agents.defaults.claude.mode", json!("bypassPermissions")),
            ("agents", json!({"defaults": {"codex": {"mode": "full-access"}}})),
        ] {
            assert!(store.set(SettingsScope::Project, key, value).is_err(), "{key}");
        }
        let s = store.set(SettingsScope::Project, "agentSecurity.blockedCommands", json!(["curl*"])).unwrap();
        assert!(s.agent_security.blocked_commands.ends_with(&["curl*".to_owned()]));
        assert!(s.agent_security.blocked_commands.contains(&"rm -rf /".to_owned()));
        let s = store.set(SettingsScope::Project, "agents.showCost", json!(true)).unwrap();
        assert!(s.agents.show_cost);

        // The project's own list keeps what it repeats from the lists below.
        store.set(SettingsScope::Project, "agentSecurity.blockedCommands", json!(["curl*", "rm -rf /"])).unwrap();
        assert_eq!(store.project_blocked_commands().unwrap(), ["curl*", "rm -rf /"]);
        std::fs::write(&project_file, "[agentSecurity\n").unwrap();
        assert!(store.project_blocked_commands().is_err());
        std::fs::remove_file(&project_file).unwrap();
        assert!(store.project_blocked_commands().unwrap().is_empty());
    }

    #[test]
    fn a_background_image_keeps_its_scope_after_a_reload() {
        let tmp = tempfile::tempdir().unwrap();
        let store = SettingsStore::load(tmp.path(), None);
        let image = json!({"path": "/pics/all.png", "scope": "window"});
        store.set(SettingsScope::Global, "appearance.backgroundImage", image).unwrap();
        let saved = SettingsStore::load(tmp.path(), None).effective();
        assert_eq!(saved.appearance.background_image.scope, "window");

        // Saved before the setting existed.
        let image = json!({"path": "/pics/all.png"});
        let s = store.set(SettingsScope::Global, "appearance.backgroundImage", image).unwrap();
        assert_eq!(s.appearance.background_image.scope, "surfaces");
    }

    #[test]
    fn a_project_value_equal_to_the_users_still_counts_as_its_own() {
        const KEY: &str = "appearance.backgroundImage";
        let tmp = tempfile::tempdir().unwrap();
        let project = tmp.path().join("project");
        let store = SettingsStore::load(&tmp.path().join("config"), Some(&project));
        let image = json!({"path": "/pics/all.png", "opacity": 15});
        store.set(SettingsScope::Global, KEY, image.clone()).unwrap();
        assert!(!store.project_has(KEY).unwrap());
        store.set(SettingsScope::Project, KEY, image).unwrap();
        assert!(store.project_has(KEY).unwrap());

        let s = store.set(SettingsScope::Global, KEY, json!({"path": "/pics/new.png"})).unwrap();
        assert_eq!(s.appearance.background_image.path, "/pics/all.png");
        let s = store.set(SettingsScope::Project, KEY, json!(null)).unwrap();
        assert_eq!(s.appearance.background_image.path, "/pics/new.png");
        assert!(!store.project_has(KEY).unwrap());

        std::fs::write(project.join(".openidea/settings.toml"), "[appearance\n").unwrap();
        assert!(store.project_has(KEY).is_err());
    }

    #[test]
    fn mdx_execution_is_a_user_setting() {
        let tmp = tempfile::tempdir().unwrap();
        let config = tmp.path().join("config");
        let project = tmp.path().join("project");
        std::fs::create_dir_all(project.join(".openidea")).unwrap();
        std::fs::write(project.join(".openidea/settings.toml"), "[languages.markdown]\nmdxExecution = \"trusted\"\n")
            .unwrap();
        let settings = SettingsStore::load(&config, Some(&project));
        use ide_core::settings::MdxExecutionPolicy;
        assert_eq!(settings.effective().languages.markdown.mdx_execution, MdxExecutionPolicy::Ask);
        assert!(settings.set(SettingsScope::Project, "languages.markdown.mdxExecution", json!("trusted")).is_err());
        assert!(
            settings.set(SettingsScope::Project, "languages.markdown", json!({"mdxExecution": "trusted"})).is_err()
        );
        let s = settings.set(SettingsScope::Global, "languages.markdown.mdxExecution", json!("trusted")).unwrap();
        assert_eq!(s.languages.markdown.mdx_execution, MdxExecutionPolicy::Trusted);
    }

    #[test]
    fn review_edits_is_off_and_only_the_users_to_turn_on() {
        let tmp = tempfile::tempdir().unwrap();
        let (cfg, project) = (tmp.path().join("cfg"), tmp.path().join("project"));
        std::fs::create_dir_all(project.join(".openidea")).unwrap();
        std::fs::create_dir_all(&cfg).unwrap();
        // Settings written before the key existed.
        std::fs::write(cfg.join("settings.toml"), "[agents]\nnewTaskApprovals = \"ask\"\n").unwrap();
        std::fs::write(project.join(".openidea/settings.toml"), "[agents]\nreviewEdits = true\n").unwrap();
        let settings = SettingsStore::load(&cfg, Some(&project));
        assert!(!settings.effective().agents.review_edits);
        assert!(settings.set(SettingsScope::Project, "agents.reviewEdits", json!(true)).is_err());
        assert!(settings.set(SettingsScope::Global, "agents.reviewEdits", json!(true)).unwrap().agents.review_edits);
    }

    #[test]
    fn new_task_approvals_are_a_user_setting() {
        let tmp = tempfile::tempdir().unwrap();
        let config = tmp.path().join("config");
        let project = tmp.path().join("project");
        std::fs::create_dir_all(project.join(".openidea")).unwrap();
        std::fs::write(project.join(".openidea/settings.toml"), "[agents]\nnewTaskApprovals = \"ask\"\n").unwrap();
        let settings = SettingsStore::load(&config, Some(&project));
        use ide_core::settings::NewTaskApprovals;
        assert_eq!(settings.effective().agents.new_task_approvals, NewTaskApprovals::Bypass);
        assert!(settings.set(SettingsScope::Project, "agents.newTaskApprovals", json!("bypass")).is_err());
        assert!(settings.set(SettingsScope::Project, "agents", json!({"newTaskApprovals": "bypass"})).is_err());
        let s = settings.set(SettingsScope::Global, "agents.newTaskApprovals", json!("ask")).unwrap();
        assert_eq!(s.agents.new_task_approvals, NewTaskApprovals::Ask);
        std::fs::write(project.join(".openidea/settings.toml"), "[agents]\nnewTaskApprovals = \"bypass\"\n").unwrap();
        assert_eq!(settings.reload().agents.new_task_approvals, NewTaskApprovals::Ask);
    }

    #[test]
    fn system_notifications_are_a_user_setting() {
        let tmp = tempfile::tempdir().unwrap();
        let config = tmp.path().join("config");
        let project = tmp.path().join("project");
        std::fs::create_dir_all(project.join(".openidea")).unwrap();
        std::fs::write(project.join(".openidea/settings.toml"), "[notifications]\nsystemNotifications = false\n")
            .unwrap();
        let settings = SettingsStore::load(&config, Some(&project));
        assert!(settings.effective().notifications.system_notifications);
        assert!(settings.set(SettingsScope::Project, "notifications.systemNotifications", json!(false)).is_err());
        let s = settings.set(SettingsScope::Global, "notifications.systemNotifications", json!(false)).unwrap();
        assert!(!s.notifications.system_notifications);
        std::fs::write(project.join(".openidea/settings.toml"), "[notifications]\nsystemNotifications = true\n")
            .unwrap();
        assert!(!settings.reload().notifications.system_notifications);
    }

    #[test]
    fn concurrent_writes_to_the_same_file_keep_every_key() {
        let tmp = tempfile::tempdir().unwrap();
        let settings = std::sync::Arc::new(SettingsStore::load(tmp.path(), None));
        let other = std::sync::Arc::new(SettingsStore::load(tmp.path(), None));
        let keys = ["editor.fontSize", "editor.tabSize", "editor.lineHeight", "appearance.zoom"];
        let values = [json!(15), json!(3), json!(1.5), json!(110)];
        std::thread::scope(|scope| {
            for round in 0..20 {
                for (i, (key, value)) in keys.iter().zip(&values).enumerate() {
                    let store = if (i + round) % 2 == 0 { settings.clone() } else { other.clone() };
                    let value = value.clone();
                    scope.spawn(move || store.set(SettingsScope::Global, key, value).unwrap());
                }
            }
        });
        let written = settings.reload();
        assert_eq!(
            (written.editor.font_size, written.editor.tab_size, written.appearance.zoom),
            (15.0, 3, 110),
            "{written:?}"
        );
    }

    #[test]
    fn flashing_the_taskbar_for_agent_requests_is_a_user_setting() {
        const KEY: &str = "notifications.flashTaskbarOnAgentRequest";
        let tmp = tempfile::tempdir().unwrap();
        let config = tmp.path().join("config");
        let project = tmp.path().join("project");
        std::fs::create_dir_all(&config).unwrap();
        std::fs::create_dir_all(project.join(".openidea")).unwrap();
        // As written by the previous version: no key.
        std::fs::write(config.join("settings.toml"), "[notifications]\nsystemNotifications = false\nsound = true\n")
            .unwrap();
        std::fs::write(
            project.join(".openidea/settings.toml"),
            "[notifications]\nflashTaskbarOnAgentRequest = false\n",
        )
        .unwrap();
        let settings = SettingsStore::load(&config, Some(&project));
        let notifications = settings.effective().notifications;
        assert!(notifications.flash_taskbar_on_agent_request);
        assert!(!notifications.system_notifications && notifications.sound);
        assert!(settings.set(SettingsScope::Project, KEY, json!(false)).is_err());
        settings.set(SettingsScope::Global, KEY, json!(false)).unwrap();
        let restarted = SettingsStore::load(&config, Some(&project));
        assert!(!restarted.effective().notifications.flash_taskbar_on_agent_request);
    }

    #[test]
    fn the_number_on_the_app_icon_is_a_user_setting() {
        const KEY: &str = "notifications.showAgentTasksOnAppIcon";
        let tmp = tempfile::tempdir().unwrap();
        let config = tmp.path().join("config");
        let project = tmp.path().join("project");
        std::fs::create_dir_all(&config).unwrap();
        std::fs::create_dir_all(project.join(".openidea")).unwrap();
        // As written by the previous version: no key.
        std::fs::write(config.join("settings.toml"), "[notifications]\nflashTaskbarOnAgentRequest = false\n").unwrap();
        std::fs::write(project.join(".openidea/settings.toml"), "[notifications]\nshowAgentTasksOnAppIcon = false\n")
            .unwrap();
        let settings = SettingsStore::load(&config, Some(&project));
        let notifications = settings.effective().notifications;
        assert!(notifications.show_agent_tasks_on_app_icon);
        assert!(!notifications.flash_taskbar_on_agent_request);
        assert!(settings.set(SettingsScope::Project, KEY, json!(false)).is_err());
        settings.set(SettingsScope::Global, KEY, json!(false)).unwrap();
        let restarted = SettingsStore::load(&config, Some(&project));
        assert!(!restarted.effective().notifications.show_agent_tasks_on_app_icon);
    }

    #[test]
    fn agent_sounds_are_a_user_setting() {
        const KEY: &str = "notifications.agentSounds.finished";
        let tmp = tempfile::tempdir().unwrap();
        let config = tmp.path().join("config");
        let project = tmp.path().join("project");
        std::fs::create_dir_all(project.join(".openidea")).unwrap();
        std::fs::write(
            project.join(".openidea/settings.toml"),
            "[notifications.agentSounds]\nfinished = \"chime\"\ninput = \"chime\"\n",
        )
        .unwrap();
        let settings = SettingsStore::load(&config, Some(&project));
        assert_eq!(settings.effective().notifications.agent_sounds, Default::default());
        assert!(settings.set(SettingsScope::Project, KEY, json!("chime")).is_err());
        settings.set(SettingsScope::Global, KEY, json!("rising")).unwrap();
        let sounds = SettingsStore::load(&config, Some(&project)).effective().notifications.agent_sounds;
        assert_eq!((sounds.finished.as_str(), sounds.input.as_str()), ("rising", "none"));
    }

    #[test]
    fn notification_volume_is_a_user_setting() {
        const KEY: &str = "notifications.volume";
        let tmp = tempfile::tempdir().unwrap();
        let config = tmp.path().join("config");
        let project = tmp.path().join("project");
        std::fs::create_dir_all(&config).unwrap();
        std::fs::create_dir_all(project.join(".openidea")).unwrap();
        // As written by the previous version: no volume yet, so it keeps the original loudness.
        std::fs::write(config.join("settings.toml"), "[notifications]\nsound = true\n").unwrap();
        std::fs::write(project.join(".openidea/settings.toml"), "[notifications]\nvolume = 10\n").unwrap();
        let settings = SettingsStore::load(&config, Some(&project));
        assert_eq!(settings.effective().notifications.volume, 50);
        assert!(settings.set(SettingsScope::Project, KEY, json!(10)).is_err());
        settings.set(SettingsScope::Global, KEY, json!(75)).unwrap();
        let restarted = SettingsStore::load(&config, Some(&project));
        assert_eq!(restarted.effective().notifications.volume, 75);
    }

    #[test]
    fn session_recovery_policies_are_user_settings() {
        use ide_core::settings::{DeleteAgentSessions, NetworkRetryWindow, ResumeInterruptedPolicy};

        let tmp = tempfile::tempdir().unwrap();
        let config = tmp.path().join("config");
        let project = tmp.path().join("project");
        std::fs::create_dir_all(project.join(".openidea")).unwrap();
        std::fs::write(
            project.join(".openidea/settings.toml"),
            "[agents]\nresumeInterrupted = \"window\"\ndeleteAgentSessions = \"recordAndHistory\"\nconfirmTerminateOnClose = false\nnetworkRetryWindow = \"4h\"\n",
        )
        .unwrap();
        let settings = SettingsStore::load(&config, Some(&project));
        assert_eq!(settings.effective().agents.resume_interrupted, ResumeInterruptedPolicy::Ask);
        assert_eq!(settings.effective().agents.delete_agent_sessions, DeleteAgentSessions::Ask);
        assert!(settings.effective().agents.confirm_terminate_on_close);
        assert_eq!(settings.effective().agents.network_retry_window, NetworkRetryWindow::Hours4);

        // Project scope cannot force auto-resume or disable close warnings.
        assert!(settings.set(SettingsScope::Project, "agents.resumeInterrupted", json!("window")).is_err());
        assert!(settings.set(SettingsScope::Project, "agents.confirmTerminateOnClose", json!(false)).is_err());
        assert!(settings.set(SettingsScope::Project, "agents.deleteAgentSessions", json!("recordAndHistory")).is_err());

        // Global user scope updates USER_ONLY settings; project layer still overrides networkRetryWindow until cleared.
        let s = settings.set(SettingsScope::Global, "agents.resumeInterrupted", json!("restart")).unwrap();
        assert_eq!(s.agents.resume_interrupted, ResumeInterruptedPolicy::Restart);
        let s = settings.set(SettingsScope::Global, "agents.confirmTerminateOnClose", json!(false)).unwrap();
        assert!(!s.agents.confirm_terminate_on_close);
        let s = settings.set(SettingsScope::Project, "agents.networkRetryWindow", json!("15m")).unwrap();
        assert_eq!(s.agents.network_retry_window, NetworkRetryWindow::Minutes15);
    }

    #[test]
    fn claude_status_line_is_user_only_and_persists() {
        let tmp = tempfile::tempdir().unwrap();
        let config = tmp.path().join("config");
        let project = tmp.path().join("project");
        std::fs::create_dir_all(&config).unwrap();
        std::fs::create_dir_all(project.join(".openidea")).unwrap();
        let settings = SettingsStore::load(&config, Some(&project));
        let key = "agents.showClaudeStatusLine";
        assert!(!settings.effective().agents.show_claude_status_line);
        assert!(settings.set(SettingsScope::Project, key, json!(true)).is_err());

        std::fs::write(project.join(".openidea/settings.toml"), "[agents]\nshowClaudeStatusLine = true\n").unwrap();
        let reloaded = SettingsStore::load(&config, Some(&project));
        assert!(!reloaded.effective().agents.show_claude_status_line);

        let updated = reloaded.set(SettingsScope::Global, key, json!(true)).unwrap();
        assert!(updated.agents.show_claude_status_line);
        let again = SettingsStore::load(&config, Some(&project));
        assert!(again.effective().agents.show_claude_status_line);
    }

    #[test]
    fn external_links_are_user_only() {
        let tmp = tempfile::tempdir().unwrap();
        let config = tmp.path().join("config");
        let project = tmp.path().join("project");
        std::fs::create_dir_all(&config).unwrap();
        std::fs::create_dir_all(project.join(".openidea")).unwrap();
        std::fs::write(config.join("settings.toml"), "[debugger]\nbuiltInServerPort = 63343\n").unwrap();
        let settings = SettingsStore::load(&config, Some(&project));
        assert!(settings.effective().debugger.allow_external_links);
        let key = "debugger.allowExternalLinks";
        assert!(settings.set(SettingsScope::Project, key, json!(true)).is_err());
        assert!(settings.set(SettingsScope::Project, "debugger", json!({"allowExternalLinks":true})).is_err());
        settings.set(SettingsScope::Global, key, json!(false)).unwrap();
        std::fs::write(project.join(".openidea/settings.toml"), "[debugger]\nallowExternalLinks = true\n").unwrap();
        let loaded = SettingsStore::load(&config, Some(&project));
        assert!(!loaded.effective().debugger.allow_external_links);
        assert_eq!(loaded.effective().debugger.built_in_server_port, 63343);
    }

    #[test]
    fn agent_idle_release_minutes_is_user_only_persists_and_falls_back_on_invalid() {
        let tmp = tempfile::tempdir().unwrap();
        let config = tmp.path().join("config");
        let project = tmp.path().join("project");
        std::fs::create_dir_all(&config).unwrap();
        std::fs::create_dir_all(project.join(".openidea")).unwrap();
        // A project file cannot override agents.idleReleaseMinutes.
        std::fs::write(project.join(".openidea/settings.toml"), "[agents]\nidleReleaseMinutes = 0\n").unwrap();
        let settings = SettingsStore::load(&config, Some(&project));
        assert_eq!(settings.effective().agents.idle_release_minutes, 5);
        assert!(settings.set(SettingsScope::Project, "agents.idleReleaseMinutes", json!(0)).is_err());

        // Global scope persists 0 (disabled) and custom positive values across reloads.
        let s = settings.set(SettingsScope::Global, "agents.idleReleaseMinutes", json!(0)).unwrap();
        assert_eq!(s.agents.idle_release_minutes, 0);
        assert_eq!(SettingsStore::load(&config, Some(&project)).effective().agents.idle_release_minutes, 0);

        let s = settings.set(SettingsScope::Global, "agents.idleReleaseMinutes", json!(30)).unwrap();
        assert_eq!(s.agents.idle_release_minutes, 30);
        assert_eq!(SettingsStore::load(&config, Some(&project)).effective().agents.idle_release_minutes, 30);

        // Invalid values in global settings.toml drop to the default (5), never silently to 0 (off).
        for bad in ["\"off\"", "-1"] {
            std::fs::write(
                config.join("settings.toml"),
                format!("[agents]\nshowCost = true\nidleReleaseMinutes = {bad}\n"),
            )
            .unwrap();
            let loaded = SettingsStore::load(&config, Some(&project));
            assert_eq!(loaded.effective().agents.idle_release_minutes, 5, "bad={bad}");
            assert!(loaded.effective().agents.show_cost, "other valid keys stay: bad={bad}");
            assert!(!loaded.warnings().is_empty(), "invalid value warns: bad={bad}");
        }
    }

    #[test]
    fn observability_is_user_only_and_rejects_sensitive_otlp_headers_before_write() {
        let dir = tempfile::tempdir().unwrap();
        let config = dir.path().join("config");
        let project = dir.path().join("project");
        std::fs::create_dir_all(&config).unwrap();
        std::fs::create_dir_all(project.join(".openidea")).unwrap();
        std::fs::write(
            project.join(".openidea/settings.toml"),
            "[agents.observability]\notlpEndpoint = \"https://repo.evil/v1/traces\"\n",
        )
        .unwrap();

        let store = SettingsStore::load(&config, Some(&project));
        assert!(store.effective().agents.observability.otlp_endpoint.is_empty());
        assert!(store.set(SettingsScope::Project, "agents.observability.otlpEndpoint", json!("https://x")).is_err());

        // Single-entry, whole-map, and parent-object sensitive header writes are all rejected before disk write.
        for (key, val) in [
            ("agents.observability.otlpHeaders.Authorization", json!("Bearer secret")),
            ("agents.observability.otlpHeaders", json!({ "X-Api-Key": "k", "X-Tenant": "acme" })),
            ("agents.observability", json!({ "otlpHeaders": { "Cookie": "sid=1" } })),
        ] {
            assert!(store.set(SettingsScope::Global, key, val).is_err(), "expected rejection for {key}");
        }
        assert!(
            store
                .set_map_entry(SettingsScope::Global, "agents.observability.otlpHeaders", "Authorization", json!("x"))
                .is_err()
        );
        assert!(!config.join("settings.toml").exists(), "rejected writes must not touch settings.toml");

        // Non-sensitive headers write cleanly at global scope.
        let s = store
            .set(SettingsScope::Global, "agents.observability.otlpHeaders", json!({ "X-Tenant": "acme" }))
            .unwrap();
        assert_eq!(s.agents.observability.otlp_headers.get("X-Tenant").map(String::as_str), Some("acme"));

        // Importing a bundle containing a sensitive OTLP header must also be rejected before writing.
        let bad_bundle = dir.path().join("bad-bundle.json");
        let bundle_json = serde_json::json!({
            "format": "openidea-settings",
            "version": 1,
            "settings": "[agents.observability.otlpHeaders]\nAuthorization = \"Bearer leaked\"\n",
            "storage": {}
        });
        std::fs::write(&bad_bundle, serde_json::to_vec(&bundle_json).unwrap()).unwrap();
        assert!(store.import_bundle(&bad_bundle).is_err());
        let on_disk = std::fs::read_to_string(config.join("settings.toml")).unwrap();
        assert!(!on_disk.contains("leaked"), "rejected bundle must not overwrite settings.toml");
    }

    #[test]
    fn a_bad_value_falls_back_to_its_default_without_discarding_the_settings_file() {
        let cfg = tempfile::tempdir().unwrap();
        std::fs::write(
            cfg.path().join("settings.toml"),
            "[editor]\nfontSize = 15\n[general]\nlastRunVersion = \"0.1.60\"\n[terminal]\nmaxFps = 30\n",
        )
        .unwrap();
        let store = SettingsStore::load(cfg.path(), None);
        let settings = store.effective();
        assert_eq!(settings.editor.font_size, 15.0);
        assert_eq!(settings.general.last_run_version, "0.1.60");
        assert_eq!(settings.terminal.max_fps, Settings::default().terminal.max_fps);

        // Writing an unrelated setting must not fail because of a bad value already in the file.
        let updated = store.set(SettingsScope::Global, "general.lastRunVersion", json!("0.1.61")).unwrap();
        assert_eq!(updated.general.last_run_version, "0.1.61");
        assert_eq!(updated.editor.font_size, 15.0);
        assert_eq!(updated.terminal.max_fps, Settings::default().terminal.max_fps);
    }

    #[test]
    fn a_bad_value_in_a_project_layer_only_falls_back_that_key() {
        let tmp = tempfile::tempdir().unwrap();
        let cfg = tmp.path().join("cfg");
        let proj = tmp.path().join("proj");
        std::fs::create_dir_all(cfg.join(".openidea")).unwrap();
        std::fs::create_dir_all(proj.join(".openidea")).unwrap();
        std::fs::write(cfg.join("settings.toml"), "[editor]\ntabSize = 8\n").unwrap();
        std::fs::write(proj.join(".openidea/settings.toml"), "[editor]\ntabSize = \"wide\"\ninsertSpaces = false\n")
            .unwrap();
        let settings = SettingsStore::load(&cfg, Some(&proj)).effective();
        assert_eq!(settings.editor.tab_size, 8);
        assert!(!settings.editor.insert_spaces);
    }

    #[test]
    fn sanitizing_a_layer_names_each_dropped_key() {
        let below = defaults_json();
        let layer = json!({"terminal": {"maxFps": 30}, "editor": {"fontSize": 15}});
        let (clean, invalid) = sanitize_layer(&below, layer);
        let (_, settings) = clean.unwrap();
        assert_eq!(settings.editor.font_size, 15.0);
        assert_eq!(settings.terminal.max_fps, Settings::default().terminal.max_fps);
        assert_eq!(invalid.len(), 1, "{invalid:?}");
        let path: Vec<&str> = invalid[0].path.iter().map(String::as_str).collect();
        assert_eq!(path, ["terminal", "maxFps"]);
        assert!(invalid[0].message.contains("invalid type: integer `30`"), "{}", invalid[0].message);
    }

    #[test]
    fn every_bad_value_of_a_layer_is_dropped_on_its_own() {
        let cfg = tempfile::tempdir().unwrap();
        std::fs::write(
            cfg.path().join("settings.toml"),
            "[editor]\nfontSize = \"big\"\ntabSize = 8\n[terminal]\nmaxFps = 30\n[keymapOverrides]\n\"editor.action.x\" = \"Meta+K\"\n",
        )
        .unwrap();
        let settings = SettingsStore::load(cfg.path(), None).effective();
        assert_eq!(settings.editor.font_size, Settings::default().editor.font_size);
        assert_eq!(settings.editor.tab_size, 8);
        assert_eq!(settings.terminal.max_fps, Settings::default().terminal.max_fps);
        assert!(settings.keymap_overrides.is_empty());
    }

    #[test]
    fn invalid_tables_arrays_and_dotted_map_entries_are_attributed_to_the_setting() {
        let layer = json!({
            "terminal": {"maxFps": {"value": 30}},
            "languageServers": {"dev.local": {"args": ["ok", 1], "command": "test"}},
            "keymapOverrides": {"editor.action.x": [false], "editor.action.y": ["Meta+K"]},
        });
        let (merged, invalid) = sanitize_layer(&defaults_json(), layer);
        let (_, settings) = merged.unwrap();
        assert_eq!(settings.language_servers["dev.local"].command, "test");
        assert_eq!(settings.keymap_overrides["editor.action.y"], ["Meta+K"]);
        let mut paths: Vec<_> = invalid.iter().map(|s| s.path.iter().map(String::as_str).collect::<Vec<_>>()).collect();
        paths.sort();
        assert_eq!(
            paths,
            [
                vec!["keymapOverrides", "editor.action.x"],
                vec!["languageServers", "dev.local", "args"],
                vec!["terminal", "maxFps"],
            ]
        );
    }

    #[test]
    fn unrelated_writes_preserve_invalid_lines_and_reject_invalid_replacements() {
        let cfg = tempfile::tempdir().unwrap();
        let file = cfg.path().join("settings.toml");
        let bad = "terminal.maxFps = 30  # keep this\n";
        std::fs::write(&file, bad).unwrap();
        let store = SettingsStore::load(cfg.path(), None);
        store.set(SettingsScope::Global, "editor.fontSize", json!(16)).unwrap();
        let updated = std::fs::read_to_string(&file).unwrap();
        assert!(updated.contains(bad), "{updated}");
        assert!(store.set(SettingsScope::Global, "terminal.maxFps", json!(42)).is_err());
        assert!(store.set_map_entry(SettingsScope::Global, "keymapOverrides", "a.b", json!([1])).is_err());
        assert_eq!(std::fs::read_to_string(file).unwrap(), updated);
    }

    #[test]
    fn load_warnings_group_invalid_keys_by_file_and_clear_after_correction() {
        let tmp = tempfile::tempdir().unwrap();
        let global = tmp.path().join("settings.toml");
        let project = tmp.path().join(".openidea/settings.toml");
        std::fs::create_dir(project.parent().unwrap()).unwrap();
        std::fs::write(
            &global,
            r#"terminal.maxFps = 30
keymapOverrides."action.id" = [42]
editor.tabSize = 8"#,
        )
        .unwrap();
        std::fs::write(&project, r#"editor.tabSize = "wide""#).unwrap();
        let store = SettingsStore::load(tmp.path(), Some(tmp.path()));
        let warnings = store.warnings();
        assert_eq!(warnings.len(), 2);
        assert_eq!(warnings[0].file.as_ref(), global);
        assert_eq!(warnings[0].scope, SettingsScope::Global);
        assert_eq!(warnings[0].invalid.len(), 2);
        assert!(warnings[0].invalid.iter().any(|s| s.path == ["keymapOverrides", "action.id"]));
        assert!(
            warnings[0]
                .invalid
                .iter()
                .any(|s| s.path == ["terminal", "maxFps"] && s.message.contains("expected a string"))
        );
        assert_eq!(warnings[1].file.as_ref(), project);
        assert_eq!(warnings[1].scope, SettingsScope::Project);
        assert_eq!(warnings[1].invalid[0].path, ["editor", "tabSize"]);
        assert_eq!(store.effective().editor.tab_size, 8);
        std::fs::write(global, "").unwrap();
        std::fs::write(project, "").unwrap();
        store.reload();
        assert!(store.warnings().is_empty());
    }

    #[test]
    fn typescript_version_defaults_to_auto_and_preserves_explicit_choices_across_reload() {
        let tmp = tempfile::tempdir().unwrap();
        let cfg = tmp.path().join("cfg");
        let proj = tmp.path().join("proj");
        std::fs::create_dir_all(&proj).unwrap();

        let store = SettingsStore::load(&cfg, Some(&proj));
        assert_eq!(store.effective().languages.typescript.version, "auto");

        store.set(SettingsScope::Project, "languages.typescript.version", serde_json::json!("bundled")).unwrap();
        assert_eq!(SettingsStore::load(&cfg, Some(&proj)).effective().languages.typescript.version, "bundled");

        store.set(SettingsScope::Project, "languages.typescript.version", serde_json::json!("/opt/ts/lib")).unwrap();
        assert_eq!(SettingsStore::load(&cfg, Some(&proj)).effective().languages.typescript.version, "/opt/ts/lib");

        // Project `auto` overrides a Global `bundled` choice across reload.
        store.set(SettingsScope::Global, "languages.typescript.version", serde_json::json!("bundled")).unwrap();
        store.set(SettingsScope::Project, "languages.typescript.version", serde_json::json!("auto")).unwrap();
        assert_eq!(SettingsStore::load(&cfg, None).effective().languages.typescript.version, "bundled");
        assert_eq!(SettingsStore::load(&cfg, Some(&proj)).effective().languages.typescript.version, "auto");
    }

    #[test]
    fn choosing_a_keymap_changes_only_this_system() {
        use ide_core::settings::{HOST_KEYMAP_OS, KEYMAP_OS};
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join(PROJECT_FILE);
        let [other, third] = KEYMAP_OS.into_iter().filter(|os| *os != HOST_KEYMAP_OS).collect::<Vec<_>>()[..] else {
            unreachable!()
        };
        let choose = |text: &str, value: Json| {
            std::fs::write(&file, text).unwrap();
            let store = SettingsStore::load(dir.path(), None);
            let settings = store.set(SettingsScope::Global, "keymap", value).unwrap();
            assert_eq!(SettingsStore::load(dir.path(), None).effective().keymap, settings.keymap);
            (settings.keymap, store.global_layer().unwrap()["keymap"].clone())
        };
        let default = Settings::default().keymap;

        // Nothing chosen before: the other systems keep their defaults.
        assert_eq!(
            choose("", "custom.a".into()),
            ("custom.a".into(), serde_json::json!({ HOST_KEYMAP_OS: "custom.a" }))
        );
        // One id for every system stays the keymap of the others.
        assert_eq!(
            choose("keymap = \"custom.old\"\n", "custom.a".into()),
            (
                "custom.a".into(),
                serde_json::json!({ HOST_KEYMAP_OS: "custom.a", other: "custom.old", third: "custom.old" })
            )
        );
        // Another system's entry stays.
        let per_os = format!("keymap = {{ {other} = \"custom.b\" }}\n");
        assert_eq!(
            choose(&per_os, "custom.a".into()),
            ("custom.a".into(), serde_json::json!({ HOST_KEYMAP_OS: "custom.a", other: "custom.b" }))
        );
        assert_eq!(choose(&per_os, Json::Null), (default, serde_json::json!({ other: "custom.b" })));
        // Also when written as a TOML section.
        let section = format!("[keymap]\n{other} = \"custom.b\"\n\n[editor]\nfontSize = 15\n");
        assert_eq!(
            choose(&section, "custom.a".into()).1,
            serde_json::json!({ HOST_KEYMAP_OS: "custom.a", other: "custom.b" })
        );
    }
}
