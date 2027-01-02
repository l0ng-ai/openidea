use super::{Channel, Emit};
use crate::Host;
use crate::mcp::run::agent::Actor;
use crate::mcp::run::config_runs::ConfigRun;
use ide_command::command;
use ide_core::process::OwnershipState;
use ide_core::remote_settings::RunTargetKind;
use ide_core::{IdeError, IdeResult, RunId};
use ide_run::{OutputChunk, RunAttach, RunClient, RunConfig, RunInfo, StartOptions};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

/// Detected configs followed by user-defined ones (user ids win on conflict).
#[command(trust = trusted)]
pub async fn run_configs(
    host: &Arc<Host>,
    window: &str,
    retained_ids: Option<Vec<String>>,
) -> IdeResult<Vec<RunConfig>> {
    // Detection reads build files (and Spring Boot sources): off the command thread.
    let (host, window) = (host.clone(), window.to_owned());
    super::blocking(move || list_configs(&host, &window, retained_ids)).await
}

/// Ids of the configurations that loading the project in `dir` would add, for the "not loaded" banner
/// above its build file; none when the user removed one of them.
#[command(trust = trusted)]
pub async fn run_linkable_configs(host: &Arc<Host>, window: &str, dir: PathBuf) -> IdeResult<Vec<String>> {
    let project = host.project(window)?;
    super::blocking(move || {
        let root = &project.root;
        if dir == *root || !dir.starts_with(root) {
            return Ok(Vec::new());
        }
        let settings = project.settings.effective();
        if !settings.run.auto_detect_configurations {
            return Ok(Vec::new());
        }
        let configs = ide_run::detect_linkable(root, &dir, &settings.cmake, &settings.toolchains);
        let ids: Vec<_> = configs.into_iter().filter(|c| settings.run.detects(&c.kind)).map(|c| c.id).collect();
        let suppressed = ide_run::load_suppressed_config_ids(root)?;
        Ok(if ids.iter().any(|id| suppressed.contains(id)) { Vec::new() } else { ids })
    })
    .await
}

/// Cargo's runnable targets whose entry point is this source file.
#[command(trust = trusted)]
pub async fn run_cargo_targets(
    host: &Host,
    window: &str,
    file: PathBuf,
    request: ide_core::RequestId,
) -> IdeResult<Option<ide_sdk::libraries::CargoTargetLookup>> {
    let project = host.project(window)?;
    let config_dir = host.config_dir.clone();
    let cancel = host.begin_project_request(window, request);
    let token = cancel.clone();
    let result = super::blocking(move || {
        if token.is_cancelled() || project.closed.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        let file = ide_core::project_roots::resolve(&project.root, &file);
        let mut roots = project.content_roots();
        roots.retain(|root| root != &project.root);
        roots.insert(0, project.root.clone());
        if !roots.iter().any(|root| file.starts_with(root)) {
            return Ok(None);
        }
        roots.sort_by_key(|root| std::cmp::Reverse(file.starts_with(root).then(|| root.components().count())));
        let scopes = roots
            .into_iter()
            .map(|root| {
                let settings = if root == project.root {
                    project.settings.effective()
                } else {
                    ide_workspace::SettingsStore::load(&config_dir, Some(&root)).effective()
                };
                (root, settings)
            })
            .collect::<Vec<_>>();
        Ok(ide_sdk::libraries::cargo_targets_for_file(&scopes, &file, &token))
    })
    .await;
    host.end_request(request);
    if cancel.is_cancelled() { Err(IdeError::cancelled()) } else { result }
}

#[command(trust = trusted)]
pub async fn run_save_configs(
    host: &Arc<Host>,
    window: &str,
    configs: Vec<RunConfig>,
    removed_detected_ids: Option<Vec<String>>,
) -> IdeResult<()> {
    let (host, window) = (host.clone(), window.to_owned());
    let removed = removed_detected_ids.unwrap_or_default();
    super::blocking(move || save_configs(&host, &window, &configs, &removed)).await
}

/// Detected configs followed by user-defined ones (user ids win on conflict).
pub fn configs(host: &Host, window: &str) -> IdeResult<Vec<RunConfig>> {
    list_configs(host, window, None)
}

// Build tools need the complete catalog. The Run chooser supplies the ids it keeps
// (recent, pinned and temporary dependencies), even when that list is empty.
fn list_configs(host: &Host, window: &str, retained_ids: Option<Vec<String>>) -> IdeResult<Vec<RunConfig>> {
    host.require_trust(window)?;
    let project = host.project(window)?;
    project.run_configs_flight.run(
        |epoch| {
            let filtering = project.settings.read_effective(|s| {
                !s.run.auto_detect_configurations || !s.run.excluded_configuration_types.is_empty()
            });
            (epoch, if filtering { retained_ids.clone() } else { None })
        },
        || {
            let mut settings = project.settings.effective();
            if retained_ids.is_none() {
                settings.run.auto_detect_configurations = true;
                settings.run.excluded_configuration_types.clear();
            }
            let saved = ide_run::load_user_configs(&project.root)?;
            let mut keep = required_ids(&saved);
            keep.extend(retained_ids.iter().flatten().map(String::as_str));
            if (settings.run.detects("plugin") || keep.iter().any(|id| id.starts_with("plugin:")))
                && let Some(plugins) = host.plugin_host()
            {
                plugins.refresh_run_configurations(&project.root);
            }
            let mut all = collect_configs(&project.root, &settings, &host.config_dir, &saved, &keep)?;
            if settings.run.detects(ide_android::run::KIND) || keep.iter().any(|id| id.starts_with("android:app:")) {
                android::add_configs(&project, &mut all, |id| {
                    settings.run.detects(ide_android::run::KIND) || keep.contains(id)
                })?;
            }
            Ok(all)
        },
    )
}

fn dependencies(c: &RunConfig) -> impl Iterator<Item = &str> {
    let tasks = c
        .extras
        .before_launch
        .iter()
        .filter(|task| matches!(task.kind.as_str(), "run" | "build") && !task.target.is_empty());
    c.extras
        .compound
        .iter()
        .chain(tasks.map(|t| &t.target))
        .chain(c.extras.params.get("debugTarget"))
        .map(String::as_str)
}

fn required_ids(saved: &[RunConfig]) -> std::collections::HashSet<&str> {
    saved.iter().flat_map(dependencies).collect()
}

pub(super) fn project_configs(
    root: &Path,
    settings: &ide_core::settings::Settings,
    config_dir: &Path,
) -> IdeResult<Vec<RunConfig>> {
    let user = ide_run::load_user_configs(root)?;
    collect_configs(root, settings, config_dir, &user, &required_ids(&user))
}

fn collect_configs(
    root: &Path,
    settings: &ide_core::settings::Settings,
    config_dir: &Path,
    user: &[RunConfig],
    keep: &std::collections::HashSet<&str>,
) -> IdeResult<Vec<RunConfig>> {
    let root_suppressed = ide_run::load_suppressed_config_ids(root)?;
    let mut all = merged_configs(root, settings, user, &root_suppressed, keep);
    if let Some(workspace) = ide_workspace::workspace::Workspace::load(root)? {
        let mut reader = ide_workspace::ProjectSettingsReader::new(config_dir);
        for member in workspace.projects.into_iter().filter(|p| p != root && p.is_dir()) {
            // The open workspace controls the list; keep each member's own toolchains.
            let mut member_settings = reader.effective(&member);
            member_settings.run.auto_detect_configurations = settings.run.auto_detect_configurations;
            member_settings.run.excluded_configuration_types.clone_from(&settings.run.excluded_configuration_types);
            let saved = ide_run::load_user_configs(&member)?;
            let suppressed = ide_run::load_suppressed_config_ids(&member)?;
            let key = crate::project::project_key(&member);
            let prefix = format!("workspace:{key}:");
            let mut member_keep = required_ids(&saved);
            member_keep.extend(keep.iter().filter_map(|id| id.strip_prefix(&prefix)));
            let configs = merged_configs(&member, &member_settings, &saved, &suppressed, &member_keep);
            let name = member.file_name().unwrap_or_default().to_string_lossy();
            for mut config in configs {
                for task in &mut config.extras.before_launch {
                    if matches!(task.kind.as_str(), "run" | "build") && !task.target.is_empty() {
                        task.target = format!("workspace:{}:{}", key, task.target);
                    }
                }
                for id in &mut config.extras.compound {
                    *id = format!("workspace:{key}:{id}");
                }
                config.id = format!("workspace:{}:{}", key, config.id);
                config.name = format!("{name} / {}", config.name);
                ide_run::scope::rebase(&mut config, &member, None);
                config.detected = true;
                if !user.iter().any(|u| u.id == config.id) && !root_suppressed.contains(&config.id) {
                    all.push(config);
                }
            }
        }
    }
    Ok(all)
}

/// Fast CMake-only configuration lookup for `build_run`: detects only CMake configs (plus
/// saved configs) so building a CMake target does not scan unrelated build tools or spawn
/// Cargo/JDK/interpreter metadata probes.
pub(super) fn cmake_configs(
    root: &std::path::Path,
    settings: &ide_core::settings::Settings,
    config_dir: &std::path::Path,
) -> IdeResult<Vec<RunConfig>> {
    let cmake_for = |dir: &std::path::Path, settings: &ide_core::settings::Settings| -> IdeResult<Vec<RunConfig>> {
        let mut saved = ide_run::load_user_configs(dir)?;
        let mut suppressed = ide_run::load_suppressed_config_ids(dir)?;
        ide_run::upgrade_cmake_profile_ids(dir, &settings.cmake, &mut saved, &mut suppressed);
        let excludes = crate::project::excluded_dir_matcher(dir, settings);
        let skip_dir = |sub: &std::path::Path| {
            sub.strip_prefix(dir)
                .ok()
                .filter(|rel| !rel.as_os_str().is_empty())
                .is_some_and(|rel| excludes.is_match(rel))
        };
        let detected = ide_run::detect_cmake(
            dir,
            &settings.cmake,
            &settings.toolchains,
            &skip_dir,
            &settings.project_structure.linked_dirs(dir),
        );
        ide_run::refresh_saved_cmake_profiles(&mut saved, &detected);
        let mut all: Vec<RunConfig> = detected
            .into_iter()
            .filter(|d| !suppressed.contains(&d.id) && !saved.iter().any(|u| u.id == d.id))
            .collect();
        all.extend(saved);
        Ok(all)
    };
    let mut all = cmake_for(root, settings)?;
    let root_suppressed = ide_run::load_suppressed_config_ids(root)?;
    let root_saved = ide_run::load_user_configs(root)?;
    if let Some(workspace) = ide_workspace::workspace::Workspace::load(root)? {
        let mut reader = ide_workspace::ProjectSettingsReader::new(config_dir);
        for member in workspace.projects.into_iter().filter(|p| p != root && p.is_dir()) {
            let member_settings = reader.effective(&member);
            let configs = cmake_for(&member, &member_settings)?;
            let key = crate::project::project_key(&member);
            let name = member.file_name().unwrap_or_default().to_string_lossy();
            for mut config in configs {
                for task in &mut config.extras.before_launch {
                    if matches!(task.kind.as_str(), "run" | "build") && !task.target.is_empty() {
                        task.target = format!("workspace:{}:{}", key, task.target);
                    }
                }
                for id in &mut config.extras.compound {
                    *id = format!("workspace:{key}:{id}");
                }
                config.id = format!("workspace:{}:{}", key, config.id);
                config.name = format!("{name} / {}", config.name);
                ide_run::scope::rebase(&mut config, &member, None);
                config.detected = true;
                if !root_saved.iter().any(|u| u.id == config.id) && !root_suppressed.contains(&config.id) {
                    all.push(config);
                }
            }
        }
    }
    Ok(all)
}

/// A project's detected configurations (minus removed ones and unlinked Maven projects), then
/// its saved ones; toolchains from Languages & Frameworks applied. Build-tool choices stay as saved:
/// derived defaults must not be written back as explicit environment.
fn merged_configs(
    root: &Path,
    settings: &ide_core::settings::Settings,
    saved: &[RunConfig],
    suppressed: &[String],
    keep: &std::collections::HashSet<&str>,
) -> Vec<RunConfig> {
    let (mut saved, mut suppressed) = (saved.to_vec(), suppressed.to_vec());
    ide_run::upgrade_cmake_profile_ids(root, &settings.cmake, &mut saved, &mut suppressed);
    let mut all = detected_configs(root, settings, &mut saved, &suppressed, keep);
    all.extend(saved);
    for config in all.iter_mut().filter(|c| !matches!(c.kind.as_str(), "gradle" | "maven")) {
        ide_sdk::apply::apply_to_run_configs(std::slice::from_mut(config), root, settings);
    }
    all
}

fn detected_configs(
    root: &Path,
    settings: &ide_core::settings::Settings,
    saved: &mut [RunConfig],
    suppressed: &[String],
    keep: &std::collections::HashSet<&str>,
) -> Vec<RunConfig> {
    let excludes = crate::project::excluded_dir_matcher(root, settings);
    let skip_dir = |dir: &Path| {
        dir.strip_prefix(root).ok().filter(|rel| !rel.as_os_str().is_empty()).is_some_and(|rel| excludes.is_match(rel))
    };
    if !settings.run.auto_detect_configurations && keep.is_empty() {
        // Saved CMake launchers still need the executable of the active profile.
        if saved.iter().any(|c| c.id.starts_with("cmake:profile:")) {
            let profiles = ide_run::detect_cmake(
                root,
                &settings.cmake,
                &settings.toolchains,
                &skip_dir,
                &settings.project_structure.linked_dirs(root),
            );
            ide_run::refresh_saved_cmake_profiles(saved, &profiles);
        }
        return Vec::new();
    }
    let excluded_poms = crate::project::unlinked_maven_poms(root, settings);
    let gradle = settings
        .languages
        .java
        .gradle
        .linked_projects
        .as_ref()
        .map(|_| ide_build::gradle::load_linked(root, &settings.languages.java.gradle));
    let mut detected = ide_run::detect_with_cmake_skipping(
        root,
        settings.languages.java.maven.auto_discover.then_some(excluded_poms.as_slice()),
        &settings.cmake,
        &settings.toolchains,
        &skip_dir,
        &settings.project_structure.linked_dirs(root),
    );
    ide_run::refresh_saved_cmake_profiles(saved, &detected);
    let (maven_dirs, gradle_dirs) = linked_build_dirs(root, settings, gradle.as_deref(), &detected);
    // Explicit links bypass the Flutter heuristic, not the user’s run configuration preferences.
    let linked_from = detected.len();
    detected.extend(ide_run::detect_builds(root, &maven_dirs, &gradle_dirs));
    let mut available: Vec<_> = detected
        .into_iter()
        .enumerate()
        .filter(|(i, d)| *i >= linked_from || !ide_run::hides_detected_kind(root, &d.kind))
        .map(|(_, d)| d)
        .filter(|d| !suppressed.contains(&d.id) && !saved.iter().any(|u| u.id == d.id))
        .filter(|d| linked_config(root, gradle.as_deref(), &excluded_poms, d))
        .collect();
    if !settings.run.auto_detect_configurations || !settings.run.excluded_configuration_types.is_empty() {
        // A retained launcher can itself require a filtered build or debug target.
        let by_id: std::collections::HashMap<_, _> = available.iter().map(|c| (c.id.as_str(), c)).collect();
        let mut pending: Vec<_> =
            available.iter().filter(|c| settings.run.detects(&c.kind) || keep.contains(c.id.as_str())).collect();
        // Saved tasks may now point to upgraded CMake profile ids rather than the ids read from disk.
        pending.extend(saved.iter().flat_map(dependencies).filter_map(|id| by_id.get(id).copied()));
        let mut retained = std::collections::HashSet::new();
        while let Some(c) = pending.pop() {
            if retained.insert(c.id.clone()) {
                pending.extend(dependencies(c).filter_map(|id| by_id.get(id).copied()));
            }
        }
        available.retain(|c| retained.contains(&c.id));
    }
    available
}

/// Folders of the Maven / Gradle builds linked explicitly (Add Maven Projects, linked Gradle
/// builds) that detection did not reach: deeper than its folder search, or inside the folder of
/// a build it found without being one of that build's projects (a separate build nested there).
fn linked_build_dirs(
    root: &Path,
    settings: &ide_core::settings::Settings,
    gradle: Option<&[ide_build::GradleModel]>,
    detected: &[RunConfig],
) -> (Vec<std::path::PathBuf>, Vec<std::path::PathBuf>) {
    let found = |kind: &str| -> Vec<std::path::PathBuf> {
        let mut dirs: Vec<_> = detected
            .iter()
            .filter(|c| c.kind == kind)
            .map(|c| ide_core::project_roots::resolve(root, c.cwd.as_deref().unwrap_or(Path::new(""))))
            .collect();
        dirs.dedup();
        dirs
    };
    let canonical = |dir: &Path| ide_core::canonicalize(dir).unwrap_or_else(|_| dir.to_path_buf());
    let activation = ide_build::maven::ProfileActivation::new(
        root,
        &settings.languages.java.maven,
        &[],
        super::build::maven_jdk_version(root, settings),
    );
    let maven_builds = found("maven");
    let poms = settings.languages.java.maven.linked_projects.iter().filter_map(|pom| {
        let pom = root.join(pom.trim());
        pom.is_file().then(|| pom.parent().map(Path::to_path_buf)).flatten()
    });
    let maven = poms.map(|dir| ide_core::project_roots::resolve(root, &dir)).filter(|dir| {
        let dir_canon = canonical(dir);
        !maven_builds.iter().any(|build| {
            dir.starts_with(build) && ide_build::maven::reactor_member_dirs(build, &activation).contains(&dir_canon)
        })
    });
    let models = gradle.unwrap_or_default();
    let gradle_builds = found("gradle");
    let gradle =
        models.iter().map(|build| ide_core::project_roots::resolve(root, &root.join(&build.dir))).filter(|dir| {
            !gradle_builds.iter().any(|build| {
                dir == build
                    || (dir.starts_with(build)
                        && models.iter().filter(|m| root.join(&m.dir) == *build).any(|m| {
                            m.projects
                                .iter()
                                .any(|p| ide_core::project_roots::resolve(root, &root.join(&p.dir)) == *dir)
                        }))
            })
        });
    (maven.collect(), gradle.collect())
}

fn linked_config(
    root: &std::path::Path,
    gradle: Option<&[ide_build::GradleModel]>,
    excluded_poms: &[std::path::PathBuf],
    config: &RunConfig,
) -> bool {
    let module = config
        .extras
        .module
        .as_deref()
        .map(std::path::Path::new)
        .or(config.cwd.as_deref())
        .unwrap_or(std::path::Path::new(""));
    let owner = ide_core::project_roots::resolve(root, module);
    if matches!(config.kind.as_str(), "maven" | "application" | "spring-boot")
        && excluded_poms.iter().any(|pom| ide_core::project_roots::resolve(root, pom).parent() == Some(owner.as_path()))
    {
        return false;
    }
    if gradle.is_some()
        && (config.kind == "gradle"
            || (matches!(config.kind.as_str(), "application" | "spring-boot")
                && ["build.gradle", "build.gradle.kts"].iter().any(|name| owner.join(name).is_file())))
    {
        return gradle.unwrap_or_default().iter().any(|build| {
            if config.kind == "gradle" {
                root.join(&build.dir) == owner
            } else {
                build.projects.iter().any(|p| root.join(&p.dir) == owner)
            }
        });
    }
    true
}

/// Saves the user configurations. They come from [`configs`], toolchains applied, so what
/// settings derived is dropped again: only the user's own choices reach `run.toml`.
pub fn save_configs(
    host: &Host,
    window: &str,
    configs: &[RunConfig],
    removed_detected_ids: &[String],
) -> IdeResult<()> {
    let project = host.project(window)?;
    let settings = project.settings.effective();
    let configs: Vec<RunConfig> = configs
        .iter()
        .map(|c| match c.kind.as_str() {
            "gradle" | "maven" => c.clone(),
            _ => ide_sdk::apply::without_derived(c, &project.root, &settings),
        })
        .collect();
    let result = ide_run::save_user_configs_with_removals(&project.root, &configs, removed_detected_ids);
    project.run_configs_flight.invalidate();
    result
}

/// The project `config` runs in (a workspace member, by its working directory) and its
/// settings, with the primary project as the inherited fallback: a member with no Python
/// of its own runs on the primary project's interpreter (see `apply_to_run_configs_in`).
fn settings_for(
    host: &Host,
    project: &crate::project::Project,
    config: &mut RunConfig,
) -> IdeResult<(std::path::PathBuf, ide_core::settings::Settings, Option<std::path::PathBuf>)> {
    let (root, settings) = settings_only(host, project, config)?;
    let fallback = (root != project.root).then_some(project.root.clone());
    Ok((root, settings, fallback))
}

/// [`settings_for`] without the fallback, for callers that only rebase or read settings.
fn settings_only(
    host: &Host,
    project: &crate::project::Project,
    config: &mut RunConfig,
) -> IdeResult<(std::path::PathBuf, ide_core::settings::Settings)> {
    let workspace = ide_workspace::workspace::Workspace::load(&project.root)?;
    let owner = ide_run::scope::owner(&project.root, config);
    let member = workspace.as_ref().and_then(|workspace| {
        workspace
            .projects
            .iter()
            .filter(|root| **root != project.root && owner.starts_with(root))
            .max_by_key(|root| root.components().count())
            .cloned()
    });
    if workspace.as_ref().is_some_and(|w| w.is_container(&project.root)) || member.is_some() {
        let jvm = matches!(config.kind.as_str(), "application" | "spring-boot");
        if jvm && member.is_some() && config.cwd.is_none() {
            config.cwd = Some(owner.into());
        } else if config.extras.module.is_none() && !jvm {
            config.extras.module = config.cwd.as_deref().map(ide_core::ipc_path::to_ipc);
        }
        ide_run::scope::rebase(config, &project.root, None);
    }
    Ok(match member {
        Some(root) => {
            let settings = ide_workspace::SettingsStore::load(&host.config_dir, Some(&root)).effective();
            (root, settings)
        }
        None => (project.root.clone(), project.settings.effective()),
    })
}

/// Temporary configurations as they are kept between sessions: without what settings derived.
#[command(trust = trusted)]
pub async fn run_without_derived(host: &Arc<Host>, window: &str, configs: Vec<RunConfig>) -> IdeResult<Vec<RunConfig>> {
    let (host, window) = (host.clone(), window.to_owned());
    super::blocking(move || without_derived(&host, &window, configs)).await
}

/// Without what settings derived (toolchain commands, Maven options, `JAVA_HOME`…), so they
/// follow later settings changes.
fn without_derived(host: &Host, window: &str, configs: Vec<RunConfig>) -> IdeResult<Vec<RunConfig>> {
    host.require_trust(window)?;
    let project = host.project(window)?;
    configs
        .into_iter()
        .map(|mut c| {
            if c.kind == "gradle" {
                return Ok(c);
            }
            let (root, settings, fallback) = settings_for(host, &project, &mut c)?;
            Ok(ide_sdk::apply::without_derived_in(&c, &root, fallback.as_deref(), &settings))
        })
        .collect()
}

/// Kept temporary configurations with the current settings applied.
#[command(trust = trusted)]
pub async fn run_apply_settings(host: &Arc<Host>, window: &str, configs: Vec<RunConfig>) -> IdeResult<Vec<RunConfig>> {
    let (host, window) = (host.clone(), window.to_owned());
    super::blocking(move || apply_settings(&host, &window, configs)).await
}

/// Today's settings applied, as [`configs`] lists the others.
fn apply_settings(host: &Host, window: &str, configs: Vec<RunConfig>) -> IdeResult<Vec<RunConfig>> {
    host.require_trust(window)?;
    let project = host.project(window)?;
    configs
        .into_iter()
        .map(|mut c| {
            if c.kind != "gradle" {
                let (root, settings, fallback) = settings_for(host, &project, &mut c)?;
                ide_sdk::apply::apply_to_run_configs_in(
                    std::slice::from_mut(&mut c),
                    &root,
                    fallback.as_deref(),
                    &settings,
                );
            }
            Ok(c)
        })
        .collect()
}

#[command(trust = trusted)]
pub async fn run_start(
    host: &Host,
    window: &str,
    config: RunConfig,
    on_output: Channel<OutputChunk>,
    request: Option<ide_core::RequestId>,
) -> IdeResult<RunInfo> {
    run_start_with_password(host, window, config, on_output, request, None).await
}

/// [`run_start`] with a one-shot sudo password for elevated launches on Remote Dev hosts.
#[command(trust = trusted)]
pub async fn run_start_elevated(
    host: &Host,
    window: &str,
    config: RunConfig,
    on_output: Channel<OutputChunk>,
    request: Option<ide_core::RequestId>,
    elevation_password: String,
) -> IdeResult<RunInfo> {
    run_start_with_password(host, window, config, on_output, request, Some(elevation_password)).await
}

async fn run_start_with_password(
    host: &Host,
    window: &str,
    config: RunConfig,
    on_output: Channel<OutputChunk>,
    request: Option<ide_core::RequestId>,
    elevation_password: Option<String>,
) -> IdeResult<RunInfo> {
    super::term::apply_output_rate(host, window);
    let elevation_password =
        if config.extras.elevated { elevation_password.map(ide_core::elevated::ElevationPassword::new) } else { None };
    let operation = config.extras.params.get("plugin.operation").cloned();
    let plugin_debug =
        config.extras.params.contains_key("__pluginJavaDebug") || config.extras.params.contains_key("__pluginDebug");
    let user_owner = if operation.is_none() { crate::plugins::plugin_run_config_owner(&config)? } else { None };
    let user_config_snap = user_owner.as_ref().map(|_| config.clone());
    let mut config = config;
    let project = host.project(window)?;
    let client = RunClient::new(project.sink.clone(), move |chunk| {
        let _ = on_output.send(chunk);
    });
    let on_output: Emit<OutputChunk> = {
        let client = client.clone();
        Arc::new(move |chunk| client.emit_output(chunk))
    };
    // Agents and plugins get a Ruby test run's text; the reporter's records are for the console's test tree.
    let console = on_output.clone();
    let records = ide_run::ruby_reporter::applies(&config).then(ide_run::ruby_reporter::RecordFilter::default);
    let on_output: Emit<OutputChunk> = if records.is_some() { Arc::new(|_| {}) } else { on_output };
    let agent = host.mcp_agent_runs.launch(&project.root, window, &mut config)?;
    let cancel = request.map(|id| host.begin_request(id)).unwrap_or_default();
    let on_output = match &agent {
        Some(agent) => agent.wrap_output(on_output),
        None => on_output,
    };
    let capture = crate::mcp::run::configs::process_capture_launch(&config);
    let on_output = match &capture {
        Some(capture) => capture.wrap_output(on_output),
        None => on_output,
    };
    // An agent tab has its own record. A plugin runs its operations for the user or for an agent.
    let by = if capture.is_some() { Some(Actor::Agent) } else { operation.as_ref().map(|_| Actor::Unknown) };
    let run = if agent.is_none() { project.config_runs.record(&project.root, &config, by) } else { None };
    let on_output = match &run {
        Some(run) => run.wrap_output(on_output),
        None => on_output,
    };
    let (on_output, plugin_output) = match host.plugin_host().filter(|_| project.require_trust().is_ok()) {
        Some(plugins) => plugins.wrap_run_output(window, &config.id, on_output),
        None => (on_output, None),
    };
    let on_output: Emit<OutputChunk> = match records {
        Some(records) => {
            let records = parking_lot::Mutex::new(records);
            Arc::new(move |chunk: OutputChunk| {
                records.lock().chunks(&chunk).into_iter().for_each(|kept| on_output(kept));
                console(chunk);
            })
        }
        None => on_output,
    };
    config.extras.target = effective_run_target(&config, &project.settings.effective());
    let local = local_run_target(config.extras.target.as_deref());
    let result =
        start_inner(host, window, config, client, on_output, agent.as_ref(), run.as_ref(), &cancel, elevation_password)
            .await;
    if let Some(agent) = &agent {
        agent.started(&result);
    }
    if let Some(run) = &run {
        run.started(&result);
    }
    if let Some(plugin_output) = &plugin_output {
        plugin_output.started(&result);
    }
    if let Some(id) = request {
        host.end_request(id);
    }
    if let (Ok(info), Some(plugins)) = (&result, host.plugin_host()) {
        if local && project.require_trust().is_ok() {
            let weak = host.this.clone();
            let id = info.id;
            plugins.track_run_metrics(window, id, move || {
                weak.upgrade().map_or(OwnershipState::Ended, |host| host.processes.ownership_state(id))
            });
        }
        if let Some(operation) = operation {
            plugins.run_operation_started(window, &operation, info.id);
        } else if let (Some(owner), Some(snap)) = (&user_owner, &user_config_snap) {
            plugins.user_run_started(window, owner, snap, info.id, plugin_debug);
        }
    }
    result
}

fn effective_run_target(config: &RunConfig, settings: &ide_core::settings::Settings) -> Option<String> {
    config.extras.target.clone().or_else(|| ide_sdk::apply::run_target(config, settings).map(str::to_owned))
}

fn remote_run_target(target: Option<&str>) -> Option<&str> {
    target.filter(|t| !t.is_empty())
}

fn local_run_target(target: Option<&str>) -> bool {
    remote_run_target(target).is_none()
}

#[allow(clippy::too_many_arguments)]
async fn start_inner(
    host: &Host,
    window: &str,
    mut config: RunConfig,
    client: RunClient,
    on_output: Emit<OutputChunk>,
    agent: Option<&crate::mcp::run::agent::Launch>,
    run: Option<&Arc<ConfigRun>>,
    cancel: &ide_core::CancellationToken,
    elevation_password: Option<ide_core::elevated::ElevationPassword>,
) -> IdeResult<RunInfo> {
    if cancel.is_cancelled() {
        return Err(IdeError::cancelled());
    }
    host.require_trust(window)?;
    let project = host.project(window)?;
    let mut sink = client.shared_sink();
    let mut direct_stop = None;
    let mut plugin_authorized = false;
    if let Some(plugins) = host.plugin_host() {
        let (next_sink, matched_op, op_stop) = plugins.run_operation_sink(window, &project.root, &mut config, sink)?;
        sink = next_sink;
        if matched_op {
            plugin_authorized = true;
            direct_stop = op_stop;
        }
    }
    if !plugin_authorized && let Some(owner) = crate::plugins::plugin_run_config_owner(&config)? {
        let plugins = host.plugin_host().ok_or_else(|| {
            IdeError::new(ide_core::error::ErrorKind::PermissionDenied, "plugin host is not available")
        })?;
        direct_stop = plugins.authorize_run_config(&project.root, &owner, &mut config)?;
        sink = plugins.user_run_exit_sink(window, &owner, &config, sink);
        plugin_authorized = true;
    }
    if let Some(agent) = agent {
        sink = agent.wrap_sink(sink);
    }
    if let Some(run) = run {
        sink = run.wrap_sink(sink);
    }
    if config.command.is_empty() {
        return Err(IdeError::invalid("run configuration has no command"));
    }
    // A JVM on a run target gets no plugin agents; a local one gets them once its JDK is resolved.
    if !local_run_target(config.extras.target.as_deref()) {
        add_java_agents(&mut config, &on_output, None);
    }
    // Settings › Run Targets: over SSH, or in a container.
    if config.kind == "tomcat" && !local_run_target(config.extras.target.as_deref()) {
        return Err(IdeError::invalid("Tomcat Local requires the local machine"));
    }
    android::require_local(&config)?;
    if let Some(id) = remote_run_target(config.extras.target.as_deref()) {
        let settings = project.settings.effective();
        if id.starts_with("plugin-target:") {
            let plugins =
                host.plugin_host().ok_or_else(|| IdeError::not_found("plugin run target is no longer available"))?;
            let root = project.root.clone();
            let id = id.to_owned();
            let token = cancel.clone();
            let config = host
                .blocking(move || {
                    let operation = if config.is_test {
                        ide_plugin::RunTargetOperation::Test
                    } else {
                        ide_plugin::RunTargetOperation::Run
                    };
                    plugins.prepare_run_target_launch(&root, &id, &config, operation, &token)
                })
                .await?;
            if cancel.is_cancelled() {
                return Err(IdeError::cancelled());
            }
            project.require_trust()?;
            return host.processes.start_tapped(
                &project.root,
                &config,
                &StartOptions {
                    encoding: Some(settings.console.encoding).filter(|e| !e.trim().is_empty()),
                    python_paths: Vec::new(),
                    ruby_reporter: None,
                    plots: None,
                    junit_report_snapshot: None,
                    conda: None,
                    direct_stop: None,
                    plugin_authorized: true,
                    elevation_password: elevation_password.clone(),
                },
                client,
                sink,
                Box::new(move |c| on_output(c)),
            );
        }
        let target = ide_remote::service::run_target(&settings, id)?;
        if target.kind != RunTargetKind::Ssh {
            // A local run of the docker CLI or `wsl.exe`: the command is resolved in the
            // container or distribution, and this machine's toolchains and `PYTHONPATH` don't apply.
            // The settings of the workspace member it belongs to derived its values.
            let mut member = config.clone();
            let (member_root, member_settings, fallback) = settings_for(host, &project, &mut member)?;
            let derived = Derived { root: &member_root, fallback: fallback.as_deref(), settings: &member_settings };
            let config = remote_config(&config, derived, &project.root, &super::python::paths(&project));
            let (config, note) = if target.kind == RunTargetKind::Wsl {
                (container::prepare_wsl(host, &project.root, target, config).await?, None)
            } else {
                container::prepare(host, &project.root, target, config).await?
            };
            if let Some(note) = note {
                on_output(OutputChunk::System { text: format!("{note}\n") });
            }
            let encoding = settings.console.encoding;
            let options = StartOptions {
                encoding: Some(encoding).filter(|e| !e.trim().is_empty()),
                python_paths: Vec::new(),
                // A folder on this machine: not in the container or distribution.
                ruby_reporter: None,
                plots: None,
                junit_report_snapshot: None,
                conda: None,
                direct_stop: None,
                plugin_authorized,
                elevation_password: elevation_password.clone(),
            };
            project.require_trust()?;
            return host.processes.start_tapped(
                &project.root,
                &config,
                &options,
                client,
                sink.clone(),
                Box::new(move |c| on_output(c)),
            );
        }
        let out = on_output.clone();
        let debugpy = container::ide_debugpy(&host.data_dir);
        return host
            .remote
            .run(&settings, &project.root, &config, debugpy.as_deref(), sink.clone(), Box::new(move |c| out(c)))
            .await;
    }
    let mut config = config;
    let (root, settings, fallback) = settings_for(host, &project, &mut config)?;
    // A CMake profile's toolchain environment: its script or vcvarsall can take seconds the first
    // time. A Docker toolchain's launch runs in its container, so the binary it built is there.
    if let Some(name) = super::build::cmake_toolchain_of(&config).map(|n| n.unwrap_or_default().to_owned()) {
        let mut applied = config.clone();
        let tool_settings = settings.clone();
        let docker_dir = host.data_dir.clone();
        let project_root = root.clone();
        config = host
            .blocking(move || {
                super::build::apply_cmake_toolchain(&mut applied, &tool_settings)?;
                super::build::wrap_cmake_container(&mut applied, &project_root, &tool_settings, &name, &docker_dir)?;
                Ok(applied)
            })
            .await?;
    }
    let root = &root;
    // Configurations made in the UI name bare tools (`godot`) that may live outside PATH.
    // Maven re-applies too: a config listed before a settings change (daemon toggle,
    // Maven home) keeps the launcher that was current then; re-resolving at launch is
    // what makes the setting take effect without reopening the project.
    if config.kind == "maven" {
        let primary =
            fallback.as_deref().map(|p| (p, ide_workspace::SettingsStore::load(&host.config_dir, Some(p)).effective()));
        let primary = primary.as_ref().map(|(p, settings)| (*p, settings));
        ide_sdk::apply::prepare_maven_run_in(&mut config, root, primary, &settings);
    } else if matches!(config.kind.as_str(), "gradle" | "tomcat" | "junit") {
        ide_sdk::apply::apply_to_run_configs_in(
            std::slice::from_mut(&mut config),
            root,
            fallback.as_deref(),
            &settings,
        );
    } else if !plugin_authorized {
        ide_sdk::apply::resolve_run_command(&mut config, root, &settings);
    }
    // A plugin's Maven or Gradle goal (a Maven Helper run) runs on the JDK the IDE's own runs of
    // that build use; the approved program itself stays as it is.
    if ide_run::is_plugin_owned(&config) {
        ide_sdk::apply::apply_build_tool_env(&mut config, root, &settings);
    }
    if config.kind == "go" {
        ide_sdk::apply::apply_to_run_configs_in(
            std::slice::from_mut(&mut config),
            root,
            fallback.as_deref(),
            &settings,
        );
        ide_sdk::go::apply_to_run(&mut config, &settings.languages.go.build_tags);
    }
    let run_dir = project.root.join(config.cwd.as_deref().unwrap_or(Path::new("")));
    // A single Java source file runs on the project's JDK: JDK 6/8 compile it with javac
    // first (their launchers have no JEP 330 source mode), and its Eclipse module's class
    // path is honoured. The rewritten command starts below like any other.
    java_file::prepare(project.documents.clone(), &project.root, root, &settings, &mut config, &on_output, cancel)
        .await?;
    add_java_agents(&mut config, &on_output, Some(&run_dir));
    if config.command == ide_sdk::godot::COMMAND {
        return Err(IdeError::unavailable(ide_sdk::godot::NOT_FOUND));
    }
    // A Python configuration pointing at a missing interpreter fails in the depth of
    // process spawn otherwise; name the cause and the fix like PyCharm's "Invalid SDK".
    let is_python = ide_run::is_python_kind(&config.kind);
    if is_python && Path::new(&config.command).components().count() > 1 {
        let cwd = project.root.join(config.cwd.as_deref().unwrap_or(Path::new("")));
        let executable = ide_core::project_roots::resolve(&cwd, Path::new(&config.command));
        if !executable.is_file() {
            return Err(IdeError::invalid(format!(
                "The configured Python interpreter does not exist: {}\nSelect a working interpreter in Settings › Languages & Frameworks › Python Interpreter.",
                config.command
            )));
        }
        config.command = ide_core::ipc_path::to_ipc(&executable);
    }
    if config.kind == "tomcat" {
        if host.processes.list().iter().any(|r| r.running && r.config_id == config.id) {
            return Err(IdeError::invalid("This Tomcat configuration is already running"));
        }
        let (root, cache) = (root.clone(), project.cache_dir.clone());
        let note;
        (config, note) = tokio::task::spawn_blocking(move || {
            let note = ide_run::tomcat::prepare(&root, &cache, &mut config)?;
            Ok::<_, IdeError>((config, note))
        })
        .await
        .map_err(|e| IdeError::internal(e.to_string()))??;
        if let Some(note) = note {
            on_output(OutputChunk::System { text: format!("{note}\n") });
        }
    }
    // An Android App configuration builds with Gradle before its process starts: this reads the
    // console from here on, so whatever runs Gradle below reports its errors.
    let (on_output, flush_android_problems) = if matches!(config.kind.as_str(), "gradle" | "android") {
        let (p, dir, problems) = (project.clone(), run_dir.clone(), sink.clone());
        // The configuration's module may be in any of the linked builds.
        let any = config.kind == "android";
        let android = host.blocking(move || Ok(android_build(&p, &dir, any, &problems))).await?;
        match android {
            Some((parser, build_file)) => {
                let (output, problems, flush) = build_problems(
                    &project,
                    ide_build::compile::DIAGNOSTICS_SOURCE,
                    super::build::GRADLE_PROBLEMS,
                    parser,
                    build_file,
                    on_output,
                    sink,
                );
                sink = problems;
                (output, Some(flush))
            }
            None => (on_output, None),
        }
    } else {
        (on_output, None)
    };
    if matches!(config.kind.as_str(), "xcode" | "xcode-test" | ide_run::xcode_clean::KIND) {
        super::xcode_bsp::stop_index_build(&project.root).await;
    }
    let xcode_container = matches!(config.kind.as_str(), "xcode" | "xcode-test")
        .then(|| xcode_container(&config).map(|c| run_dir.join(c)))
        .flatten();
    if config.kind == ide_android::run::KIND {
        match android::prepare(host, &project, &mut config, on_output.clone(), cancel).await {
            Ok(stop) => direct_stop = stop,
            Err(e) => {
                // `RunExited` won't fire when Gradle fails during prepare: flush buffered errors now.
                if let Some(flush) = flush_android_problems {
                    flush();
                }
                return Err(e);
            }
        }
    }
    if config.kind == "xcode" {
        let dir = run_dir.clone();
        let say = on_output.clone();
        config = host
            .blocking(move || {
                // Reading build settings can take a minute on a large workspace: say what's going on.
                ide_run::xcode::prepare(&dir, &mut config, &|text| {
                    say(OutputChunk::System { text: format!("{text}\n") })
                })?;
                Ok(config)
            })
            .await?;
    }
    if config.kind == ide_run::xcode_clean::KIND {
        let dir = run_dir.clone();
        config = host
            .blocking(move || {
                ide_run::xcode_clean::prepare(&dir, &mut config)?;
                Ok(config)
            })
            .await?;
    }
    if config.kind == "go" {
        let root = project.root.clone();
        config = host
            .blocking(move || {
                ide_sdk::go::check_run_sdk(&root, &config)?;
                if config.extras.params.get("scope").is_some_and(|s| s == "file") {
                    ide_run::go::prepare_test_file(&root, &mut config)?;
                }
                Ok(config)
            })
            .await?;
    }
    if config.kind == "xcode-test" {
        let bundles = project.cache_dir.join("xcresult");
        let dir = project.root.clone();
        config = host
            .blocking(move || {
                ide_run::xcode::prepare_test(&mut config, &dir, &bundles)?;
                Ok(config)
            })
            .await?;
    }
    let mut python_paths = if *root != project.root { vec![root.clone()] } else { super::python::paths(&project) };
    let mut conda = None;
    if is_python {
        let near = ide_run::scope::owner(&project.root, &config);
        python_paths = super::python::with_user_paths(
            python_paths,
            &host.config_dir,
            &project,
            Some(&config.command),
            Some(&near),
        );
        conda = super::python::conda_environment(&host.config_dir, &project, Some(&config.command), Some(&near));
    }
    let junit_report_snapshot = if config.is_test && config.extras.test_runner.as_deref() == Some("jvm") {
        let tool = match config.kind.as_str() {
            "maven" => Some(ide_build::BuildTool::Maven),
            "gradle" => Some(ide_build::BuildTool::Gradle),
            _ => None,
        };
        let project = project.clone();
        let dir = run_dir.clone();
        Some(
            host.blocking(move || {
                let modules = if let Some(tool) = tool {
                    let scope = super::build::workspace::scope_for(&project, &dir)?;
                    super::build::junit_report_modules(&scope, &dir, tool)
                } else {
                    Vec::new()
                };
                Ok(Arc::new(ide_run::junit::ReportSnapshot::capture(&dir, &modules)))
            })
            .await?,
        )
    } else {
        None
    };
    if cancel.is_cancelled() {
        return Err(IdeError::cancelled());
    }
    let encoding = settings.console.encoding;
    let options = StartOptions {
        encoding: Some(encoding).filter(|e| !e.trim().is_empty()),
        python_paths,
        ruby_reporter: ruby_reporter_dir(host, &config),
        plots: if is_python || config.kind == "r" { super::plots::prepare(host, &project).await } else { None },
        junit_report_snapshot,
        conda,
        direct_stop,
        plugin_authorized,
        elevation_password,
    };
    project.require_trust()?;
    if config.kind == "r"
        && let Some(plots) = &options.plots
    {
        let prefix = format!("r-{}-", uuid::Uuid::new_v4().simple());
        config.env.insert("OPENIDEA_R_PLOT_PREFIX".into(), prefix.clone());
        sink = super::plots::on_r_exit(plots.dir.clone(), prefix, project.sink.clone(), sink);
    }
    if config.kind == "go" && matches!(config.args.first().map(String::as_str), Some("mod" | "work")) {
        let previous = sink;
        let root = project.root.clone();
        sink = std::sync::Arc::new(move |event: ide_core::IdeEvent| {
            if matches!(&event, ide_core::IdeEvent::RunExited { .. }) {
                ide_sdk::libraries::invalidate_go(&root);
            }
            previous.emit(event);
        });
    }
    let on_output = match xcode_container {
        Some(container) => {
            let on_output =
                if config.kind == "xcode" { split_build_log(&project, &config, on_output) } else { on_output };
            let project_file = container.join(if container.extension().is_some_and(|e| e == "xcworkspace") {
                "contents.xcworkspacedata"
            } else {
                "project.pbxproj"
            });
            let parser = ide_build::compile::OutputMessages::xcodebuild(&project.root, &run_dir);
            let (output, problems, _) =
                build_problems(&project, XCODEBUILD_SOURCE, &config.id, parser, project_file, on_output, sink);
            sink = problems;
            output
        }
        None => on_output,
    };
    // A conda environment's `activate.d` scripts run before the program starts.
    let processes = host.processes.clone();
    host.blocking(move || {
        processes.start_tapped(&project.root, &config, &options, client, sink, Box::new(move |c| on_output(c)))
    })
    .await
}

/// The `-project` / `-workspace` an Xcode configuration builds, relative to its folder.
fn xcode_container(config: &RunConfig) -> Option<String> {
    config.extras.params.get("container").cloned().or_else(|| {
        let at = config.args.iter().position(|a| a == "-project" || a == "-workspace")?;
        config.args.get(at + 1).cloned()
    })
}

const XCODEBUILD_SOURCE: &str = "xcodebuild";

/// Sends an Xcode run's build output to a log file instead of the console, which keeps the app's
/// own output ([`ide_run::xcode::RunOutputSplit`]). Each run of the configuration replaces the
/// file. It is in the temporary folder: the console links a path only without spaces, and the
/// project's cache is under `Application Support`. Problems still sees all of the output: this
/// wraps the console, after [`build_problems`] has read it.
fn split_build_log(
    project: &crate::project::Project,
    config: &RunConfig,
    on_output: Emit<OutputChunk>,
) -> Emit<OutputChunk> {
    use std::io::Write;
    let name: String =
        config.id.chars().map(|c| if c.is_ascii_alphanumeric() || "._-".contains(c) { c } else { '_' }).collect();
    let project_key = project.cache_dir.file_name().unwrap_or_default();
    let dir = ide_core::private_temp::dir("xcode-build").map(|d| d.join(project_key));
    let path = dir.as_ref().map(|d| d.join(format!("{name}.log"))).unwrap_or_default();
    let file =
        dir.and_then(std::fs::create_dir_all).and_then(|()| std::fs::File::create(&path)).map(std::io::BufWriter::new);
    let file = match file {
        Ok(file) => Some(file),
        Err(e) => {
            on_output(OutputChunk::System { text: format!("Cannot write the build log {}: {e}\n", path.display()) });
            None
        }
    };
    let wait = config.extras.params.get(ide_run::xcode::WAIT_FOR_DEBUGGER_PARAM).is_some_and(|v| !v.trim().is_empty());
    let split = ide_run::xcode::RunOutputSplit::new(&path, wait);
    let state = parking_lot::Mutex::new((split, file));
    Arc::new(move |chunk: OutputChunk| {
        let mut guard = state.lock();
        let (split, file) = &mut *guard;
        let out = split.feed(chunk);
        if let Some(f) = file.as_mut()
            && !out.log.is_empty()
        {
            let _ = f.write_all(out.log.as_bytes());
            if !split.building() {
                let _ = f.flush();
            }
        }
        drop(guard);
        for chunk in out.console {
            on_output(chunk);
        }
    })
}

/// The parser for a Gradle run in `dir` and the build script its errors without a file go to;
/// `None` when the build there (or with `any`, every linked one) has no Android modules.
fn android_build(
    project: &crate::project::Project,
    dir: &Path,
    any: bool,
    sink: &ide_core::SharedSink,
) -> Option<(ide_build::compile::OutputMessages, PathBuf)> {
    let scope = super::build::workspace::scope_for(project, dir).ok()?;
    let builds = ide_build::reported_gradle_builds(&scope.root, &scope.cache, &scope.settings.languages.java.gradle);
    super::build::clear_stale_android_problems(project, &scope.root, &builds, sink);
    let android = ide_build::compile::AndroidSources::of_run(&scope.root, dir, &builds, any)?;
    let build_file = android.root_build_file();
    Some((ide_build::compile::OutputMessages::android_gradle(&project.root, dir, android), build_file))
}

/// Sends the compiler messages `parser` finds in a run's output to Problems as they arrive, after
/// clearing the ones the previous run with the same `key` reported; once a later one has started,
/// this one reports nothing more. Messages without a location (linker errors) are listed on
/// `project_file`.
fn build_problems(
    project: &crate::project::Project,
    diagnostics_source: &'static str,
    key: &str,
    parser: ide_build::compile::OutputMessages,
    project_file: PathBuf,
    on_output: Emit<OutputChunk>,
    sink: ide_core::SharedSink,
) -> (Emit<OutputChunk>, ide_core::SharedSink, Arc<dyn Fn() + Send + Sync>) {
    use ide_build::compile::{BuildMessage, OutputMessages, diagnostics_from};
    use ide_core::IdeEvent;
    use std::collections::BTreeMap;

    let reported = project.build_problems.clone();
    let generation = reported.begin(key, diagnostics_source, &sink);
    struct State {
        parser: OutputMessages,
        /// Unfinished lines of stdout and stderr.
        partial: [String; 2],
        files: BTreeMap<PathBuf, Vec<BuildMessage>>,
    }
    let state =
        Arc::new(parking_lot::Mutex::new(State { parser, partial: Default::default(), files: BTreeMap::new() }));
    let key = key.to_owned();
    let publish = {
        let sink = sink.clone();
        move |state: &mut State, messages: Vec<BuildMessage>| {
            let mut changed = Vec::new();
            for mut m in messages {
                if m.path.is_none() {
                    m.path = Some(project_file.clone().into());
                }
                m.range.get_or_insert_default();
                let Some(path) = m.path.clone().map(PathBuf::from) else { continue };
                state.files.entry(path.clone()).or_default().push(m);
                if !changed.contains(&path) {
                    changed.push(path);
                }
            }
            for path in changed {
                let items = diagnostics_from(&state.files[&path], diagnostics_source).remove(&path).unwrap_or_default();
                reported.publish(&key, generation, diagnostics_source, &sink, &path, items);
            }
        }
    };
    let publish = Arc::new(publish);
    let output: Emit<OutputChunk> = {
        let (state, publish) = (state.clone(), publish.clone());
        Arc::new(move |chunk: OutputChunk| {
            let stream = match &chunk {
                OutputChunk::Stdout { text } => Some((0, text)),
                OutputChunk::Stderr { text } => Some((1, text)),
                OutputChunk::System { .. } => None,
            };
            if let Some((i, text)) = stream {
                let mut guard = state.lock();
                let s = &mut *guard;
                s.partial[i].push_str(text);
                let mut messages = Vec::new();
                while let Some(end) = s.partial[i].find('\n') {
                    let line: String = s.partial[i].drain(..=end).collect();
                    messages.extend(s.parser.feed(i == 1, line.trim_end_matches(['\n', '\r'])));
                }
                publish(s, messages);
            } else {
                let mut guard = state.lock();
                let s = &mut *guard;
                let messages = s.parser.step();
                publish(s, messages);
            }
            on_output(chunk);
        })
    };
    let flush: Arc<dyn Fn() + Send + Sync> = {
        let (state, publish) = (state.clone(), publish.clone());
        Arc::new(move || {
            let mut guard = state.lock();
            let s = &mut *guard;
            let mut messages = Vec::new();
            for i in 0..2 {
                let rest = std::mem::take(&mut s.partial[i]);
                if !rest.is_empty() {
                    messages.extend(s.parser.feed(i == 1, rest.trim_end_matches('\r')));
                }
            }
            messages.extend(s.parser.finish());
            publish(s, messages);
        })
    };
    let problems: ide_core::SharedSink = {
        let flush = flush.clone();
        Arc::new(move |event: IdeEvent| {
            if matches!(event, IdeEvent::RunExited { .. }) {
                flush();
            }
            sink.emit(event);
        })
    };
    (output, problems, flush)
}

/// Plugins' Java agents (`[[contributes.javaAgents]]`, granted `java.agent`) for the JVM of an
/// Application, Spring Boot or JAR Application configuration started on this machine. A JVM on a
/// run target gets none; the console says so, and why an approved agent was left out. A launch
/// through a plugin executor (`extras.executor`) also gets that plugin's executor-bound agent.
fn add_java_agents(config: &mut RunConfig, on_output: &Emit<OutputChunk>, run_dir: Option<&Path>) {
    if !ide_run::java_agent::applies(&config.kind) {
        return;
    }
    // The JVM the launch starts: a bare `java` (what generated configurations name) is looked
    // up the way the process start finds it, so the `jdk` filter of `vmOptions` sees that JDK.
    let java = run_dir.and_then(|dir| {
        let search = ide_run::wrap::search_path_in(config, dir);
        let home = config
            .env
            .get("JAVA_HOME")
            .map(std::path::PathBuf::from)
            .or_else(|| std::env::var_os("JAVA_HOME").map(std::path::PathBuf::from));
        ide_run::java_agent::launched_java(&config.command, &search, home.as_deref())
    });
    let agents = ide_run::java_agent::current_for_executor(java.as_deref(), config.extras.executor.as_deref());
    let say = |text: &str| on_output(OutputChunk::System { text: format!("{text}\n") });
    if run_dir.is_none() {
        if !agents.options.is_empty() {
            say(
                "Plugin Java agents were not added: they load only into JVMs started on this machine, not on a run target.",
            );
        }
        return;
    }
    for note in &agents.notes {
        say(note);
    }
    ide_run::java_agent::add_to_args(&mut config.args, &agents.options);
}

/// The Ruby test reporter's directory, installed on demand, for runs that take it.
fn ruby_reporter_dir(host: &Host, config: &RunConfig) -> Option<std::path::PathBuf> {
    if !ide_run::ruby_reporter::applies(config) {
        return None;
    }
    let dir = host.local_data_dir.join("ruby-reporter");
    match ide_run::ruby_reporter::install(&dir) {
        Ok(()) => Some(dir),
        Err(e) => {
            tracing::warn!("cannot install the Ruby test reporter in {}: {e}", dir.display());
            None
        }
    }
}

#[command(trust = always)]
pub fn run_stop(host: &Host, window: &str, id: RunId) -> IdeResult<()> {
    // Interrupt, then kill after Settings › Run's termination timeout.
    if let Some(plugins) = host.plugin_host() {
        plugins.run_operation_stopped(id);
    }
    host.mcp_agent_runs.stopping(id);
    // An agent's `stop_run` has said so already.
    crate::mcp::run::configs::stopping(host, id, Actor::User);
    let settings = match host.project(window) {
        Ok(p) => p.settings.effective(),
        Err(_) => host.global_settings.effective(),
    };
    let grace = Duration::from_millis(u64::from(settings.run.termination_timeout_ms));
    if host.remote.runs.contains(id) {
        return host.remote.runs.stop(id, grace);
    }
    host.processes.stop_with_grace(id, grace)
}

#[command(trust = trusted)]
pub fn run_stdin(host: &Host, id: RunId, data: String) -> IdeResult<()> {
    // Input the user typed into a run (the agent's goes to the process directly).
    let data = data.as_str();
    host.mcp_agent_runs.user_input(id, data);
    if host.remote.runs.contains(id) {
        return host.remote.runs.write_stdin(id, data);
    }
    host.processes.write_stdin(id, data)
}

/// Terminal size of a run started with "Emulate terminal in output console".
#[command(trust = trusted)]
pub fn run_resize(host: &Host, id: RunId, cols: u16, rows: u16) -> IdeResult<()> {
    if host.remote.runs.contains(id) {
        return host.remote.runs.resize(id, cols, rows);
    }
    host.processes.resize(id, cols, rows)
}

#[command(trust = trusted)]
pub fn run_close_stdin(host: &Host, id: RunId) -> IdeResult<()> {
    if host.remote.runs.contains(id) {
        return host.remote.runs.close_stdin(id);
    }
    host.processes.close_stdin(id)
}

#[command(trust = always)]
pub fn run_list(host: &Host) -> Vec<RunInfo> {
    let mut runs = host.processes.list();
    runs.extend(host.remote.runs.list());
    runs
}

/// Reattaches to a running process `id` on this host, returning its buffered output
/// and configuration while streaming subsequent chunks to `on_output`.
#[command(trust = always)]
pub async fn run_attach(host: &Host, window: &str, id: RunId, on_output: Channel<OutputChunk>) -> IdeResult<RunAttach> {
    host.processes.reattach(
        id,
        host.window_sink(window),
        Box::new(move |chunk| {
            let _ = on_output.send(chunk);
        }),
    )
}

mod android;
pub mod commands;
pub(crate) mod container;
pub(crate) mod java_file;
pub use commands::*;

#[cfg(test)]
mod ownership_tests {
    use super::*;

    fn detected_and_saved(
        root: &Path,
        settings: &ide_core::settings::Settings,
        saved: &[RunConfig],
        suppressed: &[String],
    ) -> Vec<RunConfig> {
        merged_configs(root, settings, saved, suppressed, &required_ids(saved))
    }

    #[test]
    fn run_metrics_only_track_local_targets() {
        let mut config = RunConfig {
            id: "node".into(),
            name: "test".into(),
            kind: "node".into(),
            command: "node".into(),
            args: vec![],
            env: Default::default(),
            cwd: None,
            detected: false,
            is_test: false,
            debug_adapter: None,
            allow_parallel: false,
            extras: Default::default(),
        };
        let mut settings = ide_core::settings::Settings::default();
        assert!(effective_run_target(&config, &settings).is_none());
        settings.run.default_target = "docker".into();
        settings.languages.node.run_target = "local".into();
        assert_eq!(effective_run_target(&config, &settings).as_deref(), Some(""));
        assert!(local_run_target(effective_run_target(&config, &settings).as_deref()));
        for target in ["docker", "wsl", "ssh", "plugin-target:remote"] {
            config.extras.target = Some(target.into());
            assert!(!local_run_target(effective_run_target(&config, &settings).as_deref()));
        }
    }

    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn maven_reactor_run_completes_and_returns_module_reports() {
        let temp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(temp.path()).unwrap().join("project");
        std::fs::create_dir_all(root.join("child")).unwrap();
        std::fs::write(
            root.join("pom.xml"),
            "<project><artifactId>root</artifactId><modules><module>child</module></modules></project>",
        )
        .unwrap();
        std::fs::write(root.join("child/pom.xml"), "<project><artifactId>child</artifactId></project>").unwrap();
        let host = Host::new(crate::HostConfig::for_test(temp.path()));
        host.trust.decide(&root, true, false).unwrap();
        host.open_project("main", &root).unwrap();
        let config = RunConfig {
            id: "maven:report-test".into(),
            name: "Test reactor".into(),
            kind: "maven".into(),
            command: "/bin/sh".into(),
            args: vec![
                "-ec".into(),
                r#"sleep 0.1
                mkdir -p child/target/surefire-reports
                printf '%s' '<testcase classname="ChildTest" name="first"/>' > child/target/surefire-reports/TEST-ChildTest.xml"#.into(),
            ],
            cwd: None,
            env: Default::default(),
            detected: false,
            is_test: true,
            debug_adapter: None,
            allow_parallel: false,
            extras: ide_run::RunExtras { test_runner: Some("jvm".into()), ..Default::default() },
        };
        let info = run_start(&host, "main", config, Channel::new(|_| {}), None).await.unwrap();
        let code = tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                if let Some(code) = host.processes.exit_code(info.id).unwrap() {
                    break code;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        assert_eq!(code, Some(0));
        let reports = host.processes.test_reports(info.id, &root, std::time::SystemTime::UNIX_EPOCH);
        assert_eq!(reports.into_iter().map(|r| r.name).collect::<Vec<_>>(), ["first"]);
        host.close_project("main");
    }

    #[cfg(unix)]
    #[test]
    fn a_remote_run_gets_none_of_this_machines_derived_values() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let venv = root.join(".venv");
        std::fs::create_dir_all(venv.join("bin")).unwrap();
        std::fs::write(venv.join("pyvenv.cfg"), "home = /usr/bin\n").unwrap();
        std::fs::write(venv.join("bin/python"), "").unwrap();
        let mut settings = ide_core::settings::Settings::default();
        settings.languages.python.interpreter = venv.join("bin/python").to_string_lossy().into_owned();
        let mut config = RunConfig {
            id: "app".into(),
            name: "app".into(),
            kind: "python".into(),
            command: "python".into(),
            args: vec!["main.py".into()],
            cwd: None,
            env: [("FOO".to_owned(), "bar".to_owned())].into(),
            detected: false,
            is_test: false,
            debug_adapter: None,
            allow_parallel: false,
            extras: Default::default(),
        };
        config.extras.target = Some("wsl".into());
        ide_sdk::apply::apply_to_run_configs(std::slice::from_mut(&mut config), root, &settings);
        assert!(config.env.contains_key("VIRTUAL_ENV") && config.env.contains_key("PATH"), "{:?}", config.env);
        config.env.insert("GOFLAGS".into(), "-mod=mod".into());
        let derived = Derived { root, fallback: None, settings: &settings };
        let out = remote_config(&config, derived, root, &[root.to_path_buf()]);
        assert_eq!(out.env.keys().collect::<Vec<_>>(), ["FOO", "GOFLAGS", "PYTHONPATH"], "{:?}", out.env);
        assert_eq!(out.command, "python", "the interpreter is the target's");
        assert_eq!(out.extras.target.as_deref(), Some("wsl"));
        assert!(has_local_path("/opt/go") && has_local_path("/a/bin:/b/bin"));
        assert!(!has_local_path("-mod=mod") && !has_local_path("https://proxy.golang.org,direct"), "kept: not paths");
    }

    #[cfg(unix)]
    #[test]
    fn source_roots_go_on_the_container_pythonpath() {
        let root = Path::new("/p");
        let mut env = std::collections::BTreeMap::from([("PYTHONPATH".to_owned(), "/opt/extra".to_owned())]);
        container_python_path(&mut env, &[root.into(), root.join("src"), "/home/u/lib".into()], root);
        assert_eq!(env["PYTHONPATH"], "/p:/p/src:/opt/extra", "outside the project: not mounted");
        let mut none = std::collections::BTreeMap::new();
        container_python_path(&mut none, &["/elsewhere".into()], root);
        assert!(none.is_empty());
    }
    #[test]
    fn saved_cmake_configs_follow_the_active_profile_and_keep_launch_customizations() {
        use ide_core::settings::CMakeProfile;

        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        std::fs::write(root.join("CMakeLists.txt"), "project(app)").unwrap();
        let profile = |name: &str| {
            let reply = root.join(name).join(".cmake/api/v1/reply");
            std::fs::create_dir_all(&reply).unwrap();
            std::fs::write(
                reply.join("index-1.json"),
                r#"{"objects":[{"kind":"codemodel","version":{"major":2},"jsonFile":"model.json"}]}"#,
            )
            .unwrap();
            std::fs::write(
                reply.join("model.json"),
                r#"{"configurations":[{"name":"","targets":[{"jsonFile":"app.json"}]}]}"#,
            )
            .unwrap();
            std::fs::write(
                reply.join("app.json"),
                r#"{"name":"app","type":"EXECUTABLE","artifacts":[{"path":"app"}]}"#,
            )
            .unwrap();
            CMakeProfile { name: name.into(), build_dir: name.into(), ..Default::default() }
        };
        let mut settings = ide_core::settings::Settings::default();
        settings.cmake.profiles = Some(vec![profile("first"), profile("second")]);
        let mut saved = detected_and_saved(root, &settings, &[], &[]);
        let app = saved.iter_mut().find(|c| c.id == "cmake:profile:target:app").unwrap();
        app.name = "Custom app".into();
        app.args.push("--custom".into());
        app.env.insert("APP_MODE".into(), "custom".into());
        app.extras.before_launch.push(ide_run::BeforeLaunchTask {
            kind: "run".into(),
            target: "user:prepare".into(),
            ..Default::default()
        });
        let tasks = app.extras.before_launch.clone();

        settings.cmake.active_profile = "second".into();
        let configs = detected_and_saved(root, &settings, &saved, &[]);
        let find = |id: &str| configs.iter().find(|c| c.id == id).unwrap();
        let app = find("cmake:profile:target:app");
        assert_eq!(Path::new(&app.command), root.join("second/app"));
        assert_eq!(app.name, "Custom app");
        assert_eq!(app.args, ["--custom"]);
        assert_eq!(app.env["APP_MODE"], "custom");
        assert_eq!(app.extras.before_launch, tasks);
        assert_eq!(find("cmake:profile:target:app:build").args[1], "second");
        assert_eq!(find("cmake:profile:configure").extras.params["buildDir"], "second");

        settings.run.auto_detect_configurations = false;
        let saved_app = saved.iter().find(|c| c.id == "cmake:profile:target:app").unwrap();
        let kept = detected_and_saved(root, &settings, std::slice::from_ref(saved_app), &[]);
        // The saved app needs its build step, which in turn needs configure (no CMakeCache.txt).
        assert_eq!(kept.len(), 3);
        assert_eq!(kept[0].id, "cmake:profile:configure");
        assert_eq!(kept[0].extras.params["buildDir"], "second");
        assert_eq!(kept[1].id, "cmake:profile:target:app:build");
        assert_eq!(kept[1].args[1], "second");
        assert_eq!(kept[1].extras.before_launch[0].target, kept[0].id);
        assert_eq!(Path::new(&kept[2].command), root.join("second/app"));
        assert_eq!(kept[2].name, "Custom app");

        let mut legacy = saved_app.clone();
        legacy.id = "user:launch".into();
        legacy.extras.before_launch[0].target = "cmake:profile:1:build".into();
        let upgraded = detected_and_saved(root, &settings, &[legacy], &[]);
        let launcher = upgraded.iter().find(|c| c.id == "user:launch").unwrap();
        let target = &launcher.extras.before_launch[0].target;
        assert_eq!(target, "cmake:profile:build");
        assert!(upgraded.iter().any(|c| &c.id == target));
    }

    #[test]
    fn workspace_detection_preferences_do_not_replace_the_member_run_target() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("workspace");
        let member = temp.path().join("web");
        std::fs::create_dir_all(member.join(".openidea")).unwrap();
        std::fs::write(member.join(".openidea/settings.toml"), "[run]\ndefaultTarget = 'web-target'\n").unwrap();
        std::fs::write(member.join("package.json"), r#"{"scripts":{"start":"echo start"}}"#).unwrap();
        ide_workspace::workspace::Workspace::save(&root, "Demo", vec![member], true).unwrap();
        let mut settings = ide_core::settings::Settings::default();
        let configs = project_configs(&root, &settings, temp.path()).unwrap();
        let npm = configs.iter().find(|c| c.kind == "npm").unwrap();
        assert_eq!(npm.extras.target.as_deref(), Some("web-target"));
        settings.run.excluded_configuration_types.push("npm".into());
        assert!(project_configs(&root, &settings, temp.path()).unwrap().iter().all(|c| c.kind != "npm"));
    }

    #[test]
    fn retained_zig_executable_keeps_its_build_step() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        std::fs::write(root.join("build.zig"), r#"const exe = b.addExecutable(.{ .name = "app" });"#).unwrap();
        let mut settings = ide_core::settings::Settings::default();
        settings.run.auto_detect_configurations = false;
        let configs = merged_configs(root, &settings, &[], &[], &["zig:exe:app"].into());
        assert!(configs.iter().any(|c| c.id == "zig:exe:app"));
        assert!(configs.iter().any(|c| c.id == "zig:build"));
    }

    #[test]
    fn disabled_detection_keeps_only_referenced_and_recent_suggestions() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        std::fs::write(
            root.join("package.json"),
            r#"{"scripts":{"start":"echo start","test":"echo test","check":"echo check","other":"echo other"}}"#,
        )
        .unwrap();
        let mut settings = ide_core::settings::Settings::default();
        let configs = detected_and_saved(root, &settings, &[], &[]);
        let mut saved = configs.iter().find(|c| c.kind == "npm").unwrap().clone();
        saved.id = "user:launch".into();
        saved.detected = false;
        saved.extras.compound = vec!["npm:start".into()];
        saved.extras.before_launch.push(ide_run::BeforeLaunchTask {
            kind: "run".into(),
            target: "npm:test".into(),
            ..Default::default()
        });
        settings.run.auto_detect_configurations = false;
        let saved = [saved];
        let mut keep = required_ids(&saved);
        keep.insert("npm:check");
        let kept = merged_configs(root, &settings, &saved, &[], &keep);
        let mut ids: Vec<_> = kept.into_iter().map(|c| c.id).collect();
        ids.sort();
        assert_eq!(ids, ["npm:check", "npm:start", "npm:test", "user:launch"]);
    }

    #[test]
    fn detection_preferences_filter_nested_tests_but_keep_saved_configs() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        for (dir, body) in [("billing", "def test_total(): pass"), ("ledger", "from unittest.mock import patch")] {
            let module = root.join("src").join(dir);
            std::fs::create_dir_all(module.join("tests")).unwrap();
            std::fs::write(module.join("pyproject.toml"), "[build-system]").unwrap();
            std::fs::write(module.join("tests/test_total.py"), body).unwrap();
        }
        let mut settings = ide_core::settings::Settings::default();
        let detected = detected_and_saved(root, &settings, &[], &[]);
        assert!(detected.iter().any(|c| c.kind == "unittest"));
        let mut manual = detected.into_iter().find(|c| c.kind == "pytest").unwrap();
        manual.id = "user:billing".into();
        manual.detected = false;
        let ids = |settings: &ide_core::settings::Settings| {
            detected_and_saved(root, settings, std::slice::from_ref(&manual), &[])
                .into_iter()
                .map(|c| c.id)
                .collect::<Vec<_>>()
        };
        settings.run = serde_json::from_value(serde_json::json!({"excludedConfigurationTypes": ["pytest"]})).unwrap();
        assert_eq!(ids(&settings), ["unittest:src/ledger", "user:billing"]);
        settings.run = serde_json::from_value(serde_json::json!({"autoDetectConfigurations": false})).unwrap();
        assert_eq!(ids(&settings), ["user:billing"]);
        settings.run = Default::default();
        assert_eq!(ids(&settings).len(), 3);
    }

    #[test]
    fn disabling_maven_discovery_keeps_saved_configs_and_explicit_links() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        for name in ["example", "app"] {
            std::fs::create_dir_all(root.join(name)).unwrap();
            std::fs::write(root.join(name).join("pom.xml"), "<project/>").unwrap();
        }
        let mut settings = ide_core::settings::Settings::default();
        let saved =
            detected_and_saved(root, &settings, &[], &[]).into_iter().find(|c| c.id == "maven:test:example").unwrap();
        settings.languages.java.maven.auto_discover = false;
        std::fs::write(root.join("example/build.gradle"), "").unwrap();
        settings.languages.java.gradle.linked_projects = Some(vec!["example".into()]);
        assert!(!detected_and_saved(root, &settings, &[], &[]).iter().any(|c| c.kind == "maven"));
        settings.languages.java.maven.linked_projects.push("app/pom.xml".into());
        let configs = detected_and_saved(root, &settings, &[saved], &[]);
        assert!(configs.iter().any(|c| c.id == "maven:test:example"));
        assert!(configs.iter().any(|c| c.id == "maven:package:app"));
        assert!(!configs.iter().any(|c| c.id == "maven:package:example"));
        assert!(configs.iter().any(|c| c.kind == "gradle"));
    }

    #[test]
    fn unlinked_builds_do_not_reappear_as_detected_application_configs() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        for name in ["maven", "gradle"] {
            let dir = root.join(name);
            std::fs::create_dir_all(dir.join("src/main/java")).unwrap();
            std::fs::write(
                dir.join("src/main/java/App.java"),
                "@SpringBootApplication class App { public static void main(String[] a) {} }",
            )
            .unwrap();
        }
        std::fs::write(root.join("maven/pom.xml"), "<project><build><plugins><plugin><artifactId>spring-boot-maven-plugin</artifactId></plugin></plugins></build></project>").unwrap();
        std::fs::write(root.join("gradle/build.gradle.kts"), "plugins { id(\"org.springframework.boot\") }").unwrap();
        let defaults = detected_and_saved(root, &Default::default(), &[], &[]);
        assert!(defaults.iter().any(|c| c.kind == "spring-boot"));
        let mut settings = ide_core::settings::Settings::default();
        settings.languages.java.maven.unlinked_projects = vec!["maven/pom.xml".into()];
        settings.languages.java.gradle.linked_projects = Some(vec![]);
        let configs = detected_and_saved(root, &settings, &[], &[]);
        assert!(configs.is_empty(), "{configs:?}");
    }

    #[test]
    fn linked_projects_of_any_kind_are_detected_at_any_depth() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        for (dir, file, text) in [
            ("web", "package.json", r#"{"scripts":{"start":"ng serve"}}"#),
            ("src/main/resources/webapp", "package.json", r#"{"scripts":{"start":"ng serve"}}"#),
            ("a/b/c/d/py", "manage.py", ""),
            ("a/b/c/d/rust", "Cargo.toml", "[package]\nname = \"tool\"\nversion = \"0.1.0\"\n"),
            ("a/b/c/d/make", "Makefile", "all:\n\ttrue\n"),
        ] {
            std::fs::create_dir_all(root.join(dir)).unwrap();
            std::fs::write(root.join(dir).join(file), text).unwrap();
        }
        let mut settings = ide_core::settings::Settings::default();
        let dirs = |settings: &ide_core::settings::Settings| -> Vec<String> {
            let configs = detected_and_saved(root, settings, &[], &[]);
            let mut dirs: Vec<_> = configs
                .iter()
                .filter_map(|c| c.cwd.as_deref())
                .map(|d| d.to_string_lossy().replace('\\', "/"))
                .collect();
            dirs.sort();
            dirs.dedup();
            dirs
        };
        assert_eq!(dirs(&settings), ["web"]);
        let linkable = |dir: &str| {
            let configs = ide_run::detect_linkable(root, &root.join(dir), &settings.cmake, &[]);
            configs.into_iter().map(|c| c.id).collect::<Vec<_>>()
        };
        assert_eq!(linkable("src/main/resources/webapp"), ["npm:src/main/resources/webapp:start"]);
        assert!(linkable("a/b/c").is_empty());
        let all = ["a/b/c/d/make", "a/b/c/d/py", "a/b/c/d/rust", "src/main/resources/webapp", "web"];
        // Missing folders and ones outside the project add nothing.
        settings.project_structure.linked_projects = all.iter().chain(&["gone", "../x"]).map(|d| (*d).into()).collect();
        assert_eq!(dirs(&settings), all);
        let starts = detected_and_saved(root, &settings, &[], &[]).iter().filter(|c| c.id == "npm:web:start").count();
        assert_eq!(starts, 1);
    }

    /// #4066: a build linked explicitly is detected beyond the folder search depth.
    #[test]
    fn linked_builds_are_detected_at_any_depth() {
        const BOOT_POM: &str = "<project><build><plugins><plugin><artifactId>spring-boot-maven-plugin</artifactId></plugin></plugins></build></project>";
        const APP: &str = "package com.example;\n@SpringBootApplication public class DemoApplication { public static void main(String[] a) {} }";
        let deep = "site/service/03_src/demo-monitor";
        let tool = "a/b/c/tool";
        type Case =
            (&'static str, Vec<(String, &'static str)>, Vec<&'static str>, Option<Vec<&'static str>>, Vec<String>);
        let cases: Vec<Case> = vec![
            (
                "reporter: Maven module four levels deep, no root POM, linked",
                vec![
                    (format!("{deep}/pom.xml"), BOOT_POM),
                    (format!("{deep}/src/main/java/com/example/DemoApplication.java"), APP),
                ],
                vec!["site/service/03_src/demo-monitor/pom.xml"],
                None,
                vec![
                    format!("maven:package:{deep}"),
                    format!("maven:test:{deep}"),
                    format!("maven:spring-boot:run:{deep}"),
                    format!("application:{deep}:com.example.DemoApplication"),
                ],
            ),
            (
                "the same module, not linked: depth limit unchanged",
                vec![(format!("{deep}/pom.xml"), BOOT_POM)],
                vec![],
                None,
                vec![],
            ),
            (
                "Gradle build four levels deep, linked",
                vec![(format!("{tool}/build.gradle.kts"), "plugins {\n    application\n}")],
                vec![],
                Some(vec![tool]),
                vec![format!("gradle:build:{tool}"), format!("gradle:test:{tool}"), format!("gradle:run:{tool}")],
            ),
            (
                "linked module inside the root reactor belongs to the reactor",
                vec![
                    (
                        "pom.xml".into(),
                        "<project><modules><module>site/service/03_src/demo-monitor</module></modules></project>",
                    ),
                    (format!("{deep}/pom.xml"), BOOT_POM),
                ],
                vec!["site/service/03_src/demo-monitor/pom.xml"],
                None,
                vec!["maven:package".into(), "maven:test".into()],
            ),
            (
                "a separate Maven build linked inside the root build's folder has its own configurations",
                vec![("pom.xml".into(), "<project></project>"), (format!("{deep}/pom.xml"), BOOT_POM)],
                vec!["site/service/03_src/demo-monitor/pom.xml"],
                None,
                vec![
                    "maven:package".into(),
                    "maven:test".into(),
                    format!("maven:package:{deep}"),
                    format!("maven:test:{deep}"),
                    format!("maven:spring-boot:run:{deep}"),
                ],
            ),
            (
                "a Gradle subproject linked as a build belongs to the root build",
                vec![
                    ("settings.gradle.kts".into(), "rootProject.name = \"root\"\ninclude(\"a:b:c:tool\")\n"),
                    ("build.gradle.kts".into(), "plugins {\n    java\n}"),
                    (format!("{tool}/build.gradle.kts"), "plugins {\n    application\n}"),
                ],
                vec![],
                Some(vec![".", tool]),
                vec!["gradle:build".into(), "gradle:test".into()],
            ),
            (
                "a separate Gradle build linked inside the root build's folder has its own configurations",
                vec![
                    ("settings.gradle.kts".into(), "rootProject.name = \"root\"\n"),
                    ("build.gradle.kts".into(), "plugins {\n    java\n}"),
                    (format!("{tool}/settings.gradle.kts"), "rootProject.name = \"tool\"\n"),
                    (format!("{tool}/build.gradle.kts"), "plugins {\n    application\n}"),
                ],
                vec![],
                Some(vec![".", tool]),
                vec![
                    "gradle:build".into(),
                    "gradle:test".into(),
                    format!("gradle:build:{tool}"),
                    format!("gradle:test:{tool}"),
                    format!("gradle:run:{tool}"),
                ],
            ),
            (
                "linked module within the search depth is not detected twice",
                vec![("svc/pom.xml".into(), "<project></project>")],
                vec!["svc/pom.xml"],
                None,
                vec!["maven:package:svc".into(), "maven:test:svc".into()],
            ),
        ];
        for (name, files, maven, gradle, expected) in cases {
            let temp = tempfile::tempdir().unwrap();
            let root = temp.path();
            for (path, text) in &files {
                std::fs::create_dir_all(root.join(path).parent().unwrap()).unwrap();
                std::fs::write(root.join(path), text).unwrap();
            }
            let mut settings = ide_core::settings::Settings::default();
            settings.languages.java.maven.linked_projects = maven.into_iter().map(String::from).collect();
            settings.languages.java.gradle.linked_projects = gradle.map(|d| d.into_iter().map(String::from).collect());
            let configs = detected_and_saved(root, &settings, &[], &[]);
            let mut ids: Vec<_> = configs.iter().map(|c| c.id.clone()).collect();
            let mut expected = expected;
            ids.sort();
            expected.sort();
            assert_eq!(ids, expected, "{name}");
            for config in configs.iter().filter(|c| matches!(c.kind.as_str(), "maven" | "gradle")) {
                let cwd = config.cwd.as_deref().map(|p| p.to_string_lossy().replace('\\', "/"));
                assert!(config.id.ends_with(cwd.as_deref().unwrap_or("")), "{name}: {config:?}");
            }
        }

        // A POM linked from outside the project folder (an extra content root).
        let (temp, outside) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        let external = ide_core::canonicalize(outside.path()).unwrap().join("svc");
        std::fs::create_dir_all(&external).unwrap();
        std::fs::write(external.join("pom.xml"), BOOT_POM).unwrap();
        let mut settings = ide_core::settings::Settings::default();
        settings.languages.java.maven.linked_projects = vec![external.join("pom.xml").to_string_lossy().into_owned()];
        let configs = detected_and_saved(temp.path(), &settings, &[], &[]);
        let package =
            configs.iter().find(|c| c.id == format!("maven:package:{}", external.to_string_lossy().replace('\\', "/")));
        assert_eq!(package.and_then(|c| c.cwd.as_deref()), Some(external.as_path()), "{configs:?}");
    }

    #[test]
    fn cmake_configs_skips_unrelated_language_detectors() {
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap();
        std::fs::create_dir_all(root.join("cpp_mod")).unwrap();
        std::fs::write(root.join("cpp_mod/CMakeLists.txt"), "cmake_minimum_required(VERSION 3.16)\nproject(cpp_mod)\n")
            .unwrap();
        std::fs::create_dir_all(root.join("rust_mod/src")).unwrap();
        std::fs::write(
            root.join("rust_mod/Cargo.toml"),
            "[package]\nname = \"rust_mod\"\nversion = \"0.1.0\"\nedition = \"2021\"\n",
        )
        .unwrap();
        std::fs::write(root.join("rust_mod/src/main.rs"), "fn main() {}\n").unwrap();

        let configs = cmake_configs(&root, &ide_core::settings::Settings::default(), tmp.path()).unwrap();
        assert!(configs.iter().any(|c| c.kind == "cmake"), "CMake configs should be returned: {configs:?}");
        assert!(configs.iter().all(|c| c.kind != "cargo"), "Cargo configs should not be detected: {configs:?}");
    }

    #[test]
    fn detected_configs_skip_excluded_folders_and_nested_worktrees() {
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap();

        // Main nested repo with a CMake project.
        let app = root.join("app");
        std::fs::create_dir_all(&app).unwrap();
        std::fs::write(app.join("CMakeLists.txt"), "cmake_minimum_required(VERSION 3.16)\nproject(app)\n").unwrap();
        let run_git = |dir: &Path, args: &[&str]| {
            let status = std::process::Command::new("git")
                .current_dir(dir)
                .args(args)
                .env("GIT_AUTHOR_NAME", "test")
                .env("GIT_AUTHOR_EMAIL", "test@example.com")
                .env("GIT_COMMITTER_NAME", "test")
                .env("GIT_COMMITTER_EMAIL", "test@example.com")
                .status()
                .unwrap();
            assert!(status.success(), "git {args:?} failed");
        };
        run_git(&app, &["init", "-q", "-b", "main"]);
        run_git(&app, &["add", "."]);
        run_git(&app, &["commit", "-q", "-m", "init"]);

        // Linked worktree inside a worktree container folder.
        let wt = root.join("copilot-worktrees/app-wt");
        run_git(&app, &["worktree", "add", "-qb", "app-wt", wt.to_str().unwrap()]);

        // User-excluded folder with another CMake project.
        let scratch = root.join("scratch/demo");
        std::fs::create_dir_all(&scratch).unwrap();
        std::fs::write(scratch.join("CMakeLists.txt"), "cmake_minimum_required(VERSION 3.16)\nproject(demo)\n")
            .unwrap();

        let mut settings = ide_core::settings::Settings::default();
        settings.files.exclude = vec!["scratch".into()];
        let configs = detected_and_saved(&root, &settings, &[], &[]);
        let ids: Vec<&str> = configs.iter().map(|c| c.id.as_str()).collect();
        assert!(ids.iter().any(|id| id.contains(":app")), "main repo CMake config should be detected: {ids:?}");
        assert!(
            !ids.iter().any(|id| id.contains("copilot-worktrees")),
            "nested linked worktree must be skipped: {ids:?}"
        );
        assert!(!ids.iter().any(|id| id.contains("scratch")), "files.exclude folder must be skipped: {ids:?}");
    }
}

/// The file here of a path a run in a container of `target` printed (`/app/main.py`, a
/// `site-packages` module in a traceback): in a folder of the project the container mounts,
/// or, when `target` is the project interpreter's, in the copy of its libraries. `None`: no
/// such file.
#[command(trust = trusted)]
pub async fn run_container_path(
    host: &Host,
    window: &str,
    path: String,
    target: String,
) -> IdeResult<Option<ide_core::IpcPath>> {
    host.require_trust(window)?;
    let project = host.project(window)?;
    let settings = project.settings.effective();
    let Some(run_target) =
        settings.run_targets.iter().find(|t| t.id == target && t.kind != RunTargetKind::Ssh).cloned()
    else {
        return Ok(None);
    };
    let snapshots = crate::ops::sdk::container_python::snapshots_of(host, &project.root, &settings, &target);
    let (root, data_dir) = (project.root.clone(), host.data_dir.clone());
    host.blocking(move || {
        if !path.starts_with('/') {
            return Ok(None);
        }
        if run_target.kind == RunTargetKind::Wsl {
            return Ok(ide_remote::wsl::local_file(&path, &run_target, &root).filter(|f| f.is_file()).map(Into::into));
        }
        let library = snapshots
            .and_then(|dir| ide_sdk::container_python::current(&dir))
            .and_then(|(dir, snapshot)| ide_sdk::container_python::snapshot_file(&dir, &snapshot, &path));
        let file = library.filter(|f| f.is_file()).or_else(|| {
            let mounts = container::mounts(&data_dir, &root, &run_target).ok()?;
            ide_remote::docker::mounted_file(&path, &mounts).filter(|f| f.is_file())
        });
        Ok(file.map(Into::into))
    })
    .await
}

/// Where the debugger listens for the Xdebug of a PHP run in a container of `target`, and the
/// folders the container mounts.
#[derive(Clone, Debug, serde::Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ContainerXdebug {
    /// A free port on this machine.
    pub port: u16,
    /// `(folder in the container, folder here)`, the project's first.
    pub mounts: Vec<(String, ide_core::IpcPath)>,
}

/// What debugging PHP in a container of the Docker or Compose run target `target` needs before
/// the run starts: the debugger listens first, then Xdebug connects to it.
#[command(trust = trusted)]
pub async fn run_container_xdebug(host: &Host, window: &str, target: String) -> IdeResult<ContainerXdebug> {
    host.require_trust(window)?;
    let project = host.project(window)?;
    let settings = project.settings.effective();
    let run_target = ide_remote::service::run_target(&settings, &target)?;
    if !matches!(run_target.kind, RunTargetKind::Docker | RunTargetKind::Compose) {
        return Err(IdeError::invalid(format!("Run target '{}' is not a container", run_target.name)));
    }
    let (root, data_dir) = (project.root.clone(), host.data_dir.clone());
    host.blocking(move || {
        let mounts = container::mounts(&data_dir, &root, &run_target)?;
        Ok(ContainerXdebug {
            port: container::free_port()?,
            mounts: mounts.into_iter().map(|(here, there)| (there, here.into())).collect(),
        })
    })
    .await
}

/// `config` for a container or WSL distribution: without what settings derived from this
/// machine (its `PATH`, `VIRTUAL_ENV`, toolchain homes, resolved interpreter paths), which
/// would replace the values there, and with the project's source roots on `PYTHONPATH`.
/// Values that settings derive but that are not paths of this machine (`GOPROXY`, `GOFLAGS`)
/// still apply there and are kept.
fn remote_config(config: &RunConfig, derived: Derived<'_>, root: &Path, python_roots: &[PathBuf]) -> RunConfig {
    let plain = ide_sdk::apply::without_derived_in(config, derived.root, derived.fallback, derived.settings);
    let mut out = config.clone();
    out.command = plain.command;
    out.env.retain(|key, value| plain.env.contains_key(key) || !has_local_path(value));
    if ide_run::is_python_kind(&out.kind) {
        container_python_path(&mut out.env, python_roots, root);
    }
    out
}

/// The settings a configuration's derived values come from (see [`settings_for`]).
#[derive(Clone, Copy)]
struct Derived<'a> {
    root: &'a Path,
    fallback: Option<&'a Path>,
    settings: &'a ide_core::settings::Settings,
}

/// `value` is an absolute path of this machine, alone or first in a path list (a URL such
/// as `GOPROXY`'s is not: its first part is `https`).
fn has_local_path(value: &str) -> bool {
    std::env::split_paths(value).find(|p| !p.as_os_str().is_empty()).is_some_and(|p| p.is_absolute())
}

/// The project's source roots on `PYTHONPATH` in a container or WSL distribution, as a local
/// run gets them: they are mounted with the project, and `container::prepare` /
/// `prepare_wsl` map their paths. The separator there is `:`, whatever this machine's is.
fn container_python_path(env: &mut std::collections::BTreeMap<String, String>, roots: &[PathBuf], root: &Path) {
    let mut paths: Vec<String> =
        roots.iter().filter(|p| p.starts_with(root)).map(|p| p.to_string_lossy().into_owned()).collect();
    if paths.is_empty() {
        return;
    }
    paths.extend(env.get("PYTHONPATH").cloned());
    env.insert("PYTHONPATH".into(), paths.join(":"));
}

ide_command::domain!(
    run:
    run_apply_settings,
    run_attach,
    run_cargo_targets,
    run_close_stdin,
    run_configs,
    run_container_path,
    run_container_xdebug,
    run_linkable_configs,
    run_list,
    run_resize,
    run_save_configs,
    run_start,
    run_start_elevated,
    run_stdin,
    run_stop,
    run_without_derived,
);
