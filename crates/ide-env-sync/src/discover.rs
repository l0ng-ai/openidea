//! Host-side discovery of local or remote environment assets driven by the declarative adapter registry.
//!
//! Enforces:
//! - `blake3` content hashing on normalized content (never relies on `mtime`).
//! - Deduplication of plugin-contributed skills under the Plugins category.
//! - Symlink containment (follows symlinks whose canonical targets stay inside the home/workspace root; flags escaping or broken symlinks).
//! - Cross-platform guards: CRLF/LF normalization, Unix executable bit inspection, binary/size caps, and case-collision detection.
//! - Workspace scope skips clean git-tracked files and tags git-ignored files so they remain opt-in.

use crate::adapters::{
    ADAPTERS, AdapterSpec, MatchRule, NATIVE_BINARY_EXTENSIONS, PathPolicy, SCRIPT_EXTENSIONS, SKIP_DISCOVERY_DIRS,
    adapter_structured_keys,
};
use crate::model::{
    ADAPTER_SCHEMA_VERSION, EnvSyncFileManifest, EnvSyncHostManifest, EnvSyncMergeStrategy, EnvSyncPluginKind,
    EnvSyncPluginMeta, EnvSyncReadItemRequest, EnvSyncReadItemResponse, EnvSyncScope, EnvSyncTrust,
    MAX_SKILL_DIR_BYTES, MAX_TEXT_FILE_BYTES,
};
use crate::patch::{canonical_json_string, extract_json_keys, extract_toml_keys};
use crate::portability::{
    PathContext, analyze_structured_portability, normalize_json_value, normalize_line_endings, probe_binaries,
    scan_markdown_path_warnings,
};
use ide_core::{IdeError, IdeResult};
use ignore::gitignore::{Gitignore, GitignoreBuilder};
use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::path::{Component, Path, PathBuf};
use std::process::Command;

/// Inputs required to discover assets on either the desktop or remote host.
pub struct DiscoveryContext<'a> {
    pub home_dir: &'a Path,
    pub config_dir: &'a Path,
    pub data_dir: &'a Path,
    pub workspace_root: Option<&'a Path>,
    pub probe_commands: &'a [String],
}

/// Ensures a persistent UUID host marker exists at `<data_dir>/env-sync/host-id` and returns it.
/// When a Dev Container or remote host is rebuilt/wiped, a new UUID is generated so the desktop
/// detects `remote_rebuilt = true` rather than interpreting missing files as deletions.
pub fn ensure_host_id(data_dir: &Path) -> IdeResult<String> {
    let path = data_dir.join("env-sync").join("host-id");
    if let Ok(existing) = std::fs::read_to_string(&path) {
        let trimmed = existing.trim();
        if !trimmed.is_empty() {
            return Ok(trimmed.to_owned());
        }
    }
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let id = uuid::Uuid::new_v4().to_string();
    ide_vfs::write_atomic(&path, id.as_bytes())?;
    Ok(id)
}

/// Discovers all user-scope and (optionally) workspace-scope environment assets on this host.
pub fn discover_host_manifest(ctx: &DiscoveryContext<'_>) -> IdeResult<EnvSyncHostManifest> {
    let host_id = ensure_host_id(ctx.data_dir)?;
    let path_ctx = PathContext {
        home_dir: ctx.home_dir.to_string_lossy().into_owned(),
        workspace_root: ctx.workspace_root.map(|p| p.to_string_lossy().into_owned()),
        os: std::env::consts::OS.to_owned(),
    };

    // Collect canonical skill roots owned by Agent CLI plugins so we don't duplicate them as raw files.
    let cli_plugins = ide_agent::plugins::discover_plugins(&[], Some(ctx.home_dir));
    let plugin_skill_dirs: HashSet<PathBuf> = cli_plugins
        .iter()
        .flat_map(|p| {
            let root = p.root_path.0.clone();
            [root.join("skills"), root]
        })
        .filter_map(|p| dunce::canonicalize(&p).ok())
        .collect();

    // Workspace git tracking & gitignore state (only when a workspace root is open).
    let ws_git = ctx.workspace_root.map(WorkspaceGitState::load);

    let mut items = Vec::new();
    let mut seen_ids = HashSet::new();

    for spec in ADAPTERS {
        match spec.scope {
            EnvSyncScope::User => {
                discover_adapter(
                    spec,
                    ctx.home_dir,
                    ctx.config_dir,
                    &path_ctx,
                    &plugin_skill_dirs,
                    &cli_plugins,
                    None,
                    &mut seen_ids,
                    &mut items,
                );
            }
            EnvSyncScope::Workspace => {
                let Some(ws_root) = ctx.workspace_root else {
                    continue;
                };
                discover_adapter(
                    spec,
                    ws_root,
                    ctx.config_dir,
                    &path_ctx,
                    &plugin_skill_dirs,
                    &cli_plugins,
                    ws_git.as_ref(),
                    &mut seen_ids,
                    &mut items,
                );
            }
        }
    }

    mark_case_collisions(&mut items);
    items.sort_by(|a, b| a.id.cmp(&b.id));

    let mut probe_set: BTreeSet<String> = ctx.probe_commands.iter().cloned().collect();
    for item in &items {
        for bin in &item.stdio_binaries {
            probe_set.insert(bin.clone());
        }
    }
    let which_results = probe_binaries(&probe_set.into_iter().collect::<Vec<_>>());

    Ok(EnvSyncHostManifest {
        host_id,
        os: std::env::consts::OS.to_owned(),
        arch: std::env::consts::ARCH.to_owned(),
        home_dir: path_ctx.home_dir,
        workspace_root: path_ctx.workspace_root,
        adapter_schema_version: ADAPTER_SCHEMA_VERSION,
        items,
        which_results,
    })
}

#[allow(clippy::too_many_arguments)]
fn discover_adapter(
    spec: &AdapterSpec,
    scope_root: &Path,
    config_dir: &Path,
    path_ctx: &PathContext,
    plugin_skill_dirs: &HashSet<PathBuf>,
    cli_plugins: &[ide_agent::AgentPlugin],
    ws_git: Option<&WorkspaceGitState>,
    seen_ids: &mut HashSet<String>,
    out: &mut Vec<EnvSyncFileManifest>,
) {
    match spec.match_rule {
        MatchRule::ExactFile(rel) => {
            let full = scope_root.join(rel);
            if full.is_file()
                && let Some(item) = inspect_text_file(spec, scope_root, &full, rel, path_ctx, ws_git)
                && seen_ids.insert(item.id.clone())
            {
                out.push(item);
            }
        }
        MatchRule::DirectoryFiles { dir, suffix, max_depth } => {
            let base = scope_root.join(dir);
            if !base.is_dir() {
                return;
            }
            let mut files = Vec::new();
            collect_files_recursive(&base, 0, max_depth, &mut files);
            for full in files {
                let Some(rel) = posix_rel(scope_root, &full) else {
                    continue;
                };
                if let Some(sfx) = suffix
                    && !rel.ends_with(sfx)
                {
                    continue;
                }
                if let Some(item) = inspect_text_file(spec, scope_root, &full, &rel, path_ctx, ws_git)
                    && seen_ids.insert(item.id.clone())
                {
                    out.push(item);
                }
            }
        }
        MatchRule::SkillRoot { dir, max_depth } => {
            let base = scope_root.join(dir);
            if !base.is_dir() {
                return;
            }
            let Ok(entries) = std::fs::read_dir(&base) else {
                return;
            };
            let mut subdirs: Vec<PathBuf> = entries
                .flatten()
                .map(|e| e.path())
                .filter(|p| p.is_dir())
                .filter(|p| {
                    p.file_name().and_then(|n| n.to_str()).is_some_and(|n| !n.starts_with('.') && !is_skip_dir(n))
                })
                .collect();
            subdirs.sort();

            for skill_dir in subdirs {
                // Deduplicate skills contributed by an installed Agent CLI plugin.
                if let Ok(canon) = dunce::canonicalize(&skill_dir)
                    && plugin_skill_dirs.iter().any(|pd| canon.starts_with(pd))
                {
                    continue;
                }
                let mut files = Vec::new();
                collect_files_recursive(&skill_dir, 0, max_depth, &mut files);
                let total_bytes: u64 = files.iter().filter_map(|p| std::fs::metadata(p).ok().map(|m| m.len())).sum();
                let oversized = total_bytes > MAX_SKILL_DIR_BYTES;

                for full in files {
                    let Some(rel) = posix_rel(scope_root, &full) else {
                        continue;
                    };
                    if let Some(mut item) = inspect_text_file(spec, scope_root, &full, &rel, path_ctx, ws_git) {
                        if oversized {
                            item.warnings.push(format!(
                                "Skill directory exceeds {} MiB cap ({} bytes).",
                                MAX_SKILL_DIR_BYTES / (1024 * 1024),
                                total_bytes
                            ));
                        }
                        if seen_ids.insert(item.id.clone()) {
                            out.push(item);
                        }
                    }
                }
            }
        }
        MatchRule::StructuredFile { path, keys } => {
            let full = scope_root.join(path);
            if full.is_file()
                && let Some(item) = inspect_structured_file(spec, &full, path, keys, false, path_ctx, ws_git)
                && seen_ids.insert(item.id.clone())
            {
                out.push(item);
            }
        }
        MatchRule::OpenIdeaGlobalSettings { keys } => {
            let full = config_dir.join("settings.toml");
            let rel = ".openidea/config/settings.toml";
            if full.is_file()
                && let Some(item) = inspect_structured_file(spec, &full, rel, keys, false, path_ctx, None)
                && seen_ids.insert(item.id.clone())
            {
                out.push(item);
            }
        }
        MatchRule::OpenIdeaWorkspaceSettings { keys } => {
            let full = scope_root.join(".openidea/settings.toml");
            let rel = ".openidea/settings.toml";
            if full.is_file()
                && let Some(item) = inspect_structured_file(spec, &full, rel, keys, true, path_ctx, ws_git)
                && seen_ids.insert(item.id.clone())
            {
                out.push(item);
            }
        }
        MatchRule::AgentCliPlugins => {
            for plugin in cli_plugins {
                if let Some(item) = inspect_cli_plugin(spec, scope_root, plugin)
                    && seen_ids.insert(item.id.clone())
                {
                    out.push(item);
                }
            }
        }
    }
}

fn inspect_text_file(
    spec: &AdapterSpec,
    scope_root: &Path,
    full: &Path,
    rel: &str,
    path_ctx: &PathContext,
    ws_git: Option<&WorkspaceGitState>,
) -> Option<EnvSyncFileManifest> {
    if let Some(git) = ws_git
        && git.is_clean_tracked(rel)
    {
        return None;
    }

    let sym_meta = std::fs::symlink_metadata(full).ok()?;
    let mut warnings = Vec::new();
    let symlink_target = if sym_meta.file_type().is_symlink() {
        let target = std::fs::read_link(full).ok().map(|p| p.to_string_lossy().into_owned());
        if let (Ok(canon_root), Ok(canon_file)) = (dunce::canonicalize(scope_root), dunce::canonicalize(full)) {
            if !canon_file.starts_with(&canon_root) {
                warnings.push("Symlink points outside scope root; skipped for safety.".to_owned());
                return None;
            }
        } else {
            return None;
        }
        target
    } else {
        None
    };

    let meta = std::fs::metadata(full).ok()?;
    if !meta.is_file() {
        return None;
    }
    let size = meta.len();
    if size > MAX_TEXT_FILE_BYTES {
        return None;
    }

    // Skip native compiled binaries inside skill directories.
    if has_native_binary_extension(full) {
        return None;
    }

    let bytes = std::fs::read(full).ok()?;
    if is_binary_bytes(&bytes) {
        return None;
    }
    let text = String::from_utf8(bytes.clone()).ok()?;
    let normalized = normalize_line_endings(&text);
    let raw_hash = blake3::hash(&bytes).to_hex().to_string();
    let normalized_hash = blake3::hash(normalized.as_bytes()).to_hex().to_string();

    let executable = is_executable_mode(&meta);
    let trust = classify_file_trust(spec.default_trust, full, &normalized, executable);
    let portability_hints = match spec.path_policy {
        PathPolicy::WarnOnly => scan_markdown_path_warnings(&normalized, path_ctx),
        PathPolicy::ReversibleRewrite => Vec::new(),
    };
    let git_ignored = ws_git.is_some_and(|g| g.is_ignored(rel));

    let display_path = match spec.scope {
        EnvSyncScope::User => format!("~/{rel}"),
        EnvSyncScope::Workspace => rel.to_owned(),
    };

    Some(EnvSyncFileManifest {
        id: format!("{}::{rel}", spec.id),
        adapter_id: spec.id.to_owned(),
        adapter_version: spec.version,
        scope: spec.scope,
        category: spec.category,
        agent: spec.agent,
        trust,
        merge_strategy: spec.merge_strategy,
        label: rel.rsplit('/').next().unwrap_or(rel).to_owned(),
        display_path,
        relative_path: rel.to_owned(),
        normalized_hash,
        raw_hash,
        size_bytes: size,
        executable,
        symlink_target,
        git_ignored,
        case_collision: false,
        warnings,
        portability_hints,
        stdio_binaries: Vec::new(),
        plugin_meta: None,
    })
}

fn inspect_structured_file(
    spec: &AdapterSpec,
    full: &Path,
    rel: &str,
    keys: &[&str],
    strip_ws_sdk: bool,
    path_ctx: &PathContext,
    ws_git: Option<&WorkspaceGitState>,
) -> Option<EnvSyncFileManifest> {
    let meta = std::fs::metadata(full).ok()?;
    if !meta.is_file() || meta.len() > MAX_TEXT_FILE_BYTES {
        return None;
    }
    let bytes = std::fs::read(full).ok()?;
    let text = String::from_utf8(bytes.clone()).ok()?;
    let raw_hash = blake3::hash(&bytes).to_hex().to_string();

    let slice = match spec.merge_strategy {
        EnvSyncMergeStrategy::StructuredJsonPatch => extract_json_keys(&text, keys).ok()?,
        EnvSyncMergeStrategy::StructuredTomlPatch => extract_toml_keys(&text, keys, strip_ws_sdk).ok()?,
        _ => return None,
    };

    // Only surface the item if at least one declared key is present.
    if slice.as_object().is_none_or(|m| m.is_empty()) {
        return None;
    }

    let (portability_hints, stdio_binaries) = analyze_structured_portability(&slice, path_ctx);
    let normalized_slice = normalize_json_value(&slice, path_ctx);
    let normalized_canonical = canonical_json_string(&normalized_slice);
    let normalized_hash = blake3::hash(normalized_canonical.as_bytes()).to_hex().to_string();

    // Promote trust to Executable if stdio commands or hooks are present.
    let trust = if !stdio_binaries.is_empty() || spec.default_trust == EnvSyncTrust::Executable {
        EnvSyncTrust::Executable
    } else {
        EnvSyncTrust::SafeText
    };
    let git_ignored = ws_git.is_some_and(|g| g.is_ignored(rel));

    let display_path = match spec.scope {
        EnvSyncScope::User => format!("~/{rel}"),
        EnvSyncScope::Workspace => rel.to_owned(),
    };

    Some(EnvSyncFileManifest {
        id: format!("{}::{rel}", spec.id),
        adapter_id: spec.id.to_owned(),
        adapter_version: spec.version,
        scope: spec.scope,
        category: spec.category,
        agent: spec.agent,
        trust,
        merge_strategy: spec.merge_strategy,
        label: spec.label.to_owned(),
        display_path,
        relative_path: rel.to_owned(),
        normalized_hash,
        raw_hash,
        size_bytes: meta.len(),
        executable: false,
        symlink_target: None,
        git_ignored,
        case_collision: false,
        warnings: Vec::new(),
        portability_hints,
        stdio_binaries,
        plugin_meta: None,
    })
}

fn inspect_cli_plugin(
    spec: &AdapterSpec,
    home_dir: &Path,
    plugin: &ide_agent::AgentPlugin,
) -> Option<EnvSyncFileManifest> {
    let root = &plugin.root_path.0;
    let rel = posix_rel(home_dir, root)?;
    let mut files = Vec::new();
    collect_files_recursive(root, 0, 6, &mut files);

    let mut has_native_binaries = false;
    let mut hasher = blake3::Hasher::new();
    let mut total_size = 0u64;
    for file in &files {
        if has_native_binary_extension(file) {
            has_native_binaries = true;
            continue;
        }
        if let Ok(bytes) = std::fs::read(file) {
            total_size = total_size.saturating_add(bytes.len() as u64);
            if let Some(sub) = posix_rel(root, file) {
                hasher.update(sub.as_bytes());
                hasher.update(&[0]);
            }
            if let Ok(text) = String::from_utf8(bytes.clone()) {
                hasher.update(normalize_line_endings(&text).as_bytes());
            } else {
                has_native_binaries = true;
            }
        }
    }

    let hash = hasher.finalize().to_hex().to_string();
    let mut warnings = Vec::new();
    if has_native_binaries {
        warnings.push(
            "Plugin contains platform-specific binary files; only platform-neutral manifests and text assets will be synced."
                .to_owned(),
        );
    }

    let provenance_path = root.join(".openidea-provenance.json");
    let provenance_json = std::fs::read_to_string(&provenance_path).ok();
    let source_kind = provenance_json
        .as_deref()
        .and_then(|s| serde_json::from_str::<serde_json::Value>(s).ok())
        .and_then(|v| v.get("sourceKind").and_then(|k| k.as_str()).map(str::to_owned));

    Some(EnvSyncFileManifest {
        id: format!("{}::{rel}", spec.id),
        adapter_id: spec.id.to_owned(),
        adapter_version: spec.version,
        scope: spec.scope,
        category: spec.category,
        agent: spec.agent,
        trust: EnvSyncTrust::Executable,
        merge_strategy: EnvSyncMergeStrategy::PluginManifest,
        label: plugin.name.clone(),
        display_path: format!("~/{rel}"),
        relative_path: rel,
        normalized_hash: hash.clone(),
        raw_hash: hash,
        size_bytes: total_size,
        executable: false,
        symlink_target: None,
        git_ignored: false,
        case_collision: false,
        warnings,
        portability_hints: Vec::new(),
        stdio_binaries: Vec::new(),
        plugin_meta: Some(EnvSyncPluginMeta {
            kind: EnvSyncPluginKind::AgentCli,
            plugin_id: plugin.id.clone(),
            name: plugin.name.clone(),
            version: plugin.version.clone(),
            source_kind,
            provenance_json,
            has_native_binaries,
            compatible_with_target_os: !has_native_binaries,
        }),
    })
}

/// Reads an item's content on this host (for diff preview or Pull transfer).
pub fn read_host_item(
    home_dir: &Path,
    config_dir: &Path,
    workspace_root: Option<&Path>,
    req: &EnvSyncReadItemRequest,
) -> IdeResult<EnvSyncReadItemResponse> {
    let spec = crate::adapters::find_adapter(&req.adapter_id)
        .ok_or_else(|| IdeError::invalid(format!("unknown env sync adapter `{}`", req.adapter_id)))?;
    let path = resolve_item_path(spec, home_dir, config_dir, workspace_root, &req.relative_path)?;

    if req.merge_strategy == EnvSyncMergeStrategy::PluginManifest {
        if !path.is_dir() {
            return Ok(EnvSyncReadItemResponse {
                item_id: req.item_id.clone(),
                exists: false,
                content: String::new(),
                raw_hash: None,
                executable: false,
                binary: false,
                too_large: false,
                plugin_files: BTreeMap::new(),
            });
        }
        let mut files = Vec::new();
        collect_files_recursive(&path, 0, 6, &mut files);
        let mut plugin_files = BTreeMap::new();
        let mut manifest_summary = Vec::new();
        for f in files {
            if has_native_binary_extension(&f) {
                continue;
            }
            if let Ok(bytes) = std::fs::read(&f)
                && bytes.len() as u64 <= MAX_TEXT_FILE_BYTES
                && !is_binary_bytes(&bytes)
                && let Ok(text) = String::from_utf8(bytes)
                && let Some(rel) = posix_rel(&path, &f)
            {
                let norm = normalize_line_endings(&text);
                manifest_summary.push(format!("--- {rel} ---\n{norm}"));
                plugin_files.insert(rel, norm);
            }
        }
        let content = manifest_summary.join("\n");
        let hash = blake3::hash(content.as_bytes()).to_hex().to_string();
        return Ok(EnvSyncReadItemResponse {
            item_id: req.item_id.clone(),
            exists: true,
            content,
            raw_hash: Some(hash),
            executable: false,
            binary: false,
            too_large: false,
            plugin_files,
        });
    }

    if !path.is_file() {
        return Ok(EnvSyncReadItemResponse {
            item_id: req.item_id.clone(),
            exists: false,
            content: String::new(),
            raw_hash: None,
            executable: false,
            binary: false,
            too_large: false,
            plugin_files: BTreeMap::new(),
        });
    }

    let meta = std::fs::metadata(&path)?;
    if meta.len() > MAX_TEXT_FILE_BYTES {
        return Ok(EnvSyncReadItemResponse {
            item_id: req.item_id.clone(),
            exists: true,
            content: String::new(),
            raw_hash: None,
            executable: is_executable_mode(&meta),
            binary: false,
            too_large: true,
            plugin_files: BTreeMap::new(),
        });
    }
    let bytes = std::fs::read(&path)?;
    let raw_hash = blake3::hash(&bytes).to_hex().to_string();
    if is_binary_bytes(&bytes) {
        return Ok(EnvSyncReadItemResponse {
            item_id: req.item_id.clone(),
            exists: true,
            content: String::new(),
            raw_hash: Some(raw_hash),
            executable: is_executable_mode(&meta),
            binary: true,
            too_large: false,
            plugin_files: BTreeMap::new(),
        });
    }
    let text = String::from_utf8(bytes)
        .map_err(|_| IdeError::invalid(format!("file `{}` is not valid UTF-8", path.display())))?;

    // For structured configs, extract only the declared portable keys so remote auth/secrets are never exposed.
    let content = match req.merge_strategy {
        EnvSyncMergeStrategy::StructuredJsonPatch => {
            let keys = adapter_structured_keys(spec);
            let slice = extract_json_keys(&text, keys)?;
            serde_json::to_string_pretty(&slice).unwrap_or_default()
        }
        EnvSyncMergeStrategy::StructuredTomlPatch => {
            let keys = adapter_structured_keys(spec);
            let strip_sdk = matches!(spec.match_rule, MatchRule::OpenIdeaWorkspaceSettings { .. });
            let slice = extract_toml_keys(&text, keys, strip_sdk)?;
            serde_json::to_string_pretty(&slice).unwrap_or_default()
        }
        _ => normalize_line_endings(&text),
    };

    Ok(EnvSyncReadItemResponse {
        item_id: req.item_id.clone(),
        exists: true,
        content,
        raw_hash: Some(raw_hash),
        executable: is_executable_mode(&meta),
        binary: false,
        too_large: false,
        plugin_files: BTreeMap::new(),
    })
}

/// Resolves an item's absolute path on this host while enforcing strict path containment (no `..` traversal).
pub fn resolve_item_path(
    spec: &AdapterSpec,
    home_dir: &Path,
    config_dir: &Path,
    workspace_root: Option<&Path>,
    relative_path: &str,
) -> IdeResult<PathBuf> {
    if matches!(spec.match_rule, MatchRule::OpenIdeaGlobalSettings { .. }) {
        return Ok(config_dir.join("settings.toml"));
    }
    if matches!(spec.match_rule, MatchRule::OpenIdeaWorkspaceSettings { .. }) {
        let ws = workspace_root.ok_or_else(|| IdeError::invalid("workspace root is not open"))?;
        return Ok(ws.join(".openidea").join("settings.toml"));
    }

    let clean = validate_relative_posix(relative_path)?;
    let root = match spec.scope {
        EnvSyncScope::User => home_dir,
        EnvSyncScope::Workspace => workspace_root.ok_or_else(|| IdeError::invalid("workspace root is not open"))?,
    };
    Ok(root.join(clean))
}

/// Validates that a relative POSIX path has no root prefix, parent traversal (`..`), or NUL bytes.
pub fn validate_relative_posix(rel: &str) -> IdeResult<PathBuf> {
    if rel.is_empty() || rel.contains('\0') {
        return Err(IdeError::invalid("empty or invalid relative path"));
    }
    let mut out = PathBuf::new();
    for component in Path::new(rel).components() {
        match component {
            Component::Normal(part) => out.push(part),
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(IdeError::invalid(format!("path `{rel}` escapes its sync root")));
            }
        }
    }
    if out.as_os_str().is_empty() {
        return Err(IdeError::invalid(format!("invalid relative path `{rel}`")));
    }
    Ok(out)
}

fn collect_files_recursive(dir: &Path, depth: usize, max_depth: usize, out: &mut Vec<PathBuf>) {
    if depth > max_depth {
        return;
    }
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let mut paths: Vec<PathBuf> = entries.flatten().map(|e| e.path()).collect();
    paths.sort();
    for p in paths {
        let Some(name) = p.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if p.is_dir() {
            if !is_skip_dir(name) {
                collect_files_recursive(&p, depth + 1, max_depth, out);
            }
        } else if p.is_file() {
            out.push(p);
        }
    }
}

fn is_skip_dir(name: &str) -> bool {
    SKIP_DISCOVERY_DIRS.contains(&name)
}

fn posix_rel(root: &Path, path: &Path) -> Option<String> {
    let rel = path.strip_prefix(root).ok()?;
    let s = rel.to_string_lossy().replace('\\', "/");
    let clean = s.trim_start_matches('/');
    (!clean.is_empty()).then(|| clean.to_owned())
}

fn is_binary_bytes(bytes: &[u8]) -> bool {
    let sample = &bytes[..bytes.len().min(8192)];
    sample.contains(&0)
}

fn has_native_binary_extension(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .is_some_and(|ext| NATIVE_BINARY_EXTENSIONS.iter().any(|b| b.eq_ignore_ascii_case(ext)))
}

fn is_executable_mode(meta: &std::fs::Metadata) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        let _ = meta;
        false
    }
}

fn classify_file_trust(default_trust: EnvSyncTrust, path: &Path, text: &str, executable: bool) -> EnvSyncTrust {
    if default_trust == EnvSyncTrust::Executable || executable {
        return EnvSyncTrust::Executable;
    }
    if text.starts_with("#!") {
        return EnvSyncTrust::Executable;
    }
    if let Some(ext) = path.extension().and_then(|e| e.to_str())
        && SCRIPT_EXTENSIONS.iter().any(|s| s.eq_ignore_ascii_case(ext))
    {
        return EnvSyncTrust::Executable;
    }
    EnvSyncTrust::SafeText
}

fn mark_case_collisions(items: &mut [EnvSyncFileManifest]) {
    let mut lower_counts: BTreeMap<(EnvSyncScope, String), usize> = BTreeMap::new();
    for item in items.iter() {
        *lower_counts.entry((item.scope, item.relative_path.to_lowercase())).or_insert(0) += 1;
    }
    for item in items.iter_mut() {
        if lower_counts.get(&(item.scope, item.relative_path.to_lowercase())).copied().unwrap_or(0) > 1 {
            item.case_collision = true;
            item.warnings.push(
                "Case-insensitive filename collision detected (may conflict between macOS/Windows and Linux)."
                    .to_owned(),
            );
        }
    }
}

/// Workspace git tracked & git-ignored helper (best-effort; non-git umbrella workspaces treat all as untracked).
struct WorkspaceGitState {
    tracked: HashSet<String>,
    dirty: HashSet<String>,
    gitignore: Option<Gitignore>,
}

impl WorkspaceGitState {
    fn load(root: &Path) -> Self {
        let mut tracked = HashSet::new();
        let mut dirty = HashSet::new();
        if root.join(".git").exists() {
            if let Ok(out) = Command::new("git").args(["ls-files", "-z"]).current_dir(root).output()
                && out.status.success()
            {
                for entry in out.stdout.split(|b| *b == 0) {
                    if let Ok(s) = std::str::from_utf8(entry)
                        && !s.is_empty()
                    {
                        tracked.insert(s.replace('\\', "/"));
                    }
                }
            }
            if let Ok(out) = Command::new("git").args(["status", "--porcelain", "-z"]).current_dir(root).output()
                && out.status.success()
            {
                for entry in out.stdout.split(|b| *b == 0) {
                    if entry.len() > 3
                        && let Ok(s) = std::str::from_utf8(&entry[3..])
                    {
                        dirty.insert(s.replace('\\', "/"));
                    }
                }
            }
        }
        let mut builder = GitignoreBuilder::new(root);
        let gi = root.join(".gitignore");
        if gi.is_file() {
            let _ = builder.add(&gi);
        }
        let gitignore = builder.build().ok();
        Self { tracked, dirty, gitignore }
    }

    /// True if `rel` is tracked by git AND has no local modifications (already synced via git).
    fn is_clean_tracked(&self, rel: &str) -> bool {
        self.tracked.contains(rel) && !self.dirty.contains(rel)
    }

    fn is_ignored(&self, rel: &str) -> bool {
        self.gitignore.as_ref().is_some_and(|g| g.matched_path_or_any_parents(rel, false).is_ignore())
    }
}
