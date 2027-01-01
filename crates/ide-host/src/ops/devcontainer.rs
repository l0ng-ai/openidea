//! Dev container resource requirements, effective limits, live usage and OOM reporting.
//!
//! Shared by:
//! - Desktop `Reopen in Container` pre-start `hostRequirements` checks and remote window
//!   status bar / OOM disconnect reporting (`src-tauri/src/remote_dev.rs`).
//! - Services › Docker › Dev Containers (`docker_devcontainer_status`).
//! - Built-in MCP tools (`devcontainer_status`, `devcontainer_up`).
//!
//! Configuration files (`devcontainer.json`, Docker Compose files) are strictly read-only.

use ide_core::{IdeError, IdeResult};
use ide_docker::{
    DockerContainer, DockerContainerLimits, DockerContainerOomState, DockerContainerStats, DockerContainerUpdate,
    DockerEndpoint, DockerHostResources, parse_mem_usage_bytes,
};
use ide_workspace::devcontainer::{
    ConfiguredResourceLimits, HostRequirements, LocalResourceOverride, ResourceLimitSource, find as find_config,
    format_cpus, format_memory_bytes, load_with_config,
};
use serde::{Deserialize, Serialize};
use specta::Type;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

/// Per-machine store of dev container resource limit overrides under `local_data_dir`.
const OVERRIDES_FILE: &str = "devcontainer-limits.json";
/// Docker's lowest meaningful CPU quota (`--cpus 0.01`).
const MIN_CPU_LIMIT: f64 = 0.01;
/// Docker's minimum container memory limit (`6 MB`).
const MIN_MEMORY_BYTES: u64 = 6 * 1024 * 1024;

static OVERRIDES_LOCK: Mutex<()> = Mutex::new(());

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct OverrideStore {
    #[serde(default)]
    projects: BTreeMap<String, LocalResourceOverride>,
}

/// Machine and Docker daemon / VM resources compared against `hostRequirements`.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ResourceEnvironment {
    pub host_cpus: u32,
    pub host_memory_bytes: Option<u64>,
    pub host_storage_available_bytes: Option<u64>,
    pub docker_cpus: Option<u32>,
    pub docker_memory_bytes: Option<u64>,
    pub docker_os: Option<String>,
}

/// Which resource dimension fell short of `hostRequirements`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum RequirementResource {
    Cpus,
    Memory,
    Storage,
}

/// Whether the machine, the Docker VM, or both fell short of `hostRequirements`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum ShortfallSource {
    Host,
    DockerVm,
    Both,
}

/// One unmet `hostRequirements` entry.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct RequirementShortfall {
    pub resource: RequirementResource,
    pub source: ShortfallSource,
    pub required: String,
    pub available: String,
    pub message: String,
}

/// Result of comparing `hostRequirements` in `devcontainer.json` with this machine and the Docker VM.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct HostRequirementsCheck {
    pub met: bool,
    pub config_path: Option<String>,
    pub requirements: Option<HostRequirements>,
    pub environment: ResourceEnvironment,
    pub shortfalls: Vec<RequirementShortfall>,
}

/// Plain-language report when Docker confirms an OOM exit.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct DevContainerOomReport {
    pub oom_killed: bool,
    pub exit_code: Option<i64>,
    /// Effective memory limit in bytes that was hit (container limit, else Docker VM limit).
    pub memory_limit_bytes: Option<u64>,
    /// Plain-language message, e.g. `"The dev container ran out of its 4 GB memory limit."`.
    pub message: String,
    /// Where the memory limit is configured (`devcontainerRunArgs`, `composeDeployLimits`, `dockerVm`, `none`).
    pub limit_source: ResourceLimitSource,
    /// Path to `devcontainer.json` or Compose file where limits are configured, when known.
    pub config_path: Option<String>,
}

/// Running or stopped container metadata for a dev container.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct DevContainerContainerSummary {
    pub id: String,
    pub name: String,
    pub state: String,
    pub status: String,
    pub running: bool,
}

/// Applied container limits that are no longer wanted (neither in the local override nor in
/// `devcontainer.json` / Compose). Because `docker update` cannot remove a limit once set,
/// these remain on the current container until the next Rebuild Container.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct PendingLimitRemoval {
    pub cpus: bool,
    pub memory: bool,
}

impl PendingLimitRemoval {
    pub fn is_empty(&self) -> bool {
        !self.cpus && !self.memory
    }
}

/// Unified resource snapshot for a project's dev container: effective limits, read-only configured
/// limits, per-machine local override, live usage (`docker stats`), OOM report, and `hostRequirements` check.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct DevContainerResourceStatus {
    pub config_path: Option<String>,
    pub container: Option<DevContainerContainerSummary>,
    pub limits: DockerContainerLimits,
    pub configured_limits: Option<ConfiguredResourceLimits>,
    /// Active per-project, per-machine override saved by OpenIDEA, if any.
    pub local_override: Option<LocalResourceOverride>,
    /// Applied container limits that are no longer wanted and will clear on the next Rebuild Container.
    pub pending_limit_removal: Option<PendingLimitRemoval>,
    pub usage: Option<DockerContainerStats>,
    pub oom: Option<DevContainerOomReport>,
    pub host_requirements: HostRequirementsCheck,
}

/// Compares `hostRequirements` against `environment` and returns any shortfalls with plain messages.
pub fn evaluate_host_requirements(
    requirements: Option<&HostRequirements>,
    config_path: Option<String>,
    environment: ResourceEnvironment,
) -> HostRequirementsCheck {
    let mut shortfalls = Vec::new();
    if let Some(req) = requirements {
        if let Some(req_cpus) = req.cpus
            && req_cpus > 0.0
        {
            let host_short = (environment.host_cpus as f64) < req_cpus;
            let docker_short = environment.docker_cpus.is_some_and(|c| (c as f64) < req_cpus);
            let required = format_cpus(req_cpus);
            if host_short && docker_short {
                let docker_c = environment.docker_cpus.unwrap_or(environment.host_cpus);
                let available = format_cpus(docker_c.min(environment.host_cpus) as f64);
                let message = if docker_c < environment.host_cpus {
                    format!(
                        "Requires {required}, but the Docker VM has {} and this machine has {}.",
                        format_cpus(docker_c as f64),
                        format_cpus(environment.host_cpus as f64),
                    )
                } else {
                    format!("Requires {required}, but this machine and Docker have {}.", format_cpus(docker_c as f64))
                };
                shortfalls.push(RequirementShortfall {
                    resource: RequirementResource::Cpus,
                    source: ShortfallSource::Both,
                    required,
                    available,
                    message,
                });
            } else if docker_short {
                let docker_c = environment.docker_cpus.unwrap_or(0);
                let available = format_cpus(docker_c as f64);
                let message = format!(
                    "Requires {required}, but the Docker VM has {available} (this machine has {}).",
                    format_cpus(environment.host_cpus as f64),
                );
                shortfalls.push(RequirementShortfall {
                    resource: RequirementResource::Cpus,
                    source: ShortfallSource::DockerVm,
                    required,
                    available,
                    message,
                });
            } else if host_short {
                let available = format_cpus(environment.host_cpus as f64);
                let message = format!("Requires {required}, but this machine has {available}.");
                shortfalls.push(RequirementShortfall {
                    resource: RequirementResource::Cpus,
                    source: ShortfallSource::Host,
                    required,
                    available,
                    message,
                });
            }
        }

        if let Some(req_mem) = req.memory_bytes
            && req_mem > 0
        {
            let host_short = environment.host_memory_bytes.is_some_and(|m| m < req_mem);
            let docker_short = environment.docker_memory_bytes.is_some_and(|m| m < req_mem);
            let required = format_memory_bytes(req_mem);
            if host_short && docker_short {
                let host_m = environment.host_memory_bytes.unwrap_or(0);
                let docker_m = environment.docker_memory_bytes.unwrap_or(host_m);
                let available = format_memory_bytes(host_m.min(docker_m));
                let message = if docker_m < host_m {
                    format!(
                        "Requires {required} of memory, but the Docker VM has {} and this machine has {}.",
                        format_memory_bytes(docker_m),
                        format_memory_bytes(host_m),
                    )
                } else {
                    format!(
                        "Requires {required} of memory, but this machine and Docker have {}.",
                        format_memory_bytes(docker_m),
                    )
                };
                shortfalls.push(RequirementShortfall {
                    resource: RequirementResource::Memory,
                    source: ShortfallSource::Both,
                    required,
                    available,
                    message,
                });
            } else if docker_short {
                let docker_m = environment.docker_memory_bytes.unwrap_or(0);
                let available = format_memory_bytes(docker_m);
                let message = match environment.host_memory_bytes {
                    Some(host_m) => format!(
                        "Requires {required} of memory, but the Docker VM has {available} (this machine has {}).",
                        format_memory_bytes(host_m),
                    ),
                    None => format!("Requires {required} of memory, but the Docker VM has {available}."),
                };
                shortfalls.push(RequirementShortfall {
                    resource: RequirementResource::Memory,
                    source: ShortfallSource::DockerVm,
                    required,
                    available,
                    message,
                });
            } else if host_short {
                let host_m = environment.host_memory_bytes.unwrap_or(0);
                let available = format_memory_bytes(host_m);
                let message = format!("Requires {required} of memory, but this machine has {available}.");
                shortfalls.push(RequirementShortfall {
                    resource: RequirementResource::Memory,
                    source: ShortfallSource::Host,
                    required,
                    available,
                    message,
                });
            }
        }

        if let Some(req_storage) = req.storage_bytes
            && req_storage > 0
            && let Some(avail) = environment.host_storage_available_bytes
            && avail < req_storage
        {
            let required = format_memory_bytes(req_storage);
            let available = format_memory_bytes(avail);
            let message = format!("Requires {required} of free storage, but {available} is available on this machine.");
            shortfalls.push(RequirementShortfall {
                resource: RequirementResource::Storage,
                source: ShortfallSource::Host,
                required,
                available,
                message,
            });
        }
    }

    HostRequirementsCheck {
        met: shortfalls.is_empty(),
        config_path,
        requirements: requirements.cloned(),
        environment,
        shortfalls,
    }
}

/// Canonical per-project key used to persist local resource overrides on this machine.
///
/// Resolves empty `config` via `devcontainer.json` discovery so Services (which passes the
/// container's `devcontainer.config_file` label), the remote window (`config == ""`), Reopen in
/// Container, and MCP all resolve to the same key.
pub fn project_override_key(folder: &Path, config: &str) -> String {
    let trimmed = config.trim();
    let target: PathBuf = if !trimmed.is_empty() {
        let p = Path::new(trimmed);
        if p.is_absolute() { p.to_path_buf() } else { folder.join(p) }
    } else if let Some(found) = find_config(folder) {
        found
    } else {
        folder.to_path_buf()
    };
    let canonical = ide_core::canonicalize(&target).unwrap_or(target);
    ide_core::ipc_path::to_ipc(&canonical)
}

/// Runs `up` with the arguments that mount the storage of `folder`'s configuration, none when it
/// is off, and makes the mounts writable for the container's user.
pub fn with_storage(
    local_data_dir: &Path,
    folder: &Path,
    config: &str,
    up: impl FnOnce(&[String]) -> IdeResult<ide_remote::devcontainer::Up>,
) -> IdeResult<ide_remote::devcontainer::Up> {
    use crate::devcontainer_storage::{mount_args, names, saved_home, verified_owner};
    let key = project_override_key(folder, config);
    let Some(home) = saved_home(local_data_dir, &key).map_err(|e| IdeError::internal(e.to_string()))? else {
        return up(&[]);
    };
    let endpoint = DockerEndpoint::Default;
    let mounts = mount_args(&key, &home)
        .ok_or_else(|| IdeError::invalid("Invalid dev container home or configuration".to_owned()))?;
    ide_docker::managed_volumes::reconcile(&endpoint, &names(&key), true)?;
    let up = up(&mounts)?;
    ide_docker::managed_volumes::ensure_writable(&endpoint, &up.container, Some(&up.user), |identity, mounts| {
        verified_owner(&key, identity, mounts)
    })?;
    Ok(up)
}

/// Explicit removal only; switching persistence off alone does not discard data.
/// Reuse the exact key checked for opt-out, even if config discovery changes.
pub fn remove_storage(key: &str, endpoint: &DockerEndpoint) -> IdeResult<()> {
    if key.is_empty() {
        return Err(IdeError::invalid("Missing dev container configuration".to_owned()));
    }
    ide_docker::managed_volumes::reconcile(endpoint, &crate::devcontainer_storage::names(key), false)
}

fn overrides_path(local_data_dir: &Path) -> PathBuf {
    local_data_dir.join(OVERRIDES_FILE)
}

fn read_store(local_data_dir: &Path) -> OverrideStore {
    let path = overrides_path(local_data_dir);
    let Ok(text) = std::fs::read_to_string(path) else {
        return OverrideStore::default();
    };
    serde_json::from_str(&text).unwrap_or_default()
}

/// Returns whether this machine has any saved per-project dev container limit overrides.
pub fn has_any_overrides(local_data_dir: &Path) -> bool {
    let _guard = OVERRIDES_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    !read_store(local_data_dir).projects.is_empty()
}

/// Loads the saved local resource limit override for `(folder, config)` on this machine, if any.
pub fn load_override(local_data_dir: &Path, folder: &Path, config: &str) -> Option<LocalResourceOverride> {
    let _guard = OVERRIDES_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let key = project_override_key(folder, config);
    read_store(local_data_dir).projects.get(&key).filter(|o| !o.is_empty()).cloned()
}

/// Persists (or removes, when `None` or empty) the local resource limit override for `(folder, config)`.
///
/// Always writes to OpenIDEA's machine-local data directory; never touches `devcontainer.json`
/// or Docker Compose files.
pub fn save_override(
    local_data_dir: &Path,
    folder: &Path,
    config: &str,
    override_limits: Option<LocalResourceOverride>,
) -> IdeResult<()> {
    let _guard = OVERRIDES_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut store = read_store(local_data_dir);
    let key = project_override_key(folder, config);
    match override_limits.filter(|o| !o.is_empty()) {
        Some(limits) => {
            store.projects.insert(key, limits);
        }
        None => {
            store.projects.remove(&key);
        }
    }
    let path = overrides_path(local_data_dir);
    if store.projects.is_empty() {
        if path.exists() {
            let _ = std::fs::remove_file(&path);
        }
        return Ok(());
    }
    std::fs::create_dir_all(local_data_dir)?;
    let json = serde_json::to_string_pretty(&store).map_err(|e| IdeError::internal(e.to_string()))?;
    let tmp = local_data_dir.join(format!("{OVERRIDES_FILE}.tmp.{}", std::process::id()));
    std::fs::write(&tmp, json)?;
    if let Err(err) = std::fs::rename(&tmp, &path) {
        let _ = std::fs::remove_file(&tmp);
        return Err(err.into());
    }
    Ok(())
}

/// Validates proposed CPU / memory limits against Docker VM bounds and live container memory usage,
/// returning a clear plain-language error before invoking `docker update`.
pub fn validate_resource_limits(
    cpus: Option<f64>,
    memory_bytes: Option<u64>,
    env: &ResourceEnvironment,
    current_memory_usage_bytes: Option<u64>,
) -> IdeResult<()> {
    if let Some(c) = cpus {
        if !c.is_finite() || c <= 0.0 {
            return Err(IdeError::invalid("CPU limit must be greater than 0."));
        }
        if c < MIN_CPU_LIMIT {
            return Err(IdeError::invalid("CPU limit must be at least 0.01 CPUs."));
        }
        if let Some(vm_cpus) = env.docker_cpus
            && c > vm_cpus as f64
        {
            return Err(IdeError::invalid(format!(
                "CPU limit ({}) exceeds what the Docker VM has ({}).",
                format_cpus(c),
                format_cpus(vm_cpus as f64),
            )));
        }
    }
    if let Some(mem) = memory_bytes {
        if mem == 0 {
            return Err(IdeError::invalid("Memory limit must be greater than 0."));
        }
        if mem < MIN_MEMORY_BYTES {
            return Err(IdeError::invalid("Memory limit must be at least 6 MB."));
        }
        if let Some(vm_mem) = env.docker_memory_bytes
            && mem > vm_mem
        {
            return Err(IdeError::invalid(format!(
                "Memory limit ({}) exceeds what the Docker VM has ({}).",
                format_memory_bytes(mem),
                format_memory_bytes(vm_mem),
            )));
        }
        if let Some(used) = current_memory_usage_bytes
            && mem < used
        {
            return Err(IdeError::invalid(format!(
                "Memory limit ({}) is below the container's current memory usage ({}).",
                format_memory_bytes(mem),
                format_memory_bytes(used),
            )));
        }
    }
    Ok(())
}

/// Computes which currently applied container limits are no longer wanted (neither in the saved
/// local override nor in `devcontainer.json` / Compose) and therefore require a Rebuild Container
/// to clear.
pub fn compute_pending_limit_removal(
    limits: &DockerContainerLimits,
    local_override: Option<&LocalResourceOverride>,
    configured: Option<&ConfiguredResourceLimits>,
) -> Option<PendingLimitRemoval> {
    let wanted_cpus = local_override.and_then(|o| o.cpus).or_else(|| configured.and_then(|c| c.cpus));
    let wanted_mem = local_override.and_then(|o| o.memory_bytes).or_else(|| configured.and_then(|c| c.memory_bytes));
    let pending = PendingLimitRemoval {
        cpus: limits.cpus.is_some() && wanted_cpus.is_none(),
        memory: limits.memory_bytes.is_some() && wanted_mem.is_none(),
    };
    (!pending.is_empty()).then_some(pending)
}

/// Computes the `docker update` payload to move a container from `current` limits toward `desired`
/// local override (or back to `configured` defaults when `desired` leaves a field unset).
///
/// - Never sends `0` to clear a limit: Docker reports success on `0` without removing an existing
///   limit on a running container; removing a limit requires recreating the container.
/// - Preserves the container's swap allowance when updating memory (`current.memory_swap - current.memory`,
///   or `-1` when swap is unlimited) instead of overwriting `MemorySwap` to match `Memory`.
pub fn build_effective_update(
    desired: Option<&LocalResourceOverride>,
    configured: Option<&ConfiguredResourceLimits>,
    current: &DockerContainerLimits,
) -> DockerContainerUpdate {
    let target_cpus = desired.and_then(|d| d.cpus).or_else(|| configured.and_then(|c| c.cpus));
    let cpus =
        target_cpus.filter(|c| c.is_finite() && *c > 0.0 && current.cpus.is_none_or(|cur| (cur - *c).abs() > 1e-6));

    let target_mem = desired.and_then(|d| d.memory_bytes).or_else(|| configured.and_then(|c| c.memory_bytes));
    let memory_bytes = target_mem.filter(|&m| m > 0 && current.memory_bytes != Some(m));
    let memory_swap_bytes = memory_bytes.and_then(|new_mem| match current.memory_swap_bytes {
        Some(-1) => Some(-1),
        Some(cur_swap) if cur_swap > 0 => {
            let allowance = (cur_swap as u64).saturating_sub(current.memory_bytes.unwrap_or(0));
            let total = new_mem.saturating_add(allowance).min(i64::MAX as u64) as i64;
            Some(total)
        }
        _ => None,
    });

    DockerContainerUpdate { cpus, memory_bytes, memory_swap_bytes }
}

/// Saves the override first and applies the live `docker update` second, restoring the previous
/// override if the live update fails so disk state and container state never disagree.
fn persist_and_apply_override<F>(
    local_data_dir: &Path,
    folder: &Path,
    config: &str,
    desired: Option<LocalResourceOverride>,
    update: &DockerContainerUpdate,
    apply_live: F,
) -> IdeResult<()>
where
    F: FnOnce(&DockerContainerUpdate) -> IdeResult<()>,
{
    let previous = load_override(local_data_dir, folder, config);
    save_override(local_data_dir, folder, config, desired)?;
    if !update.is_empty()
        && let Err(err) = apply_live(update)
    {
        if let Err(restore_err) = save_override(local_data_dir, folder, config, previous) {
            tracing::warn!(
                %restore_err,
                "failed to restore previous dev container resource limit override after live update failure"
            );
        }
        return Err(err);
    }
    Ok(())
}

/// Builds a plain-language report from Docker's OOM status.
pub fn build_oom_report(
    oom: &DockerContainerOomState,
    container_limits: &DockerContainerLimits,
    configured: Option<&ConfiguredResourceLimits>,
    local_override: Option<&LocalResourceOverride>,
    docker_memory_bytes: Option<u64>,
    fallback_config_path: Option<&str>,
) -> Option<DevContainerOomReport> {
    if !oom.oom_killed {
        return None;
    }
    let container_mem = container_limits.memory_bytes;
    let (memory_limit_bytes, limit_source, config_path) = match container_mem {
        Some(bytes) => {
            let source = if local_override.is_some_and(|o| o.memory_bytes == Some(bytes)) {
                ResourceLimitSource::LocalOverride
            } else {
                configured
                    .filter(|c| c.memory_bytes == Some(bytes))
                    .map(|c| c.source)
                    .unwrap_or(ResourceLimitSource::None)
            };
            let path =
                configured.and_then(|c| c.config_path.clone()).or_else(|| fallback_config_path.map(str::to_owned));
            (Some(bytes), source, path)
        }
        None => (
            docker_memory_bytes,
            if docker_memory_bytes.is_some() { ResourceLimitSource::DockerVm } else { ResourceLimitSource::None },
            fallback_config_path.map(str::to_owned),
        ),
    };
    let message = match memory_limit_bytes {
        Some(bytes) => {
            format!("The dev container ran out of its {} memory limit.", format_memory_bytes(bytes))
        }
        None => "The dev container ran out of memory (killed by the OOM killer, exit 137).".to_owned(),
    };
    Some(DevContainerOomReport {
        oom_killed: true,
        exit_code: oom.exit_code,
        memory_limit_bytes,
        message,
        limit_source,
        config_path,
    })
}

/// Collects local host CPU / memory / free disk and Docker daemon / VM CPU / memory.
pub fn collect_environment(folder: &Path, endpoint: &DockerEndpoint) -> ResourceEnvironment {
    let sys = ide_workspace::system::snapshot();
    let storage_path = if folder.exists() { folder } else { Path::new(".") };
    let host_storage_available_bytes = super::host_metrics::disk_space(storage_path).map(|(avail, _)| avail);
    let docker: DockerHostResources = ide_docker::host_resources(endpoint).unwrap_or_default();
    ResourceEnvironment {
        host_cpus: sys.cpu_cores,
        host_memory_bytes: sys.memory_total_bytes,
        host_storage_available_bytes,
        docker_cpus: docker.cpus,
        docker_memory_bytes: docker.memory_bytes,
        docker_os: docker.operating_system,
    }
}

/// Reads `devcontainer.json` `hostRequirements` (read-only) and compares them with this machine and the Docker VM.
pub fn check_requirements(folder: &Path, config: &str, endpoint: &DockerEndpoint) -> IdeResult<HostRequirementsCheck> {
    let loaded = load_with_config(folder, config).ok().flatten();
    let config_path = loaded.as_ref().map(|c| ide_core::ipc_path::to_ipc(&c.path));
    let env = collect_environment(folder, endpoint);
    Ok(evaluate_host_requirements(loaded.as_ref().and_then(|c| c.host_requirements.as_ref()), config_path, env))
}

/// Full read-only dev container resource status: `hostRequirements`, configured limits,
/// active local IDE override, pending limit removals awaiting rebuild, effective Docker limits
/// (`HostConfig`), live usage (`docker stats`), and OOM report if killed.
pub fn inspect_status(
    local_data_dir: &Path,
    endpoint: &DockerEndpoint,
    folder: &Path,
    config: &str,
    container_id: Option<&str>,
) -> IdeResult<DevContainerResourceStatus> {
    let loaded = load_with_config(folder, config).ok().flatten();
    let config_path = loaded.as_ref().map(|c| ide_core::ipc_path::to_ipc(&c.path));
    let env = collect_environment(folder, endpoint);
    let host_requirements = evaluate_host_requirements(
        loaded.as_ref().and_then(|c| c.host_requirements.as_ref()),
        config_path.clone(),
        env.clone(),
    );
    let configured_limits = loaded.as_ref().and_then(|c| c.resource_limits.clone());
    let local_override = load_override(local_data_dir, folder, config);

    let found_container: Option<DockerContainer> = match container_id.map(str::trim).filter(|id| !id.is_empty()) {
        Some(id) => ide_docker::find_devcontainer(endpoint, folder, loaded.as_ref().map(|c| c.path.as_path()))
            .ok()
            .flatten()
            .filter(|c| c.id == id || c.id.starts_with(id))
            .or_else(|| {
                Some(DockerContainer {
                    id: id.to_owned(),
                    name: ide_docker::short_id(id).to_owned(),
                    image: String::new(),
                    command: String::new(),
                    state: String::new(),
                    status: String::new(),
                    ports: String::new(),
                    created_at: String::new(),
                    compose_project: None,
                    compose_service: None,
                    compose_working_dir: None,
                    compose_files: Vec::new(),
                    mounts: Vec::new(),
                    networks: Vec::new(),
                    labels: Default::default(),
                })
            }),
        None => {
            ide_docker::find_devcontainer(endpoint, folder, loaded.as_ref().map(|c| c.path.as_path())).ok().flatten()
        }
    };

    let target_id = container_id
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .or_else(|| found_container.as_ref().map(|c| c.id.as_str()));

    let inspected = target_id.and_then(|id| ide_docker::container_resource_inspect(endpoint, id).ok());
    let running = inspected
        .as_ref()
        .map(|i| i.oom.running)
        .or_else(|| found_container.as_ref().map(DockerContainer::running))
        .unwrap_or(false);

    let container = target_id.map(|id| {
        let name = found_container
            .as_ref()
            .map(|c| c.name.clone())
            .filter(|n| !n.is_empty())
            .unwrap_or_else(|| ide_docker::short_id(id).to_owned());
        let state = inspected
            .as_ref()
            .map(|i| i.oom.status.clone())
            .filter(|s| !s.is_empty())
            .or_else(|| found_container.as_ref().map(|c| c.state.clone()))
            .unwrap_or_default();
        let status = found_container
            .as_ref()
            .map(|c| c.status.clone())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| state.clone());
        DevContainerContainerSummary { id: id.to_owned(), name, state, status, running }
    });

    let limits = inspected.as_ref().map(|i| i.limits.clone()).unwrap_or_default();
    let pending_limit_removal =
        compute_pending_limit_removal(&limits, local_override.as_ref(), configured_limits.as_ref());
    let usage = if running { target_id.and_then(|id| ide_docker::container_stats(endpoint, id).ok()) } else { None };
    let oom = inspected.as_ref().and_then(|i| {
        build_oom_report(
            &i.oom,
            &i.limits,
            configured_limits.as_ref(),
            local_override.as_ref(),
            env.docker_memory_bytes,
            config_path.as_deref(),
        )
    });

    Ok(DevContainerResourceStatus {
        config_path,
        container,
        limits,
        configured_limits,
        local_override,
        pending_limit_removal,
        usage,
        oom,
        host_requirements,
    })
}

/// Saves (or removes, when both are `None`) the per-project, per-machine local resource limit
/// override and applies any positive limit changes live via `docker update`.
///
/// Removing a limit back to unlimited cannot be done live with `docker update`; in that case the
/// override change is still saved and `DevContainerResourceStatus::pending_limit_removal` reports
/// that the limit will clear on the next Rebuild Container. Never modifies `devcontainer.json` or
/// Docker Compose files.
pub fn set_limits(
    local_data_dir: &Path,
    endpoint: &DockerEndpoint,
    folder: &Path,
    config: &str,
    container_id: Option<&str>,
    cpus: Option<f64>,
    memory_bytes: Option<u64>,
) -> IdeResult<DevContainerResourceStatus> {
    let loaded = load_with_config(folder, config).ok().flatten();
    let configured_limits = loaded.as_ref().and_then(|c| c.resource_limits.clone());
    let env = collect_environment(folder, endpoint);

    let resolved_id: String = match container_id.map(str::trim).filter(|id| !id.is_empty()) {
        Some(id) => id.to_owned(),
        None => ide_docker::find_devcontainer(endpoint, folder, loaded.as_ref().map(|c| c.path.as_path()))?
            .map(|c| c.id)
            .ok_or_else(|| IdeError::unavailable("Start the dev container before changing its resource limits."))?,
    };

    let inspected = ide_docker::container_resource_inspect(endpoint, &resolved_id)?;
    if !inspected.oom.running {
        return Err(IdeError::unavailable("Start the dev container before changing its resource limits."));
    }

    let target_mem = memory_bytes.or_else(|| configured_limits.as_ref().and_then(|c| c.memory_bytes));
    let current_mem_usage = if target_mem.is_some() {
        ide_docker::container_stats(endpoint, &resolved_id).ok().and_then(|s| parse_mem_usage_bytes(&s.mem_usage))
    } else {
        None
    };

    validate_resource_limits(cpus, memory_bytes, &env, current_mem_usage)?;
    if memory_bytes.is_none()
        && let Some(cfg_mem) = target_mem
        && let Some(used) = current_mem_usage
        && cfg_mem < used
    {
        return Err(IdeError::invalid(format!(
            "Configuration default memory limit ({}) is below the container's current memory usage ({}).",
            format_memory_bytes(cfg_mem),
            format_memory_bytes(used),
        )));
    }

    let desired = LocalResourceOverride { cpus, memory_bytes };
    let desired_opt = (!desired.is_empty()).then_some(desired);
    let update = build_effective_update(desired_opt.as_ref(), configured_limits.as_ref(), &inspected.limits);

    persist_and_apply_override(local_data_dir, folder, config, desired_opt, &update, |u| {
        ide_docker::update_container_resources(endpoint, &resolved_id, u)
    })?;

    inspect_status(local_data_dir, endpoint, folder, config, Some(&resolved_id))
}

/// Re-applies any saved local resource limit override for `(folder, config)` to `container_id`
/// right after a start or rebuild (`Reopen in Container`, `devcontainer_up`, or Services start/restart).
pub fn apply_saved_override(
    local_data_dir: &Path,
    endpoint: &DockerEndpoint,
    folder: &Path,
    config: &str,
    container_id: &str,
) -> IdeResult<Option<LocalResourceOverride>> {
    let Some(override_limits) = load_override(local_data_dir, folder, config) else {
        return Ok(None);
    };
    let loaded = load_with_config(folder, config).ok().flatten();
    let configured = loaded.as_ref().and_then(|c| c.resource_limits.as_ref());
    let current = ide_docker::container_resource_inspect(endpoint, container_id).map(|i| i.limits).unwrap_or_default();
    let update = build_effective_update(Some(&override_limits), configured, &current);
    if !update.is_empty() {
        ide_docker::update_container_resources(endpoint, container_id, &update)?;
    }
    Ok(Some(override_limits))
}

/// Best-effort re-application of saved overrides for dev containers started/restarted in Services.
pub fn reapply_saved_overrides_for_containers(local_data_dir: &Path, endpoint: &DockerEndpoint, ids: &[String]) {
    if ids.is_empty() || !has_any_overrides(local_data_dir) {
        return;
    }
    for id in ids {
        let Ok(inspected) = ide_docker::container_resource_inspect(endpoint, id) else {
            continue;
        };
        let Some(folder) = inspected.labels.get("devcontainer.local_folder").filter(|f| !f.trim().is_empty()) else {
            continue;
        };
        let config = inspected.labels.get("devcontainer.config_file").map(String::as_str).unwrap_or("");
        if let Err(error) = apply_saved_override(local_data_dir, endpoint, Path::new(folder), config, id) {
            tracing::warn!(%error, container = %id, "failed to re-apply saved dev container resource limits");
        }
    }
}

/// Inspects a specific dev container for an OOM kill (used on unexpected remote disconnect).
pub fn inspect_container_oom(
    local_data_dir: &Path,
    endpoint: &DockerEndpoint,
    folder: &Path,
    config: &str,
    container_id: &str,
) -> Option<DevContainerOomReport> {
    let inspected = ide_docker::container_resource_inspect(endpoint, container_id).ok()?;
    if !inspected.oom.oom_killed {
        return None;
    }
    let loaded = load_with_config(folder, config).ok().flatten();
    let config_path = loaded.as_ref().map(|c| ide_core::ipc_path::to_ipc(&c.path));
    let configured = loaded.as_ref().and_then(|c| c.resource_limits.as_ref());
    let local_override = load_override(local_data_dir, folder, config);
    let docker_mem = if inspected.limits.memory_bytes.is_none() {
        ide_docker::host_resources(endpoint).ok().and_then(|h| h.memory_bytes)
    } else {
        None
    };
    build_oom_report(
        &inspected.oom,
        &inspected.limits,
        configured,
        local_override.as_ref(),
        docker_mem,
        config_path.as_deref(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    const GB: u64 = 1024 * 1024 * 1024;

    #[test]
    fn evaluates_host_and_docker_vm_requirements_accurately() {
        let req = HostRequirements { cpus: Some(8.0), memory_bytes: Some(16 * GB), storage_bytes: Some(32 * GB) };

        // All met.
        let ok = evaluate_host_requirements(
            Some(&req),
            Some("/work/.devcontainer/devcontainer.json".into()),
            ResourceEnvironment {
                host_cpus: 12,
                host_memory_bytes: Some(32 * GB),
                host_storage_available_bytes: Some(100 * GB),
                docker_cpus: Some(8),
                docker_memory_bytes: Some(16 * GB),
                docker_os: Some("Docker Desktop".into()),
            },
        );
        assert!(ok.met);
        assert!(ok.shortfalls.is_empty());

        // Host is sufficient, but Docker VM falls short on CPU & memory, and disk is short on host.
        let vm_short = evaluate_host_requirements(
            Some(&req),
            Some("/work/.devcontainer/devcontainer.json".into()),
            ResourceEnvironment {
                host_cpus: 12,
                host_memory_bytes: Some(32 * GB),
                host_storage_available_bytes: Some(10 * GB),
                docker_cpus: Some(4),
                docker_memory_bytes: Some(8 * GB),
                docker_os: Some("Docker Desktop".into()),
            },
        );
        assert!(!vm_short.met);
        assert_eq!(vm_short.shortfalls.len(), 3);
        assert_eq!(vm_short.shortfalls[0].resource, RequirementResource::Cpus);
        assert_eq!(vm_short.shortfalls[0].source, ShortfallSource::DockerVm);
        assert!(vm_short.shortfalls[0].message.contains("Docker VM has 4 CPUs"));
        assert_eq!(vm_short.shortfalls[1].resource, RequirementResource::Memory);
        assert_eq!(vm_short.shortfalls[1].source, ShortfallSource::DockerVm);
        assert!(vm_short.shortfalls[1].message.contains("Docker VM has 8 GB"));
        assert_eq!(vm_short.shortfalls[2].resource, RequirementResource::Storage);
        assert_eq!(vm_short.shortfalls[2].source, ShortfallSource::Host);
        assert!(vm_short.shortfalls[2].message.contains("10 GB is available"));
    }

    #[test]
    fn builds_plain_language_oom_report_with_config_link() {
        let oom_state = DockerContainerOomState {
            oom_killed: true,
            oom_killed_flag: true,
            exit_code: Some(137),
            running: false,
            status: "exited".into(),
            finished_at: Some("2026-12-02T10:00:00Z".into()),
        };
        let limits = DockerContainerLimits { cpus: Some(2.0), memory_bytes: Some(4 * GB), memory_swap_bytes: None };
        let configured = ConfiguredResourceLimits {
            cpus: Some(2.0),
            memory_bytes: Some(4 * GB),
            source: ResourceLimitSource::DevcontainerRunArgs,
            config_path: Some("/work/.devcontainer/devcontainer.json".into()),
        };
        let report = build_oom_report(
            &oom_state,
            &limits,
            Some(&configured),
            None,
            Some(8 * GB),
            Some("/work/.devcontainer/devcontainer.json"),
        )
        .unwrap();
        assert_eq!(report.message, "The dev container ran out of its 4 GB memory limit.");
        assert_eq!(report.limit_source, ResourceLimitSource::DevcontainerRunArgs);
        assert_eq!(report.config_path.as_deref(), Some("/work/.devcontainer/devcontainer.json"));

        // Local override attributes OOM to localOverride only when it matches the applied limit.
        let local = LocalResourceOverride { cpus: Some(4.0), memory_bytes: Some(2 * GB) };
        let local_limits =
            DockerContainerLimits { cpus: Some(4.0), memory_bytes: Some(2 * GB), memory_swap_bytes: None };
        let local_report = build_oom_report(
            &oom_state,
            &local_limits,
            Some(&configured),
            Some(&local),
            Some(8 * GB),
            Some("/work/.devcontainer/devcontainer.json"),
        )
        .unwrap();
        assert_eq!(local_report.message, "The dev container ran out of its 2 GB memory limit.");
        assert_eq!(local_report.limit_source, ResourceLimitSource::LocalOverride);

        // No container memory cap -> attributes to Docker VM limit while keeping devcontainer.json fallback link.
        let vm_report = build_oom_report(
            &oom_state,
            &DockerContainerLimits::default(),
            None,
            Some(&local),
            Some(8 * GB),
            Some("/work/.devcontainer/devcontainer.json"),
        )
        .unwrap();
        assert_eq!(vm_report.message, "The dev container ran out of its 8 GB memory limit.");
        assert_eq!(vm_report.limit_source, ResourceLimitSource::DockerVm);

        // Non-OOM exit returns None.
        let normal = DockerContainerOomState {
            oom_killed: false,
            oom_killed_flag: false,
            exit_code: Some(0),
            running: false,
            status: "exited".into(),
            finished_at: None,
        };
        assert!(build_oom_report(&normal, &limits, Some(&configured), None, Some(8 * GB), None).is_none());
    }

    #[test]
    fn persists_local_overrides_per_project_without_modifying_devcontainer_json() {
        let data = tempfile::tempdir().unwrap();
        let workspace = tempfile::tempdir().unwrap();
        let devdir = workspace.path().join(".devcontainer");
        std::fs::create_dir_all(&devdir).unwrap();
        let cfg_path = devdir.join("devcontainer.json");
        let original = r#"{"image":"debian:bookworm-slim","runArgs":["--cpus=2","--memory=4g"]}"#;
        std::fs::write(&cfg_path, original).unwrap();

        assert!(!has_any_overrides(data.path()));
        assert_eq!(load_override(data.path(), workspace.path(), ""), None);

        // Empty config ("") and explicit absolute config path map to the exact same key.
        let saved = LocalResourceOverride { cpus: Some(4.0), memory_bytes: Some(8 * GB) };
        save_override(data.path(), workspace.path(), "", Some(saved.clone())).unwrap();
        assert!(has_any_overrides(data.path()));
        assert_eq!(load_override(data.path(), workspace.path(), ""), Some(saved.clone()));
        assert_eq!(load_override(data.path(), workspace.path(), &cfg_path.to_string_lossy()), Some(saved.clone()));
        assert_eq!(load_override(data.path(), workspace.path(), ".devcontainer/devcontainer.json"), Some(saved));

        // Removing the override clears it and cleans up the store file.
        save_override(data.path(), workspace.path(), &cfg_path.to_string_lossy(), None).unwrap();
        assert!(!has_any_overrides(data.path()));
        assert_eq!(load_override(data.path(), workspace.path(), ""), None);

        // devcontainer.json is strictly read-only.
        assert_eq!(std::fs::read_to_string(&cfg_path).unwrap(), original);
    }

    #[test]
    fn validates_limits_against_docker_vm_and_current_memory_usage() {
        let env = ResourceEnvironment {
            host_cpus: 12,
            host_memory_bytes: Some(32 * GB),
            host_storage_available_bytes: Some(100 * GB),
            docker_cpus: Some(8),
            docker_memory_bytes: Some(16 * GB),
            docker_os: Some("Docker Desktop".into()),
        };
        let used = Some(2 * GB);

        assert!(validate_resource_limits(Some(4.0), Some(8 * GB), &env, used).is_ok());
        assert!(validate_resource_limits(None, None, &env, used).is_ok());

        let err = validate_resource_limits(Some(0.0), None, &env, used).unwrap_err();
        assert!(err.message.contains("greater than 0"), "{}", err.message);

        let err = validate_resource_limits(Some(0.005), None, &env, used).unwrap_err();
        assert!(err.message.contains("at least 0.01"), "{}", err.message);

        let err = validate_resource_limits(Some(10.0), None, &env, used).unwrap_err();
        assert!(err.message.contains("exceeds what the Docker VM has (8 CPUs)"), "{}", err.message);

        let err = validate_resource_limits(None, Some(4 * 1024 * 1024), &env, used).unwrap_err();
        assert!(err.message.contains("at least 6 MB"), "{}", err.message);

        let err = validate_resource_limits(None, Some(24 * GB), &env, used).unwrap_err();
        assert!(err.message.contains("exceeds what the Docker VM has (16 GB)"), "{}", err.message);

        let err = validate_resource_limits(None, Some(GB), &env, used).unwrap_err();
        assert!(err.message.contains("below the container's current memory usage (2 GB)"), "{}", err.message);
    }

    #[test]
    fn builds_effective_docker_update_preserving_swap_and_never_sending_zero() {
        const MB: u64 = 1024 * 1024;
        let configured = ConfiguredResourceLimits {
            cpus: Some(2.0),
            memory_bytes: Some(4 * GB),
            source: ResourceLimitSource::DevcontainerRunArgs,
            config_path: Some("/work/.devcontainer/devcontainer.json".into()),
        };

        // Container with 64 MiB memory + 32 MiB swap (96 MiB total): raising memory preserves the 32 MiB swap allowance.
        let current_with_swap = DockerContainerLimits {
            cpus: Some(0.5),
            memory_bytes: Some(64 * MB),
            memory_swap_bytes: Some((96 * MB) as i64),
        };
        let desired = LocalResourceOverride { cpus: Some(2.0), memory_bytes: Some(128 * MB) };
        let u = build_effective_update(Some(&desired), None, &current_with_swap);
        assert_eq!(u.cpus, Some(2.0));
        assert_eq!(u.memory_bytes, Some(128 * MB));
        assert_eq!(u.memory_swap_bytes, Some((160 * MB) as i64));

        // Unlimited swap (-1) stays unlimited (-1) when memory changes.
        let current_unlimited_swap =
            DockerContainerLimits { cpus: Some(2.0), memory_bytes: Some(2 * GB), memory_swap_bytes: Some(-1) };
        let mem_only = LocalResourceOverride { cpus: Some(2.0), memory_bytes: Some(4 * GB) };
        let u_unlim = build_effective_update(Some(&mem_only), None, &current_unlimited_swap);
        assert_eq!(u_unlim.cpus, None);
        assert_eq!(u_unlim.memory_bytes, Some(4 * GB));
        assert_eq!(u_unlim.memory_swap_bytes, Some(-1));

        // Unset swap (None) leaves memory_swap_bytes omitted so Docker applies its default.
        let current_no_swap = DockerContainerLimits { cpus: None, memory_bytes: None, memory_swap_bytes: None };
        let u_default = build_effective_update(Some(&desired), None, &current_no_swap);
        assert_eq!(u_default.cpus, Some(2.0));
        assert_eq!(u_default.memory_bytes, Some(128 * MB));
        assert_eq!(u_default.memory_swap_bytes, None);

        // Removing limits reverts to devcontainer.json defaults when configured (preserving swap allowance).
        let current_overridden = DockerContainerLimits {
            cpus: Some(4.0),
            memory_bytes: Some(8 * GB),
            memory_swap_bytes: Some((10 * GB) as i64),
        };
        let revert_cfg = build_effective_update(None, Some(&configured), &current_overridden);
        assert_eq!(revert_cfg.cpus, Some(2.0));
        assert_eq!(revert_cfg.memory_bytes, Some(4 * GB));
        assert_eq!(revert_cfg.memory_swap_bytes, Some((6 * GB) as i64));

        // Removing limits with no config defaults does NOT send 0; removal is reported as pending rebuild.
        let remove_all = build_effective_update(None, None, &current_with_swap);
        assert!(remove_all.is_empty());
        assert_eq!(remove_all, DockerContainerUpdate::default());
        assert_eq!(
            compute_pending_limit_removal(&current_with_swap, None, None),
            Some(PendingLimitRemoval { cpus: true, memory: true })
        );
        // When only memory is cleared back to no-config while CPU stays overridden, only memory is pending.
        let cpu_only = LocalResourceOverride { cpus: Some(2.0), memory_bytes: None };
        assert_eq!(
            compute_pending_limit_removal(&current_with_swap, Some(&cpu_only), None),
            Some(PendingLimitRemoval { cpus: false, memory: true })
        );
        // When config defaults cover both, nothing is pending rebuild.
        assert_eq!(compute_pending_limit_removal(&current_overridden, None, Some(&configured)), None);
    }

    #[test]
    fn saves_override_first_and_restores_previous_if_live_update_fails() {
        let data = tempfile::tempdir().unwrap();
        let workspace = tempfile::tempdir().unwrap();
        let prev = LocalResourceOverride { cpus: Some(2.0), memory_bytes: Some(4 * GB) };
        let next = LocalResourceOverride { cpus: Some(4.0), memory_bytes: Some(8 * GB) };
        save_override(data.path(), workspace.path(), "", Some(prev.clone())).unwrap();

        let update = DockerContainerUpdate {
            cpus: Some(4.0),
            memory_bytes: Some(8 * GB),
            memory_swap_bytes: Some((8 * GB) as i64),
        };

        let err = persist_and_apply_override(data.path(), workspace.path(), "", Some(next.clone()), &update, |_| {
            // Override is already saved on disk before the live update runs.
            assert_eq!(load_override(data.path(), workspace.path(), ""), Some(next.clone()));
            Err(IdeError::unavailable("simulated docker update failure"))
        })
        .unwrap_err();
        assert!(err.message.contains("simulated docker update failure"));
        // Previous override is restored on failure.
        assert_eq!(load_override(data.path(), workspace.path(), ""), Some(prev));

        // Removing an override when live update is empty (removal awaits rebuild) persists without calling Docker.
        let mut called = false;
        persist_and_apply_override(data.path(), workspace.path(), "", None, &DockerContainerUpdate::default(), |_| {
            called = true;
            Ok(())
        })
        .unwrap();
        assert!(!called);
        assert_eq!(load_override(data.path(), workspace.path(), ""), None);
    }
}
