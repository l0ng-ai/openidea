//! Safe container recreation after an environment edit.

use super::{
    COMPOSE_DIR, COMPOSE_FILES, COMPOSE_PROJECT, COMPOSE_SERVICE, DockerEndpoint, QUICK, ResolvedEndpoint, check_id,
    engine, inspect, resolve, resolve_engine_address, run, run_streaming,
};
use ide_core::error::ErrorKind;
use ide_core::{CancellationToken, IdeError, IdeResult};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use specta::Type;
use std::collections::{BTreeMap, BTreeSet};
use std::fs::OpenOptions;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

/// Start / stop of a replacement waits for Docker's grace period.
const LIFECYCLE: Duration = Duration::from_secs(90);
/// A container that exits immediately after start is a failed build.
const STARTUP_CHECK: Duration = Duration::from_millis(700);

const ENV_FILE_LABEL: &str = "com.docker.compose.project.environment_file";

/// One environment variable sent by the editor.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct DockerEnvVar {
    pub key: String,
    pub value: String,
}

/// Rebuilds container `id` with `environment`, preserving its runtime configuration.
///
/// A Compose-managed container is recreated through a temporary override file for only its
/// service. Every other container is cloned through the Engine API (with a CLI fallback) under
/// a temporary name, verified, and only then swapped into the original name. Returns the new
/// container id.
pub fn recreate_container(
    endpoint: &DockerEndpoint,
    id: &str,
    environment: &[DockerEnvVar],
    cancel: &CancellationToken,
    on_output: &dyn Fn(String),
) -> IdeResult<String> {
    let id = check_id(id)?;
    let environment = validated_environment(environment)?;
    let ep = &resolve(endpoint);
    let snapshot = Snapshot::load(&inspect(endpoint, super::DockerObject::Container, id)?)?;
    if let Some(compose) = &snapshot.compose {
        let runtime = runtime_for(ep);
        return compose_recreate(ep, runtime.as_ref(), &snapshot, compose, &environment, cancel, on_output);
    }
    let runtime = runtime_for(ep);
    replace_container(runtime.as_ref(), &snapshot, &environment, cancel, on_output)
}

fn validated_environment(environment: &[DockerEnvVar]) -> IdeResult<Vec<String>> {
    let mut seen = BTreeSet::new();
    let mut out = Vec::with_capacity(environment.len());
    for entry in environment {
        let key = entry.key.trim();
        if key.is_empty() || key.contains(['=', '\0', '\r', '\n']) {
            return Err(IdeError::invalid("environment variable names cannot be empty or contain '=' or new lines"));
        }
        if !seen.insert(key.to_owned()) {
            return Err(IdeError::invalid(format!("duplicate environment variable: {key}")));
        }
        if entry.value.contains('\0') {
            return Err(IdeError::invalid(format!("environment variable {key} contains an unsupported NUL character")));
        }
        out.push(format!("{key}={}", entry.value));
    }
    Ok(out)
}

fn runtime_for<'a>(ep: &'a ResolvedEndpoint<'a>) -> Box<dyn ContainerRuntime + 'a> {
    match resolve_engine_address(ep) {
        Some(addr) => Box::new(EngineRuntime { addr, timeout: LIFECYCLE }),
        None => Box::new(CliRuntime { ep, timeout: LIFECYCLE }),
    }
}

#[derive(Clone, Debug)]
struct Snapshot {
    id: String,
    name: String,
    value: Value,
    env: Vec<String>,
    was_running: bool,
    auto_remove: bool,
    releases_ports: bool,
    compose: Option<ComposeService>,
}

impl Snapshot {
    fn load(text: &str) -> IdeResult<Self> {
        let value: Value = serde_json::from_str(text)
            .map_err(|e| IdeError::internal(format!("docker inspect did not return JSON: {e}")))?;
        let id = value
            .get("Id")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| IdeError::internal("docker inspect did not return a container id"))?
            .to_owned();
        let name = value.get("Name").and_then(Value::as_str).unwrap_or_default().trim_start_matches('/').to_owned();
        if name.is_empty() {
            return Err(IdeError::internal("docker inspect did not return a container name"));
        }
        let env = value
            .get("Config")
            .and_then(|c| c.get("Env"))
            .and_then(Value::as_array)
            .map(|items| items.iter().filter_map(Value::as_str).map(str::to_owned).collect())
            .unwrap_or_default();
        let was_running = value.pointer("/State/Running").and_then(Value::as_bool).unwrap_or(false);
        let auto_remove = value.pointer("/HostConfig/AutoRemove").and_then(Value::as_bool).unwrap_or(false);
        let releases_ports = value.pointer("/HostConfig/PublishAllPorts").and_then(Value::as_bool).unwrap_or(false)
            || value.pointer("/HostConfig/NetworkMode").and_then(Value::as_str).is_some_and(|mode| mode == "host")
            || value.pointer("/HostConfig/PortBindings").and_then(Value::as_object).is_some_and(|bindings| {
                bindings.values().any(|value| value.as_array().is_some_and(|items| !items.is_empty()))
            });
        let compose = compose_service(&value);
        Ok(Self { id, name, value, env, was_running, auto_remove, releases_ports, compose })
    }
}

#[derive(Clone, Debug)]
struct ComposeService {
    project: String,
    service: String,
    working_dir: String,
    files: Vec<String>,
    env_files: Vec<String>,
}

fn compose_service(inspect: &Value) -> Option<ComposeService> {
    let labels = inspect.pointer("/Config/Labels").and_then(Value::as_object)?;
    let get = |key: &str| labels.get(key).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty());
    let project = get(COMPOSE_PROJECT)?.to_owned();
    let service = get(COMPOSE_SERVICE)?.to_owned();
    let working_dir = get(COMPOSE_DIR)?.to_owned();
    let files = split_paths(get(COMPOSE_FILES)?);
    if files.is_empty() {
        return None;
    }
    let env_files = get(ENV_FILE_LABEL).map(split_paths).unwrap_or_default();
    Some(ComposeService { project, service, working_dir, files, env_files })
}

fn split_paths(raw: &str) -> Vec<String> {
    raw.split(',').map(str::trim).filter(|s| !s.is_empty()).map(str::to_owned).collect()
}

// ---------------------------------------------------------------------------
// Runtime abstraction

trait ContainerRuntime {
    fn create(&self, name: &str, inspect: &Value, environment: &[String]) -> IdeResult<String>;
    fn start(&self, id: &str) -> IdeResult<()>;
    fn stop(&self, id: &str) -> IdeResult<()>;
    fn rename(&self, id: &str, name: &str) -> IdeResult<()>;
    fn remove(&self, id: &str) -> IdeResult<()>;
    fn inspect(&self, id_or_name: &str) -> IdeResult<Value>;

    fn running(&self, id: &str) -> IdeResult<bool> {
        Ok(state_running(&self.inspect(id)?))
    }
}

struct EngineRuntime {
    addr: engine::Address,
    timeout: Duration,
}

impl ContainerRuntime for EngineRuntime {
    fn create(&self, name: &str, inspect: &Value, environment: &[String]) -> IdeResult<String> {
        let prepared = PreparedCreate::new(inspect, environment)?;
        engine::create_container(&self.addr, name, &prepared.engine_body()?, self.timeout)
    }

    fn start(&self, id: &str) -> IdeResult<()> {
        engine::start_container(&self.addr, id, self.timeout)
    }

    fn stop(&self, id: &str) -> IdeResult<()> {
        engine::stop_container(&self.addr, id, self.timeout)
    }

    fn rename(&self, id: &str, name: &str) -> IdeResult<()> {
        engine::rename_container(&self.addr, id, name, self.timeout)
    }

    fn remove(&self, id: &str) -> IdeResult<()> {
        engine::remove_container(&self.addr, id, true, self.timeout)
    }

    fn inspect(&self, id_or_name: &str) -> IdeResult<Value> {
        let text = engine::inspect_container(&self.addr, id_or_name, QUICK)?;
        serde_json::from_str(&text)
            .map_err(|e| IdeError::internal(format!("the Docker daemon returned invalid inspect JSON: {e}")))
    }
}

struct CliRuntime<'a> {
    ep: &'a ResolvedEndpoint<'a>,
    timeout: Duration,
}

impl ContainerRuntime for CliRuntime<'_> {
    fn create(&self, name: &str, inspect: &Value, environment: &[String]) -> IdeResult<String> {
        let prepared = PreparedCreate::new(inspect, environment)?;
        let args = prepared.cli_args(name)?;
        let refs: Vec<&str> = args.iter().map(String::as_str).collect();
        let id = run(self.ep, &refs, self.timeout)?
            .lines()
            .map(str::trim)
            .find(|line| !line.is_empty())
            .ok_or_else(|| IdeError::internal("docker create did not return the new container id"))?
            .to_owned();
        for connect in prepared.network_connect_args(&id) {
            let refs: Vec<&str> = connect.iter().map(String::as_str).collect();
            if let Err(e) = run(self.ep, &refs, self.timeout) {
                let _ = run(self.ep, &["rm", "--force", &id], QUICK);
                return Err(e);
            }
        }
        Ok(id)
    }

    fn start(&self, id: &str) -> IdeResult<()> {
        run(self.ep, &["start", id], self.timeout).map(drop)
    }

    fn stop(&self, id: &str) -> IdeResult<()> {
        run(self.ep, &["stop", id], self.timeout).map(drop)
    }

    fn rename(&self, id: &str, name: &str) -> IdeResult<()> {
        run(self.ep, &["rename", id, name], QUICK).map(drop)
    }

    fn remove(&self, id: &str) -> IdeResult<()> {
        run(self.ep, &["rm", "--force", id], LIFECYCLE).map(drop)
    }

    fn inspect(&self, id_or_name: &str) -> IdeResult<Value> {
        let args = ["inspect", "--type", "container", id_or_name];
        let text = run(self.ep, &args, QUICK)?;
        let mut value: Value = serde_json::from_str(&text)
            .map_err(|e| IdeError::internal(format!("docker inspect did not return JSON: {e}")))?;
        if let Some(first) = value.as_array_mut().and_then(|items| items.first_mut()) {
            return Ok(std::mem::take(first));
        }
        Ok(value)
    }
}

fn state_running(value: &Value) -> bool {
    value.pointer("/State/Running").and_then(Value::as_bool).unwrap_or(false)
        && !value.pointer("/State/Restarting").and_then(Value::as_bool).unwrap_or(false)
}

// ---------------------------------------------------------------------------
// Non-Compose replacement

fn replace_container(
    runtime: &dyn ContainerRuntime,
    original: &Snapshot,
    environment: &[String],
    cancel: &CancellationToken,
    on_output: &dyn Fn(String),
) -> IdeResult<String> {
    let replacement_name = temporary_name(&original.name, "new");
    let backup_name = temporary_name(&original.name, "old");
    on_output("Creating a replacement container…".into());
    let new_id = runtime.create(&replacement_name, &original.value, environment)?;
    let mut old_stopped = false;

    if original.was_running && original.releases_ports {
        on_output("Stopping the old container to free its ports…".into());
        if let Err(stop) = runtime.stop(&original.id) {
            let _ = cleanup(runtime, &new_id);
            return Err(with_old_state(
                stop,
                "The previous container was kept, but could not be stopped to release its ports.",
                None,
            ));
        }
        old_stopped = true;
    }

    if let Err(start) = runtime.start(&new_id) {
        let _ = cleanup(runtime, &new_id);
        let restore = old_stopped.then(|| runtime.start(&original.id));
        return Err(with_old_state(
            start,
            if old_stopped { "The previous container was restored." } else { "The previous container was kept." },
            restore.and_then(Result::err),
        ));
    }

    if cancel.is_cancelled() {
        let _ = cleanup(runtime, &new_id);
        if old_stopped {
            let _ = runtime.start(&original.id);
        }
        return Err(IdeError::cancelled());
    }

    on_output("Verifying the replacement container…".into());
    std::thread::sleep(STARTUP_CHECK);
    let running = runtime.running(&new_id).unwrap_or(false);
    let env_matches = runtime.inspect(&new_id).is_ok_and(|v| container_env(&v) == env_map(environment));
    if !running || !env_matches {
        let _ = cleanup(runtime, &new_id);
        let restore = old_stopped.then(|| runtime.start(&original.id));
        let why = if !running {
            "the replacement container did not stay running"
        } else {
            "the replacement container did not keep the requested environment"
        };
        return Err(with_old_state(
            IdeError::internal(why),
            old_state_note(old_stopped),
            restore.and_then(Result::err),
        ));
    }

    on_output("Replacing the old container…".into());
    if let Err(e) = runtime.rename(&original.id, &backup_name) {
        let _ = cleanup(runtime, &new_id);
        let restore = old_stopped.then(|| runtime.start(&original.id));
        return Err(with_old_state(e, old_state_note(old_stopped), restore.and_then(Result::err)));
    }
    if let Err(e) = runtime.rename(&new_id, &original.name) {
        let _ = cleanup(runtime, &new_id);
        let _ = runtime.rename(&original.id, &original.name);
        let restore = old_stopped.then(|| runtime.start(&original.id));
        return Err(with_old_state(e, old_state_note(old_stopped), restore.and_then(Result::err)));
    }

    if original.was_running && !old_stopped {
        let _ = runtime.stop(&original.id);
    }
    if let Err(remove) = runtime.remove(&original.id)
        && remove.kind != ErrorKind::NotFound
    {
        let failed_name = temporary_name(&original.name, "failed");
        let _ = runtime.rename(&new_id, &failed_name);
        let _ = runtime.rename(&original.id, &original.name);
        if original.was_running {
            let _ = runtime.start(&original.id);
        }
        let _ = cleanup(runtime, &new_id);
        return Err(with_old_state(remove, "The previous container was restored.", None));
    }
    if original.auto_remove {
        let _ = runtime.remove(&original.id);
    }
    Ok(new_id)
}

fn cleanup(runtime: &dyn ContainerRuntime, id: &str) -> IdeResult<()> {
    let _ = runtime.stop(id);
    match runtime.remove(id) {
        Ok(()) => Ok(()),
        Err(e) if e.kind == ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e),
    }
}

fn with_old_state(mut error: IdeError, note: &str, restore: Option<IdeError>) -> IdeError {
    match restore {
        Some(r) => error.message = format!("{} {note} Restarting it failed: {}", error.message, r.message),
        None => error.message = format!("{} {note}", error.message),
    }
    error
}

fn old_state_note(old_stopped: bool) -> &'static str {
    if old_stopped { "The previous container was restored." } else { "The previous container was kept." }
}

fn temporary_name(name: &str, role: &str) -> String {
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let now = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or_default();
    let suffix = format!("-oi-{role}-{:x}-{:x}", now, NEXT.fetch_add(1, Ordering::Relaxed));
    let max = 128usize.saturating_sub(suffix.len());
    let prefix: String = name.chars().take(max).collect();
    format!("{prefix}{suffix}")
}

// ---------------------------------------------------------------------------
// Compose recreation

fn compose_recreate(
    ep: &ResolvedEndpoint<'_>,
    runtime: &dyn ContainerRuntime,
    original: &Snapshot,
    compose: &ComposeService,
    environment: &[String],
    cancel: &CancellationToken,
    on_output: &dyn Fn(String),
) -> IdeResult<String> {
    let yaml = compose_override(compose, &original.env, environment)?;
    let override_file = TempOverride::new(&yaml)?;
    let args = compose_recreate_args(compose, &override_file.path)?;
    let refs: Vec<&str> = args.iter().map(String::as_str).collect();
    on_output(format!("Recreating Compose service {} in {}…", compose.service, compose.project));

    if let Err(error) = run_streaming(ep, None, &refs, cancel, on_output) {
        let restore = restore_original(runtime, original);
        return Err(compose_failure(error, "The previous container was kept or restored.", restore));
    }
    if cancel.is_cancelled() {
        let restore = restore_original(runtime, original);
        return Err(compose_failure(IdeError::cancelled(), "The previous container was kept or restored.", restore));
    }

    on_output("Verifying the recreated Compose service…".into());
    std::thread::sleep(STARTUP_CHECK);
    let replaced = runtime
        .inspect(&original.name)
        .ok()
        .filter(|v| v.get("Id").and_then(Value::as_str) != Some(original.id.as_str()));
    let Some(replaced) = replaced else {
        let restore = restore_original(runtime, original);
        return Err(compose_failure(
            IdeError::internal("Docker Compose did not replace the target container"),
            "The previous container was kept or restored.",
            restore,
        ));
    };
    let new_id = replaced.get("Id").and_then(Value::as_str).unwrap_or_default().to_owned();
    if new_id.is_empty() || !state_running(&replaced) || container_env(&replaced) != env_map(environment) {
        let _ = cleanup(runtime, &new_id);
        let restore = restore_original(runtime, original);
        return Err(compose_failure(
            IdeError::internal("the recreated Compose container did not stay running with the requested environment"),
            "The previous container was restored.",
            restore,
        ));
    }
    Ok(new_id)
}

fn compose_failure(error: IdeError, note: &str, restore: IdeResult<()>) -> IdeError {
    with_old_state(error, note, restore.err())
}

fn restore_original(runtime: &dyn ContainerRuntime, original: &Snapshot) -> IdeResult<()> {
    let named = match runtime.inspect(&original.name) {
        Ok(value) => Some(value),
        Err(e) if e.kind == ErrorKind::NotFound => None,
        Err(e) => return Err(e),
    };
    if let Some(value) = named.as_ref() {
        let named_id = value.get("Id").and_then(Value::as_str).unwrap_or_default();
        if named_id == original.id {
            if original.was_running && !state_running(value) {
                runtime.start(&original.id)?;
            }
            return Ok(());
        }
        let _ = cleanup(runtime, named_id);
    }

    let old = match runtime.inspect(&original.id) {
        Ok(value) => Some(value),
        Err(e) if e.kind == ErrorKind::NotFound => None,
        Err(e) => return Err(e),
    };
    if let Some(value) = old {
        runtime.rename(&original.id, &original.name)?;
        if original.was_running && !state_running(&value) {
            runtime.start(&original.id)?;
        }
        return Ok(());
    }

    let restored = runtime.create(&original.name, &original.value, &original.env)?;
    if original.was_running {
        runtime.start(&restored)?;
        std::thread::sleep(STARTUP_CHECK);
        if !runtime.running(&restored)? {
            let _ = cleanup(runtime, &restored);
            return Err(IdeError::internal("the restored container did not stay running"));
        }
    }
    Ok(())
}

fn compose_override(
    compose: &ComposeService,
    old_environment: &[String],
    new_environment: &[String],
) -> IdeResult<String> {
    let old = env_map(old_environment);
    let new = env_map(new_environment);
    let mut out = String::from("services:\n");
    out.push_str(&format!("  {}:\n", yaml_string(&compose.service)?));
    out.push_str("    environment:\n");
    let keys: BTreeSet<&String> = old.keys().chain(new.keys()).collect();
    if keys.is_empty() {
        out.push_str("      {}\n");
    } else {
        for key in keys {
            out.push_str(&format!("      {}: ", yaml_string(key)?));
            match new.get(key) {
                Some(value) => out.push_str(&yaml_string(value)?),
                None => out.push_str("null"),
            }
            out.push('\n');
        }
    }
    Ok(out)
}

fn yaml_string(value: &str) -> IdeResult<String> {
    serde_json::to_string(value)
        .map_err(|e| IdeError::internal(format!("could not encode a Compose override value: {e}")))
}

fn compose_recreate_args(compose: &ComposeService, override_path: &Path) -> IdeResult<Vec<String>> {
    let not_found = |path: &Path| IdeError::not_found(format!("{} was not found on this machine", path.display()));
    let dir = Path::new(&compose.working_dir);
    if !dir.is_dir() {
        return Err(not_found(dir));
    }
    let file = |f: &String| {
        let path = dir.join(f);
        if path.is_file() { Ok(path) } else { Err(not_found(&path)) }
    };
    let mut args: Vec<String> = vec!["compose".into(), "--project-name".into(), compose.project.clone()];
    args.extend(["--project-directory".into(), compose.working_dir.clone()]);
    for f in &compose.files {
        args.push("--file".into());
        args.push(file(f)?.to_string_lossy().into_owned());
    }
    for f in &compose.env_files {
        args.push("--env-file".into());
        args.push(file(f)?.to_string_lossy().into_owned());
    }
    // The generated file must be last so its environment overrides the user's Compose files.
    args.push("--file".into());
    args.push(override_path.to_string_lossy().into_owned());
    args.extend(
        ["up", "--detach", "--no-deps", "--no-build", "--force-recreate", compose.service.as_str()]
            .into_iter()
            .map(str::to_owned),
    );
    Ok(args)
}

struct TempOverride {
    path: PathBuf,
}

impl TempOverride {
    fn new(contents: &str) -> IdeResult<Self> {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let dir = std::env::temp_dir();
        for _ in 0..32 {
            let nonce = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or_default();
            let path = dir.join(format!(
                "openidea-compose-{}-{nonce:x}-{}.override.yaml",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));
            match OpenOptions::new().write(true).create_new(true).open(&path) {
                Ok(mut file) => {
                    #[cfg(unix)]
                    {
                        use std::os::unix::fs::PermissionsExt;
                        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600))?;
                    }
                    file.write_all(contents.as_bytes())?;
                    file.sync_all()?;
                    drop(file);
                    return Ok(Self { path });
                }
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
                Err(e) => return Err(e.into()),
            }
        }
        Err(IdeError::internal("could not create a temporary Compose override file"))
    }
}

impl Drop for TempOverride {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
    }
}

// ---------------------------------------------------------------------------
// Inspect clone and CLI argument mapping

const CONFIG_KEYS: &[&str] = &[
    "Hostname",
    "Domainname",
    "User",
    "AttachStdin",
    "AttachStdout",
    "AttachStderr",
    "ExposedPorts",
    "Tty",
    "OpenStdin",
    "StdinOnce",
    "Env",
    "Cmd",
    "Healthcheck",
    "ArgsEscaped",
    "Image",
    "Volumes",
    "WorkingDir",
    "Entrypoint",
    "NetworkDisabled",
    "MacAddress",
    "OnBuild",
    "Labels",
    "StopSignal",
    "StopTimeout",
    "Shell",
];

struct PreparedCreate {
    config: Map<String, Value>,
    host: Map<String, Value>,
    networking: Map<String, Value>,
    platform: Option<String>,
}

impl PreparedCreate {
    fn new(inspect: &Value, environment: &[String]) -> IdeResult<Self> {
        let source_config = inspect
            .get("Config")
            .and_then(Value::as_object)
            .ok_or_else(|| IdeError::internal("docker inspect did not return a container config"))?;
        let mut config = Map::new();
        for key in CONFIG_KEYS {
            if let Some(value) = source_config.get(*key) {
                config.insert((*key).to_owned(), value.clone());
            }
        }
        config.insert("Env".into(), json!(environment));
        let mut host = inspect
            .get("HostConfig")
            .and_then(Value::as_object)
            .cloned()
            .ok_or_else(|| IdeError::internal("docker inspect did not return a container host config"))?;
        refuse_self_container_network(inspect, &host)?;
        preserve_existing_mounts(inspect, &mut host);
        let networking = networking_config(inspect, &host);
        let platform = inspect.get("Platform").and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_owned);
        Ok(Self { config, host, networking, platform })
    }

    fn engine_body(&self) -> IdeResult<String> {
        let mut body = self.config.clone();
        body.insert("HostConfig".into(), Value::Object(self.host.clone()));
        if !self.networking.is_empty() {
            body.insert("NetworkingConfig".into(), json!({ "EndpointsConfig": self.networking }));
        }
        serde_json::to_string(&Value::Object(body))
            .map_err(|e| IdeError::internal(format!("could not encode the replacement container: {e}")))
    }

    fn cli_args(&self, name: &str) -> IdeResult<Vec<String>> {
        let image = self
            .config
            .get("Image")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| IdeError::internal("docker inspect did not return the container image"))?;
        let mut args = vec!["create".to_owned(), "--name".to_owned(), name.to_owned()];
        if let Some(platform) = &self.platform {
            args.extend(["--platform".into(), platform.clone()]);
        }
        if bool_at(&self.host, "Privileged") {
            args.push("--privileged".into());
        }
        if bool_at(&self.host, "ReadonlyRootfs") {
            args.push("--read-only".into());
        }
        if bool_at(&self.host, "Init") {
            args.push("--init".into());
        }
        if bool_at(&self.host, "AutoRemove") {
            args.push("--rm".into());
        }
        if bool_at(&self.host, "PublishAllPorts") {
            args.push("--publish-all".into());
        }
        if bool_at(&self.config, "OpenStdin") {
            args.push("--interactive".into());
        }
        if bool_at(&self.config, "Tty") {
            args.push("--tty".into());
        }
        if bool_at(&self.config, "NetworkDisabled") {
            args.extend(["--network".into(), "none".into()]);
        }

        flag_value(&mut args, &self.config, "Hostname", "--hostname");
        flag_value(&mut args, &self.config, "Domainname", "--domainname");
        flag_value(&mut args, &self.config, "User", "--user");
        flag_value(&mut args, &self.config, "WorkingDir", "--workdir");
        flag_value(&mut args, &self.config, "StopSignal", "--stop-signal");
        flag_value(&mut args, &self.config, "StopTimeout", "--stop-timeout");
        flag_value(&mut args, &self.config, "MacAddress", "--mac-address");

        if let Some(env) = self.config.get("Env").and_then(Value::as_array) {
            for value in env.iter().filter_map(Value::as_str) {
                args.extend(["--env".into(), value.to_owned()]);
            }
        }
        if let Some(labels) = self.config.get("Labels").and_then(Value::as_object) {
            for (key, value) in labels.iter().filter_map(|(k, v)| v.as_str().map(|v| (k, v))) {
                args.extend(["--label".into(), format!("{key}={value}")]);
            }
        }
        if let Some(ports) = self.host.get("PortBindings").and_then(Value::as_object) {
            for (container, bindings) in ports {
                if let Some(bindings) = bindings.as_array() {
                    for binding in bindings {
                        if let Some(host_port) = publish_spec(binding, container) {
                            args.extend(["--publish".into(), host_port]);
                        }
                    }
                }
            }
            if let Some(exposed) = self.config.get("ExposedPorts").and_then(Value::as_object) {
                for port in exposed.keys().filter(|p| !ports.contains_key(*p)) {
                    args.extend(["--expose".into(), port.clone()]);
                }
            }
        } else if let Some(exposed) = self.config.get("ExposedPorts").and_then(Value::as_object) {
            for port in exposed.keys() {
                args.extend(["--expose".into(), port.clone()]);
            }
        }
        if let Some(binds) = self.host.get("Binds").and_then(Value::as_array) {
            for bind in binds.iter().filter_map(Value::as_str) {
                args.extend(["--volume".into(), bind.to_owned()]);
            }
        }
        if let Some(mounts) = self.host.get("Mounts").and_then(Value::as_array) {
            for mount in mounts {
                if let Some(spec) = mount_spec(mount) {
                    args.extend(["--mount".into(), spec]);
                }
            }
        }
        if let Some(volumes) = self.config.get("Volumes").and_then(Value::as_object) {
            for target in volumes.keys() {
                if !mount_targets_reference(&self.host, target) {
                    args.extend(["--volume".into(), target.clone()]);
                }
            }
        }
        strings(&mut args, &self.host, "VolumesFrom", "--volumes-from");
        strings(&mut args, &self.host, "ExtraHosts", "--add-host");
        strings(&mut args, &self.host, "Dns", "--dns");
        strings(&mut args, &self.host, "DnsOptions", "--dns-option");
        strings(&mut args, &self.host, "DnsSearch", "--dns-search");
        strings(&mut args, &self.host, "GroupAdd", "--group-add");
        strings(&mut args, &self.host, "Links", "--link");
        strings(&mut args, &self.host, "CapAdd", "--cap-add");
        strings(&mut args, &self.host, "CapDrop", "--cap-drop");
        strings(&mut args, &self.host, "SecurityOpt", "--security-opt");

        if let Some(mode) = map_str(&self.host, "NetworkMode").filter(|m| *m != "default" && *m != "bridge") {
            args.extend(["--network".into(), mode.to_owned()]);
            if let Some(endpoint) = self.networking.get(mode) {
                if let Some(ip) = endpoint.pointer("/IPAMConfig/IPv4Address").and_then(Value::as_str) {
                    args.extend(["--ip".into(), ip.to_owned()]);
                }
                if let Some(ip) = endpoint.pointer("/IPAMConfig/IPv6Address").and_then(Value::as_str) {
                    args.extend(["--ip6".into(), ip.to_owned()]);
                }
                if let Some(aliases) = endpoint.get("Aliases").and_then(Value::as_array) {
                    for alias in aliases.iter().filter_map(Value::as_str) {
                        args.extend(["--network-alias".into(), alias.to_owned()]);
                    }
                }
                if let Some(ips) = endpoint.pointer("/IPAMConfig/LinkLocalIPs").and_then(Value::as_array) {
                    for ip in ips.iter().filter_map(Value::as_str) {
                        args.extend(["--link-local-ip".into(), ip.to_owned()]);
                    }
                }
            }
        }
        if let Some(policy) = self.host.get("RestartPolicy").and_then(Value::as_object)
            && let Some(name) = policy.get("Name").and_then(Value::as_str).filter(|n| *n != "no")
        {
            let retries = policy.get("MaximumRetryCount").and_then(Value::as_u64).unwrap_or(0);
            let value = if name == "on-failure" && retries > 0 { format!("{name}:{retries}") } else { name.to_owned() };
            args.extend(["--restart".into(), value]);
        }

        for (field, flag) in [
            ("IpcMode", "--ipc"),
            ("PidMode", "--pid"),
            ("UTSMode", "--uts"),
            ("UsernsMode", "--userns"),
            ("Cgroup", "--cgroup"),
            ("CgroupParent", "--cgroup-parent"),
            ("Runtime", "--runtime"),
            ("Isolation", "--isolation"),
            ("CpusetCpus", "--cpuset-cpus"),
            ("CpusetMems", "--cpuset-mems"),
        ] {
            flag_value(&mut args, &self.host, field, flag);
        }
        positive_number_flag(&mut args, &self.host, "NanoCpus", "--cpus", 1_000_000_000.0);
        positive_number_flag(&mut args, &self.host, "CpuShares", "--cpu-shares", 1.0);
        positive_number_flag(&mut args, &self.host, "CpuPeriod", "--cpu-period", 1.0);
        signed_number_flag(&mut args, &self.host, "CpuQuota", "--cpu-quota", |n| n != 0.0);
        positive_number_flag(&mut args, &self.host, "Memory", "--memory", 1.0);
        signed_number_flag(&mut args, &self.host, "MemorySwap", "--memory-swap", |n| n > 0.0 || n == -1.0);
        positive_number_flag(&mut args, &self.host, "MemoryReservation", "--memory-reservation", 1.0);
        signed_number_flag(&mut args, &self.host, "MemorySwappiness", "--memory-swappiness", |n| n >= 0.0);
        signed_number_flag(&mut args, &self.host, "OomScoreAdj", "--oom-score-adj", |n| n != 0.0);
        signed_number_flag(&mut args, &self.host, "PidsLimit", "--pids-limit", |n| n != 0.0);
        positive_number_flag(&mut args, &self.host, "ShmSize", "--shm-size", 1.0);
        positive_number_flag(&mut args, &self.host, "BlkioWeight", "--blkio-weight", 1.0);
        if bool_at(&self.host, "OomKillDisable") {
            args.push("--oom-kill-disable".into());
        }

        if let Some(ulimits) = self.host.get("Ulimits").and_then(Value::as_array) {
            for limit in ulimits {
                if let Some(name) = str_at(limit, "Name") {
                    let soft = limit.get("Soft").and_then(Value::as_i64).unwrap_or(0);
                    let hard = limit.get("Hard").and_then(Value::as_i64).unwrap_or(soft);
                    args.extend(["--ulimit".into(), format!("{name}={soft}:{hard}")]);
                }
            }
        }
        if let Some(log) = self.host.get("LogConfig").and_then(Value::as_object) {
            if let Some(driver) = log.get("Type").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                args.extend(["--log-driver".into(), driver.to_owned()]);
            }
            if let Some(options) = log.get("Config").and_then(Value::as_object) {
                for (key, value) in options {
                    args.extend(["--log-opt".into(), format!("{key}={}", scalar_text(value))]);
                }
            }
        }
        if let Some(sysctls) = self.host.get("Sysctls").and_then(Value::as_object) {
            for (key, value) in sysctls {
                args.extend(["--sysctl".into(), format!("{key}={}", scalar_text(value))]);
            }
        }
        if let Some(tmpfs) = self.host.get("Tmpfs").and_then(Value::as_object) {
            for (path, options) in tmpfs {
                args.extend(["--tmpfs".into(), format!("{path}:{}", scalar_text(options))]);
            }
        }
        if let Some(devices) = self.host.get("Devices").and_then(Value::as_array) {
            for device in devices {
                let Some(host) = str_at(device, "PathOnHost") else { continue };
                let target = str_at(device, "PathInContainer").unwrap_or(host);
                let permissions = str_at(device, "CgroupPermissions").unwrap_or("rwm");
                let value = if permissions == "rwm" {
                    format!("{host}:{target}")
                } else {
                    format!("{host}:{target}:{permissions}")
                };
                args.extend(["--device".into(), value]);
            }
        }
        if let Some(requests) = self.host.get("DeviceRequests").and_then(Value::as_array) {
            for request in requests {
                if let Some(value) = gpu_request(request) {
                    args.extend(["--gpus".into(), value]);
                }
            }
        }
        if let Some(health) = self.config.get("Healthcheck").and_then(Value::as_object) {
            push_health_flags(&mut args, health);
        }

        let mut trailing = Vec::new();
        if let Some(Value::Array(entry)) = self.config.get("Entrypoint") {
            if let Some(first) = entry.first().and_then(Value::as_str) {
                args.extend(["--entrypoint".into(), first.to_owned()]);
                trailing.extend(entry.iter().skip(1).filter_map(Value::as_str).map(str::to_owned));
            } else {
                args.extend(["--entrypoint".into(), String::new()]);
            }
        }
        if let Some(cmd) = self.config.get("Cmd").and_then(Value::as_array) {
            trailing.extend(cmd.iter().filter_map(Value::as_str).map(str::to_owned));
        }
        args.push(image.to_owned());
        args.extend(trailing);
        Ok(args)
    }

    fn network_connect_args(&self, id: &str) -> Vec<Vec<String>> {
        let mut out = Vec::new();
        let primary = primary_network(&self.host);
        for (network, endpoint) in &self.networking {
            if primary == Some(network.as_str()) {
                continue;
            }
            let mut args = vec!["network".into(), "connect".into()];
            if let Some(ip) = endpoint.pointer("/IPAMConfig/IPv4Address").and_then(Value::as_str) {
                args.extend(["--ip".into(), ip.to_owned()]);
            }
            if let Some(ip) = endpoint.pointer("/IPAMConfig/IPv6Address").and_then(Value::as_str) {
                args.extend(["--ip6".into(), ip.to_owned()]);
            }
            if let Some(ips) = endpoint.pointer("/IPAMConfig/LinkLocalIPs").and_then(Value::as_array) {
                for ip in ips.iter().filter_map(Value::as_str) {
                    args.extend(["--link-local-ip".into(), ip.to_owned()]);
                }
            }
            if let Some(aliases) = endpoint.get("Aliases").and_then(Value::as_array) {
                for alias in aliases.iter().filter_map(Value::as_str) {
                    args.extend(["--alias".into(), alias.to_owned()]);
                }
            }
            if let Some(options) = endpoint.get("DriverOpts").and_then(Value::as_object) {
                for (key, value) in options {
                    args.extend(["--driver-opt".into(), format!("{key}={}", scalar_text(value))]);
                }
            }
            args.extend([network.clone(), id.to_owned()]);
            out.push(args);
        }
        out
    }
}

fn refuse_self_container_network(inspect: &Value, host: &Map<String, Value>) -> IdeResult<()> {
    let Some(mode) = host.get("NetworkMode").and_then(Value::as_str).and_then(|m| m.strip_prefix("container:")) else {
        return Ok(());
    };
    let id = inspect.get("Id").and_then(Value::as_str).unwrap_or_default();
    let name = inspect.get("Name").and_then(Value::as_str).unwrap_or_default().trim_start_matches('/');
    if mode == id || mode == name || (!mode.is_empty() && id.starts_with(mode)) {
        return Err(IdeError::invalid(
            "this container shares another container's network namespace, which cannot survive its replacement",
        ));
    }
    Ok(())
}

fn preserve_existing_mounts(inspect: &Value, host: &mut Map<String, Value>) {
    let Some(mounts) = inspect.get("Mounts").and_then(Value::as_array) else { return };
    for mount in mounts {
        let Some(target) = str_at(mount, "Destination").filter(|s| !s.is_empty()) else { continue };
        if mount_targets_reference(host, target) {
            continue;
        }
        let kind = str_at(mount, "Type").unwrap_or("volume");
        let mut spec = Map::new();
        spec.insert("Type".into(), json!(kind));
        spec.insert("Target".into(), json!(target));
        if mount.get("RW").and_then(Value::as_bool) == Some(false) {
            spec.insert("ReadOnly".into(), json!(true));
        }
        match kind {
            "volume" => {
                if let Some(source) = str_at(mount, "Name").or_else(|| str_at(mount, "Source")) {
                    spec.insert("Source".into(), json!(source));
                }
            }
            "bind" => {
                if let Some(source) = str_at(mount, "Source") {
                    spec.insert("Source".into(), json!(source));
                }
                if let Some(propagation) = str_at(mount, "Propagation").filter(|s| !s.is_empty()) {
                    spec.insert("BindOptions".into(), json!({ "Propagation": propagation }));
                }
            }
            _ => {}
        }
        let list = host.entry("Mounts").or_insert_with(|| Value::Array(Vec::new()));
        if list.is_null() {
            *list = Value::Array(Vec::new());
        }
        if let Some(items) = list.as_array_mut() {
            items.push(Value::Object(spec));
        }
    }
}

fn mount_targets_reference(host: &Map<String, Value>, target: &str) -> bool {
    if host
        .get("Mounts")
        .and_then(Value::as_array)
        .is_some_and(|items| items.iter().any(|m| str_at(m, "Target") == Some(target)))
    {
        return true;
    }
    host.get("Binds").and_then(Value::as_array).is_some_and(|items| {
        items.iter().filter_map(Value::as_str).any(|bind| {
            bind == target
                || bind.starts_with(&format!("{target}:"))
                || bind.contains(&format!(":{target}:"))
                || bind.ends_with(&format!(":{target}"))
        })
    })
}

fn networking_config(inspect: &Value, host: &Map<String, Value>) -> Map<String, Value> {
    let Some(primary) = primary_network(host) else {
        return Map::new();
    };
    let default_bridge = matches!(map_str(host, "NetworkMode").unwrap_or("default"), "default" | "bridge");
    let id = inspect.get("Id").and_then(Value::as_str).unwrap_or_default();
    let short = &id[..id.len().min(12)];
    let mut out = Map::new();
    let Some(networks) = inspect.pointer("/NetworkSettings/Networks").and_then(Value::as_object) else {
        return out;
    };
    for (name, settings) in networks {
        // The default bridge is attached by NetworkMode; aliases are not supported on it.
        if default_bridge && name == primary {
            continue;
        }
        let mut endpoint = Map::new();
        if let Some(ipam) = settings.get("IPAMConfig").and_then(Value::as_object) {
            let filtered: Map<String, Value> = ipam
                .iter()
                .filter(|(_, value)| match value {
                    Value::String(s) => !s.is_empty(),
                    Value::Array(items) => !items.is_empty(),
                    _ => false,
                })
                .map(|(k, v)| (k.clone(), v.clone()))
                .collect();
            if !filtered.is_empty() {
                endpoint.insert("IPAMConfig".into(), Value::Object(filtered));
            }
        }
        if let Some(aliases) = settings.get("Aliases").and_then(Value::as_array) {
            let aliases: Vec<&str> = aliases
                .iter()
                .filter_map(Value::as_str)
                .filter(|alias| !alias.is_empty() && *alias != id && *alias != short)
                .collect();
            if !aliases.is_empty() {
                endpoint.insert("Aliases".into(), json!(aliases));
            }
        }
        if let Some(options) = settings.get("DriverOpts").and_then(Value::as_object)
            && !options.is_empty()
        {
            endpoint.insert("DriverOpts".into(), Value::Object(options.clone()));
        }
        if name == primary && endpoint.is_empty() {
            continue;
        }
        out.insert(name.clone(), Value::Object(endpoint));
    }
    out
}

fn primary_network(host: &Map<String, Value>) -> Option<&str> {
    let mode = map_str(host, "NetworkMode").unwrap_or("default");
    if matches!(mode, "host" | "none") || mode.starts_with("container:") {
        return None;
    }
    Some(if mode == "default" || mode == "bridge" { "bridge" } else { mode })
}

fn env_map(environment: &[String]) -> BTreeMap<String, String> {
    environment
        .iter()
        .map(|entry| match entry.split_once('=') {
            Some((key, value)) => (key.to_owned(), value.to_owned()),
            None => (entry.clone(), String::new()),
        })
        .collect()
}

fn container_env(inspect: &Value) -> BTreeMap<String, String> {
    let environment: Vec<String> = inspect
        .pointer("/Config/Env")
        .and_then(Value::as_array)
        .map(|items| items.iter().filter_map(Value::as_str).map(str::to_owned).collect())
        .unwrap_or_default();
    env_map(&environment)
}

fn str_at<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value.get(key).and_then(Value::as_str).filter(|s| !s.is_empty())
}

fn map_str<'a>(value: &'a Map<String, Value>, key: &str) -> Option<&'a str> {
    value.get(key).and_then(Value::as_str).filter(|s| !s.is_empty())
}

fn bool_at(value: &Map<String, Value>, key: &str) -> bool {
    value.get(key).and_then(Value::as_bool).unwrap_or(false)
}

fn flag_value(args: &mut Vec<String>, value: &Map<String, Value>, field: &str, flag: &str) {
    if let Some(text) = value.get(field).and_then(Value::as_str).filter(|s| !s.is_empty()) {
        args.extend([flag.to_owned(), text.to_owned()]);
    } else if let Some(number) = value.get(field).and_then(Value::as_i64) {
        args.extend([flag.to_owned(), number.to_string()]);
    }
}

fn positive_number_flag(args: &mut Vec<String>, value: &Map<String, Value>, field: &str, flag: &str, scale: f64) {
    signed_number_flag(args, value, field, flag, |n| n > 0.0);
    if let Some(n) = value.get(field).and_then(Value::as_f64).filter(|n| *n > 0.0)
        && scale != 1.0
        && let Some(index) = args.len().checked_sub(2)
        && args[index] == flag
    {
        let scaled = n / scale;
        let text = if (scaled.fract()).abs() < f64::EPSILON {
            format!("{scaled:.0}")
        } else {
            format!("{scaled:.4}").trim_end_matches('0').trim_end_matches('.').to_owned()
        };
        args[index + 1] = text;
    }
}

fn signed_number_flag(
    args: &mut Vec<String>,
    value: &Map<String, Value>,
    field: &str,
    flag: &str,
    accept: impl FnOnce(f64) -> bool,
) {
    let Some(number) = value.get(field).and_then(Value::as_f64) else { return };
    if accept(number) {
        args.extend([flag.to_owned(), format_number(number)]);
    }
}

fn format_number(number: f64) -> String {
    if number.fract().abs() < f64::EPSILON { format!("{number:.0}") } else { format!("{number}") }
}

fn strings(args: &mut Vec<String>, value: &Map<String, Value>, field: &str, flag: &str) {
    if let Some(items) = value.get(field).and_then(Value::as_array) {
        for item in items.iter().filter_map(Value::as_str).filter(|s| !s.is_empty()) {
            args.extend([flag.to_owned(), item.trim_start_matches('/').to_owned()]);
        }
    }
}

fn scalar_text(value: &Value) -> String {
    match value {
        Value::String(s) => s.clone(),
        other => other.to_string(),
    }
}

fn publish_spec(binding: &Value, container: &str) -> Option<String> {
    let host_ip = binding.get("HostIp").and_then(Value::as_str).unwrap_or_default();
    let host_port = binding.get("HostPort").and_then(Value::as_str).unwrap_or_default();
    let (port, protocol) = container.split_once('/').unwrap_or((container, "tcp"));
    let host = if host_ip.is_empty() {
        host_port.to_owned()
    } else {
        let ip = if host_ip.contains(':') && !host_ip.starts_with('[') {
            format!("[{host_ip}]")
        } else {
            host_ip.to_owned()
        };
        format!("{ip}:{host_port}")
    };
    if host.is_empty() { Some(format!("{port}/{protocol}")) } else { Some(format!("{host}:{port}/{protocol}")) }
}

fn mount_spec(mount: &Value) -> Option<String> {
    let kind = str_at(mount, "Type")?;
    let mut parts = vec![format!("type={kind}")];
    if let Some(source) = str_at(mount, "Source") {
        parts.push(format!("source={}", mount_csv(source)));
    }
    if let Some(target) = str_at(mount, "Target") {
        parts.push(format!("target={}", mount_csv(target)));
    }
    if mount.get("ReadOnly").and_then(Value::as_bool) == Some(true) {
        parts.push("readonly".into());
    }
    if let Some(propagation) = mount.pointer("/BindOptions/Propagation").and_then(Value::as_str)
        && !propagation.is_empty()
    {
        parts.push(format!("bind-propagation={propagation}"));
    }
    Some(parts.join(","))
}

fn mount_csv(value: &str) -> String {
    if value.contains([',', '"', '\n', '\r']) {
        format!("\"{}\"", value.replace('"', "\"\""))
    } else {
        value.to_owned()
    }
}

fn gpu_request(request: &Value) -> Option<String> {
    let capabilities = request.get("Capabilities").and_then(Value::as_array)?;
    let gpu = capabilities
        .iter()
        .filter_map(Value::as_array)
        .any(|group| group.iter().filter_map(Value::as_str).any(|cap| cap == "gpu"));
    if !gpu {
        return None;
    }
    let ids: Vec<&str> = request
        .get("DeviceIDs")
        .and_then(Value::as_array)
        .map(|items| items.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default();
    if !ids.is_empty() {
        return Some(format!("device={}", ids.join(",")));
    }
    match request.get("Count").and_then(Value::as_i64) {
        Some(n) if n > 0 => Some(n.to_string()),
        Some(-1) | None => Some("all".into()),
        Some(0) => None,
        Some(_) => Some("all".into()),
    }
}

fn push_health_flags(args: &mut Vec<String>, health: &Map<String, Value>) {
    let Some(test) = health.get("Test").and_then(Value::as_array) else { return };
    let command = match test.first().and_then(Value::as_str) {
        Some("NONE") => {
            args.push("--no-healthcheck".into());
            return;
        }
        Some("CMD-SHELL") => test.get(1).and_then(Value::as_str).map(str::to_owned),
        Some("CMD") => {
            Some(test.iter().skip(1).filter_map(Value::as_str).map(shell_word).collect::<Vec<_>>().join(" "))
        }
        _ => None,
    };
    if let Some(command) = command {
        args.extend(["--health-cmd".into(), command]);
    }
    for (field, flag) in [
        ("Interval", "--health-interval"),
        ("Timeout", "--health-timeout"),
        ("StartPeriod", "--health-start-period"),
        ("StartInterval", "--health-start-interval"),
    ] {
        if let Some(ns) = health.get(field).and_then(Value::as_i64).filter(|n| *n > 0) {
            args.extend([flag.into(), duration_ns(ns)]);
        }
    }
    if let Some(retries) = health.get("Retries").and_then(Value::as_i64).filter(|n| *n > 0) {
        args.extend(["--health-retries".into(), retries.to_string()]);
    }
}

fn shell_word(word: &str) -> String {
    if !word.is_empty() && word.bytes().all(|b| b.is_ascii_alphanumeric() || b"@%+=:,./-_".contains(&b)) {
        word.to_owned()
    } else {
        format!("'{}'", word.replace('\'', "'\\''"))
    }
}

fn duration_ns(ns: i64) -> String {
    if ns % 1_000_000_000 == 0 {
        format!("{}s", ns / 1_000_000_000)
    } else if ns % 1_000_000 == 0 {
        format!("{}ms", ns / 1_000_000)
    } else {
        format!("{ns}ns")
    }
}

/// Docker command-line arguments without environment values, for logs and progress output.
pub(crate) fn redact_args(args: &[&str]) -> Vec<String> {
    let mut out = Vec::with_capacity(args.len());
    let mut hide_value = false;
    for arg in args {
        if hide_value {
            out.push(redact_env_value(arg));
            hide_value = false;
            continue;
        }
        if matches!(*arg, "-e" | "--env") {
            out.push((*arg).to_owned());
            hide_value = true;
        } else if let Some(value) = arg.strip_prefix("--env=") {
            out.push(format!("--env={}", redact_env_value(value)));
        } else {
            out.push((*arg).to_owned());
        }
    }
    out
}

fn redact_env_value(value: &str) -> String {
    match value.split_once('=') {
        Some((key, _)) => format!("{key}=***"),
        None => "***".into(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    fn sample_inspect(running: bool) -> Value {
        json!({
            "Id": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
            "Name": "/shop",
            "Platform": "linux",
            "State": { "Running": running, "Restarting": false },
            "Config": {
                "Hostname": "shop-host",
                "Image": "shop:latest",
                "Cmd": ["serve", "--port", "8080"],
                "Entrypoint": ["/entrypoint"],
                "WorkingDir": "/app",
                "User": "1000:1000",
                "Env": ["MODE=old", "API_TOKEN=old-secret"],
                "Labels": { "app": "shop", "tier": "web" },
                "ExposedPorts": { "8080/tcp": {} },
                "Tty": false,
                "OpenStdin": false
            },
            "HostConfig": {
                "Binds": ["/host/data:/app/data:ro"],
                "PortBindings": { "8080/tcp": [{ "HostIp": "127.0.0.1", "HostPort": "18080" }] },
                "NetworkMode": "shop-net",
                "RestartPolicy": { "Name": "on-failure", "MaximumRetryCount": 3 },
                "NanoCpus": 1500000000,
                "Memory": 536870912,
                "AutoRemove": false,
                "Privileged": false
            },
            "NetworkSettings": {
                "Networks": {
                    "shop-net": { "Aliases": ["shop", "api"], "IPAMConfig": null }
                }
            },
            "Mounts": [
                {
                    "Type": "volume",
                    "Name": "shop-cache",
                    "Source": "/var/lib/docker/volumes/shop-cache/_data",
                    "Destination": "/cache",
                    "RW": false
                }
            ]
        })
    }

    #[test]
    fn engine_payload_changes_only_the_environment() {
        let inspect = sample_inspect(true);
        let prepared = PreparedCreate::new(&inspect, &["MODE=new".into(), "API_TOKEN=next-secret".into()]).unwrap();
        let body: Value = serde_json::from_str(&prepared.engine_body().unwrap()).unwrap();
        assert_eq!(body["Env"], json!(["MODE=new", "API_TOKEN=next-secret"]));
        assert_eq!(body["Image"], "shop:latest");
        assert_eq!(body["Cmd"], json!(["serve", "--port", "8080"]));
        assert_eq!(body["WorkingDir"], "/app");
        assert_eq!(body["User"], "1000:1000");
        assert_eq!(body["Labels"], json!({ "app": "shop", "tier": "web" }));
        assert_eq!(body["HostConfig"]["Binds"], json!(["/host/data:/app/data:ro"]));
        assert_eq!(body["HostConfig"]["PortBindings"]["8080/tcp"][0]["HostPort"], "18080");
        assert_eq!(body["HostConfig"]["RestartPolicy"]["Name"], "on-failure");
        assert_eq!(body["HostConfig"]["NanoCpus"], 1_500_000_000);
        assert_eq!(body["HostConfig"]["Memory"], 536_870_912);
        assert_eq!(body["NetworkingConfig"]["EndpointsConfig"]["shop-net"]["Aliases"], json!(["shop", "api"]));
        assert!(
            body["HostConfig"]["Mounts"]
                .as_array()
                .unwrap()
                .iter()
                .any(|m| m["Source"] == "shop-cache" && m["Target"] == "/cache")
        );
    }

    #[test]
    fn cli_args_keep_runtime_config_and_redact_secrets_from_logs() {
        let inspect = sample_inspect(true);
        let prepared = PreparedCreate::new(&inspect, &["MODE=new".into(), "API_TOKEN=next-secret".into()]).unwrap();
        let args = prepared.cli_args("shop-oi-new").unwrap();
        let text = args.join(" ");
        assert!(args.starts_with(&["create".into(), "--name".into(), "shop-oi-new".into()]));
        assert!(!text.contains("--image"));
        assert!(text.contains("shop:latest"));
        assert!(text.contains("--entrypoint /entrypoint"));
        assert!(text.contains("serve --port 8080"));
        assert!(text.contains("--workdir /app"));
        assert!(text.contains("--user 1000:1000"));
        assert!(text.contains("--volume /host/data:/app/data:ro"));
        assert!(text.contains("--publish 127.0.0.1:18080:8080/tcp"));
        assert!(text.contains("--network shop-net"));
        assert!(text.contains("--network-alias shop"));
        assert!(text.contains("--network-alias api"));
        assert!(text.contains("--restart on-failure:3"));
        assert!(text.contains("--cpus 1.5"));
        assert!(text.contains("--memory 536870912"));
        assert!(text.contains("--label app=shop"));
        assert!(text.contains("--env API_TOKEN=next-secret"));
        assert!(prepared.network_connect_args("new-id").is_empty());
        let refs: Vec<&str> = args.iter().map(String::as_str).collect();
        let redacted = redact_args(&refs).join(" ");
        assert!(redacted.contains("API_TOKEN=***"));
        assert!(!redacted.contains("next-secret"));
    }

    #[test]
    fn default_bridge_is_not_reconfigured_and_extra_networks_are_kept() {
        let mut inspect = sample_inspect(true);
        inspect["HostConfig"]["NetworkMode"] = json!("default");
        inspect["NetworkSettings"]["Networks"] = json!({
            "bridge": { "Aliases": ["shop", "0123456789ab"] },
            "extra": { "Aliases": ["api"] }
        });
        let prepared = PreparedCreate::new(&inspect, &["MODE=new".into()]).unwrap();
        let body: Value = serde_json::from_str(&prepared.engine_body().unwrap()).unwrap();
        assert!(body.pointer("/NetworkingConfig/EndpointsConfig/bridge").is_none());
        assert_eq!(body["NetworkingConfig"]["EndpointsConfig"]["extra"]["Aliases"], json!(["api"]));
        let connect = prepared.network_connect_args("new-id");
        assert_eq!(connect.len(), 1);
        assert!(connect[0].iter().any(|arg| arg == "extra"));
    }

    #[test]
    fn compose_override_is_targeted_and_marks_removed_values_null() {
        let service = ComposeService {
            project: "shop".into(),
            service: "web".into(),
            working_dir: ".".into(),
            files: vec!["compose.yaml".into()],
            env_files: Vec::new(),
        };
        let yaml = compose_override(
            &service,
            &["MODE=old".into(), "API_TOKEN=old-secret".into()],
            &["MODE=new".into(), "API_TOKEN=next-secret".into(), "DEBUG=1".into()],
        )
        .unwrap();
        assert_eq!(
            yaml,
            "services:\n  \"web\":\n    environment:\n      \"API_TOKEN\": \"next-secret\"\n      \"DEBUG\": \"1\"\n      \"MODE\": \"new\"\n"
        );
        let removed = compose_override(&service, &["OLD=1".into()], &[]).unwrap();
        assert!(removed.contains("\"OLD\": null"));
    }

    #[test]
    fn compose_args_recreate_only_the_target_service_with_the_override_last() {
        let dir = std::env::temp_dir();
        let base = dir.join(format!("openidea-test-compose-{}.yaml", std::process::id()));
        std::fs::write(&base, "services: {}\n").unwrap();
        let service = ComposeService {
            project: "shop".into(),
            service: "web".into(),
            working_dir: dir.to_string_lossy().into_owned(),
            files: vec![base.file_name().unwrap().to_string_lossy().into_owned()],
            env_files: Vec::new(),
        };
        let override_path = dir.join("openidea-test-override.yaml");
        let args = compose_recreate_args(&service, &override_path).unwrap();
        let text = args.join(" ");
        assert!(text.contains("--project-name shop"));
        assert!(text.contains("--no-deps"));
        assert!(text.contains("--no-build"));
        assert!(text.contains("--force-recreate web"));
        let files: Vec<_> = args.windows(2).filter(|pair| pair[0] == "--file").map(|pair| pair[1].as_str()).collect();
        assert_eq!(files.last().copied(), Some(override_path.to_str().unwrap()));
        assert_eq!(files.len(), 2);
        let _ = std::fs::remove_file(base);
    }

    #[test]
    fn temporary_override_is_removed_when_dropped() {
        let path = {
            let temp = TempOverride::new("services: {}\n").unwrap();
            assert!(temp.path.is_file());
            temp.path.clone()
        };
        assert!(!path.exists());
    }

    #[derive(Default)]
    struct FakeState {
        running: BTreeMap<String, bool>,
        names: BTreeMap<String, String>,
        create_fails: bool,
        start_fails_once: bool,
        remove_old_fails: bool,
        log: Vec<String>,
    }

    struct FakeRuntime {
        state: RefCell<FakeState>,
        initial_id: String,
    }

    impl ContainerRuntime for FakeRuntime {
        fn create(&self, name: &str, inspect: &Value, _environment: &[String]) -> IdeResult<String> {
            if self.state.borrow().create_fails {
                return Err(IdeError::internal("create failed"));
            }
            let id = "new-id".to_owned();
            let mut state = self.state.borrow_mut();
            state.log.push(format!("create {name}"));
            state.names.insert(id.clone(), name.to_owned());
            state.running.insert(id.clone(), false);
            let _ = inspect;
            Ok(id)
        }

        fn start(&self, id: &str) -> IdeResult<()> {
            let mut state = self.state.borrow_mut();
            state.log.push(format!("start {id}"));
            if state.start_fails_once && id == "new-id" {
                state.start_fails_once = false;
                return Err(IdeError::internal("ports are already allocated"));
            }
            state.running.insert(id.to_owned(), true);
            Ok(())
        }

        fn stop(&self, id: &str) -> IdeResult<()> {
            let mut state = self.state.borrow_mut();
            state.log.push(format!("stop {id}"));
            state.running.insert(id.to_owned(), false);
            Ok(())
        }

        fn rename(&self, id: &str, name: &str) -> IdeResult<()> {
            let mut state = self.state.borrow_mut();
            state.log.push(format!("rename {id} {name}"));
            state.names.insert(id.to_owned(), name.to_owned());
            Ok(())
        }

        fn remove(&self, id: &str) -> IdeResult<()> {
            let mut state = self.state.borrow_mut();
            state.log.push(format!("remove {id}"));
            if id == self.initial_id && state.remove_old_fails {
                return Err(IdeError::internal("old container is busy"));
            }
            state.running.remove(id);
            state.names.remove(id);
            Ok(())
        }

        fn inspect(&self, id_or_name: &str) -> IdeResult<Value> {
            let state = self.state.borrow();
            let (id, running) = state
                .names
                .iter()
                .find(|(_, name)| name.as_str() == id_or_name)
                .map(|(id, _)| (id.clone(), state.running.get(id).copied().unwrap_or(false)))
                .or_else(|| state.running.get(id_or_name).map(|running| (id_or_name.to_owned(), *running)))
                .ok_or_else(|| IdeError::not_found("no such container"))?;
            Ok(json!({
                "Id": id,
                "Config": { "Env": ["MODE=new", "API_TOKEN=next-secret"] },
                "State": { "Running": running, "Restarting": false }
            }))
        }

        fn running(&self, id: &str) -> IdeResult<bool> {
            Ok(self.state.borrow().running.get(id).copied().unwrap_or(false))
        }
    }

    fn fake(running: bool) -> FakeRuntime {
        FakeRuntime {
            initial_id: "old-id".into(),
            state: RefCell::new(FakeState {
                running: BTreeMap::from([("old-id".into(), running)]),
                names: BTreeMap::from([("old-id".into(), "shop".into())]),
                ..FakeState::default()
            }),
        }
    }

    fn snapshot() -> Snapshot {
        let mut snapshot = Snapshot::load(&sample_inspect(true).to_string()).unwrap();
        snapshot.id = "old-id".into();
        snapshot.name = "shop".into();
        snapshot.value["Id"] = json!(snapshot.id);
        snapshot.value["Name"] = json!("/shop");
        snapshot
    }

    fn new_env() -> Vec<String> {
        vec!["MODE=new".into(), "API_TOKEN=next-secret".into()]
    }

    #[test]
    fn replacement_swaps_names_only_after_the_new_container_is_running() {
        let runtime = fake(true);
        let cancel = CancellationToken::new();
        let id = replace_container(&runtime, &snapshot(), &new_env(), &cancel, &|_| {}).unwrap();
        assert_eq!(id, "new-id");
        let state = runtime.state.borrow();
        assert_eq!(state.names.get("new-id").map(String::as_str), Some("shop"));
        assert!(!state.names.contains_key("old-id"));
        assert_eq!(state.running.get("new-id"), Some(&true));
        let rename_old = state
            .log
            .iter()
            .position(|entry| entry == "rename old-id shop-oi-old-")
            .or_else(|| state.log.iter().position(|entry| entry.starts_with("rename old-id shop-oi-old-")));
        let remove_old = state.log.iter().position(|entry| entry == "remove old-id").unwrap();
        let stop_old = state.log.iter().position(|entry| entry == "stop old-id").unwrap();
        let start_new = state.log.iter().position(|entry| entry == "start new-id").unwrap();
        assert!(stop_old < start_new);
        assert!(rename_old.unwrap() < remove_old);
    }

    #[test]
    fn published_ports_stop_old_before_starting_the_replacement() {
        let runtime = fake(true);
        let cancel = CancellationToken::new();
        let id = replace_container(&runtime, &snapshot(), &new_env(), &cancel, &|_| {}).unwrap();
        assert_eq!(id, "new-id");
        let state = runtime.state.borrow();
        let stop_old = state.log.iter().position(|entry| entry == "stop old-id").unwrap();
        let start_new = state.log.iter().position(|entry| entry == "start new-id").unwrap();
        assert!(stop_old < start_new);
    }

    #[test]
    fn failed_replacement_never_removes_the_old_container() {
        let runtime = fake(true);
        runtime.state.borrow_mut().start_fails_once = true;
        // The retry also fails because the fake only ever succeeds once; mark it again after create.
        struct AlwaysFailStart<'a>(&'a FakeRuntime);
        impl ContainerRuntime for AlwaysFailStart<'_> {
            fn create(&self, name: &str, inspect: &Value, env: &[String]) -> IdeResult<String> {
                self.0.state.borrow_mut().start_fails_once = true;
                self.0.create(name, inspect, env)
            }
            fn start(&self, id: &str) -> IdeResult<()> {
                if id == "new-id" {
                    self.0.state.borrow_mut().log.push(format!("start {id}"));
                    return Err(IdeError::internal("new container failed"));
                }
                self.0.start(id)
            }
            fn stop(&self, id: &str) -> IdeResult<()> {
                self.0.stop(id)
            }
            fn rename(&self, id: &str, name: &str) -> IdeResult<()> {
                self.0.rename(id, name)
            }
            fn remove(&self, id: &str) -> IdeResult<()> {
                self.0.remove(id)
            }
            fn inspect(&self, id: &str) -> IdeResult<Value> {
                self.0.inspect(id)
            }
            fn running(&self, id: &str) -> IdeResult<bool> {
                self.0.running(id)
            }
        }
        let runtime = AlwaysFailStart(&runtime);
        let cancel = CancellationToken::new();
        let error = replace_container(&runtime, &snapshot(), &new_env(), &cancel, &|_| {}).unwrap_err();
        assert!(error.message.contains("previous container was restored"));
        let state = runtime.0.state.borrow();
        assert_eq!(state.names.get("old-id").map(String::as_str), Some("shop"));
        assert_eq!(state.running.get("old-id"), Some(&true));
    }
}
