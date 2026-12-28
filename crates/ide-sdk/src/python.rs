//! Python environments: creating virtualenvs and managing packages with pip
//! (or `uv pip` for environments created by uv, which ship without pip).

use crate::exec::{query_in, query_in_cancellable, stream, which};
use crate::{Sdk, bin_dir, exe, venv_of};
use ide_core::{CancellationToken, IdeError, IdeResult};
use serde::{Deserialize, Serialize};
use specta::Type;
use std::collections::HashMap;
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, SystemTime};

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct PythonPackage {
    pub name: String,
    pub version: String,
    /// The newest release the interpreter can install; only [`list_packages`] with `outdated` sets it.
    #[specta(optional)]
    pub latest_version: Option<String>,
}

/// The tool that creates a new Python environment in "Add Python Interpreter".
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "lowercase")]
pub enum VenvTool {
    /// `base -m venv <location>`.
    Venv,
    /// `uv venv <location> --python <base>` (uv must be on PATH).
    Uv,
    /// `poetry env use <base>` in the project, then `poetry env info --path`.
    Poetry,
    /// `conda create -n <name> -y` for a bare name, else `-p <location>`, with the conda of the
    /// base interpreter's installation, else the one on PATH, `CONDA_EXE` or a default install.
    /// The base may also be a bare version such as `3.12`, which conda downloads.
    Conda,
    /// `pipenv --python <base>` in the project (pipenv must be on PATH).
    Pipenv,
    /// `hatch env create <env>` in the project (hatch must be on PATH).
    Hatch,
}

/// Creates a virtualenv at `location` with `tool` and returns its interpreter.
/// `base` is the interpreter uv / venv build on, or the one poetry's / pipenv's / hatch's env uses.
/// `install` also installs the packages the project declares, for the tool that reads them (pipenv).
/// `inherit` gives a venv / uv environment the base interpreter's packages (`--system-site-packages`).
/// For Hatch, `location` is `<project>/<environment name>`: Hatch decides where the environment goes.
pub fn create_venv(
    tool: VenvTool,
    base: &Path,
    location: &Path,
    install: bool,
    inherit: bool,
    cancel: &CancellationToken,
    on_line: &dyn Fn(String),
) -> IdeResult<Sdk> {
    let which = |tool: &str| if tool == "conda" { crate::discover::conda_exe_for(base) } else { which(tool) };
    create_venv_with(tool, base, location, install, inherit, which, cancel, on_line)
}

/// [`create_venv`] with the tool lookup injectable (tests fake `uv` / `poetry`).
#[allow(clippy::too_many_arguments)]
pub(crate) fn create_venv_with(
    tool: VenvTool,
    base: &Path,
    location: &Path,
    install: bool,
    inherit: bool,
    which: impl Fn(&str) -> Option<PathBuf>,
    cancel: &CancellationToken,
    on_line: &dyn Fn(String),
) -> IdeResult<Sdk> {
    match tool {
        VenvTool::Venv | VenvTool::Uv => {
            if location.join("pyvenv.cfg").is_file() {
                return Err(IdeError::new(
                    ide_core::error::ErrorKind::AlreadyExists,
                    format!("{} already contains a virtual environment", location.display()),
                ));
            }
            // A venv's site-packages are not passed on: venv and uv build on the Python it was made from.
            if inherit && venv_of(base).is_some() {
                return Err(IdeError::invalid(format!(
                    "{} is a virtual environment, whose packages a new environment cannot inherit. \
                     Pick the Python it was created from as the base interpreter.",
                    base.display()
                )));
            }
            if let Some(parent) = location.parent() {
                std::fs::create_dir_all(parent)?;
            }
            let (program, mut args) = match tool {
                VenvTool::Uv => {
                    let uv = which("uv").ok_or_else(|| {
                        IdeError::unavailable("uv is not installed (install it from https://docs.astral.sh/uv)")
                    })?;
                    (
                        uv,
                        vec![
                            "venv".to_owned(),
                            location.to_string_lossy().into_owned(),
                            "--python".to_owned(),
                            base.to_string_lossy().into_owned(),
                        ],
                    )
                }
                _ => (base.to_path_buf(), venv_args(location)),
            };
            if inherit {
                args.push("--system-site-packages".to_owned());
            }
            let before = LocationBefore::of(location);
            let python = location.join(bin_dir()).join(exe("python"));
            stream(&program, &args, None, &[], cancel, on_line)
                .and_then(|_| {
                    crate::discover::python_sdk(&python, "venv", location.parent().and_then(Path::parent))
                        .ok_or_else(|| IdeError::internal(format!("{} was not created", python.display())))
                })
                .inspect_err(|_| before.restore(location))
        }
        VenvTool::Poetry => create_poetry_env(base, location, &which, cancel, on_line),
        VenvTool::Conda => create_conda_env(base, location, &which, cancel, on_line),
        VenvTool::Pipenv => create_pipenv_env(base, location, install, &which, cancel, on_line),
        VenvTool::Hatch => create_hatch_env(base, location, &which, cancel, on_line),
    }
}

/// What was at the location of a new environment before the tool ran. `python -m venv` writes the
/// interpreter first and the activate scripts last, so a failed or cancelled run leaves an
/// environment that looks usable but cannot be activated.
enum LocationBefore {
    Missing,
    EmptyDir,
    /// The user's own files, or a location that cannot be read: never cleaned up.
    InUse,
}

impl LocationBefore {
    fn of(location: &Path) -> Self {
        let missing = |e: std::io::Error| e.kind() == std::io::ErrorKind::NotFound;
        match std::fs::read_dir(location).map(|mut entries| entries.next().is_none()) {
            Ok(true) => Self::EmptyDir,
            Err(_) if location.symlink_metadata().is_err_and(missing) => Self::Missing,
            _ => Self::InUse,
        }
    }

    /// Removes what the failed run left behind.
    fn restore(&self, location: &Path) {
        let result = match self {
            Self::InUse => return,
            Self::Missing => std::fs::remove_dir_all(location),
            Self::EmptyDir => std::fs::read_dir(location).and_then(|entries| {
                for entry in entries {
                    let entry = entry?;
                    if entry.file_type()?.is_dir() {
                        std::fs::remove_dir_all(entry.path())?;
                    } else {
                        std::fs::remove_file(entry.path())?;
                    }
                }
                Ok(())
            }),
        };
        if let Err(e) = result
            && e.kind() != std::io::ErrorKind::NotFound
        {
            tracing::warn!("cannot remove the unfinished environment {}: {e}", location.display());
        }
    }
}

const HATCH_MISSING: &str = "Hatch is not installed (install it from https://hatch.pypa.io)";
const HATCH_SHOW_ARGS: [&str; 5] = ["--no-color", "--no-interactive", "env", "show", "--json"];

/// Hatch's own environments (`hatch-build`, `hatch-test.py3.12`, `hatch-static-analysis`, …).
fn is_internal_hatch_env(name: &str) -> bool {
    name.starts_with("hatch-")
}

/// The environments the project at `root` defines for Hatch (`hatch env show --json`), `default`
/// first, without Hatch's internal ones. Unconfigured projects return an empty list.
pub fn hatch_envs(root: &Path, cancel: &CancellationToken) -> IdeResult<Vec<String>> {
    // Hatch first installs the environment plugins the project requires, which can take a while.
    hatch_envs_with(root, which, Duration::from_secs(120), cancel)
}

pub(crate) fn hatch_envs_with(
    root: &Path,
    which: impl Fn(&str) -> Option<PathBuf>,
    timeout: Duration,
    cancel: &CancellationToken,
) -> IdeResult<Vec<String>> {
    let Some((project, _)) = crate::discover::hatch_project_config(root) else { return Ok(Vec::new()) };
    let hatch = which("hatch").ok_or_else(|| IdeError::unavailable(HATCH_MISSING))?;
    let args = HATCH_SHOW_ARGS.map(str::to_owned);
    // Cancelled when the caller cancels, or when `timeout` passes first.
    let token = cancel.child_token();
    let (done, finished) = std::sync::mpsc::channel::<()>();
    let watchdog = token.clone();
    std::thread::spawn(move || {
        if finished.recv_timeout(timeout) == Err(std::sync::mpsc::RecvTimeoutError::Timeout) {
            watchdog.cancel();
        }
    });
    let out = stream(&hatch, &args, Some(&project), &[], &token, &|_| {});
    drop(done);
    match out {
        Err(_) if token.is_cancelled() && !cancel.is_cancelled() => Err(IdeError::new(
            ide_core::error::ErrorKind::TimedOut,
            format!("`hatch env show` did not finish within {} seconds", timeout.as_secs()),
        )),
        out => parse_hatch_envs(&out?),
    }
}

fn hatch_find_args(name: &str) -> [&str; 6] {
    ["--no-color", "--no-interactive", "env", "find", "--", name]
}

fn hatch_output_home(output: &str) -> Option<PathBuf> {
    output
        .lines()
        .rev()
        .map(|line| PathBuf::from(line.trim()))
        .find(|home| home.is_absolute() && home.join("pyvenv.cfg").is_file())
}

/// Existing project virtualenvs, including custom locations resolved by Hatch itself.
pub(crate) fn hatch_env_paths(root: &Path, hatch: &Path) -> Option<Vec<(PathBuf, String)>> {
    const TIMEOUT: Duration = Duration::from_secs(4);
    let output = query_in(hatch, &HATCH_SHOW_ARGS, Some(root), &[], TIMEOUT)?;
    let names = parse_hatch_envs(&output).ok()?;
    Some(
        names
            .chunks(4)
            .flat_map(|names| {
                crate::discover::par_map(names, |name| {
                    let output = query_in(hatch, &hatch_find_args(name), Some(root), &[], TIMEOUT)?;
                    let python = hatch_output_home(&output)?.join(bin_dir()).join(exe("python"));
                    python.is_file().then(|| (python, name.clone()))
                })
            })
            .collect(),
    )
}

pub(crate) fn parse_hatch_envs(out: &str) -> IdeResult<Vec<String>> {
    // Skip anything Hatch prints before the JSON object (warnings, the echoed command line).
    let json = out.lines().find(|l| l.trim_start().starts_with('{')).unwrap_or("{}");
    let envs: serde_json::Map<String, serde_json::Value> =
        serde_json::from_str(json).map_err(|e| IdeError::internal(format!("unexpected hatch output: {e}")))?;
    let mut names: Vec<String> = envs.into_iter().map(|(name, _)| name).filter(|n| !is_internal_hatch_env(n)).collect();
    names.sort_by_key(|name| name != "default");
    Ok(names)
}

/// An environment that already exists is reused rather than rebuilt. If `base` is another
/// Python version than the environment's, nothing is changed and the error says how to go on.
fn reuse_existing_env(home: &Path, base: &Path, remove: &str) -> IdeResult<()> {
    let short = |version: &str| version.split('.').take(2).collect::<Vec<_>>().join(".");
    let existing = crate::discover::pyvenv_version(&home.join(bin_dir()).join(exe("python")));
    let wanted = query_in(base, &["--version"], None, &[], Duration::from_secs(15))
        .and_then(|v| v.strip_prefix("Python ").map(str::to_owned));
    match (existing.as_deref().map(short), wanted.as_deref().map(short)) {
        (Some(existing), Some(wanted)) if existing != wanted => Err(IdeError::new(
            ide_core::error::ErrorKind::AlreadyExists,
            format!(
                "{} already holds a Python {existing} environment, not Python {wanted} like the base interpreter. \
                 Select it under Existing environment, or remove it first with `{remove}`.",
                home.display()
            ),
        )),
        _ => Ok(()),
    }
}

/// `hatch env create <env>` in the project directory, with `base` as the Python the environment
/// is built on (`HATCH_PYTHON`; an environment that pins its own `python` keeps it). Hatch keeps
/// an environment that exists, whatever `base` is: one on another Python version is refused
/// instead. Then `hatch run` in it prints its prefix, after bringing an environment that already
/// existed up to date: one left half-made by an interrupted creation has no dependencies yet.
fn create_hatch_env(
    base: &Path,
    location: &Path,
    which: &dyn Fn(&str) -> Option<PathBuf>,
    cancel: &CancellationToken,
    on_line: &dyn Fn(String),
) -> IdeResult<Sdk> {
    let project = location
        .parent()
        .filter(|p| p.is_dir())
        .ok_or_else(|| IdeError::invalid("Hatch environments need an open project directory"))?;
    let (project, _) = crate::discover::hatch_project_config(project)
        .ok_or_else(|| IdeError::invalid("This project has no Hatch configuration"))?;
    let hatch = which("hatch").ok_or_else(|| IdeError::unavailable(HATCH_MISSING))?;
    let env = location
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .ok_or_else(|| IdeError::invalid("select a Hatch environment"))?;
    let hatch_python = [("HATCH_PYTHON".to_owned(), base.to_string_lossy().into_owned())];
    let run = |args: &[&str]| {
        let args: Vec<String> =
            ["--no-color", "--no-interactive"].iter().chain(args).map(|a| (*a).to_owned()).collect();
        stream(&hatch, &args, Some(&project), &hatch_python, cancel, on_line)
    };
    let existing = query_in_cancellable(&hatch, &hatch_find_args(&env), &project, &[], Duration::from_secs(30), cancel)
        .and_then(|out| hatch_output_home(&out));
    if let Some(home) = existing {
        reuse_existing_env(&home, base, &format!("hatch env remove {env}"))?;
    }
    run(&["env", "create", &env])?;
    let out = run(&["--env", &env, "run", "python", "-c", "import sys; print(sys.prefix)"])?;
    let home = hatch_output_home(&out).ok_or_else(|| IdeError::internal("hatch created no environment".to_owned()))?;
    let python = home.join(bin_dir()).join(exe("python"));
    crate::discover::hatch_sdk(&python, &project, &env)
        .ok_or_else(|| IdeError::internal(format!("{} was not created", python.display())))
}

/// `poetry env use <base>` in the project directory (the parent of `location`, which the
/// dialog fills with `<root>/.venv` only as a hint — poetry keeps its envs under its own
/// cache), then `poetry env info --path` for the interpreter it made or reused.
fn create_poetry_env(
    base: &Path,
    location: &Path,
    which: &dyn Fn(&str) -> Option<PathBuf>,
    cancel: &CancellationToken,
    on_line: &dyn Fn(String),
) -> IdeResult<Sdk> {
    let poetry = which("poetry")
        .ok_or_else(|| IdeError::unavailable("Poetry is not installed (install it from https://python-poetry.org)"))?;
    let project = location
        .parent()
        .filter(|p| p.is_dir())
        .ok_or_else(|| IdeError::invalid("Poetry environments need an open project directory"))?;
    stream(
        &poetry,
        &["env".to_owned(), "use".to_owned(), base.to_string_lossy().into_owned()],
        Some(project),
        &[],
        cancel,
        on_line,
    )?;
    let home = query_in(&poetry, &["env", "info", "--path"], Some(project), &[], Duration::from_secs(30))
        .map(PathBuf::from)
        .ok_or_else(|| IdeError::internal("poetry created no environment".to_owned()))?;
    let python = home.join(bin_dir()).join(exe("python"));
    crate::discover::python_sdk(&python, "venv", Some(project))
        .ok_or_else(|| IdeError::internal(format!("{} was not created", python.display())))
}

/// Pipenv's environment for the project (`location` is a hint inside it, as for Poetry: pipenv
/// keeps its envs under `WORKON_HOME`). `pipenv --python <base>` creates it when `pipenv --venv`
/// finds none, writing a `Pipfile` (from `requirements.txt` if there is one) when the project
/// has none. `install` then runs `pipenv install --dev` for the packages of the `Pipfile`.
fn create_pipenv_env(
    base: &Path,
    location: &Path,
    install: bool,
    which: &dyn Fn(&str) -> Option<PathBuf>,
    cancel: &CancellationToken,
    on_line: &dyn Fn(String),
) -> IdeResult<Sdk> {
    let pipenv = which("pipenv")
        .ok_or_else(|| IdeError::unavailable("Pipenv is not installed (install it from https://pipenv.pypa.io)"))?;
    let project = location
        .parent()
        .filter(|p| p.is_dir())
        .ok_or_else(|| IdeError::invalid("Pipenv environments need an open project directory"))?;
    // No prompts or spinner, and the project's own environment even when the IDE was
    // started from inside another virtualenv.
    const ENV: [(&str, &str); 3] = [("PIPENV_YES", "1"), ("PIPENV_NOSPIN", "1"), ("PIPENV_IGNORE_VIRTUALENVS", "1")];
    let env = ENV.map(|(k, v)| (k.to_owned(), v.to_owned()));
    let venv = || {
        query_in_cancellable(&pipenv, &["--venv"], project, &ENV, Duration::from_secs(30), cancel)
            .map(PathBuf::from)
            .filter(|home| home.join("pyvenv.cfg").is_file())
    };
    match venv() {
        Some(home) => reuse_existing_env(&home, base, "pipenv --rm")?,
        None => {
            let args = ["--python".to_owned(), base.to_string_lossy().into_owned()];
            stream(&pipenv, &args, Some(project), &env, cancel, on_line)?;
        }
    }
    // Decided after creation: pipenv may just have written the `Pipfile`, or found one above the project.
    let pipfile_dir = crate::discover::pipfile_dir(project);
    if install && pipfile_dir.is_some() {
        stream(&pipenv, &["install".to_owned(), "--dev".to_owned()], Some(project), &env, cancel, on_line)?;
    }
    let home = venv().ok_or_else(|| IdeError::internal("pipenv created no environment".to_owned()))?;
    // Pipenv records the project only when it creates the environment: one it reuses after an
    // interrupted creation has no `.project`, and detection would not know whose it is.
    let record = home.join(".project");
    if !record.exists() {
        let owner = pipfile_dir.as_deref().unwrap_or(project);
        let _ = std::fs::write(record, owner.to_string_lossy().as_bytes());
    }
    let python = home.join(bin_dir()).join(exe("python"));
    crate::discover::python_sdk(&python, "pipenv", Some(project))
        .ok_or_else(|| IdeError::internal(format!("{} was not created", python.display())))
}

/// `conda create -n <name> -y` builds a named environment in conda's envs directory when
/// `location` is a bare name, `conda create -p <location> -y` one at that prefix otherwise.
/// `base` pins the Python version (`python=<major.minor>`) when it reports one, so the
/// created env matches the interpreter the user picked rather than conda's default; a bare
/// version such as `3.12` is used as it is, for a Python not installed on the machine.
fn create_conda_env(
    base: &Path,
    location: &Path,
    which: &dyn Fn(&str) -> Option<PathBuf>,
    cancel: &CancellationToken,
    on_line: &dyn Fn(String),
) -> IdeResult<Sdk> {
    // A bare name is a named environment in conda's own envs directory (`conda create -n`).
    let name = conda_env_name(location);
    if name.is_none() && location.join("conda-meta").is_dir() {
        return Err(IdeError::new(
            ide_core::error::ErrorKind::AlreadyExists,
            format!("{} already contains a conda environment", location.display()),
        ));
    }
    let conda = which("conda").ok_or_else(|| {
        IdeError::unavailable(
            "conda is not installed (install it from https://docs.conda.io, or set CONDA_EXE to its conda executable)",
        )
    })?;
    let env = crate::discover::conda_run_env(&conda);
    let env_refs: Vec<(&str, &str)> = env.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect();
    let prefixes = || {
        query_in(&conda, &["env", "list"], None, &env_refs, Duration::from_secs(15))
            .map(|list| crate::discover::conda_env_list_prefixes(&list))
            .unwrap_or_default()
    };
    if let Some(name) = name {
        if prefixes().iter().any(|p| p.file_name().is_some_and(|n| n == name)) {
            return Err(IdeError::new(
                ide_core::error::ErrorKind::AlreadyExists,
                format!("A conda environment named {name} already exists"),
            ));
        }
    } else if let Some(parent) = location.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let version = match bare_version(base) {
        Some(version) => Some(version.to_owned()),
        None => query_in(base, &["--version"], None, &[], Duration::from_secs(15))
            .and_then(|v| v.strip_prefix("Python ").map(str::to_owned)),
    };
    let output = std::cell::RefCell::new(Vec::new());
    let on_line = |line: String| {
        output.borrow_mut().push(line.clone());
        on_line(line);
    };
    stream(&conda, &conda_create_args(location, version.as_deref()), None, &env, cancel, &on_line).map_err(|e| {
        match conda_error(&output.borrow()) {
            Some(summary) => IdeError::new(e.kind, summary),
            None => e,
        }
    })?;
    let prefix = match name {
        Some(name) => prefixes()
            .into_iter()
            .find(|p| p.file_name().is_some_and(|n| n == name))
            .ok_or_else(|| IdeError::internal(format!("conda did not report the environment {name}")))?,
        None => location.to_path_buf(),
    };
    // Conda keeps `python.exe` at the prefix root on Windows, not under Scripts/.
    let python = [prefix.join(exe("python")), prefix.join(bin_dir()).join(exe("python"))]
        .into_iter()
        .find(|p| p.is_file())
        .unwrap_or_else(|| prefix.join(bin_dir()).join(exe("python")));
    crate::discover::python_sdk(&python, "conda", prefix.parent().and_then(Path::parent))
        .ok_or_else(|| IdeError::internal(format!("{} was not created", python.display())))
}

/// conda's own error from its output: the `…Error:` line and what follows, up to the channel
/// list and search hints, which would otherwise fill the end of the output (`- python=3.99`
/// is what the user needs to see, not `https://anaconda.org`).
pub(crate) fn conda_error(lines: &[String]) -> Option<String> {
    let start = lines.iter().position(|l| {
        l.split_once(':').is_some_and(|(name, _)| name.ends_with("Error") && !name.contains(char::is_whitespace))
    })?;
    let block: Vec<&str> = lines[start..]
        .iter()
        .map(|l| l.trim_end())
        .take_while(|l| !l.starts_with("Current channels:") && !l.starts_with("To search for alternate channels"))
        .filter(|l| !l.is_empty())
        .take(12)
        .collect();
    Some(block.join("\n"))
}

/// `base` when it is a Python version (`3.12`) rather than an interpreter's path.
pub(crate) fn bare_version(base: &Path) -> Option<&str> {
    let text = base.to_str()?;
    let digits = |part: &str| !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit());
    (text.contains('.') && text.split('.').all(digits)).then_some(text)
}

/// The environment name when `location` is a bare name rather than a path.
fn conda_env_name(location: &Path) -> Option<&str> {
    let text = location.to_str()?;
    (!text.is_empty() && !text.contains(['/', '\\', ':']) && text != "." && text != "..").then_some(text)
}

/// `conda create -n <name>` for a bare name, `-p <prefix>` for a path, with the base's `major.minor` Python.
pub(crate) fn conda_create_args(location: &Path, version: Option<&str>) -> Vec<String> {
    let mut args = match conda_env_name(location) {
        Some(name) => vec!["create".to_owned(), "-n".to_owned(), name.to_owned()],
        None => vec!["create".to_owned(), "-p".to_owned(), location.to_string_lossy().into_owned()],
    };
    args.push("-y".to_owned());
    let short = version.map(|v| v.split('.').take(2).collect::<Vec<_>>().join(".")).unwrap_or_default();
    if !short.is_empty() {
        args.push(format!("python={short}"));
    }
    args
}

/// Arguments of `base -m venv location`. `-I` (isolated mode) keeps the working
/// directory off `sys.path`: a project's `logging.py` or `typing.py` there would
/// otherwise shadow the standard library modules venv imports. (`-P` does just
/// that but needs Python 3.11.)
pub(crate) fn venv_args(location: &Path) -> Vec<String> {
    vec!["-I".to_owned(), "-m".to_owned(), "venv".to_owned(), location.to_string_lossy().into_owned()]
}

/// A fresh, empty, private directory to run `python -m …` / `python -c …` in. Python
/// puts the working directory first on `sys.path` for those, and the IDE's own (or a
/// project's) could hold modules that shadow the standard library or pip. Not `-I`:
/// that also drops the user site, hiding `pip install --user` packages. `None` (the
/// inherited directory) if it cannot be created.
pub(crate) fn neutral_dir() -> Option<tempfile::TempDir> {
    tempfile::Builder::new().prefix("openidea-python-").tempdir().ok()
}

/// How packages of an interpreter are managed.
pub(crate) enum Installer {
    Pip,
    /// `uv pip … --python <interpreter>`.
    Uv(PathBuf),
}

/// Bounded cache of the interpreters that have pip, keyed by path.
const PIP_CACHE_LIMIT: usize = 16;

struct CachedPip {
    fingerprint: crate::discover::Fingerprint,
    /// Modification times of the folders packages are installed into (`site-packages`).
    site: Vec<(PathBuf, Option<SystemTime>)>,
}

type PipCache = HashMap<PathBuf, CachedPip>;

static PIP_CACHE: LazyLock<Mutex<PipCache>> = LazyLock::new(Default::default);

pub(crate) fn has_pip(python: &Path) -> bool {
    cached_has_pip(python, || {
        let dir = neutral_dir();
        query_in(python, &["-m", "pip", "--version"], dir.as_ref().map(|d| d.path()), &[], Duration::from_secs(10))
            .is_some()
    })
}

/// Returns the cached answer while the interpreter's fingerprint and its site-packages folders
/// are unchanged; `python -m ensurepip` or a pip install/uninstall changes the latter. Shims and
/// interpreters whose metadata cannot be read are asked every time, and so is one without pip: it
/// can be installed where these folders don't show it (the user's site-packages).
fn cached_has_pip(python: &Path, run: impl FnOnce() -> bool) -> bool {
    cached_has_pip_in(&PIP_CACHE, python, run)
}

fn cached_has_pip_in(cache: &Mutex<PipCache>, python: &Path, run: impl FnOnce() -> bool) -> bool {
    let Some(fingerprint) = crate::discover::fingerprint(python).filter(|_| !crate::discover::is_shim(python)) else {
        return run();
    };
    let site = site_packages_stamp(python);
    {
        let cache = cache.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(cached) = cache.get(python)
            && cached.fingerprint == fingerprint
            && cached.site == site
        {
            return true;
        }
    }
    if !run() {
        return false;
    }
    let mut cache = cache.lock().unwrap_or_else(|e| e.into_inner());
    if cache.len() >= PIP_CACHE_LIMIT && !cache.contains_key(python) {
        cache.clear();
    }
    cache.insert(python.to_path_buf(), CachedPip { fingerprint, site });
    true
}

/// The `site-packages` folders of `python` (a virtualenv's own, else its installation's), with
/// their modification times. Found from the folder layout rather than by asking Python, so a
/// cache lookup costs only a few metadata reads. The interpreter fingerprint watches the base
/// installation's `Lib` / `lib`, but not these folders below them, which `ensurepip` and package
/// installs change; a package rewritten inside an existing folder without adding or removing an
/// entry is not noticed, as with any folder modification time.
fn site_packages_stamp(python: &Path) -> Vec<(PathBuf, Option<SystemTime>)> {
    let Some(root) = venv_of(python).or_else(|| installation_root(python)) else { return Vec::new() };
    let mut dirs = vec![root.join("Lib").join("site-packages")];
    for lib in ["lib", "lib64"] {
        let Ok(entries) = std::fs::read_dir(root.join(lib)) else { continue };
        for entry in entries.flatten() {
            if entry.file_name().to_string_lossy().starts_with("python") {
                let python_dir = entry.path();
                dirs.push(python_dir.join("site-packages"));
                dirs.push(python_dir.join("dist-packages"));
            }
        }
    }
    dirs.sort();
    dirs.dedup();
    dirs.into_iter()
        .map(|dir| {
            let modified = dir_modified(&dir);
            (dir, modified)
        })
        .collect()
}

/// The folder holding an installation's `Lib` / `lib` folders: the interpreter's own folder,
/// or the prefix above `bin` / `Scripts`.
fn installation_root(python: &Path) -> Option<PathBuf> {
    let real = ide_core::canonicalize(python).ok()?;
    let parent = real.parent()?;
    let bin = parent.file_name().is_some_and(|name| name == "bin" || name == "Scripts");
    let root = if bin { parent.parent().unwrap_or(parent) } else { parent };
    Some(root.to_path_buf())
}

fn installer(python: &Path) -> IdeResult<Installer> {
    let uv = ide_core::tool_path::find_command("uv", &crate::exec::search_path(), Path::new(""));
    installer_with(python, uv, uv_install_dirs(python))
}

/// Where uv can be when it is not on PATH.
fn uv_install_dirs(python: &Path) -> impl Iterator<Item = PathBuf> {
    let dirs = ["UV_INSTALL_DIR", "UV_UNMANAGED_INSTALL"]
        .into_iter()
        .filter_map(ide_core::process::host_var_os)
        .map(PathBuf::from);
    // A desktop launch may have a different HOME or predate the installer's PATH update.
    #[cfg(windows)]
    let dirs = dirs
        .chain(dirs::home_dir().into_iter().flat_map(|h| [h.join(".local/bin"), h.join("scoop/shims")]))
        .chain(dirs::data_local_dir().map(|d| d.join("Microsoft/WinGet/Links")));
    dirs.chain(base_scripts_dir(python))
}

/// Where the environment `python` belongs to, or a venv is based on, keeps its commands. A Conda
/// environment's is only on PATH while the environment is active.
pub(crate) fn base_scripts_dir(python: &Path) -> Option<PathBuf> {
    // The folder of the base interpreter.
    let home = venv_of(python).and_then(|venv| {
        let cfg = std::fs::read_to_string(venv.join("pyvenv.cfg")).ok()?;
        cfg.lines().find_map(|line| {
            let (key, value) = line.split_once('=')?;
            (key.trim() == "home").then(|| PathBuf::from(value.trim()))
        })
    });
    let dir = home.or_else(|| python.parent().map(Path::to_path_buf))?;
    Some(if cfg!(windows) { dir.join(bin_dir()) } else { dir })
}

fn uv_in(dirs: impl IntoIterator<Item = PathBuf>) -> Option<PathBuf> {
    dirs.into_iter().filter(|dir| dir.is_absolute()).find_map(|dir| {
        let path = std::env::join_paths([dir]).ok()?;
        ide_core::tool_path::find_command("uv", &path, Path::new(""))
    })
}

pub(crate) fn installer_with(
    python: &Path,
    uv: Option<PathBuf>,
    install_dirs: impl IntoIterator<Item = PathBuf>,
) -> IdeResult<Installer> {
    let venv = venv_of(python);
    let uv = uv.or_else(|| uv_in(install_dirs));
    // A venv uv created is managed with uv even when it was seeded with pip; any other
    // interpreter keeps its own pip (and pip.conf) first.
    if let (Some(home), Some(uv)) = (venv, &uv)
        && std::fs::read_to_string(home.join("pyvenv.cfg"))
            .is_ok_and(|cfg| cfg.lines().any(|line| line.split_once('=').is_some_and(|(key, _)| key.trim() == "uv")))
    {
        return Ok(Installer::Uv(uv.clone()));
    }
    if has_pip(python) {
        return Ok(Installer::Pip);
    }
    if let Some(uv) = uv {
        return Ok(Installer::Uv(uv));
    }
    Err(IdeError::unavailable(format!(
        "pip is not available for {} (install it with `{} -m ensurepip`, or install uv)",
        python.display(),
        python.display()
    )))
}

/// `(program, args)` for a pip sub-command.
pub(crate) fn pip_command(python: &Path, installer: &Installer, sub: &[&str]) -> (PathBuf, Vec<String>) {
    match installer {
        Installer::Pip => {
            let mut args = vec!["-m".into(), "pip".into()];
            args.extend(sub.iter().map(|s| (*s).to_owned()));
            args.push("--disable-pip-version-check".into());
            (python.to_path_buf(), args)
        }
        Installer::Uv(uv) => {
            let mut args =
                vec!["pip".to_owned(), sub[0].to_owned(), "--python".into(), python.to_string_lossy().into_owned()];
            // uv has no `-y`: uninstall never prompts.
            args.extend(sub[1..].iter().filter(|s| **s != "-y").map(|s| (*s).to_owned()));
            (uv.clone(), args)
        }
    }
}

/// Environment for pip runs: the venv activated, so console scripts land in it.
fn pip_env(python: &Path) -> Vec<(String, String)> {
    venv_of(python).map(|v| vec![("VIRTUAL_ENV".to_owned(), v.to_string_lossy().into_owned())]).unwrap_or_default()
}

/// How long the check for newer releases may take in all: offline, pip waits for every
/// package in turn.
const OUTDATED_LIMIT: Duration = Duration::from_secs(120);

/// Bounded cache of installed package lists, keyed by interpreter path.
const PACKAGES_CACHE_LIMIT: usize = 16;

struct CachedPackages {
    fingerprint: crate::discover::Fingerprint,
    env: (Option<OsString>, Option<OsString>),
    site: Vec<(PathBuf, Option<SystemTime>)>,
    packages: Vec<PythonPackage>,
}

type PackagesCache = HashMap<PathBuf, CachedPackages>;

static PACKAGES_CACHE: LazyLock<Mutex<PackagesCache>> = LazyLock::new(Default::default);

/// Installed packages (`pip list --format=json`), sorted by name. With `outdated`, only the
/// ones the configured index has a newer release of (`--outdated`, which goes to the network).
pub fn list_packages(python: &Path, outdated: bool, cancel: &CancellationToken) -> IdeResult<Vec<PythonPackage>> {
    list_packages_cached(python, outdated, cancel, || list_packages_now(python, outdated, cancel))
}

/// Uses the installed-package cache for the installed list only; `outdated` goes to the network
/// and is asked every time.
fn list_packages_cached(
    python: &Path,
    outdated: bool,
    cancel: &CancellationToken,
    run: impl FnOnce() -> IdeResult<Vec<PythonPackage>>,
) -> IdeResult<Vec<PythonPackage>> {
    if outdated {
        return run();
    }
    cached_list_packages(python, cancel, run)
}

fn list_packages_now(python: &Path, outdated: bool, cancel: &CancellationToken) -> IdeResult<Vec<PythonPackage>> {
    if !python.is_file() {
        return Err(IdeError::not_found(format!("{} does not exist", python.display())));
    }
    let installer = installer(python)?;
    let mut env = pip_env(python);
    if matches!(installer, Installer::Pip) {
        // Quiet mode suppresses the JSON package list, including with --format json.
        env.push(("PIP_QUIET".into(), "0".into()));
    }
    let mut sub = vec!["list", "--format", "json"];
    if outdated {
        sub.push("--outdated");
        // One retry, so a request that fails always prints pip's retry warning (`retries = 0`
        // in pip.conf would hide it); the command line wins over pip.conf and `PIP_RETRIES`.
        if matches!(installer, Installer::Pip) {
            sub.extend(["--retries", "1", "--timeout", "5"]);
        }
    }
    let (program, args) = pip_command(python, &installer, &sub);
    let dir = neutral_dir();
    let run =
        |cancel: &CancellationToken| stream(&program, &args, dir.as_ref().map(|d| d.path()), &env, cancel, &|_| {});
    let out = if outdated { with_deadline(cancel, OUTDATED_LIMIT, run)? } else { run(cancel)? };
    if outdated && pip_request_failed(&out) {
        return Err(IdeError::unavailable("pip could not reach the package index for every package"));
    }
    let mut packages = parse_pip_list(&out)?;
    // PyPI's newer releases may not be on conda's channels yet: conda's own packages are not compared.
    if outdated && let Some(prefix) = conda_prefix(python) {
        let owned = conda_owned(&prefix);
        packages.retain(|p| !owned.contains_key(&dist_key(&p.name)));
    }
    packages.sort_by_key(|p| p.name.to_lowercase());
    Ok(packages)
}

/// Whether every package `python` sees is in its own site-packages folders: a virtualenv without
/// the system's packages. Another interpreter also has the user's (`pip install --user`) and, on
/// Debian, `/usr/local/lib`, which its installation does not name.
fn has_only_own_packages(python: &Path) -> bool {
    let config = venv_of(python).and_then(|venv| std::fs::read_to_string(venv.join("pyvenv.cfg")).ok());
    let shares_system = |config: &str| {
        config.lines().filter_map(|line| line.split_once('=')).any(|(key, value)| {
            key.trim() == "include-system-site-packages" && value.trim().eq_ignore_ascii_case("true")
        })
    };
    config.is_some_and(|config| !shares_system(&config))
}

/// Returns the installed package list, reusing a cached list while the interpreter, `PYTHONPATH`
/// / `PYTHONHOME` and its site-packages folders are unchanged. Interpreters that also see
/// packages elsewhere, shims and ones whose metadata cannot be read are asked every time;
/// failures and cancellations are not cached.
fn cached_list_packages(
    python: &Path,
    cancel: &CancellationToken,
    run: impl FnOnce() -> IdeResult<Vec<PythonPackage>>,
) -> IdeResult<Vec<PythonPackage>> {
    cached_list_packages_in(&PACKAGES_CACHE, python, cancel, run)
}

fn cached_list_packages_in(
    cache: &Mutex<PackagesCache>,
    python: &Path,
    cancel: &CancellationToken,
    run: impl FnOnce() -> IdeResult<Vec<PythonPackage>>,
) -> IdeResult<Vec<PythonPackage>> {
    if cancel.is_cancelled() {
        return Err(IdeError::cancelled());
    }
    let cacheable = !crate::discover::is_shim(python)
        && std::env::var_os("PYTHONPATH").is_none_or(|path| path.is_empty())
        && has_only_own_packages(python);
    let Some(fingerprint) = crate::discover::fingerprint(python).filter(|_| cacheable) else {
        return run();
    };
    let env = (std::env::var_os("PYTHONPATH"), std::env::var_os("PYTHONHOME"));
    let site = site_packages_stamp(python);
    {
        let cache = cache.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(cached) = cache.get(python)
            && cached.fingerprint == fingerprint
            && cached.env == env
            && cached.site == site
        {
            return Ok(cached.packages.clone());
        }
    }
    let started = SystemTime::now();
    let packages = run()?;
    // A package installed while pip listed them may be missing from the list.
    if site.iter().any(|(_, modified)| modified.is_some_and(|at| at >= started)) {
        return Ok(packages);
    }
    let mut cache = cache.lock().unwrap_or_else(|e| e.into_inner());
    if cache.len() >= PACKAGES_CACHE_LIMIT && !cache.contains_key(python) {
        cache.clear();
    }
    cache.insert(python.to_path_buf(), CachedPackages { fingerprint, env, site, packages: packages.clone() });
    Ok(packages)
}

/// Runs `work` with a token that is also cancelled after `limit`; that is reported as timed out.
pub(crate) fn with_deadline<T>(
    cancel: &CancellationToken,
    limit: Duration,
    work: impl FnOnce(&CancellationToken) -> IdeResult<T>,
) -> IdeResult<T> {
    let token = cancel.child_token();
    let (done, finished) = std::sync::mpsc::channel::<()>();
    let timer = std::thread::spawn({
        let token = token.clone();
        move || {
            if finished.recv_timeout(limit) == Err(std::sync::mpsc::RecvTimeoutError::Timeout) {
                token.cancel();
            }
        }
    });
    let result = work(&token);
    drop(done);
    let _ = timer.join();
    match result {
        Err(e) if token.is_cancelled() && !cancel.is_cancelled() => Err(IdeError::new(
            ide_core::error::ErrorKind::TimedOut,
            format!("timed out after {} s: {e}", limit.as_secs()),
        )),
        other => other,
    }
}

/// pip reports a package it could not look up as up to date: exit 0, the package left out of
/// the list, and only its retry warnings. A warning means a request failed, so the list may
/// be missing newer releases. (uv fails instead.)
pub(crate) fn pip_request_failed(out: &str) -> bool {
    out.lines().any(|l| l.starts_with("WARNING: Retrying ("))
}

pub(crate) fn parse_pip_list(out: &str) -> IdeResult<Vec<PythonPackage>> {
    #[derive(Deserialize)]
    struct Listed {
        name: String,
        version: String,
        latest_version: Option<String>,
    }
    // Skip the echoed command line and any warnings before the JSON array.
    let json = out
        .lines()
        .find(|l| l.trim_start().starts_with('['))
        .ok_or_else(|| IdeError::internal("unexpected pip output: missing package list"))?;
    let listed: Vec<Listed> =
        serde_json::from_str(json).map_err(|e| IdeError::internal(format!("unexpected pip output: {e}")))?;
    Ok(listed
        .into_iter()
        .map(|p| PythonPackage { name: p.name, version: p.version, latest_version: p.latest_version })
        .collect())
}

/// A requirement naming a local path (`.`, `./pkg`, `../lib[dev]`) made absolute
/// against `base` (the project root), and `~/lib` against the home folder: pip runs in
/// [`neutral_dir`], not the project.
pub(crate) fn resolve_requirement(requirement: &str, base: Option<&Path>) -> IdeResult<String> {
    if let Some(rest) = requirement.strip_prefix("~/").or_else(|| requirement.strip_prefix("~\\")) {
        let home = dirs::home_dir().ok_or_else(|| IdeError::invalid("no home folder"))?;
        return Ok(home.join(rest).to_string_lossy().into_owned());
    }
    if !requirement.starts_with('.') {
        return Ok(requirement.to_owned());
    }
    let base = base.ok_or_else(|| IdeError::invalid("a relative path needs an open project"))?;
    Ok(base.join(requirement).to_string_lossy().into_owned())
}

/// Environments with a pip run in progress, by [`environment_key`].
static BUSY: std::sync::Mutex<Vec<PathBuf>> = std::sync::Mutex::new(Vec::new());

/// Holds an environment for one pip run; two runs at once can leave it half installed.
pub(crate) struct Busy(PathBuf);

impl Busy {
    pub(crate) fn take(python: &Path) -> IdeResult<Self> {
        let key = environment_key(python);
        let mut busy = BUSY.lock().unwrap_or_else(|e| e.into_inner());
        if busy.contains(&key) {
            return Err(IdeError::unavailable("another package operation is running for this interpreter"));
        }
        busy.push(key.clone());
        Ok(Self(key))
    }
}

impl Drop for Busy {
    fn drop(&mut self) {
        BUSY.lock().unwrap_or_else(|e| e.into_inner()).retain(|k| *k != self.0);
    }
}

/// A virtualenv's folder (its `python` and `python3` are one environment), else the interpreter.
fn environment_key(python: &Path) -> PathBuf {
    venv_of(python).unwrap_or_else(|| python.to_path_buf())
}

/// Installs (or upgrades, with `upgrade`) a requirement such as `requests` or `django==5.0`,
/// a VCS URL or a local path, in editable mode (`-e`) with `editable`; relative paths
/// (`./pkg`) are resolved against `project_root`.
pub fn install_package(
    python: &Path,
    requirement: &str,
    upgrade: bool,
    editable: bool,
    project_root: Option<&Path>,
    cancel: &CancellationToken,
    on_line: &dyn Fn(String),
) -> IdeResult<()> {
    let requirement = requirement.trim();
    if requirement.is_empty() || requirement.starts_with('-') {
        return Err(IdeError::invalid("enter a package name or requirement"));
    }
    let requirement = resolve_requirement(requirement, project_root)?;
    // A path (a requirement never starts with a root), maybe with `[extras]` after it.
    let path = Path::new(&requirement).has_root().then_some(requirement.as_str());
    if let Some(path) = path {
        let without_extras = path.strip_suffix(']').and_then(|p| p.rsplit_once('[')).map(|(p, _)| p);
        if !Path::new(path).exists() && !without_extras.is_some_and(|p| Path::new(p).exists()) {
            return Err(IdeError::not_found(format!("{} does not exist", without_extras.unwrap_or(path))));
        }
    }
    // An editable clone of a repository would go where pip runs, a temporary folder.
    if editable && path.is_none() {
        return Err(IdeError::invalid("only a local directory can be installed in editable mode"));
    }
    if !editable && path.is_none() && conda_install(python, &requirement, upgrade, cancel, on_line)? {
        return Ok(());
    }
    let _busy = Busy::take(python)?;
    let installer = installer(python)?;
    pip_install(python, &installer, &requirement, upgrade, editable, cancel, on_line)
}

/// The uv project `python` is the environment of: the nearest folder from `dir` up to `top` with
/// a `pyproject.toml` and a `uv.lock` (or a `[tool.uv]` table), when `python` is in its `.venv`.
pub fn uv_project(python: &Path, dir: &Path, top: &Path) -> Option<PathBuf> {
    let venv = venv_of(python)?;
    let project = dir.ancestors().take_while(|d| d.starts_with(top)).find(|d| d.join("pyproject.toml").is_file())?;
    let is_uv = project.join("uv.lock").is_file()
        || std::fs::read_to_string(project.join("pyproject.toml"))
            .is_ok_and(|text| text.lines().any(|l| l.trim_start().starts_with("[tool.uv")));
    let same = |a: &Path, b: &Path| a == b || a.canonicalize().ok().is_some_and(|a| b.canonicalize().ok() == Some(a));
    (is_uv && same(&venv, &project.join(".venv"))).then(|| project.to_path_buf())
}

/// Installs the package an unresolved import names, for the file in `dir`: `uv add` in a uv
/// project whose `.venv` is `python`'s (PyCharm does the same for a uv interpreter), so the
/// dependency is also recorded in `pyproject.toml`; otherwise as the Python Packages tool window
/// installs it (pip, `uv pip`, conda).
pub fn add_package(
    python: &Path,
    package: &str,
    dir: &Path,
    top: &Path,
    cancel: &CancellationToken,
    on_line: &dyn Fn(String),
) -> IdeResult<()> {
    let uv = ide_core::tool_path::find_command("uv", &crate::exec::search_path(), Path::new(""))
        .or_else(|| uv_in(uv_install_dirs(python)));
    add_package_with(python, package, dir, top, uv, cancel, on_line)
}

pub(crate) fn add_package_with(
    python: &Path,
    package: &str,
    dir: &Path,
    top: &Path,
    uv: Option<PathBuf>,
    cancel: &CancellationToken,
    on_line: &dyn Fn(String),
) -> IdeResult<()> {
    let valid = !package.is_empty()
        && package.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
        && package.starts_with(|c: char| c.is_ascii_alphanumeric());
    if !valid {
        return Err(IdeError::invalid(format!("{package} is not a package name")));
    }
    if let (Some(project), Some(uv)) = (uv_project(python, dir, top), uv) {
        let _busy = Busy::take(python)?;
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        let args = ["add".to_owned(), package.to_owned()];
        return stream(&uv, &args, Some(&project), &pip_env(python), cancel, on_line).map(|_| ());
    }
    install_package(python, package, false, false, Some(top), cancel, on_line)
}

/// Installs Django stubs into the IDE-owned container analysis venv. Only call on explicit install.
pub fn install_container_django_stubs(
    python: &Path,
    cancel: &CancellationToken,
    on_line: &dyn Fn(String),
) -> IdeResult<()> {
    let _busy = Busy::take(python)?;
    if !has_pip(python) {
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        let dir = neutral_dir();
        let args = ["-I", "-m", "ensurepip", "--default-pip"].map(str::to_owned);
        let bootstrap = with_deadline(cancel, Duration::from_secs(120), |cancel| {
            stream(python, &args, dir.as_ref().map(|d| d.path()), &[], cancel, on_line)
        });
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        if let Err(error) = bootstrap {
            let uv = which("uv").ok_or(error)?;
            return pip_install(python, &Installer::Uv(uv), "django-types", false, false, cancel, on_line);
        }
    }
    pip_install(python, &Installer::Pip, "django-types", false, false, cancel, on_line)
}

fn pip_install(
    python: &Path,
    installer: &Installer,
    requirement: &str,
    upgrade: bool,
    editable: bool,
    cancel: &CancellationToken,
    on_line: &dyn Fn(String),
) -> IdeResult<()> {
    if cancel.is_cancelled() {
        return Err(IdeError::cancelled());
    }
    let (program, args) = pip_command(python, installer, &install_args(requirement, upgrade, editable));
    let dir = neutral_dir();
    stream(&program, &args, dir.as_ref().map(|d| d.path()), &pip_env(python), cancel, on_line).map(|_| ())
}

/// The conda to run for the conda environment `python` belongs to, and that environment's prefix.
fn conda_of_env(python: &Path) -> Option<(PathBuf, PathBuf)> {
    let prefix = conda_prefix(python)?;
    Some((crate::discover::conda_exe_for(python)?, prefix))
}

/// The prefix of the conda environment `python` belongs to (it holds `conda-meta/`).
fn conda_prefix(python: &Path) -> Option<PathBuf> {
    crate::discover::conda_env_home(python).filter(|p| p.join("conda-meta").is_dir())
}

/// A distribution name as pip and `.dist-info` folders compare it (PEP 503, `_` for the separator).
fn dist_key(name: &str) -> String {
    name.to_lowercase().replace(['-', '.'], "_")
}

/// Bounded cache of conda's package ownership maps, keyed by conda prefix.
const CONDA_OWNED_CACHE_LIMIT: usize = 16;

/// What a cached ownership map depends on: the `conda-meta` folder's modification time and its
/// record names. Reading the names is cheap; reading and parsing every record is not.
struct CondaMetaStamp {
    modified: Option<SystemTime>,
    records: Vec<OsString>,
}

struct CachedCondaOwned {
    stamp: CondaMetaStamp,
    owned: HashMap<String, String>,
}

type CondaOwnedCache = HashMap<PathBuf, CachedCondaOwned>;

static CONDA_OWNED_CACHE: LazyLock<Mutex<CondaOwnedCache>> = LazyLock::new(Default::default);

/// The Python distributions conda installed into the environment at `prefix`, each with the conda
/// package that brought it: conda keeps a `conda-meta/*.json` record per package listing its
/// files, including the distribution's `.dist-info` folder. pip-installed ones have no record.
/// The names can differ (`torch` comes from `pytorch`, `msgpack` from `msgpack-python`).
/// Reused while the `conda-meta` folder's modification time and record names are unchanged.
pub(crate) fn conda_owned(prefix: &Path) -> HashMap<String, String> {
    cached_conda_owned(prefix, || conda_meta_stamp(prefix), || read_conda_owned(prefix))
}

fn cached_conda_owned(
    prefix: &Path,
    stamp: impl FnOnce() -> Option<CondaMetaStamp>,
    parse: impl FnOnce() -> HashMap<String, String>,
) -> HashMap<String, String> {
    cached_conda_owned_in(&CONDA_OWNED_CACHE, prefix, stamp, parse)
}

fn cached_conda_owned_in(
    cache: &Mutex<CondaOwnedCache>,
    prefix: &Path,
    stamp: impl FnOnce() -> Option<CondaMetaStamp>,
    parse: impl FnOnce() -> HashMap<String, String>,
) -> HashMap<String, String> {
    let Some(stamp) = stamp() else { return parse() };
    {
        let cache = cache.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(cached) = cache.get(prefix)
            && cached.stamp.modified == stamp.modified
            && cached.stamp.records == stamp.records
        {
            return cached.owned.clone();
        }
    }
    let owned = parse();
    let mut cache = cache.lock().unwrap_or_else(|e| e.into_inner());
    if cache.len() >= CONDA_OWNED_CACHE_LIMIT && !cache.contains_key(prefix) {
        cache.clear();
    }
    cache.insert(prefix.to_path_buf(), CachedCondaOwned { stamp, owned: owned.clone() });
    owned
}

/// The `conda-meta` stamp, `None` when the folder cannot be read (the answer is not cached then).
fn conda_meta_stamp(prefix: &Path) -> Option<CondaMetaStamp> {
    let dir = prefix.join("conda-meta");
    let entries = std::fs::read_dir(&dir).ok()?;
    let mut records: Vec<OsString> = entries
        .flatten()
        .map(|e| e.file_name())
        .filter(|name| Path::new(name).extension().is_some_and(|x| x == "json"))
        .collect();
    records.sort();
    Some(CondaMetaStamp { modified: dir_modified(&dir), records })
}

fn read_conda_owned(prefix: &Path) -> HashMap<String, String> {
    #[derive(Deserialize)]
    struct Record {
        name: String,
        #[serde(default)]
        files: Vec<String>,
    }
    let mut owned = HashMap::new();
    let records = std::fs::read_dir(prefix.join("conda-meta")).into_iter().flatten().flatten();
    for entry in records.filter(|e| e.path().extension().is_some_and(|x| x == "json")) {
        let Ok(text) = std::fs::read_to_string(entry.path()) else { continue };
        let Ok(record) = serde_json::from_str::<Record>(&text) else { continue };
        for file in &record.files {
            let folder = file.split(['/', '\\']).find(|c| c.ends_with(".dist-info") || c.ends_with(".egg-info"));
            if let Some(dist) = folder.and_then(|f| f.split('-').next()) {
                owned.insert(dist_key(dist), record.name.clone());
            }
        }
    }
    owned
}

/// The version constraint of a requirement conda reads the same way pip does: none, or one
/// of `==`, `>=`, `<=`, `!=`, `>`, `<` with a plain version. `None` for what only pip reads
/// (extras, markers, URLs, `~=`).
pub(crate) fn conda_constraint(requirement: &str) -> Option<(&str, String)> {
    let name_end = requirement
        .find(|c: char| !(c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.')))
        .unwrap_or(requirement.len());
    let (name, constraint) = requirement.split_at(name_end);
    let constraint = constraint.trim();
    let op = ["==", ">=", "<=", "!=", ">", "<"].into_iter().find(|op| constraint.starts_with(op));
    let version = op.map(|op| constraint[op.len()..].trim());
    let version_ok = |v: &str| !v.is_empty() && v.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '*'));
    let valid = !name.is_empty() && (constraint.is_empty() || version.is_some_and(version_ok));
    valid.then(|| (name, constraint.replace(' ', "")))
}

/// `conda <command> -p <prefix> -y <extra…> <spec>`.
pub(crate) fn conda_package_args(command: &str, prefix: &Path, extra: &[&str], spec: &str) -> Vec<String> {
    let prefix = prefix.to_string_lossy().into_owned();
    let mut args: Vec<String> = [command, "-p", &prefix, "-y"].map(str::to_owned).into();
    args.extend(extra.iter().map(|a| (*a).to_owned()));
    args.push(spec.to_owned());
    args
}

/// The conda command that changes `requirement` in a conda environment, when conda installed
/// that package: `update` for an upgrade, `install <package><constraint>` for another version.
/// `None` leaves it to pip: no conda environment, a package pip installed (conda would write
/// over pip's files), a new package (a PyPI name may be another conda package: conda-forge's
/// `graphviz` is the C library), or a requirement only pip reads.
pub(crate) fn conda_change(prefix: &Path, requirement: &str, upgrade: bool) -> Option<Vec<String>> {
    let (name, constraint) = conda_constraint(requirement)?;
    let package = conda_owned(prefix).remove(&dist_key(name))?;
    Some(if upgrade {
        conda_package_args("update", prefix, &[], &package)
    } else {
        conda_package_args("install", prefix, &[], &format!("{package}{constraint}"))
    })
}

/// Runs [`conda_change`] for `requirement` when it applies; `false` when pip should run instead.
fn conda_install(
    python: &Path,
    requirement: &str,
    upgrade: bool,
    cancel: &CancellationToken,
    on_line: &dyn Fn(String),
) -> IdeResult<bool> {
    let Some((conda, prefix)) = conda_of_env(python) else { return Ok(false) };
    let Some(args) = conda_change(&prefix, requirement, upgrade) else { return Ok(false) };
    let _busy = Busy::take(python)?;
    let env = crate::discover::conda_run_env(&conda);
    stream(&conda, &args, None, &env, cancel, on_line).map(|_| true)
}

/// The `install` sub-command for [`pip_command`].
pub(crate) fn install_args(requirement: &str, upgrade: bool, editable: bool) -> Vec<&str> {
    let mut sub = vec!["install"];
    if upgrade {
        sub.push("--upgrade");
    }
    if editable {
        sub.push("-e");
    }
    sub.push(requirement);
    sub
}

/// Prints the interpreter's installed distributions (PEP 503 names), its PEP 508 marker
/// environment and the folders it imports from (`sys.path`), with the standard library only:
/// uv's environments have no pip or packaging.
const ENVIRONMENT_SCRIPT: &str = r#"
import json, os, platform, re, sys
from importlib import metadata
def fmt(v):
    s = "%d.%d.%d" % (v.major, v.minor, v.micro)
    return s if v.releaselevel == "final" else s + v.releaselevel[0] + str(v.serial)
installed = {}
for d in metadata.distributions():
    # A broken install can lack its name or version; Python 3.15 raises KeyError for a missing field.
    name, version = d.metadata.get("Name"), d.metadata.get("Version")
    if name and version:
        installed.setdefault(re.sub(r"[-_.]+", "-", name).lower(), version)
env = {
    "implementation_name": sys.implementation.name,
    "implementation_version": fmt(sys.implementation.version),
    "os_name": os.name,
    "platform_machine": platform.machine(),
    "platform_python_implementation": platform.python_implementation(),
    "platform_release": platform.release(),
    "platform_system": platform.system(),
    "platform_version": platform.version(),
    # A development build says "3.14.0a1+", which isn't a PEP 440 version.
    "python_full_version": platform.python_version().rstrip("+"),
    "python_version": ".".join(platform.python_version_tuple()[:2]),
    "sys_platform": sys.platform,
}
# A site-packages folder that isn't there yet appears with the first package installed into it.
expected = []
try:
    import site
    expected = site.getsitepackages() + ([site.getusersitepackages()] if site.ENABLE_USER_SITE else [])
except Exception:
    pass
site_dirs = [p for p in sys.path if p and os.path.isdir(p)] + expected
print(json.dumps({"installed": installed, "env": env, "site_dirs": site_dirs}))
"#;

#[derive(Deserialize)]
pub(crate) struct Environment {
    pub installed: std::collections::HashMap<String, String>,
    pub env: std::collections::HashMap<String, String>,
    /// The folders `sys.path` imports from; a change in their modification time invalidates the
    /// cached snapshot.
    #[serde(default)]
    pub(crate) site_dirs: Vec<PathBuf>,
}

#[derive(Debug, Deserialize, PartialEq)]
pub struct Unsatisfied {
    /// The version installed that misses the specifier; `None` when not installed.
    pub installed: Option<String>,
}

/// Bounded cache of successful interpreter environment snapshots, keyed by interpreter path.
const ENVIRONMENT_CACHE_LIMIT: usize = 16;

struct CachedEnvironment {
    fingerprint: crate::discover::Fingerprint,
    env: (Option<OsString>, Option<OsString>),
    dirs: Vec<(PathBuf, Option<SystemTime>)>,
    environment: Arc<Environment>,
}

static ENVIRONMENT_CACHE: LazyLock<Mutex<HashMap<PathBuf, CachedEnvironment>>> = LazyLock::new(Default::default);

/// Which of `requirements` (PEP 508 strings) `python` doesn't satisfy, in order;
/// `None` for satisfied ones, for ones whose marker excludes this interpreter, and
/// for ones that don't parse.
pub fn unsatisfied_requirements(
    python: &Path,
    requirements: &[&str],
    cancel: &CancellationToken,
) -> IdeResult<Vec<Option<Unsatisfied>>> {
    let found = cached_environment(python, cancel, || read_environment(python, cancel))?;
    Ok(judge(&found, requirements))
}

fn read_environment(python: &Path, cancel: &CancellationToken) -> IdeResult<Environment> {
    let dir = neutral_dir().ok_or_else(|| IdeError::internal("no temporary directory"))?;
    let out =
        query_in_cancellable(python, &["-c", ENVIRONMENT_SCRIPT], dir.path(), &[], Duration::from_secs(20), cancel);
    if cancel.is_cancelled() {
        return Err(IdeError::cancelled());
    }
    let out =
        out.ok_or_else(|| IdeError::unavailable(format!("cannot check requirements with {}", python.display())))?;
    let json = out.lines().rev().find(|l| l.starts_with('{')).unwrap_or("");
    let found: Environment =
        serde_json::from_str(json).map_err(|e| IdeError::internal(format!("unexpected output: {e}")))?;
    Ok(found)
}

/// Returns the interpreter's installed distributions and marker environment, reusing a cached
/// snapshot while they cannot have changed. They change only when the interpreter, its
/// `pyvenv.cfg` or base installation changes (watched by the shared
/// [`crate::discover::fingerprint`]), when `PYTHONPATH` or `PYTHONHOME` changes, or when one of
/// the folders `sys.path` imports from (e.g. `site-packages`, whose folder modification time
/// changes when a package is installed, upgraded or removed) changes. Shims (pyenv/asdf) are
/// asked every time because their answer depends on the folder, as are interpreters whose
/// metadata cannot be read; failures and cancellations are not cached.
fn cached_environment(
    python: &Path,
    cancel: &CancellationToken,
    run: impl FnOnce() -> IdeResult<Environment>,
) -> IdeResult<Arc<Environment>> {
    if cancel.is_cancelled() {
        return Err(IdeError::cancelled());
    }
    let Some(fingerprint) = crate::discover::fingerprint(python).filter(|_| !crate::discover::is_shim(python)) else {
        return run().map(Arc::new);
    };
    let env = (std::env::var_os("PYTHONPATH"), std::env::var_os("PYTHONHOME"));
    {
        let cache = ENVIRONMENT_CACHE.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(cached) = cache.get(python)
            && cached.fingerprint == fingerprint
            && cached.env == env
            && cached.dirs.iter().all(|(dir, modified)| dir_modified(dir) == *modified)
        {
            return Ok(Arc::clone(&cached.environment));
        }
    }
    let started = SystemTime::now();
    let environment = Arc::new(run()?);
    let mut dirs: Vec<(PathBuf, Option<SystemTime>)> = Vec::new();
    for dir in &environment.site_dirs {
        if !dirs.iter().any(|(seen, _)| seen == dir) {
            dirs.push((dir.clone(), dir_modified(dir)));
        }
    }
    // A package installed while the interpreter listed them may be missing from the list.
    if dirs.iter().any(|(_, modified)| modified.is_some_and(|at| at >= started)) {
        return Ok(environment);
    }
    let mut cache = ENVIRONMENT_CACHE.lock().unwrap_or_else(|e| e.into_inner());
    if cache.len() >= ENVIRONMENT_CACHE_LIMIT && !cache.contains_key(python) {
        cache.clear();
    }
    cache.insert(
        python.to_path_buf(),
        CachedEnvironment { fingerprint, env, dirs, environment: Arc::clone(&environment) },
    );
    Ok(environment)
}

/// The folder's modification time, `None` when it cannot be read.
fn dir_modified(dir: &Path) -> Option<SystemTime> {
    std::fs::metadata(dir).ok().and_then(|m| m.modified().ok())
}

pub(crate) fn judge(found: &Environment, requirements: &[&str]) -> Vec<Option<Unsatisfied>> {
    use pep508_rs::pep440_rs::{Version, VersionSpecifiers};
    use pep508_rs::{MarkerEnvironment, MarkerEnvironmentBuilder, Requirement, VersionOrUrl};
    use std::str::FromStr;
    let var = |k: &str| found.env.get(k).map(String::as_str).unwrap_or_default();
    let env = MarkerEnvironment::try_from(MarkerEnvironmentBuilder {
        implementation_name: var("implementation_name"),
        implementation_version: var("implementation_version"),
        os_name: var("os_name"),
        platform_machine: var("platform_machine"),
        platform_python_implementation: var("platform_python_implementation"),
        platform_release: var("platform_release"),
        platform_system: var("platform_system"),
        platform_version: var("platform_version"),
        python_full_version: var("python_full_version"),
        python_version: var("python_version"),
        sys_platform: var("sys_platform"),
    })
    .ok();
    requirements
        .iter()
        .map(|text| {
            let requirement = Requirement::<pep508_rs::VerbatimUrl>::from_str(text).ok()?;
            // An unknown environment (an odd version string) can't rule a marker out.
            if env.as_ref().is_some_and(|env| !requirement.marker.evaluate(env, &[])) {
                return None;
            }
            let Some(installed) = found.installed.get(requirement.name.as_ref()) else {
                return Some(Unsatisfied { installed: None });
            };
            let specifiers: Option<&VersionSpecifiers> = match &requirement.version_or_url {
                Some(VersionOrUrl::VersionSpecifier(specifiers)) => Some(specifiers),
                _ => None,
            };
            // A version pip itself can't parse (legacy) isn't judged.
            let version = Version::from_str(installed).ok()?;
            specifiers
                .is_some_and(|s| !s.contains(&version))
                .then(|| Unsatisfied { installed: Some(installed.clone()) })
        })
        .collect()
}

/// Installs the lines of a requirements file (`-r`): global options such as `--index-url`
/// or `-c constraints.txt` (paths absolute) and requirement lines with their `--hash`es.
pub fn install_requirements(
    python: &Path,
    lines: &[String],
    cancel: &CancellationToken,
    on_line: &dyn Fn(String),
) -> IdeResult<()> {
    if lines.iter().any(|l| l.contains('\n')) {
        return Err(IdeError::invalid("one requirement or option per line"));
    }
    let installer = installer(python)?;
    let dir = neutral_dir().ok_or_else(|| IdeError::internal("no temporary directory"))?;
    let file = dir.path().join("requirements.txt");
    std::fs::write(&file, lines.join("\n") + "\n")?;
    let file = file.to_string_lossy().into_owned();
    let (program, args) = pip_command(python, &installer, &["install", "-r", &file]);
    stream(&program, &args, Some(dir.path()), &pip_env(python), cancel, on_line).map(|_| ())
}

pub fn uninstall_package(
    python: &Path,
    name: &str,
    cancel: &CancellationToken,
    on_line: &dyn Fn(String),
) -> IdeResult<()> {
    let name = name.trim();
    if name.is_empty() || name.starts_with('-') {
        return Err(IdeError::invalid("no package selected"));
    }
    let owner = conda_of_env(python).and_then(|(conda, prefix)| {
        let package = conda_owned(&prefix).remove(&dist_key(name))?;
        Some((conda, prefix, package))
    });
    if let Some((conda, prefix, package)) = owner {
        let _busy = Busy::take(python)?;
        // `--force` removes just that package, as pip does: conda would also remove what depends on it.
        let args = conda_package_args("remove", &prefix, &["--force"], &package);
        let env = crate::discover::conda_run_env(&conda);
        return stream(&conda, &args, None, &env, cancel, on_line).map(|_| ());
    }
    let installer = installer(python)?;
    let _busy = Busy::take(python)?;
    let (program, args) = pip_command(python, &installer, &["uninstall", "-y", name]);
    let dir = neutral_dir();
    stream(&program, &args, dir.as_ref().map(|d| d.path()), &pip_env(python), cancel, on_line).map(|_| ())
}

/// Bounded cache of the configured package index, keyed by interpreter path.
const INDEX_CACHE_LIMIT: usize = 16;

/// What [`configured_index`] depends on besides the interpreter: the installer kind, the
/// package-index environment variables, the project and the configuration files.
#[derive(PartialEq)]
struct IndexStamp {
    uv: bool,
    project_root: Option<PathBuf>,
    env: Vec<(&'static str, Option<OsString>)>,
    files: crate::libraries::Stamp,
}

struct CachedIndex {
    fingerprint: crate::discover::Fingerprint,
    stamp: IndexStamp,
    index: Option<String>,
}

type IndexCache = HashMap<PathBuf, CachedIndex>;

static INDEX_CACHE: LazyLock<Mutex<IndexCache>> = LazyLock::new(Default::default);

/// A package index other than PyPI that installing from `python` uses, as configured for pip
/// (`pip config list`, `PIP_INDEX_URL`, `PIP_EXTRA_INDEX_URL`) or for uv (its environment
/// variables, `uv.toml`, `[tool.uv]` in the project's `pyproject.toml`). Package names should
/// then not be sent to PyPI unasked: a private package may have a public namesake.
pub fn configured_index(
    python: &Path,
    project_root: Option<&Path>,
    cancel: &CancellationToken,
) -> IdeResult<Option<String>> {
    let env = |key: &str| std::env::var(key).ok().and_then(|v| custom_index_url(&v).map(str::to_owned));
    for key in ["PIP_INDEX_URL", "PIP_EXTRA_INDEX_URL"] {
        if let Some(url) = env(key) {
            return Ok(Some(url));
        }
    }
    if cancel.is_cancelled() {
        return Err(IdeError::cancelled());
    }
    let installer = installer(python)?;
    let stamp = index_stamp(python, project_root, &installer);
    cached_configured_index(python, cancel, stamp, || read_configured_index(python, project_root, &installer, cancel))
}

/// The settings and configuration files the configured index depends on. Their modification
/// times and sizes invalidate the cached answer, so an edited `uv.toml` or `pyproject.toml` (or
/// pip config file) is read again on the next request.
fn index_stamp(python: &Path, project_root: Option<&Path>, installer: &Installer) -> IndexStamp {
    const ENV_KEYS: [&str; 9] = [
        "PIP_INDEX_URL",
        "PIP_EXTRA_INDEX_URL",
        "PIP_CONFIG_FILE",
        "UV_INDEX_URL",
        "UV_EXTRA_INDEX_URL",
        "UV_DEFAULT_INDEX",
        "UV_INDEX",
        "XDG_CONFIG_HOME",
        "XDG_CONFIG_DIRS",
    ];
    let env = ENV_KEYS.into_iter().map(|key| (key, std::env::var_os(key))).collect();
    let uv = matches!(installer, Installer::Uv(_));
    let files = if uv { uv_config_files(project_root) } else { pip_config_files(python) };
    IndexStamp { uv, project_root: project_root.map(Path::to_path_buf), env, files: crate::libraries::stamp(&files) }
}

/// The uv configuration files that can set the index for a project, in precedence order.
fn uv_config_files(project_root: Option<&Path>) -> Vec<PathBuf> {
    let mut files: Vec<PathBuf> = Vec::new();
    if let Some(root) = project_root {
        files.push(root.join("uv.toml"));
        files.push(root.join("pyproject.toml"));
    }
    if let Some(config) =
        std::env::var_os("XDG_CONFIG_HOME").map(PathBuf::from).or_else(|| dirs::home_dir().map(|h| h.join(".config")))
    {
        files.push(config.join("uv/uv.toml"));
    }
    if let Some(config) = dirs::config_dir() {
        files.push(config.join("uv/uv.toml"));
    }
    files.push(PathBuf::from("/etc/uv/uv.toml"));
    files
}

/// The configuration files `pip config list` reads for `python`: `PIP_CONFIG_FILE`, the
/// environment's (site) file, the user's and the global ones.
fn pip_config_files(python: &Path) -> Vec<PathBuf> {
    let name = if cfg!(windows) { "pip.ini" } else { "pip.conf" };
    let mut files = Vec::new();
    if let Some(file) = std::env::var_os("PIP_CONFIG_FILE").filter(|file| !file.is_empty()) {
        files.push(PathBuf::from(file));
    }
    if let Some(root) = venv_of(python).or_else(|| installation_root(python)) {
        files.push(root.join(name));
    }
    if let Some(config) = dirs::config_dir() {
        files.push(config.join("pip").join(name));
    }
    if let Some(home) = dirs::home_dir() {
        files.push(home.join(".pip").join(name));
    }
    #[cfg(unix)]
    {
        files.push(PathBuf::from("/etc/pip.conf"));
        if cfg!(target_os = "macos") {
            files.push(PathBuf::from("/Library/Application Support/pip/pip.conf"));
        }
        let dirs = std::env::var("XDG_CONFIG_DIRS").unwrap_or_else(|_| "/etc/xdg".to_owned());
        for dir in dirs.split(':').filter(|dir| !dir.is_empty()) {
            files.push(PathBuf::from(dir).join("pip").join(name));
        }
    }
    files
}

fn cached_configured_index(
    python: &Path,
    cancel: &CancellationToken,
    stamp: IndexStamp,
    run: impl FnOnce() -> IdeResult<Option<String>>,
) -> IdeResult<Option<String>> {
    cached_configured_index_in(&INDEX_CACHE, python, cancel, stamp, run)
}

/// Returns the configured index, reusing a cached answer while the interpreter, the installer,
/// the package-index environment and the configuration files are unchanged. Shims and
/// interpreters whose metadata cannot be read are asked every time; failures and cancellations
/// are not cached.
fn cached_configured_index_in(
    cache: &Mutex<IndexCache>,
    python: &Path,
    cancel: &CancellationToken,
    stamp: IndexStamp,
    run: impl FnOnce() -> IdeResult<Option<String>>,
) -> IdeResult<Option<String>> {
    if cancel.is_cancelled() {
        return Err(IdeError::cancelled());
    }
    let Some(fingerprint) = crate::discover::fingerprint(python).filter(|_| !crate::discover::is_shim(python)) else {
        return run();
    };
    {
        let cache = cache.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(cached) = cache.get(python)
            && cached.fingerprint == fingerprint
            && cached.stamp == stamp
        {
            return Ok(cached.index.clone());
        }
    }
    let index = run()?;
    let mut cache = cache.lock().unwrap_or_else(|e| e.into_inner());
    if cache.len() >= INDEX_CACHE_LIMIT && !cache.contains_key(python) {
        cache.clear();
    }
    cache.insert(python.to_path_buf(), CachedIndex { fingerprint, stamp, index: index.clone() });
    Ok(index)
}

fn read_configured_index(
    python: &Path,
    project_root: Option<&Path>,
    installer: &Installer,
    cancel: &CancellationToken,
) -> IdeResult<Option<String>> {
    match installer {
        Installer::Pip => {
            let (program, args) = pip_command(python, &Installer::Pip, &["config", "list"]);
            let dir = neutral_dir();
            let out = stream(&program, &args, dir.as_ref().map(|d| d.path()), &pip_env(python), cancel, &|_| {})?;
            Ok(pip_config_index(&out))
        }
        Installer::Uv(_) => {
            let env = |key: &str| std::env::var(key).ok().and_then(|v| custom_index_url(&v).map(str::to_owned));
            for key in ["UV_INDEX_URL", "UV_EXTRA_INDEX_URL", "UV_DEFAULT_INDEX", "UV_INDEX"] {
                if let Some(url) = env(key) {
                    return Ok(Some(url));
                }
            }
            let files = uv_config_files(project_root);
            Ok(files.iter().find_map(|f| uv_config_index(f.file_name()?.to_str()?, &std::fs::read_to_string(f).ok()?)))
        }
    }
}

fn custom_index_url(value: &str) -> Option<&str> {
    value.split_whitespace().find(|value| {
        !url::Url::parse(value)
            .is_ok_and(|url| url.scheme() == "https" && matches!(url.host_str(), Some("pypi.org" | "pypi.python.org")))
    })
}

/// The first non-PyPI `index-url` / `extra-index-url` in `pip config list` output
/// (`global.index-url='https://…'`, `:env:.extra-index-url='…'`).
pub(crate) fn pip_config_index(out: &str) -> Option<String> {
    out.lines().find_map(|line| {
        let (key, value) = line.split_once('=')?;
        if !key.ends_with(".index-url") && !key.ends_with(".extra-index-url") {
            return None;
        }
        custom_index_url(value.trim().trim_matches(['\'', '"'])).map(str::to_owned)
    })
}

/// An index configured in a uv config file: `index-url`, `extra-index-url` or `[[index]]`
/// in `uv.toml`, the same under `[tool.uv]` in `pyproject.toml`.
pub(crate) fn uv_config_index(file_name: &str, text: &str) -> Option<String> {
    let doc: toml::Table = text.parse().ok()?;
    let uv = if file_name == "pyproject.toml" { doc.get("tool")?.get("uv")?.as_table()? } else { &doc };
    let extras = uv.get("extra-index-url").and_then(toml::Value::as_array);
    let indexes = uv.get("index").and_then(toml::Value::as_array);
    uv.get("index-url")
        .into_iter()
        .chain(extras.into_iter().flatten())
        .chain(indexes.into_iter().flatten().filter_map(|index| index.get("url")))
        .filter_map(toml::Value::as_str)
        .find_map(custom_index_url)
        .map(str::to_owned)
}

#[cfg(test)]
mod environment_tests {
    use super::*;
    use std::cell::Cell;

    fn environment(installed: &[(&str, &str)], site_dirs: Vec<PathBuf>) -> Environment {
        Environment {
            installed: installed.iter().map(|(name, version)| ((*name).to_owned(), (*version).to_owned())).collect(),
            env: HashMap::new(),
            site_dirs,
        }
    }

    /// A fake virtualenv at `<tmp>/venv` with an interpreter, `pyvenv.cfg` and `site-packages`.
    fn fake_venv(tmp: &Path) -> (PathBuf, PathBuf, PathBuf) {
        let home = tmp.join("venv");
        let python = home.join(bin_dir()).join(exe("python"));
        std::fs::create_dir_all(python.parent().unwrap()).unwrap();
        std::fs::write(&python, "").unwrap();
        std::fs::write(home.join("pyvenv.cfg"), format!("home = {}\n", tmp.join("base").display())).unwrap();
        let site = home.join("Lib").join("site-packages");
        std::fs::create_dir_all(&site).unwrap();
        (home, python, site)
    }

    #[test]
    fn the_environment_is_reused_until_its_virtualenv_or_site_packages_changes() {
        let tmp = tempfile::tempdir().unwrap();
        let (home, python, site) = fake_venv(tmp.path());
        let cancel = CancellationToken::new();
        let runs = Cell::new(0);
        let probe = |version: &str| -> IdeResult<Environment> {
            runs.set(runs.get() + 1);
            Ok(environment(&[("requests", version)], vec![site.clone()]))
        };

        let first = cached_environment(&python, &cancel, || probe("2.31")).unwrap();
        assert_eq!(runs.get(), 1);
        assert_eq!(first.installed.get("requests").map(String::as_str), Some("2.31"));
        assert_eq!(first.site_dirs, vec![site.clone()]);

        // Same interpreter, virtualenv and site-packages: the snapshot is reused.
        let reused = cached_environment(&python, &cancel, || probe("9.9.9")).unwrap();
        assert_eq!(runs.get(), 1);
        assert_eq!(reused.installed.get("requests").map(String::as_str), Some("2.31"));
        assert!(Arc::ptr_eq(&first, &reused));

        // Installing a package changes the site-packages folder's modification time.
        std::thread::sleep(Duration::from_millis(50));
        std::fs::create_dir(site.join("requests-2.32.dist-info")).unwrap();
        let installed = cached_environment(&python, &cancel, || probe("2.32")).unwrap();
        assert_eq!(runs.get(), 2);
        assert_eq!(installed.installed.get("requests").map(String::as_str), Some("2.32"));

        // Rewriting `pyvenv.cfg` with longer content changes the interpreter's fingerprint.
        let cfg = format!("home = {}\nversion_info = 3.12.1.final.0\n", tmp.path().join("base").display());
        std::fs::write(home.join("pyvenv.cfg"), cfg).unwrap();
        let changed = cached_environment(&python, &cancel, || probe("2.33")).unwrap();
        assert_eq!(runs.get(), 3);
        assert_eq!(changed.installed.get("requests").map(String::as_str), Some("2.33"));
    }

    #[test]
    fn a_package_installed_during_the_run_is_not_missed_afterwards() {
        let tmp = tempfile::tempdir().unwrap();
        let (_home, python, site) = fake_venv(tmp.path());
        let user_site = tmp.path().join("user-site");
        let dirs = vec![site.clone(), user_site.clone()];
        let cancel = CancellationToken::new();
        let runs = Cell::new(0);
        let probe = |install: Option<&Path>| -> IdeResult<Environment> {
            runs.set(runs.get() + 1);
            if let Some(dir) = install {
                std::thread::sleep(Duration::from_millis(50));
                std::fs::create_dir_all(dir).unwrap();
            }
            Ok(environment(&[], dirs.clone()))
        };

        cached_environment(&python, &cancel, || probe(Some(&site.join("requests-2.32.dist-info")))).unwrap();
        cached_environment(&python, &cancel, || probe(None)).unwrap();
        assert_eq!(runs.get(), 2, "the first list may lack the package");
        cached_environment(&python, &cancel, || probe(None)).unwrap();
        assert_eq!(runs.get(), 2);

        // The first package of a folder that wasn't there.
        std::fs::create_dir(&user_site).unwrap();
        cached_environment(&python, &cancel, || probe(None)).unwrap();
        assert_eq!(runs.get(), 3);
    }

    #[test]
    fn a_shim_is_asked_every_time() {
        let tmp = tempfile::tempdir().unwrap();
        let python = tmp.path().join("shims").join(exe("python"));
        std::fs::create_dir_all(python.parent().unwrap()).unwrap();
        std::fs::write(&python, "shim").unwrap();
        assert!(crate::discover::is_shim(&python));
        let cancel = CancellationToken::new();
        let runs = Cell::new(0);
        let site = tmp.path().join("site");
        let probe = |version: &str| -> IdeResult<Environment> {
            runs.set(runs.get() + 1);
            Ok(environment(&[("requests", version)], vec![site.clone()]))
        };

        let first = cached_environment(&python, &cancel, || probe("3.12")).unwrap();
        let second = cached_environment(&python, &cancel, || probe("3.13")).unwrap();
        assert_eq!(runs.get(), 2);
        assert_eq!(first.installed.get("requests").map(String::as_str), Some("3.12"));
        assert_eq!(second.installed.get("requests").map(String::as_str), Some("3.13"));
    }

    #[test]
    fn a_failed_run_is_not_cached() {
        let tmp = tempfile::tempdir().unwrap();
        let (_home, python, site) = fake_venv(tmp.path());
        let cancel = CancellationToken::new();
        let runs = Cell::new(0);
        let probe = |version: &str| -> IdeResult<Environment> {
            runs.set(runs.get() + 1);
            Ok(environment(&[("requests", version)], vec![site.clone()]))
        };

        let failed = cached_environment(&python, &cancel, || {
            runs.set(runs.get() + 1);
            Err(IdeError::unavailable("cannot check requirements"))
        });
        assert_eq!(failed.err().map(|e| e.kind), Some(ide_core::error::ErrorKind::Unavailable));
        assert_eq!(runs.get(), 1);

        let found = cached_environment(&python, &cancel, || probe("2.31")).unwrap();
        assert_eq!(runs.get(), 2);
        assert_eq!(found.installed.get("requests").map(String::as_str), Some("2.31"));
    }

    #[test]
    fn a_cancelled_request_does_not_run_or_reuse_the_cache() {
        let tmp = tempfile::tempdir().unwrap();
        let (_home, python, site) = fake_venv(tmp.path());
        let cancel = CancellationToken::new();
        let runs = Cell::new(0);
        let probe = |version: &str| -> IdeResult<Environment> {
            runs.set(runs.get() + 1);
            Ok(environment(&[("requests", version)], vec![site.clone()]))
        };

        cached_environment(&python, &cancel, || probe("2.31")).unwrap();
        assert_eq!(runs.get(), 1);

        cancel.cancel();
        let cancelled = cached_environment(&python, &cancel, || probe("9.9.9"));
        assert_eq!(cancelled.err().map(|e| e.kind), Some(ide_core::error::ErrorKind::Cancelled));
        assert_eq!(runs.get(), 1);
    }
}

#[cfg(test)]
mod installer_cache_tests {
    use super::*;
    use std::cell::Cell;

    /// A fake virtualenv at `<tmp>/venv` with an interpreter, `pyvenv.cfg` and `site-packages`.
    fn fake_venv(tmp: &Path) -> (PathBuf, PathBuf, PathBuf) {
        let home = tmp.join("venv");
        let python = home.join(bin_dir()).join(exe("python"));
        std::fs::create_dir_all(python.parent().unwrap()).unwrap();
        std::fs::write(&python, "").unwrap();
        std::fs::write(home.join("pyvenv.cfg"), format!("home = {}\n", tmp.join("base").display())).unwrap();
        let site = home.join("Lib").join("site-packages");
        std::fs::create_dir_all(&site).unwrap();
        (home, python, site)
    }

    /// A conda record of `package` in the environment at `prefix`, holding the `.dist-info` of `dist`.
    fn conda_record(prefix: &Path, package: &str, dist: &str) {
        std::fs::create_dir_all(prefix.join("conda-meta")).unwrap();
        let files = [format!("lib/python3.12/site-packages/{dist}-1.0.dist-info/METADATA"), format!("bin/{package}")];
        let record = serde_json::json!({ "name": package, "version": "1.0", "files": files });
        std::fs::write(prefix.join(format!("conda-meta/{package}-1.0-py_0.json")), record.to_string()).unwrap();
    }

    /// Counts a pip probe and returns `answer`.
    fn probe(runs: &Cell<usize>, answer: bool) -> bool {
        runs.set(runs.get() + 1);
        answer
    }

    /// Counts a conda-meta parse and returns the parsed ownership map.
    fn parse(prefix: &Path, parses: &Cell<usize>) -> HashMap<String, String> {
        parses.set(parses.get() + 1);
        read_conda_owned(prefix)
    }

    #[test]
    fn pip_check_is_reused_until_the_virtualenv_or_site_packages_changes() {
        let tmp = tempfile::tempdir().unwrap();
        let (home, python, site) = fake_venv(tmp.path());
        let runs = Cell::new(0);

        assert!(cached_has_pip(&python, || probe(&runs, true)));
        assert_eq!(runs.get(), 1);
        // Same interpreter, virtualenv and site-packages: the cached answer, the probe does not run.
        assert!(cached_has_pip(&python, || probe(&runs, false)));
        assert_eq!(runs.get(), 1);

        // `python -m ensurepip` or a package install changes the site-packages folder's mtime.
        std::thread::sleep(Duration::from_millis(50));
        std::fs::create_dir(site.join("pip-24.0.dist-info")).unwrap();
        assert!(!cached_has_pip(&python, || probe(&runs, false)));
        assert_eq!(runs.get(), 2);
        // No pip is asked again: it can be installed for the user, outside these folders.
        assert!(cached_has_pip(&python, || probe(&runs, true)));
        assert_eq!(runs.get(), 3);

        // Rewriting `pyvenv.cfg` with longer content changes the interpreter's fingerprint.
        let cfg = format!("home = {}\nversion_info = 3.12.1.final.0\n", tmp.path().join("base").display());
        std::fs::write(home.join("pyvenv.cfg"), cfg).unwrap();
        assert!(cached_has_pip(&python, || probe(&runs, true)));
        assert_eq!(runs.get(), 4);
    }

    #[test]
    fn pip_check_watches_the_unix_site_packages_layout() {
        let tmp = tempfile::tempdir().unwrap();
        let (home, python, _) = fake_venv(tmp.path());
        let site = home.join("lib").join("python3.12").join("site-packages");
        std::fs::create_dir_all(&site).unwrap();
        assert!(site_packages_stamp(&python).iter().any(|(dir, modified)| dir == &site && modified.is_some()));

        let runs = Cell::new(0);
        assert!(cached_has_pip(&python, || probe(&runs, true)));
        assert!(cached_has_pip(&python, || probe(&runs, false)));
        assert_eq!(runs.get(), 1);
        std::thread::sleep(Duration::from_millis(50));
        std::fs::create_dir(site.join("requests-2.32.dist-info")).unwrap();
        assert!(!cached_has_pip(&python, || probe(&runs, false)));
        assert_eq!(runs.get(), 2);
    }

    #[test]
    fn a_shim_or_an_interpreter_without_a_fingerprint_is_asked_every_time() {
        let tmp = tempfile::tempdir().unwrap();
        let runs = Cell::new(0);

        // No metadata: the interpreter is gone.
        let gone = tmp.path().join("gone").join(exe("python"));
        assert!(cached_has_pip(&gone, || probe(&runs, true)));
        assert!(!cached_has_pip(&gone, || probe(&runs, false)));
        assert_eq!(runs.get(), 2);

        // A version manager's shim runs whichever interpreter is currently selected.
        let shim = tmp.path().join("shims").join(exe("python"));
        std::fs::create_dir_all(shim.parent().unwrap()).unwrap();
        std::fs::write(&shim, "shim").unwrap();
        assert!(crate::discover::is_shim(&shim));
        assert!(cached_has_pip(&shim, || probe(&runs, true)));
        assert!(!cached_has_pip(&shim, || probe(&runs, false)));
        assert_eq!(runs.get(), 4);
    }

    #[test]
    fn the_pip_cache_is_bounded() {
        let tmp = tempfile::tempdir().unwrap();
        let cache = Mutex::new(PipCache::new());
        let runs = Cell::new(0);
        let pythons: Vec<PathBuf> = (0..=PIP_CACHE_LIMIT)
            .map(|i| {
                let dir = tmp.path().join(format!("venv{i}"));
                let (_, python, _) = fake_venv(&dir);
                python
            })
            .collect();
        for python in &pythons {
            assert!(cached_has_pip_in(&cache, python, || probe(&runs, true)));
        }
        assert_eq!(runs.get(), PIP_CACHE_LIMIT + 1);
        // The cache was cleared when full: the first interpreter is probed again.
        assert!(cached_has_pip_in(&cache, &pythons[0], || probe(&runs, true)));
        assert_eq!(runs.get(), PIP_CACHE_LIMIT + 2);
        // The last one is still cached.
        assert!(cached_has_pip_in(&cache, pythons.last().unwrap(), || probe(&runs, true)));
        assert_eq!(runs.get(), PIP_CACHE_LIMIT + 2);
    }

    #[test]
    fn conda_ownership_is_parsed_once_until_conda_meta_changes() {
        let tmp = tempfile::tempdir().unwrap();
        let prefix = tmp.path().join("env");
        std::fs::create_dir_all(prefix.join("conda-meta")).unwrap();
        conda_record(&prefix, "pytorch", "torch");
        let parses = Cell::new(0);

        let first = cached_conda_owned(&prefix, || conda_meta_stamp(&prefix), || parse(&prefix, &parses));
        assert_eq!(first.get("torch").map(String::as_str), Some("pytorch"));
        assert_eq!(parses.get(), 1);
        // Same conda-meta: the cached map is returned, as a copy callers may mutate.
        let mut reused = cached_conda_owned(&prefix, || conda_meta_stamp(&prefix), || parse(&prefix, &parses));
        assert_eq!(parses.get(), 1);
        assert_eq!(reused.remove("torch").as_deref(), Some("pytorch"));
        assert_eq!(parses.get(), 1);

        // A record added changes the folder's entries and modification time.
        conda_record(&prefix, "numpy", "numpy");
        let added = cached_conda_owned(&prefix, || conda_meta_stamp(&prefix), || parse(&prefix, &parses));
        assert_eq!(parses.get(), 2);
        assert_eq!(added.get("torch").map(String::as_str), Some("pytorch"));
        assert_eq!(added.get("numpy").map(String::as_str), Some("numpy"));

        // A record removed.
        std::fs::remove_file(prefix.join("conda-meta/numpy-1.0-py_0.json")).unwrap();
        let removed = cached_conda_owned(&prefix, || conda_meta_stamp(&prefix), || parse(&prefix, &parses));
        assert_eq!(parses.get(), 3);
        assert_eq!(removed.get("torch").map(String::as_str), Some("pytorch"));
        assert!(!removed.contains_key("numpy"));

        // The public function returns a fresh copy from the cache.
        let mut direct = conda_owned(&prefix);
        assert_eq!(direct.remove("torch").as_deref(), Some("pytorch"));
        assert_eq!(conda_owned(&prefix).get("torch").map(String::as_str), Some("pytorch"));
    }

    #[test]
    fn a_rewritten_conda_record_is_read_again_when_the_stamp_changes() {
        let tmp = tempfile::tempdir().unwrap();
        let prefix = tmp.path().join("env");
        conda_record(&prefix, "six", "six");
        let cache = Mutex::new(CondaOwnedCache::new());
        let parses = Cell::new(0);
        let stamp = |second: u64| CondaMetaStamp {
            modified: Some(SystemTime::UNIX_EPOCH + Duration::from_secs(second)),
            records: vec![OsString::from("six-1.0-py_0.json")],
        };

        let first = cached_conda_owned_in(&cache, &prefix, || Some(stamp(1)), || parse(&prefix, &parses));
        assert_eq!(first.get("six").map(String::as_str), Some("six"));
        assert_eq!(parses.get(), 1);

        // The record is rewritten on disk; with the stamp unchanged the cached map is reused.
        let rewritten = serde_json::json!({
            "name": "six-other",
            "version": "2.0",
            "files": ["lib/python3.12/site-packages/six-2.0.dist-info/METADATA"],
        });
        std::fs::write(prefix.join("conda-meta/six-1.0-py_0.json"), rewritten.to_string()).unwrap();
        let same = cached_conda_owned_in(&cache, &prefix, || Some(stamp(1)), || parse(&prefix, &parses));
        assert_eq!(parses.get(), 1);
        assert_eq!(same.get("six").map(String::as_str), Some("six"));

        // A changed stamp (the folder's modification time) reads the rewritten record.
        let changed = cached_conda_owned_in(&cache, &prefix, || Some(stamp(2)), || parse(&prefix, &parses));
        assert_eq!(parses.get(), 2);
        assert_eq!(changed.get("six").map(String::as_str), Some("six-other"));
    }

    #[test]
    fn the_conda_cache_stays_correct_when_it_evicts() {
        let tmp = tempfile::tempdir().unwrap();
        let cache = Mutex::new(CondaOwnedCache::new());
        let parses = Cell::new(0);
        let prefixes: Vec<PathBuf> = (0..=CONDA_OWNED_CACHE_LIMIT)
            .map(|i| {
                let prefix = tmp.path().join(format!("env{i}"));
                conda_record(&prefix, "six", "six");
                prefix
            })
            .collect();
        let cached = |prefix: &Path| {
            cached_conda_owned_in(&cache, prefix, || conda_meta_stamp(prefix), || parse(prefix, &parses))
        };
        for prefix in &prefixes {
            assert_eq!(cached(prefix).get("six").map(String::as_str), Some("six"));
        }
        assert_eq!(parses.get(), CONDA_OWNED_CACHE_LIMIT + 1);
        // The cache was cleared when full: the first prefix is read again.
        assert_eq!(cached(&prefixes[0]).get("six").map(String::as_str), Some("six"));
        assert_eq!(parses.get(), CONDA_OWNED_CACHE_LIMIT + 2);
        // The last prefix is still cached.
        assert_eq!(cached(prefixes.last().unwrap()).get("six").map(String::as_str), Some("six"));
        assert_eq!(parses.get(), CONDA_OWNED_CACHE_LIMIT + 2);
    }
}

#[cfg(test)]
mod package_cache_tests {
    use super::*;
    use std::cell::Cell;

    /// A fake virtualenv at `<tmp>/venv` with an interpreter, `pyvenv.cfg` and `site-packages`.
    fn fake_venv(tmp: &Path) -> (PathBuf, PathBuf, PathBuf) {
        let home = tmp.join("venv");
        let python = home.join(bin_dir()).join(exe("python"));
        std::fs::create_dir_all(python.parent().unwrap()).unwrap();
        std::fs::write(&python, "").unwrap();
        std::fs::write(home.join("pyvenv.cfg"), format!("home = {}\n", tmp.join("base").display())).unwrap();
        let site = home.join("Lib").join("site-packages");
        std::fs::create_dir_all(&site).unwrap();
        (home, python, site)
    }

    fn package(version: &str, latest: Option<&str>) -> Vec<PythonPackage> {
        vec![PythonPackage {
            name: "requests".into(),
            version: version.into(),
            latest_version: latest.map(str::to_owned),
        }]
    }

    fn counted(runs: &Cell<usize>, version: &str, latest: Option<&str>) -> IdeResult<Vec<PythonPackage>> {
        runs.set(runs.get() + 1);
        Ok(package(version, latest))
    }

    #[test]
    fn installed_packages_are_reused_until_its_virtualenv_or_site_packages_changes() {
        let tmp = tempfile::tempdir().unwrap();
        let (home, python, site) = fake_venv(tmp.path());
        let cache = Mutex::new(PackagesCache::new());
        let cancel = CancellationToken::new();
        let runs = Cell::new(0);

        let first = cached_list_packages_in(&cache, &python, &cancel, || counted(&runs, "2.31", None)).unwrap();
        assert_eq!(runs.get(), 1);
        assert_eq!(first[0].version, "2.31");
        // Same interpreter, virtualenv and site-packages: the cached list is returned.
        let reused = cached_list_packages_in(&cache, &python, &cancel, || counted(&runs, "9.9.9", None)).unwrap();
        assert_eq!(runs.get(), 1);
        assert_eq!(reused[0].version, "2.31");

        // Installing a package changes the site-packages folder's modification time.
        std::thread::sleep(Duration::from_millis(50));
        std::fs::create_dir(site.join("requests-2.32.dist-info")).unwrap();
        let installed = cached_list_packages_in(&cache, &python, &cancel, || counted(&runs, "2.32", None)).unwrap();
        assert_eq!(runs.get(), 2);
        assert_eq!(installed[0].version, "2.32");

        // Rewriting `pyvenv.cfg` with longer content changes the interpreter's fingerprint.
        let cfg = format!("home = {}\nversion_info = 3.12.1.final.0\n", tmp.path().join("base").display());
        std::fs::write(home.join("pyvenv.cfg"), cfg).unwrap();
        let changed = cached_list_packages_in(&cache, &python, &cancel, || counted(&runs, "2.33", None)).unwrap();
        assert_eq!(runs.get(), 3);
        assert_eq!(changed[0].version, "2.33");
    }

    #[test]
    fn failed_or_cancelled_package_lists_are_not_cached() {
        let tmp = tempfile::tempdir().unwrap();
        let (home, python, _site) = fake_venv(tmp.path());
        let cache = Mutex::new(PackagesCache::new());
        let cancel = CancellationToken::new();
        let runs = Cell::new(0);

        let failed = cached_list_packages_in(&cache, &python, &cancel, || {
            runs.set(runs.get() + 1);
            Err(IdeError::unavailable("pip failed"))
        });
        assert_eq!(failed.err().map(|e| e.kind), Some(ide_core::error::ErrorKind::Unavailable));
        assert_eq!(runs.get(), 1);
        let found = cached_list_packages_in(&cache, &python, &cancel, || counted(&runs, "2.31", None)).unwrap();
        assert_eq!(runs.get(), 2);
        assert_eq!(found[0].version, "2.31");

        // A cancelled request is not answered from the cache, nor cached itself.
        let cancelled = CancellationToken::new();
        cancelled.cancel();
        let result = cached_list_packages_in(&cache, &python, &cancelled, || counted(&runs, "9.9.9", None));
        assert_eq!(result.err().map(|e| e.kind), Some(ide_core::error::ErrorKind::Cancelled));
        assert_eq!(runs.get(), 2);

        // Invalidate the cached list, then cancel while the list is being read.
        let cfg = format!("home = {}\nversion_info = 3.12.1.final.0\n", tmp.path().join("base").display());
        std::fs::write(home.join("pyvenv.cfg"), cfg).unwrap();
        let stopping = CancellationToken::new();
        let result = cached_list_packages_in(&cache, &python, &stopping, || {
            runs.set(runs.get() + 1);
            stopping.cancel();
            Err(IdeError::cancelled())
        });
        assert_eq!(result.err().map(|e| e.kind), Some(ide_core::error::ErrorKind::Cancelled));
        assert_eq!(runs.get(), 3);
        let recovered =
            cached_list_packages_in(&cache, &python, &CancellationToken::new(), || counted(&runs, "2.32", None))
                .unwrap();
        assert_eq!(runs.get(), 4);
        assert_eq!(recovered[0].version, "2.32");
    }

    #[test]
    fn outdated_package_lists_bypass_the_cache() {
        let tmp = tempfile::tempdir().unwrap();
        let (_home, python, _site) = fake_venv(tmp.path());
        let cancel = CancellationToken::new();
        let runs = Cell::new(0);

        let installed = list_packages_cached(&python, false, &cancel, || counted(&runs, "2.31", None)).unwrap();
        assert_eq!(runs.get(), 1);
        assert_eq!(installed[0].latest_version, None);
        let reused = list_packages_cached(&python, false, &cancel, || counted(&runs, "9.9.9", None)).unwrap();
        assert_eq!(runs.get(), 1);
        assert_eq!(reused[0].version, "2.31");

        let outdated = list_packages_cached(&python, true, &cancel, || counted(&runs, "2.31", Some("2.32"))).unwrap();
        assert_eq!(runs.get(), 2);
        assert_eq!(outdated[0].latest_version.as_deref(), Some("2.32"));
        let again = list_packages_cached(&python, true, &cancel, || counted(&runs, "2.31", Some("2.33"))).unwrap();
        assert_eq!(runs.get(), 3);
        assert_eq!(again[0].latest_version.as_deref(), Some("2.33"));
        // The outdated answers did not replace the cached installed list.
        let still = list_packages_cached(&python, false, &cancel, || counted(&runs, "9.9.9", None)).unwrap();
        assert_eq!(runs.get(), 3);
        assert_eq!(still[0].version, "2.31");
        assert_eq!(still[0].latest_version, None);
    }

    #[test]
    fn shims_and_interpreters_without_metadata_are_asked_every_time() {
        let tmp = tempfile::tempdir().unwrap();
        let cache = Mutex::new(PackagesCache::new());
        let cancel = CancellationToken::new();
        let runs = Cell::new(0);

        // No metadata: the interpreter is gone.
        let gone = tmp.path().join("gone").join(exe("python"));
        cached_list_packages_in(&cache, &gone, &cancel, || counted(&runs, "1", None)).unwrap();
        cached_list_packages_in(&cache, &gone, &cancel, || counted(&runs, "2", None)).unwrap();
        assert_eq!(runs.get(), 2);

        // A version manager's shim runs whichever interpreter is currently selected.
        let shim = tmp.path().join("shims").join(exe("python"));
        std::fs::create_dir_all(shim.parent().unwrap()).unwrap();
        std::fs::write(&shim, "shim").unwrap();
        assert!(crate::discover::is_shim(&shim));
        cached_list_packages_in(&cache, &shim, &cancel, || counted(&runs, "3", None)).unwrap();
        cached_list_packages_in(&cache, &shim, &cancel, || counted(&runs, "4", None)).unwrap();
        assert_eq!(runs.get(), 4);
    }

    #[test]
    fn interpreters_that_see_other_folders_are_asked_every_time() {
        let tmp = tempfile::tempdir().unwrap();
        let cache = Mutex::new(PackagesCache::new());
        let cancel = CancellationToken::new();
        let runs = Cell::new(0);

        // A virtualenv that shares the system's packages, then an installation without a virtualenv.
        let (home, python, _site) = fake_venv(tmp.path());
        std::fs::write(home.join("pyvenv.cfg"), "home = /usr\ninclude-system-site-packages = true\n").unwrap();
        cached_list_packages_in(&cache, &python, &cancel, || counted(&runs, "1", None)).unwrap();
        cached_list_packages_in(&cache, &python, &cancel, || counted(&runs, "2", None)).unwrap();
        assert_eq!(runs.get(), 2);
        std::fs::remove_file(home.join("pyvenv.cfg")).unwrap();
        cached_list_packages_in(&cache, &python, &cancel, || counted(&runs, "3", None)).unwrap();
        cached_list_packages_in(&cache, &python, &cancel, || counted(&runs, "4", None)).unwrap();
        assert_eq!(runs.get(), 4);
    }

    #[test]
    fn the_package_cache_is_bounded() {
        let tmp = tempfile::tempdir().unwrap();
        let cache = Mutex::new(PackagesCache::new());
        let cancel = CancellationToken::new();
        let runs = Cell::new(0);
        let pythons: Vec<PathBuf> = (0..=PACKAGES_CACHE_LIMIT)
            .map(|i| {
                let dir = tmp.path().join(format!("venv{i}"));
                let (_, python, _) = fake_venv(&dir);
                python
            })
            .collect();
        for python in &pythons {
            cached_list_packages_in(&cache, python, &cancel, || counted(&runs, "1.0", None)).unwrap();
        }
        assert_eq!(runs.get(), PACKAGES_CACHE_LIMIT + 1);
        // The cache was cleared when full: the first interpreter is asked again.
        cached_list_packages_in(&cache, &pythons[0], &cancel, || counted(&runs, "1.0", None)).unwrap();
        assert_eq!(runs.get(), PACKAGES_CACHE_LIMIT + 2);
        // The last one is still cached.
        cached_list_packages_in(&cache, pythons.last().unwrap(), &cancel, || counted(&runs, "1.0", None)).unwrap();
        assert_eq!(runs.get(), PACKAGES_CACHE_LIMIT + 2);
    }

    /// A fake uv virtualenv at `<tmp>/venv`: `pyvenv.cfg` names the base with a fake `uv` there.
    fn fake_uv_venv(tmp: &Path) -> (PathBuf, PathBuf) {
        let base = tmp.join("base");
        let uv = base.join(bin_dir()).join(exe("uv"));
        std::fs::create_dir_all(uv.parent().unwrap()).unwrap();
        std::fs::write(&uv, "").unwrap();
        #[cfg(unix)]
        std::fs::set_permissions(&uv, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
        let home = tmp.join("venv");
        let python = home.join(bin_dir()).join(exe("python"));
        std::fs::create_dir_all(python.parent().unwrap()).unwrap();
        std::fs::write(&python, "").unwrap();
        // `pyvenv.cfg` names the scripts folder on Unix, the installation root on Windows.
        let scripts = if cfg!(windows) { base.clone() } else { base.join(bin_dir()) };
        std::fs::write(home.join("pyvenv.cfg"), format!("home = {}\nuv = 0.1.0\n", scripts.display())).unwrap();
        (home, python)
    }

    #[test]
    fn configured_index_is_reused_until_the_interpreter_or_config_changes() {
        let tmp = tempfile::tempdir().unwrap();
        let (home, python) = fake_uv_venv(tmp.path());
        let project = tmp.path().join("project");
        std::fs::create_dir_all(&project).unwrap();
        let config = project.join("uv.toml");
        std::fs::write(&config, "index-url = \"https://pypi.acme.dev/simple\"\n").unwrap();

        let installer = installer(&python).unwrap();
        assert!(matches!(&installer, Installer::Uv(_)));
        let cache = Mutex::new(IndexCache::new());
        let cancel = CancellationToken::new();
        let runs = Cell::new(0);
        let read = |url: &str| -> IdeResult<Option<String>> {
            runs.set(runs.get() + 1);
            Ok(Some(url.to_owned()))
        };

        let stamp = index_stamp(&python, Some(&project), &installer);
        let first =
            cached_configured_index_in(&cache, &python, &cancel, stamp, || read("https://pypi.acme.dev/simple"))
                .unwrap();
        assert_eq!(runs.get(), 1);
        assert_eq!(first.as_deref(), Some("https://pypi.acme.dev/simple"));

        // Same interpreter, project and configuration files: the cached answer, the read does not run.
        let stamp = index_stamp(&python, Some(&project), &installer);
        let reused =
            cached_configured_index_in(&cache, &python, &cancel, stamp, || read("https://pypi.other.example/simple"))
                .unwrap();
        assert_eq!(runs.get(), 1);
        assert_eq!(reused.as_deref(), Some("https://pypi.acme.dev/simple"));

        // Editing `uv.toml` changes its stamp, so the index is read again.
        std::fs::write(&config, "index-url = \"https://pypi.changed.example/simple\"\n").unwrap();
        let stamp = index_stamp(&python, Some(&project), &installer);
        let edited =
            cached_configured_index_in(&cache, &python, &cancel, stamp, || read("https://pypi.changed.example/simple"))
                .unwrap();
        assert_eq!(runs.get(), 2);
        assert_eq!(edited.as_deref(), Some("https://pypi.changed.example/simple"));

        // Rewriting `pyvenv.cfg` with longer content changes the interpreter's fingerprint.
        let cfg = format!("home = {}\nuv = 0.1.0\nversion_info = 3.12.1.final.0\n", tmp.path().join("base").display());
        std::fs::write(home.join("pyvenv.cfg"), cfg).unwrap();
        let stamp = index_stamp(&python, Some(&project), &installer);
        let changed =
            cached_configured_index_in(&cache, &python, &cancel, stamp, || read("https://pypi.new.example/simple"))
                .unwrap();
        assert_eq!(runs.get(), 3);
        assert_eq!(changed.as_deref(), Some("https://pypi.new.example/simple"));
    }

    #[test]
    fn failed_or_cancelled_configured_index_is_not_cached() {
        let tmp = tempfile::tempdir().unwrap();
        let (_home, python) = fake_uv_venv(tmp.path());
        let project = tmp.path().join("project");
        std::fs::create_dir_all(&project).unwrap();
        let installer = installer(&python).unwrap();
        let cache = Mutex::new(IndexCache::new());
        let cancel = CancellationToken::new();
        let runs = Cell::new(0);

        let stamp = index_stamp(&python, Some(&project), &installer);
        let failed = cached_configured_index_in(&cache, &python, &cancel, stamp, || {
            runs.set(runs.get() + 1);
            Err(IdeError::unavailable("pip failed"))
        });
        assert_eq!(failed.err().map(|e| e.kind), Some(ide_core::error::ErrorKind::Unavailable));
        assert_eq!(runs.get(), 1);
        let stamp = index_stamp(&python, Some(&project), &installer);
        let found = cached_configured_index_in(&cache, &python, &cancel, stamp, || {
            runs.set(runs.get() + 1);
            Ok(Some("https://pypi.acme.dev/simple".to_owned()))
        })
        .unwrap();
        assert_eq!(runs.get(), 2);
        assert_eq!(found.as_deref(), Some("https://pypi.acme.dev/simple"));

        let cancelled = CancellationToken::new();
        cancelled.cancel();
        let stamp = index_stamp(&python, Some(&project), &installer);
        let result = cached_configured_index_in(&cache, &python, &cancelled, stamp, || {
            runs.set(runs.get() + 1);
            Ok(Some("https://pypi.other.example/simple".to_owned()))
        });
        assert_eq!(result.err().map(|e| e.kind), Some(ide_core::error::ErrorKind::Cancelled));
        assert_eq!(runs.get(), 2);
    }

    #[test]
    fn configured_index_reads_uv_configuration() {
        // Environment overrides win over config files; a developer machine setting one is not this test's subject.
        let overridden = [
            "PIP_INDEX_URL",
            "PIP_EXTRA_INDEX_URL",
            "UV_INDEX_URL",
            "UV_EXTRA_INDEX_URL",
            "UV_DEFAULT_INDEX",
            "UV_INDEX",
        ];
        if overridden.iter().any(|key| std::env::var_os(key).is_some()) {
            return;
        }
        let tmp = tempfile::tempdir().unwrap();
        let (_home, python) = fake_uv_venv(tmp.path());
        let project = tmp.path().join("project");
        std::fs::create_dir_all(&project).unwrap();
        let config = project.join("uv.toml");
        let cancel = CancellationToken::new();
        std::fs::write(&config, "index-url = \"https://pypi.acme.dev/simple\"\n").unwrap();
        assert_eq!(
            configured_index(&python, Some(&project), &cancel).unwrap().as_deref(),
            Some("https://pypi.acme.dev/simple")
        );
        // Editing `uv.toml` invalidates the cached index.
        std::fs::write(&config, "index-url = \"https://pypi.changed.example/simple\"\n").unwrap();
        assert_eq!(
            configured_index(&python, Some(&project), &cancel).unwrap().as_deref(),
            Some("https://pypi.changed.example/simple")
        );
    }

    #[cfg(unix)]
    mod fake_pip_tests {
        use crate::python::{configured_index, list_packages};
        use crate::{bin_dir, exe};
        use ide_core::CancellationToken;
        use std::os::unix::fs::PermissionsExt;
        use std::path::Path;
        use std::time::Duration;

        fn write_python(python: &Path, script: &str) {
            std::fs::write(python, script).unwrap();
            std::fs::set_permissions(python, std::fs::Permissions::from_mode(0o755)).unwrap();
        }

        #[test]
        fn list_packages_reuses_a_fake_pips_list_until_the_site_or_interpreter_changes() {
            let tmp = tempfile::tempdir().unwrap();
            let home = tmp.path().join("venv");
            let python = home.join(bin_dir()).join(exe("python"));
            std::fs::create_dir_all(python.parent().unwrap()).unwrap();
            let site = home.join("Lib").join("site-packages");
            std::fs::create_dir_all(&site).unwrap();
            std::fs::write(home.join("pyvenv.cfg"), format!("home = {}\n", tmp.path().join("base").display())).unwrap();
            let log = tmp.path().join("pip.log");
            let state = tmp.path().join("packages.json");
            let slow = tmp.path().join("slow");
            let fail = tmp.path().join("fail");
            std::fs::write(&state, r#"[{"name":"requests","version":"2.31.0"}]"#).unwrap();
            let script = |extra: &str| {
                let text = format!(
                    "#!/bin/sh\nprintf '%s\\n' \"$*\" >> '{log}'\ncase \"$*\" in\n\
                     *--version*) echo 'pip 24.0' ;;\n\
                     *'list --format json --outdated'*)\n\
                       if [ -f '{slow}' ]; then exec sleep 30; fi\n\
                       echo '[{{\"name\":\"requests\",\"version\":\"2.31.0\",\"latest_version\":\"2.32.0\"}}]' ;;\n\
                     *'list --format json'*)\n\
                       if [ -f '{slow}' ]; then exec sleep 30; fi\n\
                       if [ -f '{fail}' ]; then echo 'pip failed' >&2; exit 1; fi\n\
                       cat '{state}' ;;\n\
                     esac\n{extra}\n",
                    log = log.display(),
                    slow = slow.display(),
                    fail = fail.display(),
                    state = state.display(),
                );
                write_python(&python, &text);
            };
            script("");
            let spawns = || std::fs::read_to_string(&log).unwrap_or_default().lines().count();
            let list_spawns = || {
                std::fs::read_to_string(&log)
                    .unwrap_or_default()
                    .lines()
                    .filter(|line| line.contains("list --format json"))
                    .count()
            };
            let cancel = CancellationToken::new();

            let first = list_packages(&python, false, &cancel).unwrap();
            assert_eq!(first[0].version, "2.31.0");
            assert_eq!(list_spawns(), 1);
            let after_first = spawns();
            // A second look within the cache window does not spawn pip at all.
            let reused = list_packages(&python, false, &cancel).unwrap();
            assert_eq!(reused[0].version, "2.31.0");
            assert_eq!(spawns(), after_first);

            // Installing a package changes the site-packages folder's modification time.
            std::thread::sleep(Duration::from_millis(50));
            std::fs::create_dir(site.join("requests-2.32.dist-info")).unwrap();
            std::fs::write(&state, r#"[{"name":"requests","version":"2.32.0"}]"#).unwrap();
            let installed = list_packages(&python, false, &cancel).unwrap();
            assert_eq!(installed[0].version, "2.32.0");
            assert_eq!(list_spawns(), 2);

            // Rewriting the interpreter with longer content changes its fingerprint.
            script("# upgraded");
            std::fs::write(&state, r#"[{"name":"requests","version":"2.33.0"}]"#).unwrap();
            let changed = list_packages(&python, false, &cancel).unwrap();
            assert_eq!(changed[0].version, "2.33.0");
            assert_eq!(list_spawns(), 3);

            // A failure is not cached: after it clears, the next request asks pip again.
            std::thread::sleep(Duration::from_millis(50));
            std::fs::create_dir(site.join("requests-2.33.dist-info")).unwrap();
            std::fs::write(&state, r#"[{"name":"requests","version":"2.34.0"}]"#).unwrap();
            std::fs::write(&fail, "").unwrap();
            assert!(list_packages(&python, false, &cancel).is_err());
            std::fs::remove_file(&fail).unwrap();
            let recovered = list_packages(&python, false, &cancel).unwrap();
            assert_eq!(recovered[0].version, "2.34.0");

            // A cancelled request is not cached either: the next request reads the list again.
            std::thread::sleep(Duration::from_millis(50));
            std::fs::create_dir(site.join("requests-2.34.dist-info")).unwrap();
            std::fs::write(&state, r#"[{"name":"requests","version":"2.35.0"}]"#).unwrap();
            std::fs::write(&slow, "").unwrap();
            let stopping = CancellationToken::new();
            let trigger = stopping.clone();
            let canceller = std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(100));
                trigger.cancel();
            });
            let cancelled = list_packages(&python, false, &stopping);
            canceller.join().unwrap();
            assert_eq!(cancelled.err().map(|e| e.kind), Some(ide_core::error::ErrorKind::Cancelled));
            std::fs::remove_file(&slow).unwrap();
            let after_cancel = list_packages(&python, false, &cancel).unwrap();
            assert_eq!(after_cancel[0].version, "2.35.0");

            // A token cancelled before the request is not answered from the cache, and spawns nothing.
            let pre = CancellationToken::new();
            pre.cancel();
            let before = spawns();
            let cancelled = list_packages(&python, false, &pre);
            assert_eq!(cancelled.err().map(|e| e.kind), Some(ide_core::error::ErrorKind::Cancelled));
            assert_eq!(spawns(), before);

            // `outdated` always asks pip, leaving the cached installed list as it was.
            let before_outdated = list_spawns();
            let outdated = list_packages(&python, true, &cancel).unwrap();
            assert_eq!(outdated[0].latest_version.as_deref(), Some("2.32.0"));
            assert_eq!(list_spawns(), before_outdated + 1);
            let outdated = list_packages(&python, true, &cancel).unwrap();
            assert_eq!(outdated[0].latest_version.as_deref(), Some("2.32.0"));
            assert_eq!(list_spawns(), before_outdated + 2);
            let still = list_packages(&python, false, &cancel).unwrap();
            assert_eq!(still[0].version, "2.35.0");
            assert_eq!(still[0].latest_version, None);
            assert_eq!(list_spawns(), before_outdated + 2);
        }

        #[test]
        fn configured_index_reuses_a_fake_pips_config_until_the_config_or_interpreter_changes() {
            if ["PIP_INDEX_URL", "PIP_EXTRA_INDEX_URL"].iter().any(|key| std::env::var_os(key).is_some()) {
                return;
            }
            let tmp = tempfile::tempdir().unwrap();
            let home = tmp.path().join("venv");
            let python = home.join(bin_dir()).join(exe("python"));
            std::fs::create_dir_all(python.parent().unwrap()).unwrap();
            std::fs::write(home.join("pyvenv.cfg"), format!("home = {}\n", tmp.path().join("base").display())).unwrap();
            let log = tmp.path().join("pip.log");
            let text = format!(
                "#!/bin/sh\nprintf '%s\\n' \"$*\" >> '{log}'\ncase \"$*\" in\n\
                 *--version*) echo 'pip 24.0' ;;\n\
                 *'config list'*)\n\
                   if [ -f '{home}/pip.conf' ]; then\n\
                     printf \"global.index-url='%s'\\n\" \"$(sed -n 's/^index-url *= *//p' '{home}/pip.conf')\"\n\
                   fi ;;\n\
                 esac\n",
                log = log.display(),
                home = home.display(),
            );
            write_python(&python, &text);
            std::fs::write(home.join("pip.conf"), "index-url = https://pypi.acme.dev/simple\n").unwrap();
            let cancel = CancellationToken::new();
            let configs = || {
                std::fs::read_to_string(&log)
                    .unwrap_or_default()
                    .lines()
                    .filter(|line| line.contains("config list"))
                    .count()
            };

            let first = configured_index(&python, None, &cancel).unwrap();
            assert_eq!(first.as_deref(), Some("https://pypi.acme.dev/simple"));
            assert_eq!(configs(), 1);
            let reused = configured_index(&python, None, &cancel).unwrap();
            assert_eq!(reused.as_deref(), Some("https://pypi.acme.dev/simple"));
            assert_eq!(configs(), 1, "the cached index does not run pip config again");

            std::fs::write(home.join("pip.conf"), "index-url = https://pypi.changed.example/simple\n").unwrap();
            let edited = configured_index(&python, None, &cancel).unwrap();
            assert_eq!(edited.as_deref(), Some("https://pypi.changed.example/simple"));
            assert_eq!(configs(), 2);

            let cfg = format!("home = {}\nversion_info = 3.12.1.final.0\n", tmp.path().join("base").display());
            std::fs::write(home.join("pyvenv.cfg"), cfg).unwrap();
            let changed = configured_index(&python, None, &cancel).unwrap();
            assert_eq!(changed.as_deref(), Some("https://pypi.changed.example/simple"));
            assert_eq!(configs(), 3);
        }
    }
}
