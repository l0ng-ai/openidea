//! Settings › Build, Execution, Deployment › Docker. The choice is read when OpenIDEA starts, and a
//! change applies after a restart, so nothing running ever meets another engine.

use super::{
    DockerAvailability, DockerEndpoint, IdeError, IdeResult, auto, docker_cli, engine, explicit_cli, missing_cli,
    podman,
};
use ide_core::cli_process::{CliTool, Decoding};
use ide_core::container::CHOSEN;
use ide_core::error::ErrorKind;
use ide_core::process::host_var_os;
use ide_core::settings::{ContainerEngine, DockerCliSettings};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime};

/// How long an engine may take to answer, as Services waits for one that was not chosen.
const LIMIT: Duration = Duration::from_secs(15);

static SETTING: OnceLock<DockerCliSettings> = OnceLock::new();

/// Takes the choice for this process.
pub fn start(settings: &DockerCliSettings) {
    let _ = SETTING.set(relevant(settings));
}

/// Auto uses no path.
fn relevant(settings: &DockerCliSettings) -> DockerCliSettings {
    match settings.engine {
        ContainerEngine::Auto => DockerCliSettings::default(),
        engine => DockerCliSettings { engine, executable: settings.executable.trim().into() },
    }
}

/// The chosen program, or that program (`None`: Docker's socket may still answer) and why it cannot
/// be used. An answer is kept for the very file that gave it. A failure is shared only with those who
/// asked before it was known.
pub(super) fn chosen() -> Option<Result<PathBuf, (Option<PathBuf>, IdeError)>> {
    type Found = IdeResult<(PathBuf, Option<(u64, Option<SystemTime>)>)>;
    static LAST: Mutex<Option<(Instant, Found)>> = Mutex::new(None);
    let settings = SETTING.get().filter(|s| s.engine != ContainerEngine::Auto)?;
    let stamp = |cli: &Path| cli.metadata().ok().map(|file| (file.len(), file.modified().ok()));
    let asked = Instant::now();
    let mut last = LAST.lock().unwrap();
    let found = match &*last {
        Some((_, Ok((cli, file)))) if file.is_some() && stamp(cli) == *file => Ok(cli.clone()),
        Some((at, Err(e))) if *at > asked => Err(e.clone()),
        _ => {
            let found = find(settings).and_then(|cli| {
                let file = stamp(&cli);
                let podman = is_podman(&cli)?;
                *CHOSEN.write().unwrap() = Some((cli.clone(), podman));
                Ok((cli, file))
            });
            *last = Some((Instant::now(), found.clone()));
            found.map(|(cli, _)| cli)
        }
    };
    Some(found.map_err(|e| ((!only_socket(settings, &e)).then(|| program(settings).into()), e)))
}

/// Docker without its command can still be reached through its socket, as with Auto.
fn only_socket(settings: &DockerCliSettings, e: &IdeError) -> bool {
    settings.engine != ContainerEngine::Podman && settings.executable.is_empty() && e.kind == ErrorKind::NotFound
}

fn program(settings: &DockerCliSettings) -> &str {
    match (settings.executable.as_str(), settings.engine) {
        ("", ContainerEngine::Podman) => "podman",
        ("", _) => "docker",
        (path, _) => path,
    }
}

fn find(settings: &DockerCliSettings) -> IdeResult<PathBuf> {
    let (program, path) = (program(settings), Path::new(&settings.executable));
    let parts = path.components().count();
    let found = explicit_cli().or_else(|| match (settings.engine, parts) {
        (ContainerEngine::Auto, _) => auto(&DockerEndpoint::Default),
        (ContainerEngine::Docker, 0) => docker_cli(),
        (ContainerEngine::Podman, 0) => podman::installed(),
        _ if path.is_absolute() => Some(path.to_owned()).filter(|path| path.is_file()),
        (_, 1) => which::which(path).or_else(|_| which::which_in(path, host_var_os("PATH"), ".")).ok(),
        _ => None,
    });
    match found {
        Some(cli) => Ok(podman::alias(&cli).unwrap_or(cli)),
        // It would be another file in every folder a run starts in.
        None if path.is_relative() && parts > 1 => Err(IdeError::invalid(format!(
            "{program} is not a full path or a command on PATH. Check Settings › Docker"
        ))),
        None if settings.engine == ContainerEngine::Auto => Err(IdeError::not_found(missing_cli().message)),
        None => Err(IdeError::not_found(format!("{program} was not found. Check Settings › Docker"))),
    }
}

/// Which engine `cli` is, by what it says about itself also while its daemon or machine is off.
/// Podman's `--version` gives only its file name, and `podman-compose --version` names Podman too.
fn is_podman(cli: &Path) -> IdeResult<bool> {
    let end = Instant::now() + LIMIT;
    // A program that cannot even say this cannot be used, whatever its words are.
    let ask = |args: &[&str]| {
        ask(cli, args, end).map_err(|e| match e.kind {
            ErrorKind::Unavailable => could_not_start(cli, &e.message),
            _ => e,
        })
    };
    if ask(&["--version"])?.lines().any(|line| line.starts_with("Docker version ")) {
        return Ok(false);
    }
    if ask(&["--help"])?.lines().any(|line| line.trim() == "Manage pods, containers and images") {
        return Ok(true);
    }
    let program = cli.display();
    Err(IdeError::invalid(format!("{program} is neither Docker nor Podman. Check Settings › Docker")))
}

fn could_not_start(cli: &Path, reason: &str) -> IdeError {
    let (program, reason) = (cli.display(), reason.trim_end_matches('.'));
    IdeError::invalid(format!("{program} could not be started: {reason}. Check Settings › Docker"))
}

/// What the program prints. Its own words for a failure are `Unavailable`, on one line.
fn ask(cli: &Path, args: &[&str], end: Instant) -> IdeResult<String> {
    let program = cli.display();
    let mut cmd = Command::new(cli);
    cmd.args(args);
    let tool = CliTool::new("it", Decoding::ToolOutput).max_output(16 * 1024);
    let out =
        tool.run(cmd, end.saturating_duration_since(Instant::now()), None).map_err(|e| match Instant::now() < end {
            true => could_not_start(cli, e.message.trim_start_matches("could not run it: ")),
            false => IdeError::invalid(format!("{program} did not respond in time. Check Settings › Docker")),
        })?;
    if out.success {
        return Ok(out.stdout);
    }
    let words = [&out.stderr, &out.stdout].map(|text| text.split_whitespace().collect::<Vec<_>>().join(" "));
    match words.iter().find(|text| !text.is_empty()) {
        Some(said) => Err(IdeError::unavailable(said.chars().take(500).collect::<String>())),
        None => Err(IdeError::invalid(format!("{program} failed without a message. Check Settings › Docker"))),
    }
}

#[derive(serde::Serialize, specta::Type)]
pub struct DockerDetection {
    pub path: Option<String>,
    pub overridden: bool,
    /// The saved choice is not the one in use.
    pub restart: bool,
}

/// What `engine` finds without a path.
pub fn detect(engine: ContainerEngine, saved: &DockerCliSettings) -> DockerDetection {
    let found = find(&DockerCliSettings { engine, ..Default::default() }).ok();
    let overridden = explicit_cli().is_some();
    let restart = !overridden && relevant(saved) != SETTING.get().cloned().unwrap_or_default();
    DockerDetection { path: found.as_deref().map(ide_core::ipc_path::to_ipc), overridden, restart }
}

/// Settings › Docker › Test: the engine and version of a choice that is not saved yet.
pub fn test_cli(settings: &DockerCliSettings) -> IdeResult<String> {
    let settings = relevant(settings);
    let cli = match find(&settings) {
        Err(e) if only_socket(&settings, &e) => {
            return match engine::availability(&DockerEndpoint::Default, LIMIT) {
                Some(DockerAvailability::Ready { server_version, .. }) => Ok(format!("Docker {server_version}")),
                _ => Err(e),
            };
        }
        found => found?,
    };
    let name = if is_podman(&cli)? { "Podman" } else { "Docker" };
    // The version it reached, as Services shows it. Podman on Linux has no server.
    let version = "{{if .Server}}{{.Server.Version}}{{else}}{{.Client.Version}}{{end}}";
    let version = ask(&cli, &["version", "--format", version], Instant::now() + LIMIT)?;
    let version: String = version.lines().last().unwrap_or_default().trim().chars().take(50).collect();
    Ok(format!("{name} {version}"))
}
