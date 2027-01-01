//! Services tool window › Docker (`ide-docker`) and Docker run configurations: run on the
//! project host (`Host` locally, `openidea-server` in a remote window), with SSH connections
//! tunnelled through the host's own SSH client.
use super::Channel;
use crate::Host;
use ide_command::command;
use ide_core::settings::{ContainerEngine, DockerCliSettings};
use ide_core::{CancellationToken, IdeError, IdeResult, RequestId};
use ide_docker::{
    ComposeOp, ComposeService, ContainerOp, DockerContainer, DockerContainerStats, DockerContainerStatsSample,
    DockerEndpoint, DockerEnvVar, DockerEvent, DockerImageLayer, DockerLogLine, DockerObject, DockerProcessList,
    DockerRegistry, DockerSettings, DockerSnapshot, PruneTarget,
};
use ide_ssh::Tunnel;
use std::collections::{BTreeMap, HashMap};

/// What each tunnelled connection runs on the SSH host, as the Docker CLI's `ssh://` does.
const DIAL: &str = "docker system dial-stdio";

/// Open tunnels of [`DockerEndpoint::Ssh`] connections, by SSH configuration id.
#[derive(Default)]
pub struct DockerTunnels(tokio::sync::Mutex<HashMap<String, Tunnel>>);

/// `endpoint` as docker can use it: an SSH configuration becomes the local end of a tunnel to its
/// host's daemon (opened on first use, reopened when the SSH connection dropped).
pub async fn resolve(host: &Host, endpoint: DockerEndpoint) -> IdeResult<DockerEndpoint> {
    let DockerEndpoint::Ssh { config } = endpoint else { return Ok(endpoint) };
    let id = config.trim().to_owned();
    let mut tunnels = host.docker_tunnels.0.lock().await;
    let port = match tunnels.get(&id).filter(|t| !t.is_closed()) {
        Some(t) => t.port(),
        None => {
            let session = host.ssh.session(&id).await?;
            // Fail with the reason here: a missing docker only shows as a dropped connection later.
            let probe = session.exec("docker version --format {{.Client.Version}}", None).await?;
            if !probe.success() {
                let why = String::from_utf8_lossy(&probe.stderr).trim().to_owned();
                return Err(IdeError::unavailable(format!(
                    "docker could not be run on {} over SSH{}",
                    session.label(),
                    if why.is_empty() { String::new() } else { format!(": {why}") }
                )));
            }
            let t = Tunnel::command(session, DIAL).await?;
            let port = t.port();
            tunnels.insert(id, t);
            port
        }
    };
    Ok(DockerEndpoint::Tcp { host: format!("tcp://127.0.0.1:{port}"), tls_cert_dir: None })
}

/// Closes what [`resolve`] opened for `endpoint`: an SSH configuration's tunnel, and then its SSH
/// connection unless something else (a terminal, a transfer) holds it. The next [`resolve`] opens
/// them again; other endpoints keep nothing open.
pub async fn disconnect(host: &Host, endpoint: &DockerEndpoint) {
    let DockerEndpoint::Ssh { config } = endpoint else { return };
    let id = config.trim();
    let Some(tunnel) = host.docker_tunnels.0.lock().await.remove(id) else { return };
    tunnel.close().await;
    host.ssh.release(id);
}

/// Runs a cancellable docker command (`request` → `cancel_request`) off the async workers.
async fn cancellable<T: Send + 'static>(
    host: &Host,
    request: RequestId,
    f: impl FnOnce(&CancellationToken) -> IdeResult<T> + Send + 'static,
) -> IdeResult<T> {
    let cancel = host.begin_request(request);
    let result = host.blocking(move || f(&cancel)).await;
    host.end_request(request);
    result
}

/// Closes the connection's SSH tunnel and, when nothing else uses it, its SSH connection
/// (Services › Disconnect); other endpoints keep nothing open.
#[command(trust = always)]
pub async fn docker_disconnect(host: &Host, endpoint: DockerEndpoint) -> IdeResult<()> {
    disconnect(host, &endpoint).await;
    Ok(())
}

/// Availability plus containers, images, volumes and networks.
#[command(trust = trusted)]
pub async fn docker_snapshot(host: &Host, endpoint: DockerEndpoint) -> IdeResult<DockerSnapshot> {
    let endpoint = resolve(host, endpoint).await?;
    host.blocking(move || Ok(ide_docker::snapshot(&endpoint))).await
}

#[command(trust = trusted)]
pub async fn docker_container_op(
    host: &Host,
    endpoint: DockerEndpoint,
    ids: Vec<String>,
    op: ContainerOp,
) -> IdeResult<()> {
    let endpoint = resolve(host, endpoint).await?;
    let local_data_dir = host.local_data_dir.clone();
    host.blocking(move || {
        ide_docker::container_op(&endpoint, &ids, op)?;
        if matches!(op, ContainerOp::Start | ContainerOp::Restart) {
            crate::ops::devcontainer::reapply_saved_overrides_for_containers(&local_data_dir, &endpoint, &ids);
        }
        Ok(())
    })
    .await
}

/// The containers (running or not) that carry every `label` (`key` or `key=value`).
pub(crate) async fn containers_with_labels(
    host: &Host,
    endpoint: DockerEndpoint,
    labels: Vec<String>,
) -> IdeResult<Vec<DockerContainer>> {
    let endpoint = resolve(host, endpoint).await?;
    host.blocking(move || ide_docker::containers(&endpoint, &labels)).await
}

/// The last `tail` lines of a container's log, without following it.
pub(crate) async fn log_tail(
    host: &Host,
    endpoint: DockerEndpoint,
    id: String,
    tail: u32,
    timestamps: bool,
    cancel: CancellationToken,
) -> IdeResult<Vec<DockerLogLine>> {
    let endpoint = resolve(host, endpoint).await?;
    host.blocking(move || {
        let lines = std::sync::Mutex::new(Vec::new());
        ide_docker::logs(&endpoint, &id, tail, false, timestamps, &cancel, &|batch| {
            lines.lock().unwrap_or_else(|e| e.into_inner()).extend(batch)
        })?;
        Ok(lines.into_inner().unwrap_or_else(|e| e.into_inner()))
    })
    .await
}

pub(crate) async fn stop_containers(host: &Host, endpoint: DockerEndpoint, ids: Vec<String>) -> IdeResult<()> {
    let endpoint = resolve(host, endpoint).await?;
    host.blocking(move || ide_docker::container_op(&endpoint, &ids, ContainerOp::Stop)).await
}

#[command(trust = trusted)]
pub async fn docker_remove(
    host: &Host,
    endpoint: DockerEndpoint,
    object: DockerObject,
    ids: Vec<String>,
    force: bool,
) -> IdeResult<()> {
    let endpoint = resolve(host, endpoint).await?;
    host.blocking(move || ide_docker::remove(&endpoint, object, &ids, force)).await
}

/// Creates a network or volume.
#[command(trust = trusted)]
pub async fn docker_create(host: &Host, endpoint: DockerEndpoint, object: DockerObject, name: String) -> IdeResult<()> {
    let endpoint = resolve(host, endpoint).await?;
    host.blocking(move || ide_docker::create(&endpoint, object, &name)).await
}

/// Pretty-printed `docker inspect` JSON.
#[command(trust = trusted)]
pub async fn docker_inspect(
    host: &Host,
    endpoint: DockerEndpoint,
    object: DockerObject,
    id: String,
) -> IdeResult<String> {
    let endpoint = resolve(host, endpoint).await?;
    host.blocking(move || ide_docker::inspect(&endpoint, object, &id)).await
}

/// Rebuilds a container with edited environment variables while preserving its runtime config.
/// Compose-managed containers use a temporary service override; other containers are cloned
/// under a temporary name and swapped only after startup and environment verification.
#[command(trust = trusted)]
pub async fn docker_recreate_container(
    host: &Host,
    request: RequestId,
    endpoint: DockerEndpoint,
    id: String,
    environment: Vec<DockerEnvVar>,
    on_output: Channel<String>,
) -> IdeResult<String> {
    let endpoint = resolve(host, endpoint).await?;
    cancellable(host, request, move |cancel| {
        ide_docker::recreate_container(&endpoint, &id, &environment, cancel, &|line| {
            let _ = on_output.send(line);
        })
    })
    .await
}

/// Layers of an image (`docker image history`).
#[command(trust = trusted)]
pub async fn docker_image_history(
    host: &Host,
    endpoint: DockerEndpoint,
    id: String,
) -> IdeResult<Vec<DockerImageLayer>> {
    let endpoint = resolve(host, endpoint).await?;
    host.blocking(move || ide_docker::image_history(&endpoint, &id)).await
}

/// Processes running inside a container (`docker top`).
#[command(trust = trusted)]
pub async fn docker_container_top(host: &Host, endpoint: DockerEndpoint, id: String) -> IdeResult<DockerProcessList> {
    let endpoint = resolve(host, endpoint).await?;
    host.blocking(move || ide_docker::container_top(&endpoint, &id)).await
}

/// One-shot resource usage snapshot of a running container (`docker stats --no-stream`).
#[command(trust = trusted)]
pub async fn docker_container_stats(
    host: &Host,
    endpoint: DockerEndpoint,
    id: String,
) -> IdeResult<DockerContainerStats> {
    let endpoint = resolve(host, endpoint).await?;
    host.blocking(move || ide_docker::container_stats(&endpoint, &id)).await
}

/// Streams live resource samples of a running container until it stops or the request is cancelled.
#[command(trust = trusted)]
pub async fn docker_container_stats_stream(
    host: &Host,
    request: RequestId,
    endpoint: DockerEndpoint,
    id: String,
    on_sample: Channel<DockerContainerStatsSample>,
) -> IdeResult<()> {
    let endpoint = resolve(host, endpoint).await?;
    cancellable(host, request, move |cancel| {
        ide_docker::stream_container_stats(&endpoint, &id, cancel, &|sample| {
            let _ = on_sample.send(sample);
        })
    })
    .await
}

/// Dev container resource limits, live usage (`docker stats`), `hostRequirements` and OOM state.
#[command(trust = trusted)]
pub async fn docker_devcontainer_status(
    host: &Host,
    endpoint: DockerEndpoint,
    folder: String,
    config: String,
    container_id: Option<String>,
) -> IdeResult<crate::ops::devcontainer::DevContainerResourceStatus> {
    let endpoint = resolve(host, endpoint).await?;
    let local_data_dir = host.local_data_dir.clone();
    host.blocking(move || {
        crate::ops::devcontainer::inspect_status(
            &local_data_dir,
            &endpoint,
            std::path::Path::new(&folder),
            &config,
            container_id.as_deref(),
        )
    })
    .await
}

/// Saves (or clears, when both are `None`) the per-project, per-machine local resource limit
/// override and applies any positive limit changes live via `docker update` without touching
/// `devcontainer.json` or Docker Compose files.
#[command(trust = trusted)]
#[allow(clippy::too_many_arguments)]
pub async fn docker_devcontainer_set_limits(
    host: &Host,
    endpoint: DockerEndpoint,
    folder: String,
    config: String,
    container_id: Option<String>,
    cpus: Option<f64>,
    memory_bytes: Option<u64>,
) -> IdeResult<crate::ops::devcontainer::DevContainerResourceStatus> {
    let endpoint = resolve(host, endpoint).await?;
    let local_data_dir = host.local_data_dir.clone();
    host.blocking(move || {
        crate::ops::devcontainer::set_limits(
            &local_data_dir,
            &endpoint,
            std::path::Path::new(&folder),
            &config,
            container_id.as_deref(),
            cpus,
            memory_bytes,
        )
    })
    .await
}

/// Disk usage per volume name (`docker system df -v`).
#[command(trust = trusted)]
pub async fn docker_volume_sizes(host: &Host, endpoint: DockerEndpoint) -> IdeResult<BTreeMap<String, String>> {
    let endpoint = resolve(host, endpoint).await?;
    host.blocking(move || ide_docker::volume_sizes(&endpoint)).await
}

/// Streams a container's log lines, in batches, until it stops or the request is cancelled.
#[command(trust = trusted)]
#[allow(clippy::too_many_arguments)]
pub async fn docker_logs(
    host: &Host,
    request: RequestId,
    endpoint: DockerEndpoint,
    id: String,
    tail: u32,
    follow: bool,
    timestamps: bool,
    on_lines: Channel<Vec<DockerLogLine>>,
) -> IdeResult<()> {
    let endpoint = resolve(host, endpoint).await?;
    cancellable(host, request, move |cancel| {
        ide_docker::logs(&endpoint, &id, tail, follow, timestamps, cancel, &|lines| {
            let _ = on_lines.send(lines);
        })
    })
    .await
}

/// Follows `docker events` until the daemon goes away or the request is cancelled.
#[command(trust = trusted)]
pub async fn docker_events(
    host: &Host,
    request: RequestId,
    endpoint: DockerEndpoint,
    on_event: Channel<DockerEvent>,
) -> IdeResult<()> {
    let endpoint = resolve(host, endpoint).await?;
    cancellable(host, request, move |cancel| {
        ide_docker::watch_events(&endpoint, cancel, &|e| {
            let _ = on_event.send(e);
        })
    })
    .await
}

/// `docker pull`, logging in first when a saved registry with a password serves the image.
#[command(trust = trusted)]
pub async fn docker_pull(
    host: &Host,
    request: RequestId,
    endpoint: DockerEndpoint,
    reference: String,
    platform: Option<String>,
    on_output: Channel<String>,
) -> IdeResult<()> {
    let endpoint = resolve(host, endpoint).await?;
    let data_dir = host.data_dir.clone();
    cancellable(host, request, move |cancel| {
        let auth = ide_docker::auth_for(&data_dir, &reference);
        ide_docker::pull(&endpoint, &reference, platform.as_deref(), auth.as_ref(), cancel, &|line| {
            let _ = on_output.send(line);
        })
    })
    .await
}

/// `docker push`, tagging the image as `target` first when it differs from `source`, and logging
/// in first when a saved registry with a password serves `target`.
#[command(trust = trusted)]
pub async fn docker_push(
    host: &Host,
    request: RequestId,
    endpoint: DockerEndpoint,
    source: String,
    target: String,
    on_output: Channel<String>,
) -> IdeResult<()> {
    let endpoint = resolve(host, endpoint).await?;
    let data_dir = host.data_dir.clone();
    cancellable(host, request, move |cancel| {
        let auth = ide_docker::auth_for(&data_dir, &target);
        ide_docker::push(&endpoint, &source, &target, auth.as_ref(), cancel, &|line| {
            let _ = on_output.send(line);
        })
    })
    .await
}

#[command(trust = trusted)]
pub async fn docker_prune(
    host: &Host,
    request: RequestId,
    endpoint: DockerEndpoint,
    target: PruneTarget,
    on_output: Channel<String>,
) -> IdeResult<()> {
    let endpoint = resolve(host, endpoint).await?;
    cancellable(host, request, move |cancel| {
        ide_docker::prune(&endpoint, target, cancel, &|line| {
            let _ = on_output.send(line);
        })
    })
    .await
}

/// `docker compose` start / stop / restart / down of a project found through labels.
#[command(trust = trusted)]
#[allow(clippy::too_many_arguments)]
pub async fn docker_compose_op(
    host: &Host,
    request: RequestId,
    endpoint: DockerEndpoint,
    project: String,
    files: Vec<String>,
    working_dir: Option<String>,
    op: ComposeOp,
    on_output: Channel<String>,
) -> IdeResult<()> {
    let endpoint = resolve(host, endpoint).await?;
    cancellable(host, request, move |cancel| {
        ide_docker::compose_op(&endpoint, &project, &files, working_dir.as_deref(), op, cancel, &|line| {
            let _ = on_output.send(line);
        })
    })
    .await
}

/// Runs a Compose service in `replicas` containers.
#[command(trust = trusted)]
pub async fn docker_compose_scale(
    host: &Host,
    request: RequestId,
    endpoint: DockerEndpoint,
    service: ComposeService,
    replicas: u32,
    on_output: Channel<String>,
) -> IdeResult<()> {
    let endpoint = resolve(host, endpoint).await?;
    cancellable(host, request, move |cancel| {
        ide_docker::compose_scale(&endpoint, &service, replicas, cancel, &|line| {
            let _ = on_output.send(line);
        })
    })
    .await
}

/// Settings › Docker, on this host. Starts no program.
#[command(trust = always)]
pub async fn docker_detect(host: &Host, engine: ContainerEngine) -> IdeResult<ide_docker::DockerDetection> {
    let saved = host.global_settings.read_effective(|s| s.docker.clone());
    host.blocking(move || Ok(ide_docker::detect(engine, &saved))).await
}

/// Settings › Docker › Test, on a choice that is not saved yet.
#[command(trust = outside_restricted)]
pub async fn docker_test(host: &Host, window: &str, settings: DockerCliSettings) -> IdeResult<String> {
    host.require_trust_if_project(window)?;
    host.blocking(move || ide_docker::test_cli(&settings)).await
}

/// Docker connections and registries of the project host.
#[command(trust = always)]
pub async fn docker_settings(host: &Host) -> IdeResult<DockerSettings> {
    let data_dir = host.data_dir.clone();
    host.blocking(move || Ok(ide_docker::load_settings(&data_dir))).await
}

#[command(trust = always)]
pub async fn docker_save_settings(host: &Host, settings: DockerSettings) -> IdeResult<()> {
    let data_dir = host.data_dir.clone();
    host.blocking(move || ide_docker::save_settings(&data_dir, &settings)).await
}

/// Saves (`None`: forgets) a registry's password.
#[command(trust = always)]
pub async fn docker_set_registry_password(host: &Host, id: String, password: Option<String>) -> IdeResult<()> {
    let data_dir = host.data_dir.clone();
    host.blocking(move || ide_docker::set_registry_password(&data_dir, &id, password.as_deref())).await
}

/// Tests `registry`: with a username, logs in with `password` (else the saved one) through
/// `endpoint`'s daemon; with an empty username, checks anonymous `/v2/` access and otherwise
/// runs `docker login <registry>` with the Docker CLI's own configuration through the selected
/// connection. Cancellable via `request`.
#[command(trust = trusted)]
pub async fn docker_registry_login(
    host: &Host,
    request: RequestId,
    endpoint: DockerEndpoint,
    registry: DockerRegistry,
    password: Option<String>,
) -> IdeResult<String> {
    let endpoint = resolve(host, endpoint).await?;
    if registry.username.trim().is_empty() {
        return cancellable(host, request, move |cancel| {
            ide_docker::test_registry_connection_cancellable(&endpoint, &registry.address, "", None, cancel)
        })
        .await;
    }
    let data_dir = host.data_dir.clone();
    cancellable(host, request, move |cancel| {
        let password = password
            .or_else(|| ide_docker::registry_password(&data_dir, &registry.id))
            .ok_or_else(|| IdeError::invalid("enter the registry password"))?;
        ide_docker::test_registry_connection_cancellable(
            &endpoint,
            &registry.address,
            &registry.username,
            Some(&password),
            cancel,
        )
    })
    .await
}

/// Environment for a Docker run configuration's command line: selects `endpoint`'s
/// daemon and puts the docker executable on `PATH`.
#[command(trust = always)]
pub async fn docker_run_env(host: &Host, endpoint: DockerEndpoint) -> IdeResult<BTreeMap<String, String>> {
    // A remote project gets them from the server, since its run configurations start on the remote host.
    endpoint.validate()?;
    let endpoint = resolve(host, endpoint).await?;
    host.blocking(move || ide_docker::run_env(&endpoint)).await
}

ide_command::domain!(
    docker:
    docker_compose_op,
    docker_compose_scale,
    docker_container_op,
    docker_container_stats,
    docker_container_stats_stream,
    docker_container_top,
    docker_create,
    docker_devcontainer_set_limits,
    docker_devcontainer_status,
    docker_detect,
    docker_disconnect,
    docker_events,
    docker_image_history,
    docker_inspect,
    docker_logs,
    docker_prune,
    docker_pull,
    docker_push,
    docker_recreate_container,
    docker_registry_login,
    docker_remove,
    docker_run_env,
    docker_save_settings,
    docker_set_registry_password,
    docker_settings,
    docker_snapshot,
    docker_test,
    docker_volume_sizes,
);
