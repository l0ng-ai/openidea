//! `devcontainer_*`: the project's dev container for agents. Which container is the project's
//! is decided by the labels the Dev Containers CLI puts on it (folder and configuration file);
//! nothing else is ever touched. Starting and running go through the CLI, listing, logs and
//! stopping through `ops::docker`.

use super::run::agent::{Execution, tab_name};
use super::run::agent_tools::{
    INTERVENTIONS, MAX_LINES, NAME, OUTPUT, SEQUENCE, TRUNCATE_MODE, Tab, busy, start_in_tab,
};
use super::run::timeout;
use super::tool::{Call, Output, Param, ParamType, Tool, ensure_inside};
use crate::Host;
use crate::ops::docker as ops;
use ide_core::{IdeError, IdeResult};
use ide_docker::{DockerAvailability, DockerContainer, DockerEndpoint, DockerObject};
use ide_remote::devcontainer::{CONFIG_LABEL, FOLDER_LABEL, Target, UP_TIMEOUT, label_value};
use serde_json::{Map, Value, json};
use std::path::{Path, PathBuf};

const EXEC_TIMEOUT_MS: usize = 120_000;
const DEFAULT_TAIL: i64 = 200;
const MAX_TAIL: i64 = 5000;
const COMPOSE_PROJECT: &str = "com.docker.compose.project";
const CONFIG_NAMES: [&str; 2] = ["devcontainer.json", ".devcontainer.json"];

const CONFIG: &str = "Which configuration file to use: a path inside the project to a `devcontainer.json` or \
`.devcontainer.json`. Default: `.devcontainer/devcontainer.json`, else `.devcontainer.json` (`devcontainer_status` \
lists the others)";
const WHICH: &str = "The project's container is the one the Dev Containers CLI started for the project folder and \
configuration file (its `devcontainer.local_folder` and `devcontainer.config_file` labels), plus the other containers \
of its Docker Compose project; no other container is ever touched. Needs Docker on this machine.";

pub fn tools() -> Vec<Tool> {
    vec![status(), logs(), up(), exec(), stop()]
}

// ---- which container is the project's ----

/// Containers with both project labels, running before stopped, then newest.
fn project_containers(mut candidates: Vec<DockerContainer>, target: &Target) -> Vec<DockerContainer> {
    let Some(config) = target.config_label() else { return Vec::new() };
    let folder = target.folder_label();
    candidates.retain(|c| {
        let label = |key: &str| c.labels.get(key).map(|value| label_value(value));
        label(FOLDER_LABEL).as_deref() == Some(&folder) && label(CONFIG_LABEL).as_deref() == Some(&config)
    });
    // `created_at` is docker's `2026-01-02 03:04:05 +0000 UTC`: newest sorts last as text.
    candidates.sort_by(|a, b| b.running().cmp(&a.running()).then_with(|| b.created_at.cmp(&a.created_at)));
    candidates
}

/// The project's containers.
#[derive(Default)]
struct Found {
    primary: Option<DockerContainer>,
    /// Other containers with the project's labels, such as one left from before a rebuild.
    stale: Vec<DockerContainer>,
    /// The other containers of the primary's Compose project.
    siblings: Vec<DockerContainer>,
}

impl Found {
    fn primary_id(&self) -> Option<&str> {
        self.primary.as_ref().map(|c| c.id.as_str())
    }

    fn all(&self) -> impl Iterator<Item = &DockerContainer> {
        self.primary.iter().chain(&self.stale).chain(&self.siblings)
    }

    /// What `stop` acts on: the primary and its Compose project.
    fn running_group(&self) -> Vec<&DockerContainer> {
        self.primary.iter().chain(&self.siblings).filter(|c| c.running()).collect()
    }
}

async fn find(host: &Host, target: &Target) -> IdeResult<Found> {
    if target.config().is_none() {
        return Ok(Found::default());
    }
    let ep = || DockerEndpoint::Default;
    let folder =
        ops::containers_with_labels(host, ep(), vec![format!("{FOLDER_LABEL}={}", target.folder_label())]).await?;
    let mut matching = project_containers(folder, target).into_iter();
    let primary = matching.next();
    let stale: Vec<DockerContainer> = matching.collect();
    let mut siblings = Vec::new();
    if let Some(project) = primary.as_ref().and_then(|p| p.compose_project.clone()) {
        let members = ops::containers_with_labels(host, ep(), vec![format!("{COMPOSE_PROJECT}={project}")]).await?;
        siblings = siblings_of(primary.as_ref().unwrap(), members);
    }
    Ok(Found { primary, stale, siblings })
}

/// The other containers of `primary`'s Compose project. Another checkout may give its project the
/// same name, so only those of the same working directory, which the primary has to have.
fn siblings_of(primary: &DockerContainer, members: Vec<DockerContainer>) -> Vec<DockerContainer> {
    let dir = primary.compose_working_dir.as_deref();
    let same = |c: &DockerContainer| dir.is_some() && c.compose_working_dir.as_deref() == dir;
    members
        .into_iter()
        .filter(|c| {
            same(c)
                && c.id != primary.id
                && !c.labels.contains_key(FOLDER_LABEL)
                && !c.labels.contains_key(CONFIG_LABEL)
        })
        .collect()
}

/// The container `containerId` names, among the project's containers: the primary without one.
fn choose<'a>(found: &'a Found, wanted: Option<&str>) -> IdeResult<&'a DockerContainer> {
    let Some(wanted) = wanted.map(str::trim).filter(|w| !w.is_empty()) else {
        return found.primary.as_ref().ok_or_else(|| {
            IdeError::not_found("this project has no dev container yet; start it with devcontainer_up")
        });
    };
    let wanted = wanted.to_ascii_lowercase();
    let mut hits = found.all().filter(|c| wanted.len() >= 12 && c.id.to_ascii_lowercase().starts_with(&wanted));
    match (hits.next(), hits.next()) {
        (Some(container), None) => Ok(container),
        _ => Err(IdeError::invalid(format!("container {wanted} does not belong to this project's dev container"))),
    }
}

fn describe(container: &DockerContainer) -> String {
    format!("{} ({})", container.name, ide_docker::short_id(&container.id))
}

// ---- docker, the CLI and the arguments ----

/// Docker is installed, its daemon answers and is on this machine (the project folder is
/// bind-mounted, and its labels name this machine's folders).
fn daemon() -> IdeResult<()> {
    match ide_docker::availability(&DockerEndpoint::Default) {
        DockerAvailability::Ready { .. } => {}
        DockerAvailability::NotInstalled => {
            return Err(IdeError::unavailable("Neither Docker nor Podman is installed"));
        }
        DockerAvailability::DaemonDown { message, .. } | DockerAvailability::Unusable { message } => {
            return Err(IdeError::unavailable(message));
        }
    }
    if ide_docker::endpoint_is_local(&DockerEndpoint::Default)? {
        Ok(())
    } else {
        Err(IdeError::unavailable(
            "The Docker daemon of the current context is not on this machine; dev containers need a local one.",
        ))
    }
}

async fn docker_ready(host: &Host) -> IdeResult<()> {
    host.blocking(daemon).await
}

fn is_config_file(path: &Path) -> bool {
    path.file_name().and_then(|n| n.to_str()).is_some_and(|n| CONFIG_NAMES.contains(&n))
}

/// The folder and configuration the call is about: the project root as opened, and `config`
/// (or the default one) joined to it, as the CLI is given them and labels the container.
fn target(call: &Call) -> IdeResult<Target> {
    let root = call.root();
    let config = match call.opt_str("config")?.map(|c| c.trim().to_owned()).filter(|c| !c.is_empty()) {
        Some(raw) => {
            let real = call.resolve_inside(&raw)?;
            if !is_config_file(&real) {
                return Err(IdeError::invalid("config must be a devcontainer.json or .devcontainer.json file"));
            }
            if !real.is_file() {
                return Err(IdeError::not_found(format!("config {raw} does not exist")));
            }
            let base = ide_core::canonicalize(root)?;
            let inside =
                real.strip_prefix(&base).map_err(|_| IdeError::invalid("config must be inside the project"))?;
            Some(root.join(inside))
        }
        None => {
            let config = ide_workspace::devcontainer::find(root);
            if let Some(config) = &config {
                ensure_inside(root, config)?;
            }
            config
        }
    };
    Ok(Target::new(root, config))
}

/// Every configuration file of the project the CLI can be pointed at.
pub(super) fn config_files(root: &Path) -> Vec<PathBuf> {
    let dir = root.join(".devcontainer");
    let mut files = vec![dir.join("devcontainer.json"), root.join(".devcontainer.json")];
    if ensure_inside(root, &dir).is_ok() {
        let mut named: Vec<PathBuf> = std::fs::read_dir(&dir)
            .into_iter()
            .flatten()
            .flatten()
            .map(|e| e.path().join("devcontainer.json"))
            .collect();
        named.sort();
        files.extend(named);
    }
    files.retain(|f| f.is_file() && ensure_inside(root, f).is_ok());
    files
}

/// The error of a project without a configuration the tools can use by default.
fn no_config(call: &Call) -> IdeError {
    let root = call.root().display();
    let others: Vec<String> = config_files(call.root()).iter().map(|f| call.display(f)).collect();
    if others.is_empty() {
        return IdeError::not_found(format!("{root} has no devcontainer.json"));
    }
    IdeError::not_found(format!(
        "{root} has no .devcontainer/devcontainer.json or .devcontainer.json: pass `config` with one of {}",
        others.join(", ")
    ))
}

/// `timeout` in milliseconds for a start: a positive number.
fn start_timeout(call: &Call) -> IdeResult<std::time::Duration> {
    if call.opt_i64("timeout")?.is_some_and(|n| n <= 0) {
        return Err(IdeError::invalid("timeout must be positive"));
    }
    timeout(call, UP_TIMEOUT.as_millis() as usize)
}

fn tail_of(tail: Option<i64>) -> IdeResult<u32> {
    match tail.unwrap_or(DEFAULT_TAIL) {
        n @ 1..=MAX_TAIL => Ok(n as u32),
        _ => Err(IdeError::invalid(format!("tail must be between 1 and {MAX_TAIL}"))),
    }
}

/// `envs` as `(name, value)`: names a shell accepts.
fn envs_of(call: &Call) -> IdeResult<Vec<(String, String)>> {
    let Some(value) = call.args.get("envs").filter(|v| !v.is_null()) else { return Ok(Vec::new()) };
    if !value.is_object() {
        return Err(IdeError::invalid("envs must be an object"));
    }
    let envs = call.str_map("envs")?;
    for (name, value) in &envs {
        let valid = name.chars().next().is_some_and(|c| c.is_ascii_alphabetic() || c == '_')
            && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_');
        if !valid {
            return Err(IdeError::invalid(format!("envs: `{name}` is not a valid variable name")));
        }
        if value.contains('\0') {
            return Err(IdeError::invalid(format!("envs: the value of {name} contains a NUL character")));
        }
    }
    Ok(envs)
}

/// Pass the full approved ID to the CLI, including when the Run tab reruns this command.
fn exec_argv(
    cli: &std::process::Command,
    docker: &Path,
    target: &Target,
    container_id: &str,
    envs: &[(String, String)],
    command: &str,
) -> Vec<String> {
    let lossy = |p: &std::ffi::OsStr| p.to_string_lossy().into_owned();
    let mut argv = vec![lossy(cli.get_program())];
    argv.extend(cli.get_args().map(lossy));
    argv.push("exec".to_owned());
    argv.extend(target.args().iter().map(|a| lossy(a)));
    argv.extend(["--container-id".to_owned(), container_id.to_owned()]);
    argv.extend(["--docker-path".to_owned(), lossy(docker.as_os_str())]);
    argv.extend(envs.iter().map(|(k, v)| format!("--remote-env={k}={v}")));
    argv.extend(["sh".to_owned(), "-c".to_owned(), command.to_owned()]);
    argv
}

/// A command line for people: the arguments that need it in quotes.
fn shown(argv: &[String]) -> String {
    let word = |a: &String| {
        if !a.is_empty() && a.chars().all(|c| c.is_ascii_alphanumeric() || "-_./=:@%+,".contains(c)) {
            a.clone()
        } else {
            format!("'{}'", a.replace('\'', r"'\''"))
        }
    };
    argv.iter().map(word).collect::<Vec<_>>().join(" ")
}

/// Refuses to change a container a window is open in.
fn not_attached(call: &Call, containers: &[&DockerContainer], what: &str) -> IdeResult<()> {
    let attached = &call.host.dev_containers_attached;
    match containers.iter().find(|c| attached.contains(&c.id)) {
        Some(c) => Err(IdeError::invalid(format!(
            "cannot {what}: {} is open in a window (Reopen in Container). Close that window or use Rebuild Container in it.",
            describe(c)
        ))),
        None => Ok(()),
    }
}

// ---- the tools ----

fn status() -> Tool {
    Tool::new(
        "devcontainer_status",
        &format!(
            "Reports the project's dev container: `configFile` (the configuration in use, relative to the project, \
or null), `configFiles` (every configuration the project has, including `.devcontainer/<name>/devcontainer.json`), \
`forwardPorts` of the configuration, the project's `containers` (`id`, `name`, `state`, `status`, `image`, `ports`, \
`service` for Docker Compose, `primary`: the one the other tools act on; none when it was never started), `resources` \
(the primary container's limits, any active local override, pending limit removals awaiting rebuild, usage and OOM \
status, plus host requirements when Docker is ready), `docker` \
(`ready`, or why Docker cannot be used), `dockerLocal` (the Docker daemon is on this machine) and `cliInstalled` \
(the Dev Containers CLI that starts it). Starts nothing. {WHICH}"
        ),
        |call| async move {
            let target = target(&call)?;
            let data_dir = call.host.local_data_dir.clone();
            let downloads = call.host.tool_downloads();
            let cli = call.host.blocking(move || Ok(crate::devcontainer::cli(&data_dir, downloads).is_ok())).await?;
            let (docker, local, found) = match docker_ready(&call.host).await {
                Ok(()) => match find(&call.host, &target).await {
                    Ok(found) => ("ready".to_owned(), true, found),
                    Err(e) => (format!("cannot list the containers: {}", e.message), true, Found::default()),
                },
                // Not usable: say why, and whether the fault is only that it is not local.
                Err(e) => {
                    let local = call
                        .host
                        .blocking(|| Ok(ide_docker::endpoint_is_local(&DockerEndpoint::Default).unwrap_or(false)))
                        .await?;
                    (e.message, local, Found::default())
                }
            };
            let root = call.root();
            let primary = found.primary.as_ref().map(|p| p.id.clone());
            let containers: Vec<Value> = found
                .all()
                .map(|c| {
                    let mut v = json!({
                        "id": c.id, "name": c.name, "state": c.state, "status": c.status,
                        "image": c.image, "ports": c.ports, "primary": Some(&c.id) == primary.as_ref(),
                    });
                    if let Some(service) = &c.compose_service {
                        v["service"] = service.clone().into();
                    }
                    v
                })
                .collect();
            let mut out = Map::new();
            out.insert("configFile".into(), target.config().map(|c| call.display(c)).into());
            let files: Vec<String> = config_files(root).iter().map(|f| call.display(f)).collect();
            out.insert("configFiles".into(), files.into());
            let mut ports: Vec<Value> = Vec::new();
            if let Some(config) = target.config() {
                match ide_workspace::devcontainer::load_file(config) {
                    Ok(c) => {
                        ports.extend(c.forward_ports.iter().map(|p| Value::from(*p)));
                        ports.extend(c.forward_host_ports.iter().map(|(h, p)| Value::from(format!("{h}:{p}"))));
                    }
                    Err(e) => {
                        out.insert("configError".into(), e.into());
                    }
                }
            }
            out.insert("forwardPorts".into(), ports.into());
            out.insert("containers".into(), containers.into());
            if docker == "ready"
                && let Some(config) = target.config()
            {
                let local_data = call.host.local_data_dir.clone();
                let folder = target.folder().to_path_buf();
                let config = ide_core::ipc_path::to_ipc(config);
                let resources = call
                    .host
                    .blocking(move || {
                        crate::ops::devcontainer::inspect_status(
                            &local_data,
                            &DockerEndpoint::Default,
                            &folder,
                            &config,
                            primary.as_deref(),
                        )
                    })
                    .await?;
                out.insert(
                    "resources".into(),
                    serde_json::to_value(resources).map_err(|e| IdeError::internal(e.to_string()))?,
                );
            }
            out.insert("docker".into(), docker.into());
            out.insert("dockerLocal".into(), local.into());
            out.insert("cliInstalled".into(), cli.into());
            Output::json(Value::Object(out))
        },
    )
    .param(Param::optional("config", ParamType::String, CONFIG))
}

fn logs() -> Tool {
    Tool::new(
        "devcontainer_logs",
        &format!(
            "Reads the end of a container's log (`docker logs`): the last `tail` lines (default {DEFAULT_TAIL}, at \
most {MAX_TAIL}) of the project's dev container, or of `containerId`, which must be one of the containers \
`devcontainer_status` lists (a Compose service's, for example). Returns `containerId`, `lines` (`text`, and `stderr` \
for what the container wrote to its error output) and `truncated` (the log may go on before them). Works on a \
stopped container. {WHICH}"
        ),
        |call| async move {
            let tail = tail_of(call.opt_i64("tail")?)?;
            let timestamps = call.flag("timestamps", false)?;
            let wanted = call.opt_str("containerId")?;
            let target = target(&call)?;
            docker_ready(&call.host).await?;
            let found = find(&call.host, &target).await?;
            let id = choose(&found, wanted.as_deref())?.id.clone();
            let lines =
                ops::log_tail(&call.host, DockerEndpoint::Default, id.clone(), tail, timestamps, call.cancel.clone())
                    .await?;
            let truncated = lines.len() >= tail as usize;
            let lines: Vec<Value> = lines.iter().map(|l| json!({ "text": l.text, "stderr": l.stderr })).collect();
            Output::json(json!({ "containerId": id, "lines": lines, "truncated": truncated }))
        },
    )
    .param(Param::optional("config", ParamType::String, CONFIG))
    .param(Param::optional(
        "containerId",
        ParamType::String,
        "A container of the project (at least 12 characters of its id, from `devcontainer_status`); default: the \
primary one",
    ))
    .param(Param::optional("tail", ParamType::Integer, "Lines from the end of the log (1 to 5000, default 200)"))
    .param(Param::optional("timestamps", ParamType::Boolean, "Prefix every line with its time (default false)"))
}

async fn start(call: Call) -> IdeResult<Output> {
    let rebuild = call.flag("rebuild", false)?;
    let target = target(&call)?;
    let config = target.config().ok_or_else(|| no_config(&call))?;
    let limit = start_timeout(&call)?;
    let no_cache = call.flag("noCache", false)?;
    if no_cache && !rebuild {
        return Err(IdeError::invalid("noCache needs rebuild: true"));
    }
    let data_dir = call.host.local_data_dir.clone();
    let downloads = call.host.tool_downloads();
    let (cli, docker) = call
        .host
        .blocking(move || {
            daemon()?;
            let docker = ide_docker::binary(&DockerEndpoint::Default)?;
            Ok((crate::devcontainer::cli(&data_dir, downloads)?, docker))
        })
        .await?;
    let found = find(&call.host, &target).await?;
    if !found.stale.is_empty() {
        return Err(IdeError::unavailable("multiple dev containers match this configuration; see devcontainer_status"));
    }
    // Held until the start ends; a second one for the folder is refused, not queued.
    let _busy = ide_remote::devcontainer::Busy::take(target.folder())?;
    // Explicit labels disable the CLI's fallback to containers with the folder label alone.
    let mut extra = vec![
        "--id-label".to_owned(),
        format!("{FOLDER_LABEL}={}", target.folder_label()),
        "--id-label".to_owned(),
        format!("{CONFIG_LABEL}={}", label_value(&config.to_string_lossy())),
    ];
    if rebuild {
        not_attached(&call, &found.primary.iter().collect::<Vec<_>>(), "rebuild it")?;
    }
    if no_cache {
        extra.push("--build-no-cache".to_owned());
    }
    let mut command = vec!["devcontainer".to_owned(), "up".to_owned()];
    command.extend(target.args().iter().map(|a| a.to_string_lossy().into_owned()));
    command.extend(extra.iter().cloned());
    let removed = found.primary_id().filter(|_| rebuild);
    let command = match removed {
        Some(id) => format!("docker container rm --force {id}\n{}", shown(&command)),
        None => shown(&command),
    };
    let existing = found.primary.as_ref().map(describe);
    let mut detail = format!(
        "{}\n\nContainer: {}",
        command,
        match (&existing, rebuild) {
            (Some(c), true) => format!("{c}, removed first"),
            (Some(c), false) => c.clone(),
            (None, _) => "none yet".to_owned(),
        }
    );
    let folder = target.folder().to_path_buf();
    let config_path = ide_core::ipc_path::to_ipc(config);
    let requirements = call
        .host
        .blocking(move || crate::ops::devcontainer::check_requirements(&folder, &config_path, &DockerEndpoint::Default))
        .await?;
    for shortfall in requirements.shortfalls {
        detail.push('\n');
        detail.push_str(&shortfall.message);
    }
    call.confirm(if rebuild { "Rebuild dev container" } else { "Start dev container" }, Some(detail)).await?;
    docker_ready(&call.host).await?;
    let current = find(&call.host, &target).await?;
    if found.primary_id() != current.primary_id() || !current.stale.is_empty() {
        return Err(IdeError::unavailable(
            "the dev container changed while awaiting approval; call devcontainer_up again",
        ));
    }
    if rebuild {
        not_attached(&call, &current.primary.iter().collect::<Vec<_>>(), "rebuild it")?;
    }
    ensure_inside(call.root(), config)?;
    if let Some(id) = removed {
        ide_workspace::devcontainer::load_file(config).map_err(IdeError::invalid)?;
        if call.cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        call.require_trust()?;
        // The CLI's rebuild flag resolves labels again. Remove only the ID shown for approval.
        ops::docker_remove(&call.host, DockerEndpoint::Default, DockerObject::Container, vec![id.to_owned()], true)
            .await?;
        if find(&call.host, &target).await?.primary.is_some() {
            return Err(IdeError::unavailable("a replacement dev container appeared; call devcontainer_up again"));
        }
    }
    let removed = removed.map(str::to_owned);
    let folder_for_override = target.folder().to_path_buf();
    let config_for_override = ide_core::ipc_path::to_ipc(config);
    let (data_dir, config_for_up) = (call.host.local_data_dir.clone(), config_for_override.clone());
    let cancel = call.cancel.clone();
    let up = call
        .host
        .blocking(move || {
            if let Some(config) = target.config() {
                ensure_inside(target.folder(), config)?;
            }
            crate::devcontainer_built::remember_built(
                &data_dir,
                &DockerEndpoint::Default,
                target.folder(),
                &config_for_up,
                || {
                    crate::ops::devcontainer::with_storage(&data_dir, target.folder(), &config_for_up, |mounts| {
                        ide_remote::devcontainer::up(
                            cli,
                            &docker,
                            &target,
                            &extra.iter().chain(mounts).map(String::as_str).collect::<Vec<_>>(),
                            limit,
                            &mut |line| tracing::debug!(target: "devcontainer", "{line}"),
                            &cancel,
                        )
                    })
                },
            )
        })
        .await?;
    let mut warnings: Vec<String> = Vec::new();
    {
        let local_data = call.host.local_data_dir.clone();
        let cid = up.container.clone();
        if let Err(error) = call
            .host
            .blocking(move || {
                crate::ops::devcontainer::apply_saved_override(
                    &local_data,
                    &DockerEndpoint::Default,
                    &folder_for_override,
                    &config_for_override,
                    &cid,
                )
            })
            .await
        {
            tracing::warn!(
                %error,
                container = %up.container,
                "failed to re-apply saved dev container resource limits after devcontainer up"
            );
            warnings.push(format!("Could not re-apply saved resource limits: {}", error.message));
        }
    }
    let mut out = json!({
        "containerId": up.container, "remoteUser": up.user, "remoteWorkspaceFolder": up.folder, "outcome": "success",
    });
    if rebuild {
        out["removed"] = removed.into();
    }
    if !warnings.is_empty() {
        out["warnings"] = warnings.into();
    }
    Output::json(out)
}

fn up() -> Tool {
    Tool::new(
        "devcontainer_up",
        &format!(
            "Starts the project's dev container with the Dev Containers CLI (`devcontainer up`): builds the image \
when needed, creates or starts the container and runs the lifecycle commands of its configuration, which run the \
project's code on this machine and in the container; the user is asked first (unless the IDE runs tools without \
confirmation). With `rebuild` it removes the project's approved container first and builds \
and starts it again, to pick up a changed `devcontainer.json`, Dockerfile or features; files in the container that \
are not in the project folder or a volume are lost, and a container a window is open in is refused (use Rebuild \
Container in that window). Waits for it to finish, up to `timeout` milliseconds (default 30 minutes; the CLI is \
stopped when it passes), and returns `containerId`, `remoteUser`, `remoteWorkspaceFolder` and `outcome`, and with \
`rebuild` `removed`, the id of the container it replaced (null when there was none). Re-applies any saved \
per-machine IDE resource limit overrides after starting. An error carries the end of \
the CLI's log. One start per project folder runs at a time. {WHICH}"
        ),
        start,
    )
    .write()
    .param(Param::optional("config", ParamType::String, CONFIG))
    .param(Param::optional(
        "rebuild",
        ParamType::Boolean,
        "Remove the existing container and build it again (default false)",
    ))
    .param(Param::optional(
        "noCache",
        ParamType::Boolean,
        "With `rebuild`: build the image without Docker's cache (default false); refused without `rebuild`",
    ))
    .param(Param::optional(
        "timeout",
        ParamType::Integer,
        "Milliseconds to wait at most, more than 0 (default 1800000); the CLI is stopped when it passes",
    ))
}

fn exec() -> Tool {
    Tool::new(
        "devcontainer_exec",
        &format!(
            "Runs a shell command line in the project's running dev container (`devcontainer exec`: as the \
configuration's `remoteUser`, with its `remoteEnv`, in the project folder of the container), in a new or reused \
tab of OpenIDEA's Run tool window, as `run_command` does in the shell of this machine: the user is asked first \
(unless the IDE runs tools without confirmation), and the call returns when the command finishes, its output \
matches `pattern` or `timeout` milliseconds (default {EXEC_TIMEOUT_MS}) pass, with the same result (`state`, \
`exitCode`, `output`, `waitEnded`…) plus `containerId`; `wait_for_run`, `read_run_output`, `get_run_status`, \
`send_run_input` and `stop_run` follow it up by name. Stopping the tab ends the CLI on this machine; a process it \
started in the container may keep running there. The container must be running (see `devcontainer_status`, \
`devcontainer_up`). {WHICH}{OUTPUT}{SEQUENCE}{INTERVENTIONS}"
        ),
        |call| async move {
            call.needs_window()?;
            let name = tab_name(&call.str("name")?)?;
            let command = call.str("command")?;
            if command.trim().is_empty() {
                return Err(IdeError::invalid("command must not be empty"));
            }
            let envs = envs_of(&call)?;
            let target = target(&call)?;
            let config = target.config().ok_or_else(|| no_config(&call))?.to_path_buf();
            if let Some(run) = call.host.mcp_agent_runs.get(call.window_root(), &name).filter(|r| r.running()) {
                return Err(busy(&run));
            }
            let data_dir = call.host.local_data_dir.clone();
            let downloads = call.host.tool_downloads();
            let (cli, docker) = call
                .host
                .blocking(move || {
                    daemon()?;
                    let docker = ide_docker::binary(&DockerEndpoint::Default)?;
                    Ok((crate::devcontainer::cli(&data_dir, downloads)?, docker))
                })
                .await?;
            let found = find(&call.host, &target).await?;
            let container = found.primary.filter(DockerContainer::running).ok_or_else(|| {
                IdeError::unavailable("the dev container is not running; start it with devcontainer_up")
            })?;
            let argv = exec_argv(&cli, &docker, &target, &container.id, &envs, &command);
            let mut detail = format!(
                "{command}\n\nTab: {name}\nContainer: {}\nCommand line: {}",
                describe(&container),
                shown(&argv)
            );
            for (key, value) in &envs {
                detail.push_str(&format!("\n{key}={value}"));
            }
            let mut extra = Map::new();
            extra.insert("containerId".into(), container.id.clone().into());
            let tab = Tab {
                subject: "Run in dev container".into(),
                command: format!("in dev container {}: {command}", container.name),
                name,
                detail,
                cwd: call.root().to_path_buf(),
                env: Vec::new(),
                execution: Execution::Container { id: container.id, folder: call.root().to_path_buf(), config, argv },
                extra,
            };
            start_in_tab(&call, tab, EXEC_TIMEOUT_MS).await
        },
    )
    .write()
    .param(Param::required("name", ParamType::String, NAME))
    .param(Param::required(
        "command",
        ParamType::String,
        "Shell command line to run in the container with `sh -c`, e.g. `npm test` or `pytest -x`",
    ))
    .param(Param::optional("config", ParamType::String, CONFIG))
    .param(Param::optional(
        "envs",
        ParamType::StringMap,
        "Environment variables added for this command (names of letters, digits and `_`)",
    ))
    .param(Param::optional(
        "timeout",
        ParamType::Integer,
        "Milliseconds to wait for the command to finish before returning (0 returns once it started); the command \
keeps running after it",
    ))
    .param(Param::optional(
        "pattern",
        ParamType::String,
        "Regular expression that ends the wait when the command's output matches it. `waitEnded` is then `matched`",
    ))
    .param(Param::optional("maxLinesCount", ParamType::Integer, MAX_LINES))
    .param(Param::optional("truncateMode", ParamType::String, TRUNCATE_MODE))
}

fn stop() -> Tool {
    Tool::new(
        "devcontainer_stop",
        &format!(
            "Stops the project's dev container and the other containers of its Docker Compose project \
(`docker container stop`); nothing is removed, and `devcontainer_up` starts it again. Refused for a container a \
window is open in. The user is asked first (unless the IDE runs tools without confirmation). Returns `stopped`, \
the ids of the containers that were running (none when nothing was). {WHICH}"
        ),
        |call| async move {
            let target = target(&call)?;
            docker_ready(&call.host).await?;
            let found = find(&call.host, &target).await?;
            let running = found.running_group();
            if running.is_empty() {
                return Output::json(json!({ "stopped": [] }));
            }
            not_attached(&call, &running, "stop it")?;
            let ids: Vec<String> = running.iter().map(|c| c.id.clone()).collect();
            let names: Vec<String> = running.iter().map(|c| describe(c)).collect();
            let mut command = vec!["docker".to_owned(), "container".to_owned(), "stop".to_owned()];
            command.extend(ids.iter().cloned());
            call.confirm(
                "Stop dev container",
                Some(format!("{}\n\nContainers: {}", shown(&command), names.join(", "))),
            )
            .await?;
            ops::stop_containers(&call.host, DockerEndpoint::Default, ids.clone()).await?;
            Output::json(json!({ "stopped": ids }))
        },
    )
    .write()
    .param(Param::optional("config", ParamType::String, CONFIG))
}

#[cfg(test)]
mod tests {
    use super::*;

    const ROOT: &str = if cfg!(windows) { r"C:\work\app" } else { "/work/app" };
    const CONFIG_FILE: &str = if cfg!(windows) {
        r"C:\work\app\.devcontainer\devcontainer.json"
    } else {
        "/work/app/.devcontainer/devcontainer.json"
    };

    fn container(id: &str, labels: &[(&str, &str)]) -> DockerContainer {
        DockerContainer {
            id: id.repeat(64 / id.len()),
            name: format!("name-{id}"),
            image: "img".into(),
            command: String::new(),
            state: "running".into(),
            status: "Up".into(),
            ports: String::new(),
            created_at: "2026-01-01 10:00:00 +0000 UTC".into(),
            compose_project: None,
            compose_service: None,
            compose_working_dir: None,
            compose_files: Vec::new(),
            mounts: Vec::new(),
            networks: Vec::new(),
            labels: labels.iter().map(|(k, v)| ((*k).to_owned(), (*v).to_owned())).collect(),
        }
    }

    fn target() -> Target {
        Target::new(ROOT, Some(PathBuf::from(CONFIG_FILE)))
    }

    #[test]
    fn labels_decide_which_container_is_the_projects() {
        let both = container("a", &[(FOLDER_LABEL, ROOT), (CONFIG_LABEL, CONFIG_FILE)]);
        let legacy = container("b", &[(FOLDER_LABEL, ROOT)]);
        let other_folder = container("c", &[(FOLDER_LABEL, "/work/other"), (CONFIG_LABEL, CONFIG_FILE)]);
        let other_config =
            container("d", &[(FOLDER_LABEL, ROOT), (CONFIG_LABEL, "/work/app/.devcontainer/b/devcontainer.json")]);
        let unlabelled = container("e", &[("com.docker.compose.project", "app")]);
        let t = target();
        let config_only = container("f", &[(CONFIG_LABEL, CONFIG_FILE)]);
        assert!(project_containers(vec![legacy.clone()], &t).is_empty());
        let matches =
            project_containers(vec![both.clone(), legacy, other_folder, other_config, unlabelled, config_only], &t);
        assert_eq!(matches.iter().map(|c| c.id.as_str()).collect::<Vec<_>>(), [both.id.as_str()]);
        assert!(project_containers(vec![both], &Target::new(ROOT, None)).is_empty());
    }

    #[test]
    fn a_windows_drive_letter_is_matched_in_lower_case() {
        let root = r"C:\Users\me\app";
        let config = r"C:\Users\me\app\.devcontainer\devcontainer.json";
        let t = Target::new(root, Some(PathBuf::from(config)));
        let written = container("a", &[(FOLDER_LABEL, r"c:\Users\me\app"), (CONFIG_LABEL, config)]);
        assert_eq!(project_containers(vec![written], &t).len(), 1);
        assert_eq!(t.folder_label(), r"c:\Users\me\app");
    }

    #[test]
    fn the_primary_is_running_before_stopped_and_new_before_old() {
        let labels = [(FOLDER_LABEL, ROOT), (CONFIG_LABEL, CONFIG_FILE)];
        let mut old_running = container("a", &labels);
        old_running.created_at = "2026-01-01 10:00:00 +0000 UTC".into();
        let mut new_running = container("b", &labels);
        new_running.created_at = "2026-02-01 10:00:00 +0000 UTC".into();
        let mut newest_stopped = container("c", &labels);
        newest_stopped.created_at = "2026-03-01 10:00:00 +0000 UTC".into();
        newest_stopped.state = "exited".into();
        let order: Vec<String> = project_containers(vec![old_running, newest_stopped, new_running], &target())
            .into_iter()
            .map(|c| c.name)
            .collect();
        assert_eq!(order, ["name-b", "name-a", "name-c"]);
    }

    fn found() -> Found {
        let labels = [(FOLDER_LABEL, ROOT), (CONFIG_LABEL, CONFIG_FILE)];
        let mut sibling = container("d", &[("com.docker.compose.project", "app")]);
        sibling.compose_service = Some("db".into());
        Found { primary: Some(container("a", &labels)), stale: vec![container("b", &labels)], siblings: vec![sibling] }
    }

    #[test]
    fn compose_siblings_share_the_working_directory_of_a_primary_that_has_one() {
        let labels = [(FOLDER_LABEL, ROOT), (CONFIG_LABEL, CONFIG_FILE)];
        let mut primary = container("a", &labels);
        let (mut mine, mut foreign, mut unlabelled) = (container("d", &[]), container("e", &[]), container("f", &[]));
        primary.compose_working_dir = Some("/work/app/.devcontainer".into());
        mine.compose_working_dir = primary.compose_working_dir.clone();
        foreign.compose_working_dir = Some("/other/app/.devcontainer".into());
        let mut legacy = container("b", &[(FOLDER_LABEL, ROOT)]);
        legacy.compose_working_dir = primary.compose_working_dir.clone();
        let members = vec![primary.clone(), mine.clone(), foreign.clone(), unlabelled.clone(), legacy];
        let ids: Vec<String> = siblings_of(&primary, members.clone()).into_iter().map(|c| c.id).collect();
        assert_eq!(ids, [mine.id.clone()]);
        // A primary without a working directory matches nobody, not even containers without one.
        primary.compose_working_dir = None;
        unlabelled.compose_working_dir = None;
        assert!(siblings_of(&primary, members).is_empty());
    }

    #[test]
    fn a_container_id_must_name_one_of_the_projects_containers() {
        let found = found();
        let id = |c: &DockerContainer| c.id.clone();
        let primary = id(found.primary.as_ref().unwrap());
        assert_eq!(choose(&found, None).unwrap().id, primary);
        assert_eq!(choose(&found, Some(&primary)).unwrap().id, primary);
        assert_eq!(choose(&found, Some(&primary[..12].to_uppercase())).unwrap().id, primary);
        assert_eq!(choose(&found, Some(&id(&found.siblings[0]))).unwrap().name, "name-d");
        for foreign in ["e".repeat(64).as_str(), "ffffffffffff", &primary[..11], "", "--all", "name-a"] {
            let refused = choose(&found, Some(foreign)).map(|c| c.id.clone());
            if foreign.trim().is_empty() {
                assert_eq!(refused.unwrap(), primary);
                continue;
            }
            let message = refused.unwrap_err().message;
            assert!(message.ends_with("does not belong to this project's dev container"), "{foreign}: {message}");
        }
        let none = Found { primary: None, stale: Vec::new(), siblings: Vec::new() };
        assert!(choose(&none, None).unwrap_err().message.contains("devcontainer_up"));
    }

    #[test]
    fn stop_acts_on_the_primary_and_its_compose_project_only() {
        let mut found = found();
        found.stale[0].state = "running".into();
        let names: Vec<&str> = found.running_group().into_iter().map(|c| c.name.as_str()).collect();
        assert_eq!(names, ["name-a", "name-d"]);
        found.siblings[0].state = "exited".into();
        assert_eq!(found.running_group().len(), 1);
    }

    #[test]
    fn tail_is_one_to_five_thousand() {
        assert_eq!(tail_of(None).unwrap(), 200);
        assert_eq!(tail_of(Some(1)).unwrap(), 1);
        assert_eq!(tail_of(Some(5000)).unwrap(), 5000);
        for bad in [0, -1, 5001] {
            assert!(tail_of(Some(bad)).is_err(), "{bad}");
        }
    }

    #[test]
    fn only_devcontainer_json_files_are_configurations() {
        assert!(is_config_file(Path::new("/p/.devcontainer/devcontainer.json")));
        assert!(is_config_file(Path::new("/p/.devcontainer.json")));
        assert!(!is_config_file(Path::new("/p/package.json")));
        assert!(!is_config_file(Path::new("/p/.devcontainer/Dockerfile")));
    }

    #[test]
    fn every_configuration_of_the_project_is_listed() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        for f in [".devcontainer/devcontainer.json", ".devcontainer/py/devcontainer.json", ".devcontainer.json"] {
            std::fs::create_dir_all(root.join(f).parent().unwrap()).unwrap();
            std::fs::write(root.join(f), "{}").unwrap();
        }
        std::fs::create_dir_all(root.join(".devcontainer/empty")).unwrap();
        let found: Vec<String> = config_files(root)
            .iter()
            .map(|f| f.strip_prefix(root).unwrap().to_string_lossy().replace('\\', "/"))
            .collect();
        assert_eq!(
            found,
            [".devcontainer/devcontainer.json", ".devcontainer.json", ".devcontainer/py/devcontainer.json"]
        );
    }

    #[test]
    fn a_command_line_for_people_quotes_what_needs_it() {
        let argv = ["devcontainer", "exec", "--remote-env=A=b c", "sh", "-c", "echo 'x' && ls"].map(String::from);
        assert_eq!(shown(&argv), r#"devcontainer exec '--remote-env=A=b c' sh -c 'echo '\''x'\'' && ls'"#);
    }

    /// A stand-in for the Dev Containers CLI that checks where `exec` and `sh -c` are.
    #[cfg(unix)]
    #[test]
    fn exec_pins_the_approved_id_even_when_a_replacement_matches() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let cli = dir.path().join("devcontainer");
        let approved = "a".repeat(64);
        let replacement = "b".repeat(64);
        let script = format!(
            r#"#!/bin/sh
[ "$1" = exec ] || {{ echo "exec is not first: $*" >&2; exit 2; }}
[ "$2 $3" = "--workspace-folder {ROOT}" ] || {{ echo "no folder: $*" >&2; exit 2; }}
[ "$4 $5" = "--config {CONFIG_FILE}" ] || {{ echo "no config: $*" >&2; exit 2; }}
[ "$6" = "--container-id" ] || {{ echo "no approved id: $*" >&2; exit 2; }}
[ "$7" = "$MATCHING_CONTAINER" ] || {{ echo "pinned container unavailable" >&2; exit 3; }}
[ "$8 $9" = "--docker-path /usr/bin/docker" ] || {{ echo "no docker: $*" >&2; exit 2; }}
shift 9
[ "$1" = "--remote-env=A=1 2" ] && [ "$2" = "--remote-env=B_=" ] || {{ echo "no env: $*" >&2; exit 2; }}
[ $# -eq 5 ] && [ "$3 $4" = "sh -c" ] || {{ echo "sh -c is not last: $*" >&2; exit 2; }}
printf '%s' "$5"
"#,
        );
        std::fs::write(&cli, script).unwrap();
        std::fs::set_permissions(&cli, std::fs::Permissions::from_mode(0o755)).unwrap();
        let command = "echo \"$A\" && ls -- 'x y'; exit 3";
        let envs = vec![("A".to_owned(), "1 2".to_owned()), ("B_".to_owned(), String::new())];
        let argv = exec_argv(
            &std::process::Command::new(&cli),
            Path::new("/usr/bin/docker"),
            &target(),
            &approved,
            &envs,
            command,
        );
        assert_eq!(argv[1], "exec");
        assert_eq!(&argv[argv.len() - 3..], ["sh", "-c", command]);
        let invoke =
            |id| std::process::Command::new(&argv[0]).args(&argv[1..]).env("MATCHING_CONTAINER", id).output().unwrap();
        let out = invoke(&approved);
        assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
        assert_eq!(String::from_utf8_lossy(&out.stdout), command);
        let out = invoke(&replacement);
        assert_eq!(out.status.code(), Some(3));
        assert!(out.stdout.is_empty());
    }
}
