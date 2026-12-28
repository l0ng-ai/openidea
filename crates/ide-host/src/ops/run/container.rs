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
use ide_remote::target::{DEBUG_PARAM, XDEBUG_PORT_PARAM};
use ide_run::RunConfig;
use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};
use std::time::SystemTime;

/// `config` rewritten to run in a new container of `target`'s image or service, and for a
/// Node.js or Go debug run the line telling the debugger the project folder in the container.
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
    let php = debug && config.debug_adapter.as_deref() == Some("php-debug");
    let go = ide_remote::delve::go_debug(&config);
    if debug && !php && config.debug_adapter.as_deref() != Some("debugpy") && !node_debug(&config) && !go {
        return Err(IdeError::invalid(format!(
            "'{}' can't be debugged in a container: only Python, Node.js, Go and PHP run configurations can",
            config.name
        )));
    }
    // Xdebug connects to the debugger, which listens already: nothing is mounted or published.
    let xdebug = match config.extras.params.get(XDEBUG_PORT_PARAM).map(|p| p.parse::<u16>()) {
        Some(Ok(port)) if php => Some(port),
        _ if php => {
            return Err(IdeError::invalid(format!(
                "'{}' has no port for Xdebug to connect to: debug it with the Debug action",
                config.name
            )));
        }
        _ => None,
    };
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
        let debugging = if debug && !php { Some(Debugging::prepare(&data_dir)?) } else { None };
        let note = if debug && node_debug(&config) {
            Some(format!("{NODE_DEBUG_FOLDER}{container_root}"))
        } else if debug && go {
            Some(format!("{}{container_root}", ide_remote::delve::GO_DEBUG_FOLDER))
        } else {
            None
        };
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
                xdebug,
            },
        )?;
        Ok((config, note))
    })
    .await
}

/// `config` rewritten to run in `target`'s WSL distribution.
pub(super) async fn prepare_wsl(
    host: &Host,
    root: &Path,
    target: RunTarget,
    config: RunConfig,
) -> IdeResult<RunConfig> {
    if !cfg!(windows) {
        return Err(IdeError::invalid(format!(
            "Run target '{}' is a WSL distribution: WSL needs Windows",
            target.name
        )));
    }
    let root = root.to_path_buf();
    host.blocking(move || {
        let linux_root = ide_remote::wsl::project_root(&target, &root)?;
        let file_env = env_files(&root, &config)?;
        let inherited = std::env::var("WSLENV").ok();
        ide_remote::wsl::wsl_config(
            &config,
            &target,
            &root,
            &linux_root,
            ide_core::wsl::EXE,
            &file_env,
            inherited.as_deref(),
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

/// The Docker, Compose or WSL run target PHP runs in: **Run in target** of Settings › PHP, else
/// the project's default target. A WSL target counts on Windows only: elsewhere, such as for a
/// teammate sharing the project's settings, PHP runs here as it would without one.
pub(crate) fn php_target(settings: &ide_core::settings::Settings) -> Option<RunTarget> {
    let id = match settings.languages.php.run_target.trim() {
        "local" => return None,
        "" => settings.run.default_target.trim(),
        id => id,
    };
    let supported = |t: &&RunTarget| {
        t.id == id
            && match t.kind {
                RunTargetKind::Docker | RunTargetKind::Compose => true,
                RunTargetKind::Wsl => cfg!(windows),
                RunTargetKind::Ssh => false,
            }
    };
    settings.run_targets.iter().find(supported).cloned()
}

/// A run target (Docker, Compose or WSL) for the tools of the project that PHP runs (PHPStan,
/// PHP-CS-Fixer, Laravel Pint).
pub(crate) enum PhpSandbox {
    Container(PhpContainer),
    Wsl(PhpWsl),
}

impl PhpSandbox {
    pub(crate) fn open(data_dir: &Path, root: &Path, target: &RunTarget) -> IdeResult<Self> {
        match target.kind {
            RunTargetKind::Docker | RunTargetKind::Compose => {
                Ok(Self::Container(PhpContainer::open(data_dir, root, target)?))
            }
            RunTargetKind::Wsl => Ok(Self::Wsl(PhpWsl::open(root, target)?)),
            RunTargetKind::Ssh => {
                Err(IdeError::invalid(format!("Run target '{}' is not supported for PHP tools", target.name)))
            }
        }
    }

    /// `file` as the target names it.
    pub(crate) fn path(&self, file: &Path) -> IdeResult<String> {
        match self {
            Self::Container(c) => c.path(file),
            Self::Wsl(w) => w.path(file),
        }
    }

    /// The file here of a path the tool reports.
    pub(crate) fn local(&self, path: &str) -> Option<PathBuf> {
        match self {
            Self::Container(c) => c.local(path),
            Self::Wsl(w) => w.local(path),
        }
    }

    /// The folder inside the target where a host temporary folder `dir` can be read and written,
    /// and any container bind mounts needed to expose it.
    pub(crate) fn temp_dir(&self, dir: &Path, mount: &str) -> IdeResult<(String, Vec<(PathBuf, String)>)> {
        match self {
            Self::Container(_) => Ok((mount.to_owned(), vec![(dir.to_path_buf(), mount.to_owned())])),
            Self::Wsl(w) => Ok((w.path(dir)?, Vec::new())),
        }
    }

    /// `php args` in the target, run in its folder `cwd`, and the container's name if one was
    /// started (so cancellation or timeout can remove it).
    pub(crate) fn command(
        &self,
        cwd: &str,
        volumes: &[(PathBuf, String)],
        args: &[String],
    ) -> IdeResult<(std::process::Command, Option<String>)> {
        match self {
            Self::Container(c) => {
                let (command, name) = c.command(cwd, volumes, args)?;
                Ok((command, Some(name)))
            }
            Self::Wsl(w) => Ok((w.command(cwd, args)?, None)),
        }
    }

    /// Stops a container tool: ending the docker CLI leaves its container running.
    pub(crate) fn remove(&self, name: &str) {
        if let Self::Container(c) = self {
            c.remove(name);
        }
    }
}

/// A WSL run target for the tools of the project that PHP runs.
pub(crate) struct PhpWsl {
    target: RunTarget,
    root: PathBuf,
    linux_root: String,
}

impl PhpWsl {
    fn open(root: &Path, target: &RunTarget) -> IdeResult<Self> {
        if !cfg!(windows) {
            return Err(IdeError::invalid(format!(
                "Run target '{}' is a WSL distribution: WSL needs Windows",
                target.name
            )));
        }
        let distro = target.distro.trim();
        if !ide_core::wsl::is_valid_distro(distro) {
            return Err(IdeError::invalid(format!(
                "Run target '{}' has no WSL distribution; choose one in Settings › Run Targets",
                target.name
            )));
        }
        let linux_root = ide_remote::wsl::project_root(target, root)?;
        Ok(Self { target: target.clone(), root: root.to_path_buf(), linux_root })
    }

    fn path(&self, file: &Path) -> IdeResult<String> {
        ide_remote::wsl::linux_file(file, &self.target, &self.root, &self.linux_root)
    }

    fn local(&self, path: &str) -> Option<PathBuf> {
        ide_remote::wsl::local_file(path, &self.target, &self.root)
    }

    fn command(&self, cwd: &str, args: &[String]) -> IdeResult<std::process::Command> {
        let mut command = std::process::Command::new(ide_core::wsl::EXE);
        command
            .args(ide_remote::wsl::php_tool_args(&self.target, cwd, args)?)
            .env("WSL_UTF8", "1")
            .current_dir(&self.root);
        Ok(command)
    }
}

/// A run target's containers for the tools of the project that PHP runs (PHPStan, PHP-CS-Fixer,
/// Laravel Pint).
pub(crate) struct PhpContainer {
    target: RunTarget,
    root: PathBuf,
    container_root: String,
    docker: PathBuf,
    env: BTreeMap<String, String>,
    mounts: Mounts,
    user: Option<(u32, u32)>,
}

impl PhpContainer {
    pub(crate) fn open(data_dir: &Path, root: &Path, target: &RunTarget) -> IdeResult<Self> {
        let endpoint = endpoint(data_dir, target)?;
        require_local(&endpoint, target)?;
        let docker = ide_docker::docker_executable().ok_or_else(|| {
            IdeError::unavailable("docker executable not found; install Docker and make sure it is on PATH")
        })?;
        let mounts = mounts(data_dir, root, target)?;
        // A Docker target mounts the project there; a Compose service has its own mounts.
        let container_root = match mounts.as_slice() {
            [(_, folder)] if target.kind == RunTargetKind::Docker => folder.clone(),
            _ => String::new(),
        };
        Ok(Self {
            target: target.clone(),
            root: root.to_path_buf(),
            container_root,
            docker,
            env: ide_docker::run_env(&endpoint),
            mounts,
            user: user(root, target),
        })
    }

    /// `file` as the container names it.
    pub(crate) fn path(&self, file: &Path) -> IdeResult<String> {
        ide_remote::docker::container_file(file, &self.mounts).ok_or_else(|| {
            IdeError::invalid(format!(
                "{} is not in a folder that run target '{}' mounts",
                file.display(),
                self.target.name
            ))
        })
    }

    /// The file here of a path the tool reports.
    pub(crate) fn local(&self, path: &str) -> Option<PathBuf> {
        ide_remote::docker::mounted_file(path, &self.mounts)
    }

    /// `php args` in a new container, run in its folder `cwd`, and the container's name.
    pub(crate) fn command(
        &self,
        cwd: &str,
        volumes: &[(PathBuf, String)],
        args: &[String],
    ) -> IdeResult<(std::process::Command, String)> {
        let name = container_name("php-tool", &unique());
        let tool = ide_remote::docker::PhpTool {
            target: &self.target,
            root: &self.root,
            container_root: &self.container_root,
            name: &name,
            cwd,
            volumes,
            user: self.user,
        };
        let mut command = std::process::Command::new(&self.docker);
        command.args(ide_remote::docker::php_tool_args(&tool, args)?).envs(&self.env).current_dir(&self.root);
        Ok((command, name))
    }

    /// Stops a tool: ending the docker CLI leaves its container running.
    pub(crate) fn remove(&self, name: &str) {
        use std::process::Stdio;
        let mut command = std::process::Command::new(&self.docker);
        command.args(["rm", "--force", name]).envs(&self.env);
        command.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
        ide_core::process::prepare(&mut command);
        let _ = command.status();
    }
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

/// A port nobody listens on here: debugpy listens on the same port in the container,
/// published on the loopback interface; the PHP debugger listens on it for Xdebug.
pub(super) fn free_port() -> IdeResult<u16> {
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
pub(crate) fn env_files(root: &Path, config: &RunConfig) -> IdeResult<BTreeMap<String, String>> {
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

#[cfg(test)]
mod tests {
    use super::*;
    use ide_core::settings::Settings;

    fn target(id: &str, kind: RunTargetKind) -> RunTarget {
        RunTarget {
            id: id.into(),
            name: id.into(),
            kind,
            distro: if kind == RunTargetKind::Wsl { "Ubuntu-24.04".into() } else { String::new() },
            ..Default::default()
        }
    }

    #[test]
    fn php_target_selects_docker_compose_and_wsl_but_not_ssh_or_local() {
        let mut s = Settings {
            run_targets: vec![
                target("docker", RunTargetKind::Docker),
                target("compose", RunTargetKind::Compose),
                target("wsl", RunTargetKind::Wsl),
                target("ssh", RunTargetKind::Ssh),
            ],
            ..Default::default()
        };

        for id in ["docker", "compose"] {
            s.languages.php.run_target = id.into();
            assert_eq!(php_target(&s).map(|t| t.id), Some(id.to_owned()));
        }
        // WSL only exists on Windows; elsewhere PHP runs here.
        let wsl = cfg!(windows).then(|| "wsl".to_owned());
        s.languages.php.run_target = "wsl".into();
        assert_eq!(php_target(&s).map(|t| t.id), wsl);

        s.languages.php.run_target = "ssh".into();
        assert_eq!(php_target(&s), None);
        s.languages.php.run_target = "missing".into();
        assert_eq!(php_target(&s), None);

        // Empty falls back to the project's default target; "local" overrides it.
        s.languages.php.run_target = String::new();
        s.run.default_target = "wsl".into();
        assert_eq!(php_target(&s).map(|t| t.id), wsl);
        s.run.default_target = "docker".into();
        assert_eq!(php_target(&s).map(|t| t.id), Some("docker".to_owned()));

        s.languages.php.run_target = "local".into();
        assert_eq!(php_target(&s), None);

        s.languages.php.run_target = String::new();
        s.run.default_target = "ssh".into();
        assert_eq!(php_target(&s), None);
    }

    #[test]
    fn php_sandbox_handles_wsl_and_rejects_ssh() {
        let data_dir = Path::new("data");
        let ssh = target("ssh", RunTargetKind::Ssh);
        let err = PhpSandbox::open(data_dir, Path::new(r"C:\work\proj"), &ssh).err().unwrap();
        assert!(err.message.contains("not supported for PHP tools"), "{}", err.message);

        let wsl = target("wsl", RunTargetKind::Wsl);
        #[cfg(windows)]
        {
            let root = Path::new(r"C:\work\proj");
            let sandbox = PhpSandbox::open(data_dir, root, &wsl).unwrap();
            assert_eq!(sandbox.path(&root.join("src").join("A.php")).unwrap(), "/mnt/c/work/proj/src/A.php");
            assert_eq!(sandbox.local("/mnt/c/work/proj/src/A.php"), Some(root.join("src").join("A.php")));

            let (copy_dir, volumes) = sandbox.temp_dir(Path::new(r"C:\tmp\fix"), "/openidea-pint").unwrap();
            assert_eq!(copy_dir, "/mnt/c/tmp/fix");
            assert!(volumes.is_empty(), "WSL reads host temp folders directly without bind volumes");

            let (cmd, container) =
                sandbox.command("/mnt/c/work/proj", &volumes, &["vendor/bin/phpstan".into()]).unwrap();
            assert_eq!(container, None);
            assert_eq!(cmd.get_program(), ide_core::wsl::EXE);
            let args: Vec<_> = cmd.get_args().map(|a| a.to_string_lossy().into_owned()).collect();
            assert_eq!(
                args,
                [
                    "-d",
                    "Ubuntu-24.04",
                    "--cd",
                    "/mnt/c/work/proj",
                    "--exec",
                    "env",
                    "XDEBUG_MODE=off",
                    "php",
                    "vendor/bin/phpstan",
                ]
            );
            assert!(cmd.get_envs().any(|(k, v)| k == "WSL_UTF8" && v == Some("1".as_ref())));

            let no_distro = RunTarget { distro: String::new(), ..wsl.clone() };
            let err = PhpSandbox::open(data_dir, root, &no_distro).err().unwrap();
            assert!(err.message.contains("no WSL distribution"), "{}", err.message);

            let err = PhpSandbox::open(data_dir, Path::new(r"\\server\share\proj"), &wsl).err().unwrap();
            assert!(err.message.contains("set the project's Linux path"), "{}", err.message);
        }

        #[cfg(not(windows))]
        {
            let err = PhpSandbox::open(data_dir, Path::new("/work/proj"), &wsl).err().unwrap();
            assert!(err.message.contains("WSL needs Windows"), "{}", err.message);
        }
    }
}
