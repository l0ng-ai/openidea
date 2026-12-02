//! Dev container resource requirements, effective limits, live usage and OOM reporting.
//!
//! Shared by:
//! - Desktop `Reopen in Container` pre-start `hostRequirements` checks and remote window
//!   status bar / OOM disconnect reporting (`src-tauri/src/remote_dev.rs`).
//! - Services › Docker › Dev Containers (`docker_devcontainer_status`).
//! - Built-in MCP tools (`devcontainer_status`, `devcontainer_up`).
//!
//! Configuration files (`devcontainer.json`, Docker Compose files) are strictly read-only.

use ide_core::IdeResult;
use ide_docker::{
    DockerContainer, DockerContainerLimits, DockerContainerOomState, DockerContainerStats, DockerEndpoint,
    DockerHostResources,
};
use ide_workspace::devcontainer::{
    ConfiguredResourceLimits, HostRequirements, ResourceLimitSource, format_cpus, format_memory_bytes, load_with_config,
};
use serde::{Deserialize, Serialize};
use specta::Type;
use std::path::Path;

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

/// Plain-language report when a dev container exited from the OOM killer (`OOMKilled` or exit 137).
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

/// Unified resource snapshot for a project's dev container: effective limits, read-only configured
/// limits, live usage (`docker stats`), OOM report, and `hostRequirements` check.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct DevContainerResourceStatus {
    pub config_path: Option<String>,
    pub container: Option<DevContainerContainerSummary>,
    pub limits: DockerContainerLimits,
    pub configured_limits: Option<ConfiguredResourceLimits>,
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

/// Builds a plain-language OOM report when a container exited from the OOM killer (`OOMKilled` or exit 137).
pub fn build_oom_report(
    oom: &DockerContainerOomState,
    container_limits: &DockerContainerLimits,
    configured: Option<&ConfiguredResourceLimits>,
    docker_memory_bytes: Option<u64>,
    fallback_config_path: Option<&str>,
) -> Option<DevContainerOomReport> {
    if !oom.oom_killed {
        return None;
    }
    let container_mem = container_limits.memory_bytes.or_else(|| configured.and_then(|c| c.memory_bytes));
    let (memory_limit_bytes, limit_source, config_path) = match container_mem {
        Some(bytes) => {
            let source =
                configured.filter(|c| c.memory_bytes.is_some()).map(|c| c.source).unwrap_or(ResourceLimitSource::None);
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

/// Full read-only dev container resource status: `hostRequirements`, configured limits, effective
/// Docker limits (`HostConfig`), live usage (`docker stats`), and OOM report if killed.
pub fn inspect_status(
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
    let usage = if running { target_id.and_then(|id| ide_docker::container_stats(endpoint, id).ok()) } else { None };
    let oom = inspected.as_ref().and_then(|i| {
        build_oom_report(&i.oom, &i.limits, configured_limits.as_ref(), env.docker_memory_bytes, config_path.as_deref())
    });

    Ok(DevContainerResourceStatus { config_path, container, limits, configured_limits, usage, oom, host_requirements })
}

/// Inspects a specific dev container for an OOM kill (used on unexpected remote disconnect).
pub fn inspect_container_oom(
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
    let docker_mem = if inspected.limits.memory_bytes.is_none() {
        ide_docker::host_resources(endpoint).ok().and_then(|h| h.memory_bytes)
    } else {
        None
    };
    build_oom_report(&inspected.oom, &inspected.limits, configured, docker_mem, config_path.as_deref())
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
            Some(8 * GB),
            Some("/work/.devcontainer/devcontainer.json"),
        )
        .unwrap();
        assert_eq!(report.message, "The dev container ran out of its 4 GB memory limit.");
        assert_eq!(report.limit_source, ResourceLimitSource::DevcontainerRunArgs);
        assert_eq!(report.config_path.as_deref(), Some("/work/.devcontainer/devcontainer.json"));

        // No container memory cap -> attributes to Docker VM limit while keeping devcontainer.json fallback link.
        let vm_report = build_oom_report(
            &oom_state,
            &DockerContainerLimits::default(),
            None,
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
        assert!(build_oom_report(&normal, &limits, Some(&configured), Some(8 * GB), None).is_none());
    }
}
