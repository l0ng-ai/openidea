//! Run configurations on Docker and Compose run targets: rewritten into a local
//! `docker run --rm` / `docker compose run --rm` of the configuration's program,
//! with the project bind-mounted and its paths and interpreters swapped for the
//! container's. The console, stdin, Stop and test parsers then work as for any
//! local run.

use crate::target::{is_python, remote_command};
use ide_core::remote_settings::{RunTarget, RunTargetKind};
use ide_core::{IdeError, IdeResult};
use ide_run::RunConfig;
use std::collections::BTreeMap;
use std::path::Path;

/// What the rewrite needs besides the configuration and its target.
pub struct ContainerRun<'a> {
    pub target: &'a RunTarget,
    /// The project on this machine.
    pub root: &'a Path,
    /// Where the project is in the container.
    pub container_root: &'a str,
    /// The docker executable.
    pub docker: &'a str,
    /// The connection's variables for the docker CLI (`ide_docker::run_env`).
    pub endpoint_env: &'a BTreeMap<String, String>,
    /// Variables of the configuration's `.env` files, already read.
    pub file_env: &'a BTreeMap<String, String>,
    /// Variables the container gets elsewhere: the Compose service's `environment`, and the
    /// `.env` / `.flaskenv` a development server reads. Not passed: only consulted.
    pub service_env: &'a BTreeMap<String, String>,
    /// The Compose service's published ports: `(port here, port in the container)`.
    pub service_ports: &'a [(u16, u16)],
    /// Container name, unique per run.
    pub name: &'a str,
    /// `--user uid:gid`; `None` keeps the image's user.
    pub user: Option<(u32, u32)>,
    /// Runs the program for the debugger to attach: Python under debugpy, Node.js (a `js-debug`
    /// configuration) with its inspector waiting.
    pub debug: Option<ContainerDebug<'a>>,
    /// A PHP debug run: the port on this machine where the debugger listens. Xdebug in the
    /// container connects to it ([`XDEBUG_HOST`]); the program itself runs as usual.
    pub xdebug: Option<u16>,
}

/// The name of this machine in a container. Docker Desktop resolves it; elsewhere `docker run`
/// gets `--add-host` for it (`compose run` has no such option: the service needs it under
/// `extra_hosts`).
pub const XDEBUG_HOST: &str = "host.docker.internal";

/// The variables that make Xdebug 3 debug every PHP process of the run (the script, PHPUnit's
/// and Composer's children) and connect to the debugger on this machine. Variables the
/// configuration sets itself win.
fn xdebug_env(port: u16) -> [(&'static str, String); 3] {
    [
        ("XDEBUG_MODE", "debug".into()),
        ("XDEBUG_SESSION", "1".into()),
        ("XDEBUG_CONFIG", format!("client_host={XDEBUG_HOST} client_port={port}")),
    ]
}

/// A debug run: the program starts under [`DEBUG_BOOTSTRAP`] (Node.js: with `--inspect-brk`),
/// which waits for the debugger on `port` (published on this machine's loopback interface only).
pub struct ContainerDebug<'a> {
    pub port: u16,
    /// Folder on this machine holding [`DEBUG_BOOTSTRAP`] as [`DEBUG_BOOTSTRAP_NAME`].
    pub bootstrap_dir: &'a Path,
    /// The IDE's debugpy (the folder that contains the `debugpy` package), used when
    /// the image has none.
    pub debugpy: Option<&'a Path>,
}

/// The script that starts a debugged program in the container: it prints a line
/// starting with [`DEBUG_READY`] once debugpy listens, then runs the program.
pub const DEBUG_BOOTSTRAP: &str = include_str!("openidea_debug.py");
pub const DEBUG_BOOTSTRAP_NAME: &str = "openidea_debug.py";
/// Where the bootstrap folder and the IDE's debugpy are mounted (read-only).
const DEBUG_DIR: &str = "/opt/openidea/debug";
const DEBUGPY_DIR: &str = "/opt/openidea/debugpy-lib";
/// Start of the line the bootstrap prints when the debugger can attach.
pub const DEBUG_READY: &str = "debugpy is waiting for the debugger on port ";
/// Start of the line printed before a Node.js program starts for debugging on a run target,
/// followed by the project folder there. Node prints `Debugger listening on ws://…` itself.
pub const NODE_DEBUG_FOLDER: &str = "Starting Node.js for the debugger, project folder ";

/// Whether a debug run of `config` starts Node.js with its inspector rather than debugpy.
pub fn node_debug(config: &RunConfig) -> bool {
    config.debug_adapter.as_deref() == Some("js-debug")
}

/// The container folder of the project when a Docker target sets none.
pub fn default_container_root(root: &Path) -> String {
    let name = root.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let name: String =
        name.chars().map(|c| if c.is_alphanumeric() || matches!(c, '_' | '-' | '.') { c } else { '-' }).collect();
    format!("/workspaces/{}", if name.is_empty() { "project" } else { &name })
}

/// The file here of `container_path` (a traceback line), through the mount whose container
/// folder is the longest prefix of it: `(folder here, folder in the container)`. `None`
/// outside every mount, and for `..`.
pub fn mounted_file(container_path: &str, mounts: &[(std::path::PathBuf, String)]) -> Option<std::path::PathBuf> {
    let (local, rest) = mounts
        .iter()
        .filter_map(|(local, folder)| {
            let rest = container_path.strip_prefix(folder.trim_end_matches('/'))?.strip_prefix('/')?;
            Some((local, folder.trim_end_matches('/').len(), rest))
        })
        .max_by_key(|(_, len, _)| *len)
        .map(|(local, _, rest)| (local, rest))?;
    let parts: Vec<&str> = rest.split('/').filter(|c| !c.is_empty() && *c != ".").collect();
    (!parts.is_empty() && !parts.contains(&"..")).then(|| parts.iter().fold(local.clone(), |p, c| p.join(c)))
}

/// A development server `program args` runs, and the port it listens on in the container.
/// They listen on `127.0.0.1` by default, which a published port can't reach: Django's
/// `runserver`, `flask run`, `uvicorn` and `fastapi dev` are made to listen on all interfaces
/// unless the command, or a variable `set` finds (the configuration, its env files, the
/// service's `environment`, `.env` / `.flaskenv`), already chooses an address.
fn dev_server(
    program: &str,
    args: &mut Vec<String>,
    env: &mut BTreeMap<String, String>,
    set: &dyn Fn(&str) -> Option<String>,
) -> Option<u16> {
    let name = |s: &str| s.rsplit('/').next().unwrap_or(s).trim_end_matches(".py").to_owned();
    // `words[0]` is the program: `words[i]` is `args[i - 1]`.
    let words: Vec<String> = std::iter::once(program).chain(args.iter().map(String::as_str)).map(name).collect();
    let option = |args: &[String], names: &[&str]| -> Option<String> {
        args.iter().enumerate().find_map(|(i, a)| {
            names.iter().find_map(|n| {
                if a == n { args.get(i + 1).cloned() } else { a.strip_prefix(&format!("{n}=")).map(str::to_owned) }
            })
        })
    };
    let port = |given: Option<String>, default: u16| given.and_then(|p| p.trim().parse().ok()).unwrap_or(default);
    // The word after `tool` and its options (`flask --app x run`): its index in `words`.
    let subcommand = |tool: &[&str], sub: &[&str]| {
        let start = words.iter().position(|w| tool.contains(&w.as_str()))? + 1;
        let mut i = start;
        while let Some(w) = words.get(i).filter(|w| w.starts_with('-')) {
            i += if matches!(w.as_str(), "--app" | "-A" | "--env-file" | "-e") { 2 } else { 1 };
        }
        words.get(i).filter(|w| sub.contains(&w.as_str())).map(|_| i - 1)
    };
    if let Some(i) = subcommand(&["manage", "django-admin", "django"], &["runserver"]) {
        // The first positional argument after `runserver` is `[address:]port`.
        let mut at = i + 1;
        while let Some(a) = args.get(at) {
            if matches!(a.as_str(), "--settings" | "--pythonpath" | "-v" | "--verbosity") {
                at += 2;
            } else if a.starts_with('-') {
                at += 1;
            } else {
                break;
            }
        }
        return Some(match args.get(at).cloned() {
            None => {
                args.insert(i + 1, "0.0.0.0:8000".into());
                8000
            }
            Some(p) if p.chars().all(|c| c.is_ascii_digit()) => {
                args[at] = format!("0.0.0.0:{p}");
                port(Some(p), 8000)
            }
            Some(address) => port(address.rsplit(':').next().map(str::to_owned), 8000),
        });
    }
    let host = option(args, &["--host", "-h"]).is_some();
    if subcommand(&["flask"], &["run"]).is_some() {
        if !host && set("FLASK_RUN_HOST").is_none() {
            env.insert("FLASK_RUN_HOST".into(), "0.0.0.0".into());
        }
        return Some(port(option(args, &["--port", "-p"]).or_else(|| set("FLASK_RUN_PORT")), 5000));
    }
    if words.iter().any(|w| w == "uvicorn") {
        if !host && set("UVICORN_HOST").is_none() {
            env.insert("UVICORN_HOST".into(), "0.0.0.0".into());
        }
        return Some(port(option(args, &["--port"]).or_else(|| set("UVICORN_PORT")), 8000));
    }
    if let Some(i) = subcommand(&["fastapi"], &["dev", "run"]) {
        // `fastapi run` listens on all interfaces already.
        if !host && words[i + 1] == "dev" {
            args.extend(["--host".into(), "0.0.0.0".into()]);
        }
        return Some(port(option(args, &["--port"]), 8000));
    }
    None
}

/// A container name for a run of `config_id`: Docker allows `[a-zA-Z0-9][a-zA-Z0-9_.-]*`.
pub fn container_name(config_id: &str, unique: &str) -> String {
    let id: String = config_id
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-') { c } else { '-' })
        .take(40)
        .collect();
    format!("openidea-{}-{unique}", id.trim_matches('-'))
}

/// `config` as a local run of the docker CLI that runs it in a new container.
pub fn container_config(config: &RunConfig, run: &ContainerRun) -> IdeResult<RunConfig> {
    let target = run.target;
    let mut command = remote_command(config, target, run.root, run.container_root);
    let set = |key: &str| [&command.env, run.file_env, run.service_env].into_iter().find_map(|e| e.get(key).cloned());
    let mut added = BTreeMap::new();
    let server = if command.shell_line.is_none() {
        dev_server(&command.program.clone(), &mut command.args, &mut added, &set)
    } else {
        None
    };
    command.env.extend(added);
    // Variables go by name (`-e NAME`) so their values stay out of the command line
    // echoed in the console; the docker CLI reads them from its own environment.
    let mut env: BTreeMap<String, String> = run.file_env.clone();
    if ide_run::is_python_kind(&config.kind) {
        for (key, value) in ide_run::PYTHON_ENV {
            env.entry(key.into()).or_insert_with(|| value.into());
        }
    }
    if let Some(port) = run.xdebug {
        env.extend(xdebug_env(port).map(|(key, value)| (key.to_owned(), value)));
    }
    env.extend(command.env.clone());
    let pty = config.extras.emulate_terminal;
    let mut args: Vec<String> = Vec::new();
    match target.kind {
        RunTargetKind::Docker => {
            if target.image.trim().is_empty() {
                return Err(IdeError::invalid(format!("Run target '{}' has no image", target.name)));
            }
            args.extend(["run", "--rm", "--interactive"].map(String::from));
            ide_core::container::add_init(&mut args, Path::new(run.docker));
            if pty {
                args.push("--tty".into());
            }
            let root = run.root.to_string_lossy();
            ide_core::container::mount_project(
                &mut args,
                Path::new(run.docker),
                format!("{root}:{}", run.container_root),
            );
            if run.xdebug.is_some() {
                args.extend(["--add-host".into(), format!("{XDEBUG_HOST}:host-gateway")]);
            }
        }
        RunTargetKind::Compose => {
            if target.service.trim().is_empty() {
                return Err(IdeError::invalid(format!("Run target '{}' has no service", target.name)));
            }
            args.push("compose".into());
            for file in target.compose_files.iter().map(|f| f.trim()).filter(|f| !f.is_empty()) {
                args.extend(["--file".into(), run.root.join(file).to_string_lossy().into_owned()]);
            }
            args.extend(["run", "--rm"].map(String::from));
            if !pty {
                args.push("--no-TTY".into());
            }
        }
        RunTargetKind::Ssh | RunTargetKind::Wsl => {
            return Err(IdeError::internal("this run target does not run in a container"));
        }
    }
    args.extend(["--name".into(), run.name.to_owned(), "--label".into(), format!("openidea.run={}", config.id)]);
    args.extend(["--workdir".into(), command.cwd.clone()]);
    let mut docker_env = run.endpoint_env.clone();
    for (key, value) in &env {
        if run.endpoint_env.contains_key(key) {
            // `PATH`, `DOCKER_HOST`…: the CLI's own value differs from the container's.
            args.extend(["--env".into(), format!("{key}={value}")]);
        } else {
            args.extend(["--env".into(), key.clone()]);
            docker_env.insert(key.clone(), value.clone());
        }
    }
    // Per-configuration replacements belong only to this launch, never interpreter probes.
    let pair = config.extras.compose_override.as_ref().filter(|_| target.kind == RunTargetKind::Compose);
    let (ports, options) = pair.map_or((&target.ports, &target.run_options), |p| (&p.ports, &p.run_options));
    for port in ports.iter().map(|p| p.trim()).filter(|p| !p.is_empty()) {
        args.extend(["--publish".into(), port.to_owned()]);
    }
    // A development server on a target without ports of its own: its port, on this machine's
    // loopback interface only (the service's mapping when it has one; `compose run` publishes
    // none of them).
    // An explicit replacement, including an empty port list, opts out of this fallback.
    if let Some(port) = server.filter(|_| pair.is_none() && ports.iter().all(|p| p.trim().is_empty())) {
        let here = run.service_ports.iter().find(|(_, inside)| *inside == port).map_or(port, |(here, _)| *here);
        args.extend(["--publish".into(), format!("127.0.0.1:{here}:{port}")]);
    }
    let options = ide_run::import::split_args(options.trim());
    ide_core::container::add_user(&mut args, Path::new(run.docker), run.user, &options);
    let node = node_debug(config);
    let go = crate::delve::go_debug(config);
    if let Some(debug) = &run.debug {
        let port = debug.port;
        args.extend(["--publish".into(), format!("127.0.0.1:{port}:{port}")]);
    }
    if let Some(debug) = run.debug.as_ref().filter(|_| !node && !go) {
        args.extend(["--volume".into(), format!("{}:{DEBUG_DIR}:ro", debug.bootstrap_dir.to_string_lossy())]);
        if let Some(lib) = debug.debugpy {
            args.extend(["--volume".into(), format!("{}:{DEBUGPY_DIR}:ro", lib.to_string_lossy())]);
        }
    }
    args.extend(options);
    args.push(match target.kind {
        RunTargetKind::Compose => target.service.trim().to_owned(),
        _ => target.image.trim().to_owned(),
    });
    match (command.shell_line, &run.debug) {
        (Some(_), Some(_)) => {
            return Err(IdeError::invalid(format!(
                "'{}' is a shell command line: only a Python, Node.js or Go program can be debugged in a container. Set Command to the Python, Node.js or Go executable and put the script or package in Arguments",
                config.name
            )));
        }
        (Some(line), None) => args.extend(["sh".into(), "-c".into(), line]),
        // Inside the container the inspector listens on every interface, for the published port.
        (None, Some(debug)) if node => {
            args.extend(node_debug_command(&command.program, &command.args, "0.0.0.0", debug.port)?)
        }
        // Delve too listens on every interface inside the container.
        (None, Some(debug)) if go => {
            args.extend(crate::delve::delve_command(&command.program, &command.args, "0.0.0.0", debug.port)?)
        }
        (None, Some(debug)) => {
            let bootstrap = format!("{DEBUG_DIR}/{DEBUG_BOOTSTRAP_NAME}");
            args.extend(debug_command(
                &command.program,
                &command.args,
                target,
                debug.port,
                run.container_root,
                &bootstrap,
            )?)
        }
        (None, None) => {
            args.push(command.program);
            args.extend(command.args);
        }
    }
    let mut out = config.clone();
    out.command = run.docker.to_owned();
    out.args = args;
    out.cwd = Some(run.root.to_path_buf().into());
    out.env = docker_env;
    let extras = &mut out.extras;
    extras.target = None;
    extras.compose_override = None;
    extras.env_files.clear();
    // The docker CLI needs `HOME` (contexts, credentials); the container gets only `env`.
    extras.include_system_env = true;
    // `docker stop` signals the container's process (the CLI may not forward a signal).
    extras.stop_command = Some(format!("{} stop {}", shell_word(run.docker), run.name));
    Ok(out)
}

/// The docker CLI arguments that run `python -c code` in a new container of the target's
/// image or service, named `name`. The container is kept when it exits, so `docker cp` can
/// copy from it while nothing runs; the caller removes it. The image's entrypoint is
/// skipped (it may wait for other services), as are the service's dependencies.
pub fn python_probe_args(target: &RunTarget, root: &Path, name: &str, code: &str) -> IdeResult<Vec<String>> {
    let python = match target.python.trim() {
        "" => "python3",
        python => python,
    };
    let mut args = probe_run_args(target, root)?;
    args.extend(["--name".into(), name.to_owned(), "--label".into(), "openidea.python-probe=true".into()]);
    args.extend(["--entrypoint".into(), python.to_owned(), probe_image(target)]);
    args.extend(["-c".into(), code.to_owned()]);
    Ok(args)
}

/// The docker CLI arguments that run `php -r code` in a new container of the target's image or
/// service, removed when it exits. Xdebug is off: a php.ini with
/// `xdebug.start_with_request=yes` would connect to a listening debugger. The image's
/// entrypoint and the service's dependencies are skipped, as for [`python_probe_args`].
pub fn php_probe_args(target: &RunTarget, root: &Path, code: &str) -> IdeResult<Vec<String>> {
    let php = match target.php.trim() {
        "" => "php",
        php => php,
    };
    let mut args = probe_run_args(target, root)?;
    args.extend(["--rm", "--label", "openidea.php-probe=true", "--env", "XDEBUG_MODE=off"].map(String::from));
    args.extend(["--entrypoint".into(), php.to_owned(), probe_image(target)]);
    args.extend(["-r".into(), code.to_owned()]);
    Ok(args)
}

fn probe_image(target: &RunTarget) -> String {
    match target.kind {
        RunTargetKind::Compose => target.service.trim().to_owned(),
        _ => target.image.trim().to_owned(),
    }
}

/// `run`, or `compose --file … run` without the service's dependencies and a terminal.
fn probe_run_args(target: &RunTarget, root: &Path) -> IdeResult<Vec<String>> {
    let mut args: Vec<String> = Vec::new();
    match target.kind {
        RunTargetKind::Docker => {
            if target.image.trim().is_empty() {
                return Err(IdeError::invalid(format!("Run target '{}' has no image", target.name)));
            }
            args.push("run".into());
        }
        RunTargetKind::Compose => {
            if target.service.trim().is_empty() {
                return Err(IdeError::invalid(format!("Run target '{}' has no service", target.name)));
            }
            args.push("compose".into());
            for file in target.compose_files.iter().map(|f| f.trim()).filter(|f| !f.is_empty()) {
                args.extend(["--file".into(), root.join(file).to_string_lossy().into_owned()]);
            }
            args.extend(["run", "--no-deps", "--no-TTY"].map(String::from));
        }
        RunTargetKind::Ssh | RunTargetKind::Wsl => {
            return Err(IdeError::invalid(format!("Run target '{}' is not a container", target.name)));
        }
    }
    Ok(args)
}

/// Project managers whose `run` executes in the project's environment (`uv run python …`).
const PYTHON_RUNNERS: [&str; 6] = ["uv", "poetry", "pdm", "pipenv", "hatch", "rye"];

/// Why tsx can't be debugged on a run target yet: js-debug's attach never lets the program start
/// past tsx's loader worker.
const TSX_UNSUPPORTED: &str = "tsx can't be debugged on a run target yet: the program does not start once the debugger attaches. For TypeScript, set the Node interpreter to node and add --experimental-strip-types to the Node options";

/// `program args` (a Node.js command on a run target) with the inspector waiting for the debugger
/// on `host:port`: `--inspect-brk` goes right after `node`, so the configuration's Node options keep
/// applying.
pub(crate) fn node_debug_command(program: &str, args: &[String], host: &str, port: u16) -> IdeResult<Vec<String>> {
    let name = |s: &str| s.rsplit(['/', '\\']).next().unwrap_or(s).trim_end_matches(".exe").to_owned();
    // `node --import tsx` registers the same loader worker (`--loader tsx` fails on its own).
    let tsx_import = |value: &str| value == "tsx" || value.starts_with("tsx/") || value.contains("/tsx/");
    let mut imports_tsx = false;
    let mut i = 0;
    while let Some(a) = args.get(i).filter(|a| a.starts_with('-')) {
        if a == "--import" {
            imports_tsx |= args.get(i + 1).is_some_and(|v| tsx_import(v));
            i += 1;
        }
        imports_tsx |= a.strip_prefix("--import=").is_some_and(tsx_import);
        i += 1;
    }
    match name(program).as_str() {
        "node" if imports_tsx => return Err(IdeError::invalid(TSX_UNSUPPORTED)),
        "node" => {}
        "tsx" => return Err(IdeError::invalid(TSX_UNSUPPORTED)),
        "npx" if args.first().is_some_and(|a| a == "tsx") => return Err(IdeError::invalid(TSX_UNSUPPORTED)),
        _ => {
            return Err(IdeError::invalid(format!(
                "`{program}` can't be debugged on a run target: set the Node interpreter to node"
            )));
        }
    }
    let mut line = vec![program.to_owned(), format!("--inspect-brk={host}:{port}")];
    line.extend(args.iter().cloned());
    Ok(line)
}

/// The command line that runs `program args` under [`DEBUG_BOOTSTRAP`] (at `bootstrap` in the
/// container or on the SSH host): `python [options] <bootstrap> <port> <folder> (script | -m module | -c code) args`.
/// A console script (`pytest`) runs as a module of the interpreter next to it, or of the
/// target's; `uv run …` and the like keep the manager in front.
pub(crate) fn debug_command(
    program: &str,
    args: &[String],
    target: &RunTarget,
    port: u16,
    folder: &str,
    bootstrap: &str,
) -> IdeResult<Vec<String>> {
    let tool_module = |tool: &str, rest: &[String]| -> Vec<String> {
        let module = tool.rsplit('/').next().unwrap_or(tool).to_owned();
        [vec!["-m".to_owned(), module], rest.to_vec()].concat()
    };
    let (mut line, rest): (Vec<String>, Vec<String>) = if is_python(program) {
        (vec![program.to_owned()], args.to_vec())
    } else if PYTHON_RUNNERS.contains(&program.rsplit('/').next().unwrap_or(program))
        && args.first().is_some_and(|a| a == "run")
        && args.len() > 1
    {
        if args[1].starts_with('-') {
            return Err(IdeError::invalid(
                "debugging on a run target does not support runner options before the executable: use `uv run python script.py` or `uv run pytest` with options after the script or module",
            ));
        }
        if is_python(&args[1]) {
            (vec![program.to_owned(), "run".into(), args[1].clone()], args[2..].to_vec())
        } else {
            (vec![program.to_owned(), "run".into(), "python".into()], tool_module(&args[1], &args[2..]))
        }
    } else {
        let python = match program.rfind('/') {
            Some(i) => format!("{}python", &program[..=i]),
            None if !target.python.trim().is_empty() => target.python.trim().to_owned(),
            None => "python3".to_owned(),
        };
        (vec![python], tool_module(program, args))
    };
    // Interpreter options stay before the bootstrap (`-u`, `-X dev`).
    let mut i = 0;
    while let Some(a) = rest.get(i).filter(|a| a.starts_with('-') && *a != "-m" && *a != "-c") {
        line.push(a.clone());
        if matches!(a.as_str(), "-W" | "-X")
            && let Some(value) = rest.get(i + 1)
        {
            line.push(value.clone());
            i += 1;
        }
        i += 1;
    }
    let rest = &rest[i..];
    match rest.first().map(String::as_str) {
        None => return Err(IdeError::invalid("nothing to debug: the command names no Python script or module")),
        Some("-m" | "-c") if rest.len() < 2 => {
            return Err(IdeError::invalid(format!("nothing to debug: `{}` has no argument", rest[0])));
        }
        _ => {}
    }
    line.extend([bootstrap.to_owned(), port.to_string(), folder.to_owned()]);
    line.extend(rest.iter().cloned());
    Ok(line)
}

/// `word` for this machine's shell (the stop command runs there): the docker CLI found
/// outside `PATH` (Docker.app's bundle) may contain spaces.
fn shell_word(word: &str) -> String {
    if !word.contains(|c: char| c.is_whitespace() || "'\"$`\\&;|<>()*?#~".contains(c)) || word.is_empty() {
        word.to_owned()
    } else if cfg!(windows) {
        format!("\"{word}\"")
    } else {
        format!("'{}'", word.replace('\'', "'\\''"))
    }
}

/// What `docker compose config --format json` says of a service.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct ComposeService {
    /// Bind mounts: `(source here, target in the container)`.
    pub mounts: Vec<(String, String)>,
    /// Published ports: `(port here, port in the container)`.
    pub ports: Vec<(u16, u16)>,
    /// `environment:` (a variable without a value is empty).
    pub environment: BTreeMap<String, String>,
}

/// The mounts, ports and environment of a Compose `service`, from the JSON of `docker
/// compose config --format json`.
pub fn compose_service(config_json: &str, service: &str) -> IdeResult<ComposeService> {
    let model: serde_json::Value = serde_json::from_str(config_json)
        .map_err(|e| IdeError::internal(format!("cannot read `docker compose config`: {e}")))?;
    let Some(svc) = model.pointer(&format!("/services/{}", service.replace('~', "~0").replace('/', "~1"))) else {
        return Err(IdeError::not_found(format!("the Compose files have no service '{service}'")));
    };
    let list = |key: &str| svc.get(key).and_then(|v| v.as_array()).into_iter().flatten();
    let number = |v: Option<&serde_json::Value>| match v? {
        serde_json::Value::Number(n) => n.as_u64().and_then(|n| u16::try_from(n).ok()),
        serde_json::Value::String(s) => s.parse().ok(),
        _ => None,
    };
    Ok(ComposeService {
        mounts: list("volumes")
            .filter(|m| m.get("type").and_then(|t| t.as_str()) == Some("bind"))
            .filter_map(|m| Some((m.get("source")?.as_str()?.to_owned(), m.get("target")?.as_str()?.to_owned())))
            .collect(),
        ports: list("ports").filter_map(|p| Some((number(p.get("published"))?, number(p.get("target"))?))).collect(),
        environment: svc
            .get("environment")
            .and_then(|e| e.as_object())
            .into_iter()
            .flatten()
            .map(|(k, v)| (k.clone(), v.as_str().unwrap_or_default().to_owned()))
            .collect(),
    })
}

/// The project's folder in the container of a Compose `service`, from the JSON of
/// `docker compose config --format json`: the target of a bind mount of the project
/// or a folder above it.
pub fn compose_container_root(config_json: &str, service: &str, root: &Path) -> IdeResult<String> {
    let mut best: Option<(usize, String)> = None;
    for (source, target) in compose_service(config_json, service)?.mounts {
        let Ok(rel) = root.strip_prefix(&source) else { continue };
        let depth = Path::new(&source).components().count();
        if best.as_ref().is_none_or(|(d, _)| depth > *d) {
            let rel = crate::mapping::posix(rel);
            let target = target.trim_end_matches('/');
            let folder = match (target.is_empty(), rel.is_empty()) {
                (true, true) => "/".to_owned(),
                (_, true) => target.to_owned(),
                _ => format!("{target}/{rel}"),
            };
            best = Some((depth, folder));
        }
    }
    best.map(|(_, folder)| folder).ok_or_else(|| {
        IdeError::invalid(format!(
            "service '{service}' does not mount the project folder: add a bind mount of it, or set the container folder of the run target"
        ))
    })
}

/// The path in the container of `file`, through the mount whose folder here is the longest
/// prefix of it: `(folder here, folder in the container)`. `None` outside every mount.
pub fn container_file(file: &Path, mounts: &[(std::path::PathBuf, String)]) -> Option<String> {
    let (rel, folder) = mounts
        .iter()
        .filter_map(|(local, folder)| Some((file.strip_prefix(local).ok()?, folder, local.components().count())))
        .max_by_key(|(_, _, depth)| *depth)
        .map(|(rel, folder, _)| (rel, folder.trim_end_matches('/')))?;
    let rel = crate::mapping::posix(rel);
    Some(match (folder.is_empty(), rel.is_empty()) {
        (true, true) => "/".to_owned(),
        (_, true) => folder.to_owned(),
        _ => format!("{folder}/{rel}"),
    })
}

/// A tool of the project that PHP runs (PHPStan, PHP-CS-Fixer, Laravel Pint), in a new container.
pub struct PhpTool<'a> {
    pub docker: &'a Path,
    pub target: &'a RunTarget,
    /// The project folder here, mounted at `container_root` (a Docker target; a Compose
    /// service has its own mounts).
    pub root: &'a Path,
    pub container_root: &'a str,
    /// The container's name: removing it stops the tool.
    pub name: &'a str,
    /// The folder the tool runs in, in the container.
    pub cwd: &'a str,
    /// Folders outside the project the tool reads or writes: `(folder here, folder in the container)`.
    pub volumes: &'a [(std::path::PathBuf, String)],
    pub user: Option<(u32, u32)>,
}

/// The docker CLI arguments that run `php args` in a new container of the target's image or
/// service, removed when it exits. Unlike a run (`container_config`) it publishes no ports, so
/// it never competes with a running server for one, and it skips the image's entrypoint and the
/// service's dependencies, which a check of some files does not need. Xdebug is off: in debug
/// mode it would try to reach a debugger on every run.
pub fn php_tool_args(tool: &PhpTool, args: &[String]) -> IdeResult<Vec<String>> {
    let target = tool.target;
    let mut out: Vec<String> = Vec::new();
    match target.kind {
        RunTargetKind::Docker => {
            if target.image.trim().is_empty() {
                return Err(IdeError::invalid(format!("Run target '{}' has no image", target.name)));
            }
            out.extend(["run", "--rm"].map(String::from));
            ide_core::container::add_init(&mut out, tool.docker);
            let bind = format!("{}:{}", tool.root.to_string_lossy(), tool.container_root);
            ide_core::container::mount_project(&mut out, tool.docker, bind);
        }
        RunTargetKind::Compose => {
            if target.service.trim().is_empty() {
                return Err(IdeError::invalid(format!("Run target '{}' has no service", target.name)));
            }
            out.push("compose".into());
            for file in target.compose_files.iter().map(|f| f.trim()).filter(|f| !f.is_empty()) {
                out.extend(["--file".into(), tool.root.join(file).to_string_lossy().into_owned()]);
            }
            out.extend(["run", "--rm", "--no-deps", "--no-TTY"].map(String::from));
        }
        RunTargetKind::Ssh | RunTargetKind::Wsl => {
            return Err(IdeError::invalid(format!("Run target '{}' is not a container", target.name)));
        }
    }
    out.extend(["--name".into(), tool.name.to_owned(), "--label".into(), "openidea.php-tool=true".into()]);
    for (here, inside) in tool.volumes {
        out.extend(["--volume".into(), format!("{}:{inside}", here.to_string_lossy())]);
    }
    out.extend(["--workdir".into(), tool.cwd.to_owned(), "--env".into(), "XDEBUG_MODE=off".into()]);
    let options = ide_run::import::split_args(target.run_options.trim());
    ide_core::container::add_user(&mut out, tool.docker, tool.user, &options);
    out.extend(options);
    let php = match target.php.trim() {
        "" => "php",
        php => php,
    };
    out.extend(["--entrypoint".into(), php.to_owned()]);
    out.push(match target.kind {
        RunTargetKind::Compose => target.service.trim().to_owned(),
        _ => target.image.trim().to_owned(),
    });
    out.extend(args.iter().cloned());
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    #[test]
    fn a_php_tool_runs_in_a_new_container_without_ports_or_xdebug() {
        let root = PathBuf::from(if cfg!(windows) { r"C:\work\proj" } else { "/work/proj" });
        let copies = PathBuf::from(if cfg!(windows) { r"C:\tmp\copy" } else { "/tmp/copy" });
        let volumes = [(copies.clone(), "/copy".to_owned())];
        let tool = |target: &RunTarget, user| {
            let tool = PhpTool {
                docker: Path::new("docker"),
                target,
                root: &root,
                container_root: "/app",
                name: "openidea-php-tool-1",
                cwd: "/app/api",
                volumes: &volumes,
                user,
            };
            php_tool_args(&tool, &["vendor/bin/phpstan".to_owned(), "analyse".to_owned()])
        };
        let docker = RunTarget {
            kind: RunTargetKind::Docker,
            name: "php".into(),
            image: " php:8.3-cli ".into(),
            ports: vec!["8000:8000".into()],
            run_options: "--network host".into(),
            ..Default::default()
        };
        let expected: Vec<String> = [
            "run",
            "--rm",
            "--init",
            "--volume",
            &format!("{}:/app", root.display()),
            "--name",
            "openidea-php-tool-1",
            "--label",
            "openidea.php-tool=true",
            "--volume",
            &format!("{}:/copy", copies.display()),
            "--workdir",
            "/app/api",
            "--env",
            "XDEBUG_MODE=off",
            "--user",
            "501:20",
            "--network",
            "host",
            "--entrypoint",
            "php",
            "php:8.3-cli",
            "vendor/bin/phpstan",
            "analyse",
        ]
        .iter()
        .map(|s| s.to_string())
        .collect();
        assert_eq!(tool(&docker, Some((501, 20))).unwrap(), expected, "the target's ports are not published");

        let compose = RunTarget {
            kind: RunTargetKind::Compose,
            name: "app".into(),
            service: "app".into(),
            compose_files: vec!["compose.yaml".into(), " ".into()],
            php: "php8.3".into(),
            ..Default::default()
        };
        let args = tool(&compose, None).unwrap();
        assert_eq!(
            args[..3],
            ["compose".to_string(), "--file".into(), root.join("compose.yaml").display().to_string()]
        );
        assert_eq!(args[3..7], ["run", "--rm", "--no-deps", "--no-TTY"].map(String::from));
        assert!(!args.contains(&format!("{}:/app", root.display())), "the service mounts the project itself");
        assert_eq!(
            args[args.len() - 5..],
            ["--entrypoint", "php8.3", "app", "vendor/bin/phpstan", "analyse"].map(String::from)
        );

        let no_image = RunTarget { kind: RunTargetKind::Docker, name: "x".into(), ..Default::default() };
        assert!(tool(&no_image, None).is_err());
        let ssh = RunTarget { kind: RunTargetKind::Ssh, name: "x".into(), ..Default::default() };
        assert!(tool(&ssh, None).is_err());
    }

    #[test]
    fn a_file_here_is_named_through_the_closest_mount() {
        let base = PathBuf::from(if cfg!(windows) { r"C:\work" } else { "/work" });
        let mounts = [(base.clone(), "/src/".to_owned()), (base.join("proj"), "/app".to_owned())];
        let file = |rel: &str| container_file(&rel.split('/').fold(base.clone(), |p, c| p.join(c)), &mounts);
        assert_eq!(file("proj/src/A.php").as_deref(), Some("/app/src/A.php"));
        assert_eq!(file("proj").as_deref(), Some("/app"));
        assert_eq!(file("other/B.php").as_deref(), Some("/src/other/B.php"));
        assert_eq!(container_file(Path::new("elsewhere"), &mounts), None);
        // And back.
        assert_eq!(mounted_file("/app/src/A.php", &mounts), Some(base.join("proj").join("src").join("A.php")));
    }

    #[cfg(unix)]
    fn config(command: &str, args: &[&str]) -> RunConfig {
        RunConfig {
            id: "app".into(),
            name: "app".into(),
            kind: "python".into(),
            command: command.into(),
            args: args.iter().map(|s| s.to_string()).collect(),
            cwd: None,
            env: BTreeMap::from([("DATA".to_owned(), "/work/proj/data".to_owned())]),
            detected: false,
            is_test: false,
            debug_adapter: None,
            allow_parallel: false,
            extras: Default::default(),
        }
    }

    #[cfg(unix)]
    fn run<'a>(
        target: &'a RunTarget,
        endpoint: &'a BTreeMap<String, String>,
        files: &'a BTreeMap<String, String>,
    ) -> ContainerRun<'a> {
        ContainerRun {
            target,
            root: Path::new("/work/proj"),
            container_root: "/workspaces/proj",
            docker: "/usr/local/bin/docker",
            endpoint_env: endpoint,
            file_env: files,
            service_env: files,
            service_ports: &[],
            name: "openidea-app-1",
            user: Some((501, 20)),
            debug: None,
            xdebug: None,
        }
    }

    // Unix paths are not absolute on Windows.
    #[cfg(unix)]
    #[test]
    fn docker_target_runs_the_program_in_a_new_container() {
        let target = RunTarget {
            kind: RunTargetKind::Docker,
            name: "py".into(),
            image: "python:3.12".into(),
            ports: vec!["8000:8000".into(), " ".into()],
            run_options: r#"--network host --label "a b""#.into(),
            ..Default::default()
        };
        let endpoint = BTreeMap::from([
            ("DOCKER_CONTEXT".to_owned(), "orbstack".to_owned()),
            ("PATH".to_owned(), "/usr/local/bin".to_owned()),
        ]);
        let files = BTreeMap::from([("SECRET".to_owned(), "s3".to_owned())]);
        let mut c = config("/work/proj/.venv/bin/python", &["-u", "/work/proj/main.py"]);
        c.env.insert("PATH".into(), "/opt/bin".into());
        c.extras.target = Some("t".into());
        c.extras.env_files = vec![".env".into()];
        let out = container_config(&c, &run(&target, &endpoint, &files)).unwrap();
        assert_eq!(out.command, "/usr/local/bin/docker");
        assert_eq!(
            out.args.join(" "),
            "run --rm --interactive --init --volume /work/proj:/workspaces/proj \
             --name openidea-app-1 --label openidea.run=app --workdir /workspaces/proj \
             --env DATA --env PATH=/opt/bin --env PYCHARM_HOSTED --env PYTHONUNBUFFERED --env SECRET \
             --publish 8000:8000 --user 501:20 --network host --label a b \
             python:3.12 python3 -u /workspaces/proj/main.py"
        );
        assert_eq!(out.env["DATA"], "/workspaces/proj/data", "values reach the CLI's environment, mapped");
        assert_eq!(out.env["SECRET"], "s3");
        assert_eq!(out.env["PATH"], "/usr/local/bin", "the CLI keeps its own PATH");
        assert_eq!(out.env["DOCKER_CONTEXT"], "orbstack");
        assert_eq!(out.cwd.as_deref(), Some(Path::new("/work/proj")));
        assert_eq!(out.extras.target, None);
        assert!(out.extras.env_files.is_empty() && out.extras.include_system_env);
        assert_eq!(out.extras.stop_command.as_deref(), Some("/usr/local/bin/docker stop openidea-app-1"));
        assert_eq!(out.kind, "python", "test and output parsers still apply");

        let mut c = config("npm run dev", &[]);
        c.kind = "npm".into();
        c.extras.emulate_terminal = true;
        let target = RunTarget { kind: RunTargetKind::Docker, image: "node:22".into(), ..Default::default() };
        let mut r = run(&target, &endpoint, &files);
        r.user = None;
        let out = container_config(&c, &r).unwrap();
        assert!(out.args.starts_with(&["run", "--rm", "--interactive", "--init", "--tty"].map(String::from)));
        assert!(!out.args.contains(&"--user".to_string()) && !out.args.contains(&"PYTHONUNBUFFERED".to_string()));
        assert!(out.args.ends_with(&["node:22", "sh", "-c", "npm run dev"].map(String::from)));

        let target = RunTarget { kind: RunTargetKind::Docker, name: "none".into(), ..Default::default() };
        assert!(container_config(&c, &run(&target, &endpoint, &files)).unwrap_err().message.contains("no image"));
    }

    #[cfg(unix)]
    #[test]
    fn php_debug_run_tells_xdebug_where_the_debugger_listens() {
        let none = BTreeMap::new();
        let target = RunTarget { kind: RunTargetKind::Docker, image: "php:8.3-cli".into(), ..Default::default() };
        let mut c = config("php", &["/work/proj/artisan", "test"]);
        c.kind = "php".into();
        let mut r = run(&target, &none, &none);
        r.xdebug = Some(9123);
        let out = container_config(&c, &r).unwrap();
        assert_eq!(
            out.args.join(" "),
            "run --rm --interactive --init --volume /work/proj:/workspaces/proj \
             --add-host host.docker.internal:host-gateway \
             --name openidea-app-1 --label openidea.run=app --workdir /workspaces/proj \
             --env DATA --env XDEBUG_CONFIG --env XDEBUG_MODE --env XDEBUG_SESSION --user 501:20 \
             php:8.3-cli php /workspaces/proj/artisan test"
        );
        assert_eq!(out.env["XDEBUG_CONFIG"], "client_host=host.docker.internal client_port=9123");
        assert_eq!((out.env["XDEBUG_MODE"].as_str(), out.env["XDEBUG_SESSION"].as_str()), ("debug", "1"));
        assert!(!out.args.contains(&"--publish".to_string()), "Xdebug connects out: no port is published");

        // The configuration's own value wins; a Compose service gets no `--add-host`.
        c.env.insert("XDEBUG_MODE".into(), "debug,coverage".into());
        let target = RunTarget { kind: RunTargetKind::Compose, service: "app".into(), ..Default::default() };
        let mut r = run(&target, &none, &none);
        r.xdebug = Some(9123);
        let out = container_config(&c, &r).unwrap();
        assert_eq!(out.env["XDEBUG_MODE"], "debug,coverage");
        assert!(!out.args.contains(&"--add-host".to_string()));
        assert!(out.args.ends_with(&["app", "php", "/workspaces/proj/artisan", "test"].map(String::from)));
    }

    #[cfg(unix)]
    #[test]
    fn compose_target_runs_in_a_new_container_of_the_service() {
        let target = RunTarget {
            kind: RunTargetKind::Compose,
            compose_files: vec!["compose.yaml".into(), "compose.dev.yaml".into()],
            service: "web".into(),
            ..Default::default()
        };
        let none = BTreeMap::new();
        let mut c = config("/work/proj/.venv/bin/python", &["manage.py", "test"]);
        c.kind = "django-test".into();
        c.cwd = Some(PathBuf::from("/work/proj/backend").into());
        let mut r = run(&target, &none, &none);
        r.container_root = "/app";
        let out = container_config(&c, &r).unwrap();
        assert_eq!(
            out.args.join(" "),
            "compose --file /work/proj/compose.yaml --file /work/proj/compose.dev.yaml run --rm --no-TTY \
             --name openidea-app-1 --label openidea.run=app --workdir /app/backend \
             --env DATA --env PYCHARM_HOSTED --env PYTHONUNBUFFERED --user 501:20 web python3 manage.py test"
        );
        let docker = r.docker;
        r.docker = "podman";
        let podman = container_config(&c, &r).unwrap();
        assert_eq!(podman.args.iter().any(|a| a.starts_with("--user")), !cfg!(target_os = "linux"));
        r.docker = docker;
        assert_eq!(out.env["DATA"], "/app/data");

        // A development server: on all interfaces, its port published on the loopback
        // interface only, through the service's own mapping when it has one.
        c.args = vec!["manage.py".into(), "runserver".into()];
        let out = container_config(&c, &r).unwrap().args.join(" ");
        assert!(out.contains("--publish 127.0.0.1:8000:8000") && !out.contains("--service-ports"), "{out}");
        assert!(out.ends_with("web python3 manage.py runserver 0.0.0.0:8000"), "{out}");
        r.service_ports = &[(8080, 8000)];
        let out = container_config(&c, &r).unwrap().args.join(" ");
        assert!(out.contains("--publish 127.0.0.1:8080:8000"), "{out}");
        let ports = RunTarget { ports: vec!["8000:8000".into()], ..target.clone() };
        let out = container_config(&c, &run(&ports, &none, &none)).unwrap().args.join(" ");
        assert!(
            out.contains("--publish 8000:8000") && !out.contains("127.0.0.1:8000"),
            "the target's own ports: {out}"
        );
        // A host the env file sets is the user's.
        c.args = vec!["-m".into(), "flask".into(), "run".into()];
        let files = BTreeMap::from([("FLASK_RUN_HOST".to_owned(), "127.0.0.1".to_owned())]);
        let out = container_config(&c, &run(&target, &none, &files)).unwrap();
        assert_eq!(out.env["FLASK_RUN_HOST"], "127.0.0.1");

        let target = RunTarget { kind: RunTargetKind::Compose, name: "c".into(), ..Default::default() };
        assert!(container_config(&c, &run(&target, &none, &none)).unwrap_err().message.contains("no service"));
    }

    #[cfg(unix)]
    #[test]
    fn compose_override_replaces_both_fields_only_for_this_launch() {
        let parent = RunTarget {
            kind: RunTargetKind::Compose,
            service: "web".into(),
            ports: vec!["8000:80".into()],
            run_options: "--no-deps".into(),
            ..Default::default()
        };
        let none = BTreeMap::new();
        let args =
            |config: &RunConfig, target: &RunTarget| container_config(config, &run(target, &none, &none)).unwrap().args;
        let mut c = config("python", &["main.py"]);
        c.extras.compose_override = Some(ide_run::ComposeOverride {
            ports: vec!["8100:80".into()],
            run_options: r#"--label "profile=green api""#.into(),
        });
        let child = args(&c, &parent);
        assert!(child.windows(2).any(|w| w == ["--publish", "8100:80"]));
        assert!(child.windows(3).any(|w| w == ["--label", "profile=green api", "web"]));
        assert!(!child.iter().any(|a| a == "8000:80" || a == "--no-deps"));
        let docker = RunTarget { kind: RunTargetKind::Docker, image: "python".into(), ..parent.clone() };
        assert!(args(&c, &docker).contains(&"--no-deps".into()));
        c.extras.compose_override = Some(ide_run::ComposeOverride { ports: vec![], run_options: String::new() });
        c.args = vec!["-m".into(), "flask".into(), "run".into()];
        assert!(!args(&c, &parent).iter().any(|a| a == "--publish" || a == "--no-deps"));
        c.extras.compose_override = None;
        assert!(args(&c, &parent).windows(2).any(|w| w == ["--publish", "8000:80"]));
    }

    #[cfg(unix)]
    #[test]
    fn python_probe_runs_the_interpreter_in_a_kept_container() {
        let root = Path::new("/work/proj");
        let target = RunTarget {
            kind: RunTargetKind::Compose,
            compose_files: vec!["compose.yaml".into()],
            service: "web".into(),
            python: "/venv/bin/python".into(),
            run_options: "--rm".into(),
            ..Default::default()
        };
        assert_eq!(
            python_probe_args(&target, root, "openidea-python-1", "print(1)").unwrap().join(" "),
            "compose --file /work/proj/compose.yaml run --no-deps --no-TTY --name openidea-python-1 \
             --label openidea.python-probe=true --entrypoint /venv/bin/python web -c print(1)"
        );
        let target = RunTarget { kind: RunTargetKind::Docker, image: "python:3.12".into(), ..Default::default() };
        assert_eq!(
            python_probe_args(&target, root, "p", "x").unwrap().join(" "),
            "run --name p --label openidea.python-probe=true --entrypoint python3 python:3.12 -c x"
        );
        let ssh = RunTarget { name: "box".into(), ..Default::default() };
        assert!(python_probe_args(&ssh, root, "p", "x").unwrap_err().message.contains("not a container"));
        let empty = RunTarget { kind: RunTargetKind::Compose, name: "c".into(), ..Default::default() };
        assert!(python_probe_args(&empty, root, "p", "x").unwrap_err().message.contains("no service"));
    }

    #[test]
    fn php_probe_runs_the_targets_php_in_a_container_removed_afterwards() {
        let root = Path::new("proj");
        let target = RunTarget {
            kind: RunTargetKind::Compose,
            service: "app".into(),
            php: "/usr/local/bin/php8.3".into(),
            ..Default::default()
        };
        assert_eq!(
            php_probe_args(&target, root, "echo 1;").unwrap().join(" "),
            "compose run --no-deps --no-TTY --rm --label openidea.php-probe=true --env XDEBUG_MODE=off \
             --entrypoint /usr/local/bin/php8.3 app -r echo 1;"
        );
        let target = RunTarget { kind: RunTargetKind::Docker, image: "php:8.3-cli".into(), ..Default::default() };
        assert_eq!(
            php_probe_args(&target, root, "x").unwrap().join(" "),
            "run --rm --label openidea.php-probe=true --env XDEBUG_MODE=off --entrypoint php php:8.3-cli -r x"
        );
        let ssh = RunTarget { name: "box".into(), ..Default::default() };
        assert!(php_probe_args(&ssh, root, "x").unwrap_err().message.contains("not a container"));
        let empty = RunTarget { kind: RunTargetKind::Docker, name: "d".into(), ..Default::default() };
        assert!(php_probe_args(&empty, root, "x").unwrap_err().message.contains("no image"));
    }

    /// The container's command line of `c` debugged on `target` (after the image).
    #[cfg(unix)]
    fn debugged(target: &RunTarget, c: &RunConfig) -> IdeResult<Vec<String>> {
        let none = BTreeMap::new();
        let mut r = run(target, &none, &none);
        r.debug = Some(ContainerDebug {
            port: 41234,
            bootstrap_dir: Path::new("/data/container-debug"),
            debugpy: Some(Path::new("/data/tools/debugpy/lib")),
        });
        let out = container_config(c, &r)?;
        Ok(out.args)
    }

    #[cfg(unix)]
    #[test]
    fn compose_debug_preserves_the_targets_python_27_interpreter() {
        let target = RunTarget {
            kind: RunTargetKind::Compose,
            service: "app".into(),
            python: "/usr/local/bin/python2.7".into(),
            ..Default::default()
        };
        let args = debugged(&target, &config("/local/bin/python2.7", &["main.py", "one argument"])).unwrap();
        let end = [
            "app",
            &target.python,
            "/opt/openidea/debug/openidea_debug.py",
            "41234",
            "/workspaces/proj",
            "main.py",
            "one argument",
        ];
        assert_eq!(&args[args.len() - end.len()..], end);
    }

    #[cfg(unix)]
    #[test]
    fn debug_runs_the_program_under_the_bootstrap() {
        let target = RunTarget { kind: RunTargetKind::Docker, image: "python:3.12".into(), ..Default::default() };
        let boot = "/opt/openidea/debug/openidea_debug.py 41234 /workspaces/proj";
        assert!(DEBUG_BOOTSTRAP.contains(&format!("\"{DEBUG_READY}%d, project folder %s\"")));
        let line = |c: RunConfig| {
            let args = debugged(&target, &c).unwrap();
            let image = args.iter().position(|a| a == "python:3.12").unwrap();
            args[image + 1..].join(" ")
        };
        let args = debugged(&target, &config("python3", &["main.py"])).unwrap().join(" ");
        assert!(
            args.contains(
                "--user 501:20 --publish 127.0.0.1:41234:41234 \
                 --volume /data/container-debug:/opt/openidea/debug:ro \
                 --volume /data/tools/debugpy/lib:/opt/openidea/debugpy-lib:ro python:3.12"
            ),
            "{args}"
        );
        assert_eq!(
            line(config("/work/proj/.venv/bin/python", &["-u", "-X", "dev", "/work/proj/main.py", "a"])),
            format!("python3 -u -X dev {boot} /workspaces/proj/main.py a"),
            "interpreter options stay with the interpreter"
        );
        assert_eq!(line(config("python3", &["-m", "pytest", "-x"])), format!("python3 {boot} -m pytest -x"));
        assert_eq!(line(config("python3", &["-c", "print(1)", "a"])), format!("python3 {boot} -c print(1) a"));
        assert_eq!(
            line(config("/work/proj/.venv/bin/pytest", &["tests"])),
            format!("/workspaces/proj/.venv/bin/python {boot} -m pytest tests"),
            "a console script runs as a module of the interpreter next to it"
        );
        assert_eq!(line(config("uv", &["run", "python", "main.py"])), format!("uv run python {boot} main.py"));
        assert_eq!(line(config("uv", &["run", "pytest", "-x"])), format!("uv run python {boot} -m pytest -x"));
        let custom = RunTarget { python: "/usr/local/bin/python".into(), ..target.clone() };
        let args = debugged(&custom, &config("uvicorn", &["app:app"])).unwrap();
        assert!(args.join(" ").ends_with(&format!("python:3.12 /usr/local/bin/python {boot} -m uvicorn app:app")));

        for (command, args, error) in [
            ("python3", &["-u"][..], "nothing to debug"),
            ("python3", &["-m"][..], "`-m` has no argument"),
            ("uv", &["run", "--no-sync", "python", "main.py"][..], "use `uv run python"),
            ("uv", &["run", "--project", "sub", "python", "main.py"][..], "use `uv run python"),
            ("python manage.py runserver", &[][..], "shell command line"),
        ] {
            let err = debugged(&target, &config(command, args)).unwrap_err();
            assert!(err.message.contains(error), "{command}: {}", err.message);
        }

        // Without the IDE's copy only the bootstrap is mounted (the image brings debugpy).
        let none = BTreeMap::new();
        let mut r = run(&target, &none, &none);
        r.debug =
            Some(ContainerDebug { port: 41234, bootstrap_dir: Path::new("/data/container-debug"), debugpy: None });
        let args = container_config(&config("python3", &["main.py"]), &r).unwrap().args.join(" ");
        assert!(args.contains("openidea/debug:ro python:3.12") && !args.contains("debugpy-lib"), "{args}");
    }

    #[cfg(unix)]
    #[test]
    fn debug_starts_go_under_delve_on_the_published_port() {
        let target = RunTarget { kind: RunTargetKind::Docker, image: "golang:1.23".into(), ..Default::default() };
        let c = RunConfig { debug_adapter: Some("delve".into()), ..config("go", &["run", "./cmd/api", "-v"]) };
        let args = debugged(&target, &c).unwrap();
        let line = args.join(" ");
        assert!(line.contains("--publish 127.0.0.1:41234:41234 golang:1.23 sh -c "), "{line}");
        assert!(!line.contains("openidea/debug"), "no bootstrap for Go: {line}");
        let dlv = args.iter().position(|a| a == "dlv").unwrap();
        assert_eq!(
            args[dlv..].join(" "),
            "dlv debug ./cmd/api --headless --listen=0.0.0.0:41234 --api-version=2 --output=/tmp/openidea-dlv-41234 -- -v"
        );
        let shell = RunConfig { debug_adapter: Some("delve".into()), ..config("go run .", &[]) };
        assert!(debugged(&target, &shell).unwrap_err().message.contains("Go"));
    }

    #[cfg(unix)]
    #[test]
    fn debug_starts_node_with_the_inspector_on_the_published_port() {
        let target = RunTarget { kind: RunTargetKind::Docker, image: "node:22".into(), ..Default::default() };
        let line = |command: &str, args: &[&str]| {
            let c = RunConfig { debug_adapter: Some("js-debug".into()), ..config(command, args) };
            let args = debugged(&target, &c).unwrap().join(" ");
            assert!(args.contains("--publish 127.0.0.1:41234:41234 node:22"), "{args}");
            assert!(!args.contains("openidea/debug"), "no bootstrap for Node.js: {args}");
            args.split_once("node:22 ").unwrap().1.to_owned()
        };
        let inspect = "--inspect-brk=0.0.0.0:41234";
        assert_eq!(
            line("/usr/local/bin/node", &["--env-file=.env", "/work/proj/main.js", "a"]),
            format!("node {inspect} --env-file=.env /workspaces/proj/main.js a"),
            "the configuration's Node options stay"
        );
        assert_eq!(
            line("node", &["--import", "./setup.mjs", "main.js", "--import", "tsx"]),
            format!("node {inspect} --import ./setup.mjs main.js --import tsx"),
            "other imports, and the program's own arguments, don't count"
        );
        assert_eq!(
            line("node", &["--experimental-strip-types", "main.ts"]),
            format!("node {inspect} --experimental-strip-types main.ts")
        );
        // tsx hangs once js-debug attaches: refused, pointing to type stripping.
        for (command, args, error) in [
            ("/work/proj/node_modules/.bin/tsx", &["main.ts"][..], "--experimental-strip-types"),
            ("npx", &["tsx", "main.ts"][..], "tsx can't be debugged"),
            ("node", &["--import", "tsx", "main.ts"][..], "tsx can't be debugged"),
            ("node", &["--import=tsx/esm", "main.ts"][..], "tsx can't be debugged"),
            (
                "node",
                &["--env-file=.env", "--import", "/opt/lib/node_modules/tsx/dist/loader.mjs", "main.ts"][..],
                "tsx",
            ),
            ("npm", &["run", "dev"][..], "set the Node interpreter to node"),
            ("node main.js", &[][..], "shell command line"),
        ] {
            let c = RunConfig { debug_adapter: Some("js-debug".into()), ..config(command, args) };
            let err = debugged(&target, &c).unwrap_err();
            assert!(err.message.contains(error), "{command}: {}", err.message);
        }
    }

    #[test]
    fn maps_files_printed_in_the_container_through_the_longest_mount() {
        let root = Path::new("project");
        let mounts = [
            (root.to_path_buf(), "/app/".to_owned()),
            (root.join("config").join("prod"), "/app/config".to_owned()),
            (root.join("src"), "/code".to_owned()),
        ];
        assert_eq!(mounted_file("/app/pkg/main.py", &mounts), Some(root.join("pkg").join("main.py")));
        assert_eq!(mounted_file("/app/./main.py", &mounts), Some(root.join("main.py")));
        assert_eq!(mounted_file("/app/config/db.py", &mounts), Some(root.join("config").join("prod").join("db.py")));
        assert_eq!(mounted_file("/code/mypkg/a.py", &mounts), Some(root.join("src").join("mypkg").join("a.py")));
        for outside in ["/application/main.py", "/app", "/app/", "/app/../etc/passwd", "/usr/lib/x.py"] {
            assert_eq!(mounted_file(outside, &mounts), None, "{outside}");
        }
    }

    #[test]
    fn development_servers_listen_on_all_interfaces() {
        let elsewhere = BTreeMap::from([("UVICORN_HOST".to_owned(), "127.0.0.1".to_owned())]);
        let run = |program: &str, args: &[&str]| {
            let mut args: Vec<String> = args.iter().map(|a| a.to_string()).collect();
            let mut env = BTreeMap::new();
            let set = |k: &str| elsewhere.get(k).cloned();
            let port = dev_server(program, &mut args, &mut env, &set);
            let env: Vec<String> = env.into_iter().map(|(k, v)| format!("{k}={v}")).collect();
            (port, args.join(" "), env.join(" "))
        };
        let out = |port: Option<u16>, args: &str, env: &str| (port, args.to_owned(), env.to_owned());
        assert_eq!(
            run("python3", &["manage.py", "runserver"]),
            out(Some(8000), "manage.py runserver 0.0.0.0:8000", "")
        );
        assert_eq!(
            run("/usr/bin/python", &["/w/manage.py", "runserver", "--noreload"]),
            out(Some(8000), "/w/manage.py runserver 0.0.0.0:8000 --noreload", "")
        );
        assert_eq!(
            run("python", &["manage.py", "runserver", "--settings", "x.dev", "8001"]),
            out(Some(8001), "manage.py runserver --settings x.dev 0.0.0.0:8001", "")
        );
        assert_eq!(
            run("python", &["manage.py", "runserver", "127.0.0.1:9000"]),
            out(Some(9000), "manage.py runserver 127.0.0.1:9000", "")
        );
        assert_eq!(
            run("python", &["-m", "django", "runserver"]),
            out(Some(8000), "-m django runserver 0.0.0.0:8000", "")
        );
        assert_eq!(run("django-admin", &["runserver"]), out(Some(8000), "runserver 0.0.0.0:8000", ""));
        assert_eq!(run("python", &["-m", "flask", "run"]), out(Some(5000), "-m flask run", "FLASK_RUN_HOST=0.0.0.0"));
        assert_eq!(
            run("flask", &["--app", "web", "run", "--port", "5001"]),
            out(Some(5001), "--app web run --port 5001", "FLASK_RUN_HOST=0.0.0.0")
        );
        assert_eq!(run("flask", &["run", "--host", "::", "-p", "7000"]), out(Some(7000), "run --host :: -p 7000", ""));
        assert_eq!(run("uvicorn", &["app:app", "--port=9001"]), out(Some(9001), "app:app --port=9001", ""));
        assert_eq!(run("fastapi", &["dev", "main.py"]), out(Some(8000), "dev main.py --host 0.0.0.0", ""));
        assert_eq!(run("fastapi", &["run", "main.py"]), out(Some(8000), "run main.py", ""));
        for (program, args) in [
            ("python", &["manage.py", "migrate"][..]),
            ("pytest", &["tests"]),
            ("poetry", &["run", "flask", "db", "upgrade"]),
            ("uv", &["run", "flask", "shell"]),
        ] {
            assert_eq!(run(program, args).0, None, "{program} {args:?}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn compose_container_root_follows_the_project_bind_mount() {
        let json = r#"{"services": {
            "web": {"volumes": [
                {"type": "volume", "source": "data", "target": "/data"},
                {"type": "bind", "source": "/work", "target": "/src"},
                {"type": "bind", "source": "/work/proj", "target": "/app/"}
            ]},
            "worker": {"volumes": [{"type": "bind", "source": "/work", "target": "/src"}]},
            "db": {}
        }}"#;
        let root = Path::new("/work/proj");
        assert_eq!(compose_container_root(json, "web", root).unwrap(), "/app", "the closest mount wins");
        assert_eq!(
            compose_service(json, "web").unwrap().mounts,
            [("/work".to_owned(), "/src".to_owned()), ("/work/proj".to_owned(), "/app/".to_owned())]
        );
        let served = r#"{"services": {"web": {
            "ports": [{"target": 8000, "published": "8080"}, {"target": 9000}],
            "environment": {"FLASK_RUN_HOST": "127.0.0.1", "EMPTY": null}
        }}}"#;
        let web = compose_service(served, "web").unwrap();
        assert_eq!(web.ports, [(8080, 8000)]);
        assert_eq!(web.environment["FLASK_RUN_HOST"], "127.0.0.1");
        assert_eq!(web.environment["EMPTY"], "");
        assert_eq!(compose_container_root(json, "worker", root).unwrap(), "/src/proj");
        assert!(compose_container_root(json, "db", root).unwrap_err().message.contains("does not mount"));
        assert_eq!(compose_container_root(json, "api", root).unwrap_err().kind, ide_core::error::ErrorKind::NotFound);
    }

    #[test]
    fn names_and_default_folder() {
        assert_eq!(container_name("workspace:a/b:Run app", "k3x"), "openidea-workspace-a-b-Run-app-k3x");
        assert_eq!(default_container_root(Path::new("/work/my proj")), "/workspaces/my-proj");
    }

    #[cfg(unix)]
    #[test]
    fn stop_quotes_the_docker_cli_for_the_shell() {
        assert_eq!(shell_word("/usr/local/bin/docker"), "/usr/local/bin/docker");
        assert_eq!(shell_word("/Volumes/My Apps/docker"), "'/Volumes/My Apps/docker'");
    }
}
