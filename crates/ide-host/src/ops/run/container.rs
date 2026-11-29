//! Docker, Compose and WSL run targets: the configuration becomes a local run of the
//! docker CLI (see `ide_remote::docker`) or of `wsl.exe` (see `ide_remote::wsl`).

use crate::Host;
use ide_core::remote_settings::{RunTarget, RunTargetKind};
use ide_core::{IdeError, IdeResult};
use ide_docker::DockerEndpoint;
use ide_remote::docker::{
    ComposeService, ContainerDebug, ContainerRun, DEBUG_BOOTSTRAP, DEBUG_BOOTSTRAP_NAME, NODE_DEBUG_FOLDER,
    compose_container_root, compose_service, container_config, container_name, default_container_root, node_debug,
};
use ide_remote::target::DEBUG_PARAM;
use ide_run::RunConfig;
use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};
use std::time::SystemTime;

/// `config` rewritten to run in a new container of `target`'s image or service, and for a
/// Node.js debug run the line telling the debugger the project folder in the container.
pub(super) async fn prepare(
    host: &Host,
    root: &Path,
    target: RunTarget,
    config: RunConfig,
) -> IdeResult<(RunConfig, Option<String>)> {
    if config.kind == "dotnet" || config.kind == "dotnet-test" {
        return Err(IdeError::invalid(".NET Project requires the local machine"));
    }
    let debug = config.extras.params.get(DEBUG_PARAM).is_some_and(|v| v == "true");
    if debug && config.debug_adapter.as_deref() != Some("debugpy") && !node_debug(&config) {
        return Err(IdeError::invalid(format!(
            "'{}' can't be debugged in a container: only Python and Node.js run configurations can",
            config.name
        )));
    }
    let endpoint = endpoint(&host.data_dir, &target)?;
    let root = root.to_path_buf();
    let data_dir = host.data_dir.clone();
    host.blocking(move || {
        require_local(&endpoint, &target)?;
        let docker = ide_docker::docker_executable().ok_or_else(|| {
            IdeError::unavailable("docker executable not found; install Docker and make sure it is on PATH")
        })?;
        let container_root = container_root(&endpoint, &root, &target)?;
        let file_env = env_files(&root, &config)?;
        let (service_env, service_ports) = server_context(&data_dir, &root, &target, &config);
        let name = container_name(&config.id, &unique());
        let debugging = if debug { Some(Debugging::prepare(&data_dir)?) } else { None };
        let note = (debug && node_debug(&config)).then(|| format!("{NODE_DEBUG_FOLDER}{container_root}"));
        let config = container_config(
            &config,
            &ContainerRun {
                target: &target,
                root: &root,
                container_root: &container_root,
                docker: &docker.to_string_lossy(),
                endpoint_env: &ide_docker::run_env(&endpoint),
                file_env: &file_env,
                service_env: &service_env,
                service_ports: &service_ports,
                name: &name,
                user: user(&root, &target),
                debug: debugging.as_ref().map(|d| ContainerDebug {
                    port: d.port,
                    bootstrap_dir: &d.bootstrap_dir,
                    debugpy: d.debugpy.as_deref(),
                }),
            },
        )?;
        Ok((config, note))
    })
    .await
}

/// `config` rewritten to run in `target`'s WSL distribution.
#[cfg(not(windows))]
pub(super) async fn prepare_wsl(
    _host: &Host,
    _root: &Path,
    target: RunTarget,
    _config: RunConfig,
) -> IdeResult<RunConfig> {
    Err(IdeError::unavailable(format!("Run target '{}' is a WSL distribution: WSL needs Windows", target.name)))
}

/// `config` rewritten to run in `target`'s WSL distribution.
#[cfg(windows)]
pub(super) async fn prepare_wsl(
    host: &Host,
    root: &Path,
    target: RunTarget,
    config: RunConfig,
) -> IdeResult<RunConfig> {
    let debug = config.extras.params.get(DEBUG_PARAM).is_some_and(|v| v == "true");
    if debug && config.debug_adapter.as_deref() != Some("debugpy") {
        return Err(IdeError::invalid(format!(
            "'{}' can't be debugged in WSL: only Python run configurations can",
            config.name
        )));
    }
    let root = root.to_path_buf();
    let data_dir = host.data_dir.clone();
    host.blocking(move || {
        let linux_root = ide_remote::wsl::project_root(&target, &root)?;
        let file_env = env_files(&root, &config)?;
        // `WSLENV` set for every WSL command on this machine (`setx WSLENV …`): the run's own
        // value replaces it for `wsl.exe`, so its names are carried over (see `wsl_config`).
        let inherited = std::env::var("WSLENV").ok();
        let debugging = if debug { Some(wsl_debug(&data_dir, &target)?) } else { None };
        ide_remote::wsl::wsl_config(
            &config,
            &target,
            &root,
            &linux_root,
            ide_core::wsl::EXE,
            &file_env,
            inherited.as_deref(),
            debugging.as_ref(),
        )
    })
    .await
}

/// The project can only be bind-mounted from a daemon on this machine.
pub(crate) fn require_local(endpoint: &DockerEndpoint, target: &RunTarget) -> IdeResult<()> {
    if !ide_docker::endpoint_is_local(endpoint)? {
        return Err(IdeError::invalid(format!(
            "Run target '{}' uses a Docker daemon on another machine: the project can only be mounted from a local one",
            target.name
        )));
    }
    Ok(())
}

/// Where the project is in the target's containers.
pub(crate) fn container_root(endpoint: &DockerEndpoint, root: &Path, target: &RunTarget) -> IdeResult<String> {
    Ok(match target.container_root.trim() {
        "" if target.kind == RunTargetKind::Compose => {
            let json = ide_docker::compose_config(endpoint, root, &target.compose_files)?;
            compose_container_root(&json, target.service.trim(), root)?
        }
        "" => default_container_root(root),
        folder => folder.to_owned(),
    })
}

/// Compose files `docker compose` reads when a target names none.
const DEFAULT_COMPOSE_FILES: [&str; 8] = [
    "compose.yaml",
    "compose.yml",
    "docker-compose.yaml",
    "docker-compose.yml",
    "compose.override.yaml",
    "compose.override.yml",
    "docker-compose.override.yaml",
    "docker-compose.override.yml",
];

type Mounts = Vec<(PathBuf, String)>;
/// The modification times of the Compose files a result was read with.
type Stamp = Vec<Option<SystemTime>>;

/// `docker compose config` per project and target, until a Compose file changes.
type ServiceCache = HashMap<(PathBuf, String), (Stamp, ComposeService)>;
static COMPOSE_SERVICES: LazyLock<Mutex<ServiceCache>> = LazyLock::new(Default::default);

/// The folders of the project a container of `target` mounts: `(folder here, folder in
/// the container)`. A Compose service's come from `docker compose config` (cached).
pub(crate) fn mounts(data_dir: &Path, root: &Path, target: &RunTarget) -> IdeResult<Mounts> {
    match target.container_root.trim() {
        "" if target.kind == RunTargetKind::Compose => {}
        "" => return Ok(vec![(root.to_path_buf(), default_container_root(root))]),
        folder => return Ok(vec![(root.to_path_buf(), folder.to_owned())]),
    }
    Ok(compose_service_of(data_dir, root, target)?.mounts.into_iter().map(|(s, t)| (PathBuf::from(s), t)).collect())
}

/// What `docker compose config` says of `target`'s service (cached until a Compose file changes).
fn compose_service_of(data_dir: &Path, root: &Path, target: &RunTarget) -> IdeResult<ComposeService> {
    let files: Vec<PathBuf> = if target.compose_files.iter().all(|f| f.trim().is_empty()) {
        DEFAULT_COMPOSE_FILES.iter().map(|f| root.join(f)).collect()
    } else {
        target.compose_files.iter().map(|f| root.join(f.trim())).collect()
    };
    let stamp: Stamp = files.iter().map(|f| std::fs::metadata(f).and_then(|m| m.modified()).ok()).collect();
    let key = (root.to_path_buf(), format!("{}\0{}\0{}", target.id, target.service, target.compose_files.join(";")));
    let cache = || COMPOSE_SERVICES.lock().unwrap_or_else(|e| e.into_inner());
    if let Some((seen, service)) = cache().get(&key)
        && *seen == stamp
    {
        return Ok(service.clone());
    }
    let json = ide_docker::compose_config(&endpoint(data_dir, target)?, root, &target.compose_files)?;
    let service = compose_service(&json, target.service.trim())?;
    cache().insert(key, (stamp, service.clone()));
    Ok(service)
}

/// Variables a development server in the container finds besides the configuration's: the
/// Compose service's `environment` (and published ports), and the `.env` / `.flaskenv` of the
/// folder it runs in. Best effort: a Compose file `docker compose config` can't read gives none.
fn server_context(
    data_dir: &Path,
    root: &Path,
    target: &RunTarget,
    config: &RunConfig,
) -> (BTreeMap<String, String>, Vec<(u16, u16)>) {
    let service = if target.kind == RunTargetKind::Compose {
        compose_service_of(data_dir, root, target).unwrap_or_default()
    } else {
        ComposeService::default()
    };
    let cwd = config.cwd.as_ref().map_or(root.to_path_buf(), |c| root.join(c));
    let dotenv: Vec<PathBuf> = [".env", ".flaskenv"].iter().map(|f| cwd.join(f)).filter(|f| f.is_file()).collect();
    let mut env = ide_run::envfile::load(&dotenv, &BTreeMap::new()).unwrap_or_default();
    env.extend(service.environment);
    (env, service.ports)
}

/// What a debug run mounts and publishes.
struct Debugging {
    port: u16,
    bootstrap_dir: PathBuf,
    debugpy: Option<PathBuf>,
}

impl Debugging {
    fn prepare(data_dir: &Path) -> IdeResult<Self> {
        // The bootstrap is (re)written on each run, so it matches this version of the IDE.
        let bootstrap_dir = data_dir.join("container-debug");
        std::fs::create_dir_all(&bootstrap_dir)?;
        std::fs::write(bootstrap_dir.join(DEBUG_BOOTSTRAP_NAME), DEBUG_BOOTSTRAP)?;
        Ok(Self { port: free_port()?, bootstrap_dir, debugpy: ide_debugpy(data_dir) })
    }
}

/// The managed install the local debugger falls back to (`ide_dap::adapter::prepare_debugpy`):
/// the folder holding the `debugpy` package, when it is installed.
pub(super) fn ide_debugpy(data_dir: &Path) -> Option<PathBuf> {
    let tools = ide_dap::adapter::tools_root().unwrap_or_else(|| ide_tools::tools_dir(data_dir));
    let lib = ide_tools::python_lib_dir(&tools, ide_dap::adapter::DEBUGPY_TOOL);
    lib.join("debugpy").join("__init__.py").is_file().then_some(lib)
}

/// The container debugger's bootstrap and the IDE's debugpy, as `target`'s distribution reads
/// them: through its own `wslpath`, which follows a custom automount root, else `/mnt/<drive>`.
#[cfg(windows)]
fn wsl_debug(data_dir: &Path, target: &RunTarget) -> IdeResult<ide_remote::wsl::WslDebug> {
    let d = Debugging::prepare(data_dir)?;
    let distro = target.distro.trim();
    let in_wsl = |path: &Path| ide_core::wsl::wslpath(distro, path).or_else(|| ide_core::wsl::linux_path(path, distro));
    let bootstrap = d.bootstrap_dir.join(DEBUG_BOOTSTRAP_NAME);
    let bootstrap = in_wsl(&bootstrap).ok_or_else(|| {
        IdeError::invalid(format!("WSL can't read the IDE's debugger bootstrap at {}", bootstrap.display()))
    })?;
    let debugpy = d.debugpy.as_deref().and_then(in_wsl);
    Ok(ide_remote::wsl::WslDebug { port: d.port, bootstrap, debugpy })
}

/// A port nobody listens on here: debugpy listens on the same port in the container,
/// published on the loopback interface.
fn free_port() -> IdeResult<u16> {
    let listener = std::net::TcpListener::bind(("127.0.0.1", 0))?;
    Ok(listener.local_addr()?.port())
}

/// The target's Docker connection (Services tool window), by id; none = the CLI's daemon.
pub(crate) fn endpoint(data_dir: &Path, target: &RunTarget) -> IdeResult<DockerEndpoint> {
    let id = target.docker_connection.trim();
    if id.is_empty() {
        return Ok(DockerEndpoint::Default);
    }
    ide_docker::load_settings(data_dir).connections.into_iter().find(|c| c.id == id).map(|c| c.endpoint).ok_or_else(
        || {
            IdeError::not_found(format!(
                "Run target '{}' uses a Docker connection that no longer exists; choose one in Settings › Run Targets",
                target.name
            ))
        },
    )
}

/// The configuration's `.env` files, read here: the container gets their variables.
fn env_files(root: &Path, config: &RunConfig) -> IdeResult<BTreeMap<String, String>> {
    let extras = &config.extras;
    if extras.env_files.is_empty() {
        return Ok(BTreeMap::new());
    }
    let paths: Vec<PathBuf> = extras
        .env_files
        .iter()
        .map(|f| if Path::new(f).is_absolute() { PathBuf::from(f) } else { root.join(f) })
        .collect();
    let base = if extras.include_system_env { ide_run::system_env() } else { BTreeMap::new() };
    ide_run::envfile::load(&paths, &base).map_err(|e| IdeError::not_found(format!("cannot read .env file: {e}")))
}

/// On Linux the container writes files as the project folder's owner, unless the
/// target keeps the image's user. Docker Desktop and OrbStack map ownership themselves.
fn user(root: &Path, target: &RunTarget) -> Option<(u32, u32)> {
    #[cfg(target_os = "linux")]
    if !target.image_user {
        use std::os::unix::fs::MetadataExt;
        return std::fs::metadata(root).ok().map(|m| (m.uid(), m.gid()));
    }
    let _ = (root, target);
    None
}

/// Distinguishes runs of the same configuration.
fn unique() -> String {
    use std::sync::atomic::{AtomicU32, Ordering};
    static COUNT: AtomicU32 = AtomicU32::new(0);
    let secs = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_secs());
    format!("{:x}-{}", secs & 0xff_ffff, COUNT.fetch_add(1, Ordering::Relaxed))
}
