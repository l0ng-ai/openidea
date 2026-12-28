//! Docker for the Services tool window, driven through the `docker` CLI (like git
//! is driven through its CLI): listing with `--format '{{json .}}'`, container
//! lifecycle, logs and `docker events` streams, pulls and prunes.
//!
//! Every function blocks; callers run them off the UI / command threads.

mod connection;
mod engine;
mod model;
mod process;
mod registry;

pub use connection::*;
pub use model::*;
pub use registry::*;

use ide_core::{CancellationToken, IdeError, IdeResult};
use process::Stream;
use serde::{Deserialize, Serialize};
use specta::Type;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Condvar, Mutex, OnceLock};
use std::time::Duration;

/// Listing and lifecycle commands normally answer in well under a second; a
/// wedged daemon must not keep a worker thread forever.
const QUICK: Duration = Duration::from_secs(20);
/// Stop / restart wait for the container's grace period (10 s by default).
const LIFECYCLE: Duration = Duration::from_secs(90);

/// Locates the docker executable. GUI apps on macOS start with a minimal `PATH`, so
/// the login/reloaded `PATH` and usual install locations are probed after the lookup.
/// Only a found path is cached, so installing Docker while the backend runs is picked up.
pub fn docker_executable() -> Option<PathBuf> {
    if let Some(explicit) = ide_core::process::host_var_os("OPENIDEA_DOCKER").map(PathBuf::from).filter(|p| p.is_file())
    {
        return Some(explicit);
    }
    static DOCKER: OnceLock<PathBuf> = OnceLock::new();
    if let Some(cached) = DOCKER.get().filter(|p| p.is_file()) {
        return Some(cached.clone());
    }
    let found = ide_core::process::host_var_os("PATH")
        .and_then(|path| which::which_in("docker", Some(path), ".").ok())
        .or_else(|| which::which("docker").ok())
        .or_else(|| {
            let home = ide_core::process::host_var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" })
                .filter(|h| !h.is_empty())
                .map(PathBuf::from);
            let mut candidates: Vec<PathBuf> = if cfg!(windows) {
                vec![PathBuf::from(r"C:\Program Files\Docker\Docker\resources\bin\docker.exe")]
            } else {
                [
                    "/usr/local/bin/docker",
                    "/opt/homebrew/bin/docker",
                    "/Applications/Docker.app/Contents/Resources/bin/docker",
                    "/usr/bin/docker",
                    "/snap/bin/docker",
                ]
                .iter()
                .map(PathBuf::from)
                .collect()
            };
            if let Some(home) = home.filter(|_| !cfg!(windows)) {
                candidates.push(home.join(".orbstack/bin/docker"));
                candidates.push(home.join(".rd/bin/docker"));
                candidates.push(home.join(".docker/bin/docker"));
            }
            candidates.into_iter().find(|p| p.is_file())
        });
    if let Some(ref path) = found {
        let _ = DOCKER.set(path.clone());
    }
    found
}

/// Environment for docker command lines a run configuration launches: the endpoint's
/// variables plus a `PATH` that starts with docker's directory (GUI apps on macOS
/// lack the usual install locations), so `docker` / `docker compose` resolve.
pub fn run_env(ep: &DockerEndpoint) -> std::collections::BTreeMap<String, String> {
    let mut env = ep.env_vars();
    if let Some(dir) = docker_executable().as_deref().and_then(Path::parent) {
        let current = ide_core::process::host_var_os("PATH").unwrap_or_default();
        let mut dirs: Vec<PathBuf> = vec![dir.to_path_buf()];
        dirs.extend(std::env::split_paths(&current).filter(|d| d != dir));
        if let Ok(path) = std::env::join_paths(dirs) {
            env.insert("PATH".into(), path.to_string_lossy().into_owned());
        }
    }
    env
}

fn binary() -> IdeResult<PathBuf> {
    docker_executable()
        .ok_or_else(|| IdeError::unavailable("docker executable not found; install Docker and make sure it is on PATH"))
}

fn command(ep: &DockerEndpoint, args: &[&str]) -> IdeResult<Command> {
    let mut cmd = Command::new(binary()?);
    ep.apply(&mut cmd);
    cmd.args(args).env("DOCKER_CLI_HINTS", "false").env("NO_COLOR", "1");
    tracing::debug!(?args, "docker");
    Ok(cmd)
}

/// Runs a docker command, mapping a non-zero exit to an error with docker's message.
fn run(ep: &DockerEndpoint, args: &[&str], timeout: Duration) -> IdeResult<String> {
    let out = process::run(command(ep, args)?, timeout, None)?;
    if out.success { Ok(out.stdout) } else { Err(failure(args, &out.stderr, &out.stdout)) }
}

fn failure(args: &[&str], stderr: &str, stdout: &str) -> IdeError {
    let msg = [stderr, stdout].iter().map(|s| s.trim()).find(|s| !s.is_empty()).unwrap_or_default();
    let msg = msg.strip_prefix("Error response from daemon: ").unwrap_or(msg).to_owned();
    let msg = if msg.is_empty() { format!("docker {} failed", args.first().copied().unwrap_or_default()) } else { msg };
    let lower = msg.to_ascii_lowercase();
    if lower.contains("no such") || lower.contains("not found") {
        IdeError::not_found(msg)
    } else if lower.contains("cannot connect to the docker daemon") || lower.contains("is the docker daemon running") {
        IdeError::unavailable(msg)
    } else {
        IdeError::internal(msg)
    }
}

/// Runs `docker` with `args` (a `ps` command) and lists its containers. Docker before 20.10
/// rejects a template naming `State`, so it is asked again without it.
fn list_containers(ep: &DockerEndpoint, args: &[&str]) -> IdeResult<Vec<DockerContainer>> {
    let list = |format: &str| run(ep, &[args, &["--format", format]].concat(), QUICK);
    let out = match list(PS_FORMAT) {
        Err(e) if model::rejects_state_field(&e.message) => list(&model::ps_format_without_state()),
        out => out,
    }?;
    Ok(parse_containers(&out))
}

/// Whether docker can be used right now.
pub fn availability(ep: &DockerEndpoint) -> DockerAvailability {
    if docker_executable().is_none()
        && let Some(available) = engine::availability(ep, Duration::from_secs(15))
    {
        return available;
    }
    let Ok(cmd) = command(ep, &["version", "--format", "{{json .}}"]) else {
        return DockerAvailability::NotInstalled;
    };
    match process::run(cmd, Duration::from_secs(15), None) {
        Ok(out) => parse_version(&out.stdout, &out.stderr, out.success),
        Err(e) => DockerAvailability::DaemonDown { message: e.message, context: None },
    }
}

/// Availability plus containers, images, volumes and networks (listed in parallel).
pub fn snapshot(ep: &DockerEndpoint) -> DockerSnapshot {
    if docker_executable().is_none()
        && let Some(listed) = engine::snapshot(ep, QUICK)
    {
        return listed;
    }
    let availability = availability(ep);
    let executable = docker_executable().map(|p| ide_core::ipc_path::to_ipc(&p));
    let mut snap = DockerSnapshot {
        availability,
        executable,
        containers: Vec::new(),
        images: Vec::new(),
        volumes: Vec::new(),
        networks: Vec::new(),
        errors: Vec::new(),
        global_args: ep.global_args(),
    };
    if !matches!(snap.availability, DockerAvailability::Ready { .. }) {
        return snap;
    }
    const FMT: &str = "{{json .}}";
    let (containers, images, volumes, networks) = std::thread::scope(|s| {
        let c = s.spawn(|| list_containers(ep, &["ps", "--all", "--no-trunc"]));
        let i = s.spawn(|| run(ep, &["image", "ls", "--no-trunc", "--format", FMT], QUICK));
        let v = s.spawn(|| run(ep, &["volume", "ls", "--format", FMT], QUICK));
        let n = s.spawn(|| run(ep, &["network", "ls", "--no-trunc", "--format", FMT], QUICK));
        fn join<T>(h: std::thread::ScopedJoinHandle<'_, IdeResult<T>>) -> IdeResult<T> {
            h.join().unwrap_or_else(|_| Err(IdeError::internal("docker listing panicked")))
        }
        (join(c), join(i), join(v), join(n))
    });
    match containers {
        Ok(containers) => snap.containers = containers,
        Err(e) => snap.errors.push(format!("Containers: {}", e.message)),
    }
    let mut take = |r: IdeResult<String>, what: &str| match r {
        Ok(text) => Some(text),
        Err(e) => {
            snap.errors.push(format!("{what}: {}", e.message));
            None
        }
    };
    if let Some(t) = take(images, "Images") {
        snap.images = parse_images(&t);
    }
    if let Some(t) = take(volumes, "Volumes") {
        snap.volumes = parse_volumes(&t);
    }
    if let Some(t) = take(networks, "Networks") {
        snap.networks = parse_networks(&t);
    }
    snap
}

/// The containers (running or not) that carry every label in `labels`, each `key=value` (or
/// just `key`): `docker ps --all --filter label=…`.
pub fn containers(ep: &DockerEndpoint, labels: &[String]) -> IdeResult<Vec<DockerContainer>> {
    if docker_executable().is_none()
        && let Some(listed) = engine::containers(ep, QUICK)
    {
        let has = |c: &DockerContainer, label: &String| match label.split_once('=') {
            Some((key, value)) => c.labels.get(key).is_some_and(|v| v == value),
            None => c.labels.contains_key(label),
        };
        return listed.map(|all| all.into_iter().filter(|c| labels.iter().all(|l| has(c, l))).collect());
    }
    let filters: Vec<String> = labels.iter().flat_map(|l| ["--filter".to_owned(), format!("label={l}")]).collect();
    let mut args: Vec<&str> = vec!["ps", "--all", "--no-trunc"];
    args.extend(filters.iter().map(String::as_str));
    list_containers(ep, &args)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum ContainerOp {
    Start,
    Stop,
    Restart,
    Pause,
    Unpause,
    Kill,
}

impl ContainerOp {
    fn verb(self) -> &'static str {
        match self {
            Self::Start => "start",
            Self::Stop => "stop",
            Self::Restart => "restart",
            Self::Pause => "pause",
            Self::Unpause => "unpause",
            Self::Kill => "kill",
        }
    }
}

/// Starts / stops / … the containers `ids`.
pub fn container_op(ep: &DockerEndpoint, ids: &[String], op: ContainerOp) -> IdeResult<()> {
    if ids.is_empty() {
        return Ok(());
    }
    if docker_executable().is_none()
        && let Some(ran) = engine::container_op(ep, ids, op, LIFECYCLE)
    {
        return ran;
    }
    let mut args = vec!["container", op.verb()];
    args.extend(ids.iter().map(String::as_str));
    run(ep, &args, LIFECYCLE).map(drop)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum DockerObject {
    Container,
    Image,
    Volume,
    Network,
}

impl DockerObject {
    fn noun(self) -> &'static str {
        match self {
            Self::Container => "container",
            Self::Image => "image",
            Self::Volume => "volume",
            Self::Network => "network",
        }
    }
}

/// `docker <object> rm` (`force`: stop running containers / untag used images first).
pub fn remove(ep: &DockerEndpoint, object: DockerObject, ids: &[String], force: bool) -> IdeResult<()> {
    if ids.is_empty() {
        return Ok(());
    }
    if docker_executable().is_none()
        && let Some(ran) = engine::remove(ep, object, ids, force, LIFECYCLE)
    {
        return ran;
    }
    let mut args = vec![object.noun(), "rm"];
    if force && matches!(object, DockerObject::Container | DockerObject::Image | DockerObject::Volume) {
        args.push("--force");
    }
    args.extend(ids.iter().map(String::as_str));
    run(ep, &args, LIFECYCLE).map(drop)
}

/// `docker inspect` of one object, pretty-printed.
pub fn inspect(ep: &DockerEndpoint, object: DockerObject, id: &str) -> IdeResult<String> {
    if docker_executable().is_none()
        && let Some(inspected) = engine::inspect(ep, object, id, QUICK)
    {
        return inspected;
    }
    let out = run(ep, &["inspect", "--type", object.noun(), id], QUICK)?;
    match serde_json::from_str::<serde_json::Value>(&out) {
        // A one-element array for a single id: show the object itself.
        Ok(serde_json::Value::Array(mut items)) if items.len() == 1 => {
            Ok(serde_json::to_string_pretty(&items.remove(0)).unwrap_or(out))
        }
        Ok(v) => Ok(serde_json::to_string_pretty(&v).unwrap_or(out)),
        Err(_) => Ok(out),
    }
}

fn check_id(id: &str) -> IdeResult<&str> {
    let id = id.trim();
    if id.is_empty() || id.starts_with('-') { Err(IdeError::invalid("invalid Docker identifier")) } else { Ok(id) }
}

/// `docker image history --no-trunc --format '{{json .}}'` of one image.
pub fn image_history(ep: &DockerEndpoint, id: &str) -> IdeResult<Vec<DockerImageLayer>> {
    let id = check_id(id)?;
    if docker_executable().is_none()
        && let Some(layers) = engine::image_history(ep, id, QUICK)
    {
        return layers;
    }
    let out = run(ep, &["image", "history", "--no-trunc", "--format", "{{json .}}", id], QUICK)?;
    Ok(parse_image_history(&out))
}

/// `docker top <id>` of a running container.
pub fn container_top(ep: &DockerEndpoint, id: &str) -> IdeResult<DockerProcessList> {
    let id = check_id(id)?;
    if docker_executable().is_none()
        && let Some(processes) = engine::container_top(ep, id, QUICK)
    {
        return processes;
    }
    let out = run(ep, &["top", id], QUICK)?;
    Ok(parse_container_top(&out))
}

/// `docker stats --no-stream --no-trunc --format '{{json .}}' <id>` of a running container.
pub fn container_stats(ep: &DockerEndpoint, id: &str) -> IdeResult<DockerContainerStats> {
    let id = check_id(id)?;
    let out = run(ep, &["stats", "--no-stream", "--no-trunc", "--format", "{{json .}}", id], QUICK)?;
    parse_container_stats(&out).ok_or_else(|| IdeError::not_found("no container stats returned"))
}

fn unix_now_ms() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

/// Resolves `ep` to a direct Docker Engine API socket/TCP address when reachable
/// without TLS or named pipes, including `Default`/`Context` daemons such as
/// Docker Desktop (`desktop-linux`), OrbStack, or Colima.
fn resolve_engine_address(ep: &DockerEndpoint) -> Option<engine::Address> {
    if std::env::var_os("OPENIDEA_DOCKER").is_some() {
        return None;
    }
    match ep {
        DockerEndpoint::Socket { .. } | DockerEndpoint::Tcp { .. } => engine::address(ep),
        DockerEndpoint::Default => {
            if docker_executable().is_none() {
                return engine::address(ep);
            }
            let url = default_daemon_url(
                ide_core::process::host_var_os("DOCKER_CONTEXT").as_deref().and_then(|v| v.to_str()),
                ide_core::process::host_var_os("DOCKER_HOST").as_deref().and_then(|v| v.to_str()),
                |name| context_host(&DockerEndpoint::Default, name),
            )
            .ok()?;
            engine::address_from_url(&url).or_else(|| engine::address(ep))
        }
        DockerEndpoint::Context { name } => {
            let url = context_host(&DockerEndpoint::Default, Some(name.trim())).ok()?;
            engine::address_from_url(&url)
        }
        DockerEndpoint::Ssh { .. } => None,
    }
}

/// Streams live resource samples for running container `id` until it stops or `cancel` fires.
/// Prefers the direct Engine HTTP API (`GET /containers/{id}/stats?stream=true`) for exact
/// byte counters with zero CLI process overhead; falls back to streaming `docker stats`.
pub fn stream_container_stats(
    ep: &DockerEndpoint,
    id: &str,
    cancel: &CancellationToken,
    on_sample: &dyn Fn(DockerContainerStatsSample),
) -> IdeResult<()> {
    let id = check_id(id)?;
    if let Some(addr) = resolve_engine_address(ep) {
        let emitted = std::cell::Cell::new(false);
        let res = engine::container_stats_stream(&addr, id, QUICK, cancel, &|sample| {
            emitted.set(true);
            on_sample(sample);
        });
        match res {
            Ok(()) => return Ok(()),
            // If cancelled, or samples already streamed, or CLI is absent, propagate directly.
            Err(e) if cancel.is_cancelled() || emitted.get() || docker_executable().is_none() => return Err(e),
            Err(e) => {
                tracing::debug!("direct Docker stats stream unavailable, falling back to CLI: {}", e.message);
            }
        }
    }
    let args = ["stats", "--no-trunc", "--format", "{{json .}}", id];
    let (ok, stderr) = process::stream(command(ep, &args)?, cancel, &mut |stream, line| {
        if stream == Stream::Stdout
            && let Some(sample) = parse_cli_stats_sample(&line, unix_now_ms())
        {
            on_sample(sample);
        }
    })?;
    if ok { Ok(()) } else { Err(failure(&args, &stderr.join("\n"), "")) }
}

/// CPU and memory capacity of the Docker daemon / VM (`docker info`).
pub fn host_resources(ep: &DockerEndpoint) -> IdeResult<DockerHostResources> {
    if docker_executable().is_none()
        && let Some(res) = engine::info(ep, QUICK)
    {
        return res;
    }
    let out = run(ep, &["info", "--format", INFO_FORMAT], QUICK)?;
    parse_info(&out).ok_or_else(|| IdeError::internal("docker info did not return JSON"))
}

/// Resource limits (`HostConfig`), OOM state (`State`) and labels of container `id`.
pub fn container_resource_inspect(ep: &DockerEndpoint, id: &str) -> IdeResult<DockerContainerResourceInspect> {
    let id = check_id(id)?;
    let out = inspect(ep, DockerObject::Container, id)?;
    parse_container_resource_inspect(&out).ok_or_else(|| IdeError::internal("docker inspect did not return JSON"))
}

/// Finds the dev container matching local `folder` (and optional `config_path`).
pub fn find_devcontainer(
    ep: &DockerEndpoint,
    folder: &Path,
    config_path: Option<&Path>,
) -> IdeResult<Option<DockerContainer>> {
    let containers = if docker_executable().is_none()
        && let Some(list) = engine::containers(ep, QUICK)
    {
        list?
    } else {
        list_containers(ep, &["ps", "--all", "--no-trunc"])?
    };
    Ok(find_devcontainer_in(&containers, folder, config_path))
}

fn format_update_cpus(cpus: f64) -> String {
    let s = format!("{cpus:.4}");
    s.trim_end_matches('0').trim_end_matches('.').to_owned()
}

/// Builds the CLI arguments for `docker update` for container `id`.
///
/// Only positive CPU and memory limits are emitted because Docker cannot clear an existing
/// limit on a running container (passing `0` succeeds without removing the limit).
pub fn update_args(id: &str, update: &DockerContainerUpdate) -> Vec<String> {
    let mut args = vec!["update".to_owned()];
    if let Some(cpus) = update.cpus.filter(|c| c.is_finite() && *c > 0.0) {
        args.push("--cpus".to_owned());
        args.push(format_update_cpus(cpus));
    }
    if let Some(mem) = update.memory_bytes.filter(|&m| m > 0) {
        args.push("--memory".to_owned());
        args.push(mem.to_string());
        if let Some(swap) = update.memory_swap_bytes.filter(|&s| s == -1 || s > 0) {
            args.push("--memory-swap".to_owned());
            args.push(swap.to_string());
        }
    }
    args.push(id.to_owned());
    args
}

/// Applies live positive CPU / memory limits to a container via `docker update` (or Engine API).
pub fn update_container_resources(ep: &DockerEndpoint, id: &str, update: &DockerContainerUpdate) -> IdeResult<()> {
    let id = check_id(id)?;
    if update.is_empty() {
        return Ok(());
    }
    if docker_executable().is_none()
        && let Some(ran) = engine::update_container_resources(ep, id, update, QUICK)
    {
        return ran;
    }
    let owned = update_args(id, update);
    let refs: Vec<&str> = owned.iter().map(String::as_str).collect();
    run(ep, &refs, QUICK).map(drop)
}

/// Per-volume disk usage (`docker system df -v --format '{{json .Volumes}}'`).
pub fn volume_sizes(ep: &DockerEndpoint) -> IdeResult<std::collections::BTreeMap<String, String>> {
    if docker_executable().is_none()
        && let Some(sizes) = engine::volume_sizes(ep, QUICK)
    {
        return sizes;
    }
    let out = run(ep, &["system", "df", "-v", "--format", "{{json .Volumes}}"], QUICK)?;
    Ok(parse_volume_sizes(&out))
}

/// How long log lines collect before they are handed on together.
const LOG_BATCH: Duration = Duration::from_millis(30);

/// Streams a container's logs (`tail` last lines, then follows while `follow`)
/// until it ends or `cancel` fires. Lines arrive in batches, at most one per
/// [`LOG_BATCH`]: a webview delivers each IPC message on its own, so a message
/// per line made a 1000-line tail take tens of seconds on Windows.
pub fn logs(
    ep: &DockerEndpoint,
    id: &str,
    tail: u32,
    follow: bool,
    timestamps: bool,
    cancel: &CancellationToken,
    on_lines: &(dyn Fn(Vec<DockerLogLine>) + Sync),
) -> IdeResult<()> {
    batched(LOG_BATCH, on_lines, |on_line| stream_logs(ep, id, tail, follow, timestamps, cancel, on_line))
}

/// Runs `produce` with a per-item callback and hands the items to `emit` in order,
/// collected over `every`, from a second thread so a quiet stream still flushes.
fn batched<T: Send, R>(every: Duration, emit: &(dyn Fn(Vec<T>) + Sync), produce: impl FnOnce(&dyn Fn(T)) -> R) -> R {
    let pending = Mutex::new(Vec::new());
    let finished = (Mutex::new(false), Condvar::new());
    let flush = || {
        let items = std::mem::take(&mut *pending.lock().unwrap_or_else(|e| e.into_inner()));
        if !items.is_empty() {
            emit(items);
        }
    };
    std::thread::scope(|scope| {
        scope.spawn(|| {
            let (done, wake) = &finished;
            let mut stop = done.lock().unwrap_or_else(|e| e.into_inner());
            loop {
                stop = wake.wait_timeout(stop, every).unwrap_or_else(|e| e.into_inner()).0;
                flush();
                if *stop {
                    break;
                }
            }
        });
        let result = produce(&|item| pending.lock().unwrap_or_else(|e| e.into_inner()).push(item));
        *finished.0.lock().unwrap_or_else(|e| e.into_inner()) = true;
        finished.1.notify_one();
        result
    })
}

fn stream_logs(
    ep: &DockerEndpoint,
    id: &str,
    tail: u32,
    follow: bool,
    timestamps: bool,
    cancel: &CancellationToken,
    on_line: &dyn Fn(DockerLogLine),
) -> IdeResult<()> {
    if docker_executable().is_none()
        && let Some(streamed) = engine::logs(ep, id, tail, follow, timestamps, QUICK, cancel, on_line)
    {
        return streamed;
    }
    let tail = tail.to_string();
    let mut args = vec!["logs", "--tail", &tail];
    if follow {
        args.push("--follow");
    }
    if timestamps {
        args.push("--timestamps");
    }
    args.push(id);
    let (ok, stderr) = process::stream(command(ep, &args)?, cancel, &mut |stream, text| {
        on_line(DockerLogLine { stderr: stream == Stream::Stderr, text })
    })?;
    if ok { Ok(()) } else { Err(failure(&args, &stderr.join("\n"), "")) }
}

/// Follows `docker events` until it ends (daemon gone) or `cancel` fires.
pub fn watch_events(ep: &DockerEndpoint, cancel: &CancellationToken, on_event: &dyn Fn(DockerEvent)) -> IdeResult<()> {
    let args = ["events", "--format", "{{json .}}"];
    let (ok, stderr) = process::stream(command(ep, &args)?, cancel, &mut |stream, line| {
        if stream == Stream::Stdout
            && let Some(e) = parse_event(&line)
        {
            on_event(e);
        }
    })?;
    if ok { Ok(()) } else { Err(failure(&args, &stderr.join("\n"), "")) }
}

/// Runs a long docker command (pull, prune, compose…), streaming its output lines.
fn run_streaming(
    ep: &DockerEndpoint,
    config: Option<&Path>,
    args: &[&str],
    cancel: &CancellationToken,
    on_output: &dyn Fn(String),
) -> IdeResult<()> {
    on_output(format!("docker {}", args.join(" ")));
    let mut cmd = command(ep, args)?;
    if let Some(dir) = config {
        cmd.env("DOCKER_CONFIG", dir);
    }
    let (ok, stderr) = process::stream(cmd, cancel, &mut |_, line| {
        if !line.trim().is_empty() {
            on_output(line);
        }
    })?;
    if ok { Ok(()) } else { Err(failure(args, &stderr.join("\n"), "")) }
}

/// `docker pull <reference>`; with `auth` it logs in to the registry first, in a
/// throwaway config directory (the user's docker config stays untouched).
pub fn pull(
    ep: &DockerEndpoint,
    reference: &str,
    platform: Option<&str>,
    auth: Option<&RegistryAuth>,
    cancel: &CancellationToken,
    on_output: &dyn Fn(String),
) -> IdeResult<()> {
    let reference = reference.trim();
    if reference.is_empty() || reference.starts_with('-') {
        return Err(IdeError::invalid("enter an image name, e.g. postgres:16"));
    }
    let platform = platform.map(|p| format!("--platform={p}"));
    let args: Vec<&str> = ["pull"].into_iter().chain(platform.as_deref()).chain([reference]).collect();
    let Some(auth) = auth else { return run_streaming(ep, None, &args, cancel, on_output) };
    let config = TempConfig::new()?;
    on_output(format!("Logging in to {} as {}", auth.address, auth.username));
    login_in(ep, &config.dir, auth, Some(cancel))?;
    run_streaming(ep, Some(&config.dir), &args, cancel, on_output)
}

/// `docker push <target>`, tagging `source` as `target` first when they differ (IDEA's Push
/// Image with another repository or tag); with `auth` it logs in to the registry first, in a
/// throwaway config directory.
pub fn push(
    ep: &DockerEndpoint,
    source: &str,
    target: &str,
    auth: Option<&RegistryAuth>,
    cancel: &CancellationToken,
    on_output: &dyn Fn(String),
) -> IdeResult<()> {
    let (source, target) = (source.trim(), target.trim());
    if target.is_empty() || target.starts_with('-') || source.starts_with('-') {
        return Err(IdeError::invalid("enter the image to push, e.g. registry.example.com/team/app:1.0"));
    }
    if !source.is_empty() && source != target {
        run_streaming(ep, None, &["tag", source, target], cancel, on_output)?;
    }
    let Some(auth) = auth else { return run_streaming(ep, None, &["push", target], cancel, on_output) };
    let config = TempConfig::new()?;
    on_output(format!("Logging in to {} as {}", auth.address, auth.username));
    login_in(ep, &config.dir, auth, Some(cancel))?;
    run_streaming(ep, Some(&config.dir), &["push", target], cancel, on_output)
}

/// `docker login` with `auth`; returns docker's answer (`Login Succeeded`). Nothing is
/// stored in the user's docker config.
pub fn login(ep: &DockerEndpoint, auth: &RegistryAuth) -> IdeResult<String> {
    let config = TempConfig::new()?;
    login_in(ep, &config.dir, auth, None)
}

/// [`login`] with a cancellation signal (stops the docker CLI child when cancelled).
pub fn login_cancellable(ep: &DockerEndpoint, auth: &RegistryAuth, cancel: &CancellationToken) -> IdeResult<String> {
    let config = TempConfig::new()?;
    login_in(ep, &config.dir, auth, Some(cancel))
}

fn login_in(
    ep: &DockerEndpoint,
    config: &Path,
    auth: &RegistryAuth,
    cancel: Option<&CancellationToken>,
) -> IdeResult<String> {
    let host = registry_host(&auth.address);
    let user = auth.username.trim();
    if host.is_empty() || host.starts_with('-') || user.is_empty() || user.starts_with('-') {
        return Err(IdeError::invalid("the registry needs an address and a username"));
    }
    let mut args = vec!["login", "--username", user, "--password-stdin"];
    // Docker Hub is the CLI's default server.
    if host != "docker.io" {
        args.push(&host);
    }
    let mut cmd = command(ep, &args)?;
    cmd.env("DOCKER_CONFIG", config);
    let out = process::run_with_input(cmd, QUICK, cancel, Some(&auth.password))?;
    if out.success {
        Ok(out.stdout.lines().map(str::trim).rfind(|l| !l.is_empty()).unwrap_or("Login Succeeded").to_owned())
    } else {
        Err(failure(&args, &out.stderr, &out.stdout))
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum PruneTarget {
    Containers,
    /// Dangling images only.
    Images,
    /// Every image no container uses.
    AllImages,
    Volumes,
    Networks,
    /// Stopped containers, unused networks, dangling images and build cache.
    System,
}

/// `docker <object> prune --force`.
pub fn prune(
    ep: &DockerEndpoint,
    target: PruneTarget,
    cancel: &CancellationToken,
    on_output: &dyn Fn(String),
) -> IdeResult<()> {
    let args: &[&str] = match target {
        PruneTarget::Containers => &["container", "prune", "--force"],
        PruneTarget::Images => &["image", "prune", "--force"],
        PruneTarget::AllImages => &["image", "prune", "--all", "--force"],
        PruneTarget::Volumes => &["volume", "prune", "--force"],
        PruneTarget::Networks => &["network", "prune", "--force"],
        PruneTarget::System => &["system", "prune", "--force"],
    };
    run_streaming(ep, None, args, cancel, on_output)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub enum ComposeOp {
    Start,
    Stop,
    Restart,
    /// Stops and removes the project's containers and networks.
    Down,
}

/// Runs `docker compose -p <project> <op>` for a project found through container
/// labels. `files` / `working_dir` (from the labels too) are passed when they still
/// exist, so commands that need the model keep working.
pub fn compose_op(
    ep: &DockerEndpoint,
    project: &str,
    files: &[String],
    working_dir: Option<&str>,
    op: ComposeOp,
    cancel: &CancellationToken,
    on_output: &dyn Fn(String),
) -> IdeResult<()> {
    let mut args: Vec<&str> = vec!["compose", "--project-name", project];
    let existing: Vec<&String> = files.iter().filter(|f| Path::new(f).is_file()).collect();
    if !existing.is_empty() && existing.len() == files.len() {
        for f in existing {
            args.push("--file");
            args.push(f);
        }
        if let Some(dir) = working_dir.filter(|d| Path::new(d).is_dir()) {
            args.push("--project-directory");
            args.push(dir);
        }
    }
    args.push(match op {
        ComposeOp::Start => "start",
        ComposeOp::Stop => "stop",
        ComposeOp::Restart => "restart",
        ComposeOp::Down => "down",
    });
    run_streaming(ep, None, &args, cancel, on_output)
}

/// A service of a Compose project, as the labels of one of its containers describe it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct ComposeService {
    pub project: String,
    pub service: String,
    pub files: Vec<String>,
    /// The `--env-file`s the project was started with; none = its `.env`.
    pub env_files: Vec<String>,
    pub working_dir: Option<String>,
}

/// Runs `service` in `replicas` containers. The ones it keeps are not recreated, even when
/// the Compose file has changed since, and no other service is started.
pub fn compose_scale(
    ep: &DockerEndpoint,
    service: &ComposeService,
    replicas: u32,
    cancel: &CancellationToken,
    on_output: &dyn Fn(String),
) -> IdeResult<()> {
    let args = compose_scale_args(service, replicas)?;
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    run_streaming(ep, None, &args, cancel, on_output)
}

fn compose_scale_args(s: &ComposeService, replicas: u32) -> IdeResult<Vec<String>> {
    // Without `--file`, docker would take whatever Compose file its working directory has.
    let (Some(dir), false) = (&s.working_dir, s.files.is_empty()) else {
        return Err(IdeError::invalid("the Compose files of this service are unknown"));
    };
    let not_found = |path: &str| IdeError::not_found(format!("{path} was not found on this machine"));
    // Docker creates the missing folders of bind mounts, so new containers would start with empty ones.
    if !Path::new(dir).is_dir() {
        return Err(not_found(dir));
    }
    // The labels docker-compose v1 wrote can hold paths relative to the project directory.
    let file = |f: &String| {
        let path = Path::new(dir).join(f);
        if path.is_file() { Ok(path.to_string_lossy().into_owned()) } else { Err(not_found(&path.to_string_lossy())) }
    };
    let mut args: Vec<String> = vec!["compose".into(), "--project-name".into(), s.project.clone()];
    for f in &s.files {
        args.extend(["--file".into(), file(f)?]);
    }
    for f in &s.env_files {
        args.extend(["--env-file".into(), file(f)?]);
    }
    args.extend(["--project-directory".into(), dir.clone()]);
    args.extend(["up", "--detach", "--no-recreate", "--no-deps", "--scale"].map(String::from));
    args.extend([format!("{}={replicas}", s.service), "--".into(), s.service.clone()]);
    Ok(args)
}

/// The daemon URL `ep` selects, as the CLI would use it (`None` for SSH, whose daemon is remote).
pub(crate) fn endpoint_daemon_url(ep: &DockerEndpoint) -> IdeResult<Option<String>> {
    endpoint_daemon_url_with(ep, QUICK, None)
}

/// [`endpoint_daemon_url`] sharing a caller's timeout and cancellation (registry probes must
/// count context inspection in their total deadline and stop it when cancelled).
pub(crate) fn endpoint_daemon_url_with(
    ep: &DockerEndpoint,
    timeout: Duration,
    cancel: Option<&CancellationToken>,
) -> IdeResult<Option<String>> {
    let url = match ep {
        DockerEndpoint::Socket { path } => path.trim().to_owned(),
        DockerEndpoint::Tcp { host, .. } => {
            let host = host.trim();
            if host.contains("://") { host.to_owned() } else { format!("tcp://{host}") }
        }
        DockerEndpoint::Default => default_daemon_url(
            ide_core::process::host_var_os("DOCKER_CONTEXT").as_deref().and_then(|v| v.to_str()),
            ide_core::process::host_var_os("DOCKER_HOST").as_deref().and_then(|v| v.to_str()),
            |name| context_host_with(&DockerEndpoint::Default, name, timeout, cancel),
        )?,
        DockerEndpoint::Context { name } => {
            context_host_with(&DockerEndpoint::Default, Some(name.trim()), timeout, cancel)?
        }
        DockerEndpoint::Ssh { .. } => return Ok(None),
    };
    Ok(Some(normalize_daemon_url(&url)))
}

/// A bare `host:port` in `DOCKER_HOST` is normalized as TCP rather than mistaken for a
/// local socket path; exact socket paths keep their form.
fn normalize_daemon_url(url: &str) -> String {
    let url = url.trim();
    if url.is_empty() || url.contains("://") || url.starts_with('/') || url.starts_with("\\") {
        return url.to_owned();
    }
    if url.contains(':') { format!("tcp://{url}") } else { url.to_owned() }
}

/// Whether `ep` is a daemon on this machine, where a bind mount of the project
/// is this machine's folder. The CLI's default daemon and a context are looked
/// up (`DOCKER_CONTEXT`, then `DOCKER_HOST`, else the current context).
pub fn endpoint_is_local(ep: &DockerEndpoint) -> IdeResult<bool> {
    Ok(endpoint_daemon_url(ep)?.is_some_and(|url| daemon_url_is_local(&url)))
}

fn default_daemon_url(
    context: Option<&str>,
    host: Option<&str>,
    lookup: impl FnOnce(Option<&str>) -> IdeResult<String>,
) -> IdeResult<String> {
    let context = context.filter(|v| !v.is_empty());
    if context.is_some() {
        return lookup(context);
    }
    match host.filter(|v| !v.is_empty()) {
        Some(host) => Ok(host.to_owned()),
        None => lookup(None),
    }
}

/// The daemon URL of context `name` (the current one with `None`).
fn context_host(ep: &DockerEndpoint, name: Option<&str>) -> IdeResult<String> {
    context_host_with(ep, name, QUICK, None)
}

fn context_host_with(
    ep: &DockerEndpoint,
    name: Option<&str>,
    timeout: Duration,
    cancel: Option<&CancellationToken>,
) -> IdeResult<String> {
    let mut args = vec!["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"];
    args.extend(name);
    let out = process::run(command(ep, &args)?, timeout, cancel)?;
    if out.success { Ok(out.stdout.trim().to_owned()) } else { Err(failure(&args, &out.stderr, &out.stdout)) }
}

/// `unix://`, `npipe://`, an exact socket path and TCP on the loopback address are
/// this machine; `ssh://`, other hosts and a bare `host:port` are not.
///
/// A socket or pipe is local only when it explicitly names this machine: an absolute
/// Unix socket path (`/var/run/docker.sock`, `unix:///var/run/docker.sock`) or a
/// local-machine Windows named pipe (`\\.\pipe\docker_engine`,
/// `npipe:////./pipe/docker_engine`). Remote named pipes, UNC/authority forms and empty
/// or ambiguous endpoints are not local. This is syntax only; the path is not checked on disk.
pub fn daemon_url_is_local(url: &str) -> bool {
    matches!(daemon_url_class(url), DaemonUrlClass::LocalSocket | DaemonUrlClass::LocalTcp)
}

/// How a daemon URL can be used for a registry probe from this process. Local sockets and
/// pipes are syntax-validated here before any probe; loopback TCP is checked for reachability
/// separately.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum DaemonUrlClass {
    LocalSocket,
    LocalTcp,
    Remote,
    Invalid,
}

/// Classifies `url` as a local Unix socket or Windows named pipe, a loopback TCP daemon,
/// a remote endpoint, or a malformed local endpoint. A socket path must have a real final
/// segment; a pipe name must have a real segment and not only separators. Existence on disk
/// is never checked, and ambiguous mixed/UNC prefixes are invalid.
pub(crate) fn daemon_url_class(url: &str) -> DaemonUrlClass {
    let url = url.trim();
    if url.is_empty() {
        return DaemonUrlClass::Invalid;
    }
    let Some((scheme, rest)) = url.split_once("://") else {
        if local_unix_socket_path(url) || local_windows_pipe_path(url) {
            return DaemonUrlClass::LocalSocket;
        }
        return classify_non_local_path(url);
    };
    match scheme {
        "unix" => {
            if local_unix_socket_path(rest) {
                DaemonUrlClass::LocalSocket
            } else {
                DaemonUrlClass::Invalid
            }
        }
        "npipe" => classify_npipe_url(rest),
        "tcp" | "http" | "https" => {
            let host = rest.split('/').next().unwrap_or_default();
            let host = match host.strip_prefix('[') {
                Some(v6) => v6.split(']').next().unwrap_or_default(),
                None => host.rsplit_once(':').map_or(host, |(h, _)| h),
            };
            if matches!(host, "localhost" | "127.0.0.1" | "::1") {
                DaemonUrlClass::LocalTcp
            } else {
                DaemonUrlClass::Remote
            }
        }
        _ => DaemonUrlClass::Remote,
    }
}

/// A path without a scheme that is not a valid local socket or pipe: local-looking malformed
/// paths are invalid, while UNC paths with a remote host are remote endpoints.
fn classify_non_local_path(path: &str) -> DaemonUrlClass {
    if path.starts_with('/') || path.starts_with('\\') {
        if ["\\\\.\\pipe\\", "//./pipe/"].iter().any(|prefix| path.starts_with(prefix))
            || path.starts_with("//./")
            || path.starts_with("\\\\.\\")
        {
            return DaemonUrlClass::Invalid;
        }
        if let Some(rest) = path.strip_prefix("//").or_else(|| path.strip_prefix("\\\\")) {
            return if rest.chars().all(|c| c == '/' || c == '\\') {
                DaemonUrlClass::Invalid
            } else {
                DaemonUrlClass::Remote
            };
        }
        return DaemonUrlClass::Invalid;
    }
    DaemonUrlClass::Remote
}

/// A real path segment: not empty and not `.` or `..`.
fn valid_path_segment(segment: &str) -> bool {
    !segment.is_empty() && segment != "." && segment != ".."
}

/// An absolute Unix socket path: one leading slash, no backslashes (mixed separators), and
/// a real final segment (not empty, `.` or `..`).
fn local_unix_socket_path(path: &str) -> bool {
    path.starts_with('/')
        && !path.starts_with("//")
        && !path.contains('\\')
        && path.rsplit('/').next().is_some_and(valid_path_segment)
}

/// A named pipe name after the local-machine prefix: every separator-delimited segment must
/// be real, so separator-only, trailing-separator, `.` and `..` names are invalid.
fn valid_pipe_name(name: &str) -> bool {
    !name.is_empty() && name.split(['/', '\\']).all(valid_path_segment)
}

/// A local-machine Windows named pipe path, e.g. `\\.\pipe\docker_engine` or
/// `//./pipe/docker_engine`; remote UNC pipes and separator-only names are not local.
fn local_windows_pipe_path(path: &str) -> bool {
    for prefix in ["\\\\.\\pipe\\", "//./pipe/"] {
        if let Some(name) = path.strip_prefix(prefix)
            && valid_pipe_name(name)
        {
            return true;
        }
    }
    false
}

/// An `npipe://` URL: this machine (`.`) with a valid pipe name is a local socket; another
/// server is remote; an empty or malformed local form is invalid.
fn classify_npipe_url(rest: &str) -> DaemonUrlClass {
    let rest = rest.strip_prefix("//").unwrap_or(rest);
    let Some((host, path)) = rest.split_once(['/', '\\']) else {
        return DaemonUrlClass::Invalid;
    };
    if host.is_empty() {
        return DaemonUrlClass::Invalid;
    }
    if host != "." {
        return DaemonUrlClass::Remote;
    }
    let Some((component, name)) = path.split_once(['/', '\\']) else {
        return DaemonUrlClass::Invalid;
    };
    if component.eq_ignore_ascii_case("pipe") && valid_pipe_name(name) {
        DaemonUrlClass::LocalSocket
    } else {
        DaemonUrlClass::Invalid
    }
}

/// `docker compose config --format json` of the project at `dir` (`files`
/// relative to it; none = the project's default file).
pub fn compose_config(ep: &DockerEndpoint, dir: &Path, files: &[String]) -> IdeResult<String> {
    let mut args: Vec<&str> = vec!["compose"];
    for f in files.iter().map(|f| f.trim()).filter(|f| !f.is_empty()) {
        args.extend(["--file", f]);
    }
    args.extend(["config", "--format", "json"]);
    let mut cmd = command(ep, &args)?;
    cmd.current_dir(dir);
    let out = process::run(cmd, QUICK, None)?;
    if out.success { Ok(out.stdout) } else { Err(failure(&args, &out.stderr, &out.stdout)) }
}

/// Runs the docker CLI with `args` in `dir` and returns its standard output; a non-zero
/// exit is an error with docker's message.
pub fn cli(
    ep: &DockerEndpoint,
    dir: Option<&Path>,
    args: &[String],
    timeout: Duration,
    cancel: Option<&CancellationToken>,
) -> IdeResult<String> {
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    let mut cmd = command(ep, &args)?;
    if let Some(dir) = dir {
        cmd.current_dir(dir);
    }
    let out = process::run(cmd, timeout, cancel)?;
    if out.success { Ok(out.stdout) } else { Err(failure(&args, &out.stderr, &out.stdout)) }
}

#[cfg(test)]
mod local_tests {
    use super::*;

    /// #9060: Push Image tags the image as the target first when the names differ. A pull names the
    /// platform only when one is asked for. One test: both point `OPENIDEA_DOCKER` at a script.
    #[cfg(unix)]
    #[test]
    fn push_tags_the_image_first_and_pull_names_the_platform() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::tempdir().unwrap();
        let log = tmp.path().join("calls");
        let fake = tmp.path().join("docker");
        std::fs::write(&fake, format!("#!/bin/sh\necho \"$@\" >> '{}'\n", log.display())).unwrap();
        std::fs::set_permissions(&fake, std::fs::Permissions::from_mode(0o755)).unwrap();
        // SAFETY: this test runs in its own process under nextest.
        unsafe { std::env::set_var("OPENIDEA_DOCKER", &fake) };
        let ep = DockerEndpoint::default();
        let cancel = CancellationToken::new();
        push(&ep, "app:latest", "registry.example.com/team/app:1.0", None, &cancel, &|_| {}).unwrap();
        push(&ep, "app:latest", "app:latest", None, &cancel, &|_| {}).unwrap();
        pull(&ep, "nginx:1.27", None, None, &cancel, &|_| {}).unwrap();
        pull(&ep, "nginx:1.27", Some("linux/amd64"), None, &cancel, &|_| {}).unwrap();
        let calls = std::fs::read_to_string(&log).unwrap();
        assert_eq!(
            calls.lines().collect::<Vec<_>>(),
            [
                "tag app:latest registry.example.com/team/app:1.0",
                "push registry.example.com/team/app:1.0",
                "push app:latest",
                "pull nginx:1.27",
                "pull --platform=linux/amd64 nginx:1.27"
            ]
        );
        assert!(push(&ep, "app:latest", " ", None, &cancel, &|_| {}).is_err());
        assert!(push(&ep, "app:latest", "--all-tags", None, &cancel, &|_| {}).is_err());
    }

    #[test]
    fn scaling_changes_one_service_of_the_project_it_was_started_as() {
        let tmp = tempfile::tempdir().unwrap();
        let file = |name: &str| {
            let path = tmp.path().join(name);
            std::fs::write(&path, "").unwrap();
            path.to_str().unwrap().to_owned()
        };
        let (base, prod, env) = (file("compose.yaml"), file("prod.yaml"), file("prod.env"));
        let dir = tmp.path().to_str().unwrap();
        let web = ComposeService {
            project: "shop".into(),
            service: "web".into(),
            files: vec![base.clone(), prod.clone()],
            env_files: vec![env.clone()],
            working_dir: Some(dir.into()),
        };
        assert_eq!(
            compose_scale_args(&web, 3).unwrap().join(" "),
            format!(
                "compose --project-name shop --file {base} --file {prod} --env-file {env} --project-directory {dir} \
                 up --detach --no-recreate --no-deps --scale web=3 -- web"
            )
        );

        let relative = ComposeService {
            files: vec!["compose.yaml".into(), "prod.yaml".into()],
            env_files: vec!["prod.env".into()],
            ..web.clone()
        };
        assert_eq!(compose_scale_args(&relative, 3).unwrap(), compose_scale_args(&web, 3).unwrap());

        // Never on another set of files than the one the project runs with.
        for unknown in [
            ComposeService { files: Vec::new(), ..web.clone() },
            ComposeService { working_dir: None, ..relative },
            ComposeService { working_dir: Some(format!("{dir}/moved")), ..web.clone() },
        ] {
            assert!(compose_scale_args(&unknown, 3).is_err());
        }
        for gone in [&env, &prod] {
            std::fs::remove_file(gone).unwrap();
            assert!(compose_scale_args(&web, 3).unwrap_err().to_string().contains(gone.as_str()));
        }
    }

    #[test]
    fn log_lines_arrive_in_order_as_few_batches() {
        let batches = Mutex::new(Vec::<Vec<u32>>::new());
        let result = batched(Duration::from_millis(30), &|b| batches.lock().unwrap().push(b), |line| {
            (0..1000).for_each(line);
            // Wait for the flusher to emit the whole burst rather than assuming a fixed
            // sleep outlasts its scheduling: a loaded runner can starve the thread
            // past the quiet spell and fold the trailing line into the burst.
            while batches.lock().unwrap().iter().map(Vec::len).sum::<usize>() < 1000 {
                std::thread::sleep(Duration::from_millis(5));
            }
            line(1000);
            "done"
        });
        assert_eq!(result, "done");
        let batches = batches.into_inner().unwrap();
        assert_eq!(batches.concat(), (0..=1000).collect::<Vec<_>>(), "every line once, in order");
        assert!(batches.len() <= 3, "a burst is one message, not one per line: {} batches", batches.len());
        assert_eq!(batches.last().unwrap(), &[1000], "a line after a quiet spell is flushed on its own");
    }

    #[test]
    fn the_selected_context_overrides_docker_host() {
        let local = "unix:///var/run/docker.sock";
        let remote = "ssh://me@build";
        for host in [None, Some(""), Some(local)] {
            let url = default_daemon_url(Some("build"), host, |name| {
                assert_eq!(name, Some("build"));
                Ok(remote.into())
            })
            .unwrap();
            assert!(!daemon_url_is_local(&url));
        }
        for context in [None, Some("")] {
            assert_eq!(
                default_daemon_url(context, Some(local), |_| panic!("host overrides current context")).unwrap(),
                local
            );
            assert_eq!(
                default_daemon_url(context, None, |name| {
                    assert_eq!(name, None);
                    Ok(remote.into())
                })
                .unwrap(),
                remote
            );
        }
    }

    #[test]
    fn local_daemon_urls() {
        for url in [
            "unix:///var/run/docker.sock",
            "unix:///mock.sock",
            "/var/run/docker.sock",
            "npipe:////./pipe/docker_engine",
            "npipe://./pipe/docker_engine",
            "\\\\.\\pipe\\docker_engine",
            "//./pipe/docker_engine",
            "tcp://localhost:2375",
            "tcp://127.0.0.1:2376",
            "tcp://[::1]:2375",
        ] {
            assert!(daemon_url_is_local(url), "{url}");
        }
        for url in [
            "ssh://me@build",
            "tcp://build:2376",
            "tcp://10.0.0.5:2375",
            "https://docker.example.com",
            "remote.invalid:2375",
            "127.0.0.1:2375",
            "",
            "unix://",
            "unix://remote.invalid:2375",
            "unix:////remote.invalid/pipe/docker_engine",
            "npipe://",
            "npipe:////remote.invalid/pipe/docker_engine",
            "npipe://remote.invalid/pipe/docker_engine",
            "npipe:////./pipe/",
            "npipe://localhost/pipe/docker_engine",
            "//remote.invalid/pipe/docker_engine",
            "\\\\remote.invalid\\pipe\\docker_engine",
            "\\\\.\\pipe\\",
            "./sock",
            "/",
            "//",
            "///",
            "\\",
            "\\\\",
            "/var/run/",
            "/var/run/.",
            "/var/run/..",
            "unix:///",
            "unix:///var/run/",
            "unix:///var/run/.",
            "unix:///var/run/..",
            "npipe:////./pipe//",
            "npipe://./pipe//",
            "npipe:////./pipe/.",
            "//./pipe//",
            "//./pipe/\\",
            "\\\\.\\pipe\\\\",
            "/\\remote.invalid/pipe/docker_engine",
        ] {
            assert!(!daemon_url_is_local(url), "{url}");
        }
        assert!(endpoint_is_local(&DockerEndpoint::Socket { path: "/run/user/1000/docker.sock".into() }).unwrap());
        assert!(
            endpoint_is_local(&DockerEndpoint::Socket { path: "unix:///var/run/docker.sock".into() }).unwrap(),
            "explicit local Unix socket URL"
        );
        assert!(
            endpoint_is_local(&DockerEndpoint::Socket { path: "npipe:////./pipe/docker_engine".into() }).unwrap(),
            "explicit local Windows named pipe"
        );
        assert!(!endpoint_is_local(&DockerEndpoint::Tcp { host: "build:2376".into(), tls_cert_dir: None }).unwrap());
        for remote_or_invalid in [
            "unix://remote.invalid:2375",
            "unix://",
            "npipe://",
            "npipe:////remote.invalid/pipe/docker_engine",
            "//remote.invalid/pipe/docker_engine",
            "\\\\remote.invalid\\pipe\\docker_engine",
            "./sock",
            "/",
            "/var/run/",
            "unix:///var/run/",
            "npipe:////./pipe//",
            "//./pipe//",
            "/\\remote.invalid/pipe/docker_engine",
        ] {
            assert!(
                !endpoint_is_local(&DockerEndpoint::Socket { path: remote_or_invalid.into() }).unwrap(),
                "explicit Socket {remote_or_invalid:?} must not be local"
            );
        }
    }

    #[test]
    fn builds_docker_update_args_and_engine_payload_without_sending_zero() {
        let with_swap = DockerContainerUpdate {
            cpus: Some(2.5),
            memory_bytes: Some(4 * 1024 * 1024 * 1024),
            memory_swap_bytes: Some(6 * 1024 * 1024 * 1024),
        };
        assert_eq!(
            update_args("abc123", &with_swap),
            ["update", "--cpus", "2.5", "--memory", "4294967296", "--memory-swap", "6442450944", "abc123"]
        );
        let payload: serde_json::Value = serde_json::from_str(&engine::update_payload(&with_swap).unwrap()).unwrap();
        assert_eq!(payload["NanoCpus"], 2_500_000_000i64);
        assert_eq!(payload["Memory"], 4_294_967_296u64);
        assert_eq!(payload["MemorySwap"], 6_442_450_944i64);

        let unlimited_swap = DockerContainerUpdate {
            cpus: None,
            memory_bytes: Some(2 * 1024 * 1024 * 1024),
            memory_swap_bytes: Some(-1),
        };
        assert_eq!(
            update_args("abc123", &unlimited_swap),
            ["update", "--memory", "2147483648", "--memory-swap", "-1", "abc123"]
        );
        let payload: serde_json::Value =
            serde_json::from_str(&engine::update_payload(&unlimited_swap).unwrap()).unwrap();
        assert_eq!(payload.get("NanoCpus"), None);
        assert_eq!(payload["Memory"], 2_147_483_648u64);
        assert_eq!(payload["MemorySwap"], -1);

        let unset_swap =
            DockerContainerUpdate { cpus: None, memory_bytes: Some(2 * 1024 * 1024 * 1024), memory_swap_bytes: None };
        assert_eq!(update_args("abc123", &unset_swap), ["update", "--memory", "2147483648", "abc123"]);
        let payload: serde_json::Value = serde_json::from_str(&engine::update_payload(&unset_swap).unwrap()).unwrap();
        assert_eq!(payload["Memory"], 2_147_483_648u64);
        assert_eq!(payload.get("MemorySwap"), None);

        // Zero values are ignored (Docker cannot clear limits via update).
        let zero = DockerContainerUpdate { cpus: Some(0.0), memory_bytes: Some(0), memory_swap_bytes: Some(0) };
        assert!(zero.is_empty());
        assert_eq!(update_args("abc123", &zero), ["update", "abc123"]);
        assert_eq!(engine::update_payload(&zero), None);
    }
}
