//! A Docker or Compose run target's Python as the project interpreter: snapshots of the
//! container's library folders for the language server (see `ide_sdk::container_python`).
//!
//! A snapshot runs the target's Python once in a new container (the image's entrypoint
//! and the service's dependencies skipped), then copies its `sys.path` folders out of
//! the stopped container with `docker cp`. Nothing is installed in the container.
//!
//! A WSL run target's snapshot only records its Python's `sys.path`: the folders are read
//! in place through `\\wsl.localhost\<distro>`.

use crate::Host;
use crate::project::Project;
use ide_command::command;
use ide_core::event::NotifyLevel;
use ide_core::remote_settings::{RunTarget, RunTargetKind};
use ide_core::settings::Settings;
use ide_core::{IdeError, IdeEvent, IdeResult, IpcPath, TaskId};
use ide_sdk::container_python::{self as snapshots, Snapshot};
use ide_sdk::python::PythonPackage;
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::Duration;

/// Building or pulling the image may come first.
const PROBE_TIMEOUT: Duration = Duration::from_secs(15 * 60);
const COPY_TIMEOUT: Duration = Duration::from_secs(10 * 60);
const QUICK: Duration = Duration::from_secs(30);
/// Starting the distribution may come first.
const WSL_TIMEOUT: Duration = Duration::from_secs(2 * 60);

/// The project interpreter when it is a run target's.
#[derive(Clone, Debug, serde::Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ContainerPython {
    /// The run target's id.
    pub target: String,
    /// Its name; empty when no run target has the id.
    pub name: String,
    /// The Python version of the snapshot in use; `None`: no snapshot yet.
    pub version: Option<String>,
    /// The image the snapshot was copied from; `None` for WSL.
    pub image: Option<String>,
    /// The interpreter's path in the container or distribution.
    pub executable: Option<String>,
    /// The copied library folders on this machine.
    pub folders: Vec<IpcPath>,
    /// Packages of the snapshot (read-only).
    pub packages: Vec<PythonPackage>,
    /// The IDE's local interpreter for the type checker: stub packages installed in it
    /// (`django-types`) take precedence over the snapshot's.
    pub stubs_python: Option<IpcPath>,
    /// A snapshot is being taken.
    pub updating: bool,
}

/// Where snapshots are kept, and the Docker connections the targets refer to.
#[derive(Clone)]
struct Dirs {
    data: PathBuf,
    /// `<local data>/container-python/`: `<project>/<target>/<image>/` and `neutral/`.
    cache: PathBuf,
}

impl Dirs {
    fn of(host: &Host) -> Self {
        Self::new(&host.data_dir, &host.local_data_dir)
    }

    fn new(data_dir: &Path, local_data_dir: &Path) -> Self {
        Self { data: data_dir.to_path_buf(), cache: local_data_dir.join("container-python") }
    }

    fn target(&self, root: &Path, target: &str) -> PathBuf {
        snapshots::target_dir(&self.cache.join(crate::project::project_key(root)), target)
    }
}

/// Target folders with a snapshot being taken.
static UPDATING: LazyLock<Mutex<HashSet<PathBuf>>> = LazyLock::new(Default::default);

fn updating(dir: &Path) -> bool {
    UPDATING.lock().unwrap_or_else(|e| e.into_inner()).contains(dir)
}

/// The snapshot in use for the project's interpreter, if it is a run target's.
fn current(dirs: &Dirs, root: &Path, settings: &Settings) -> Option<(PathBuf, Snapshot)> {
    let target = settings.languages.python.run_target()?;
    snapshots::current(&dirs.target(root, target))
}

pub(super) fn is_stubs_interpreter(local_data_dir: &Path, root: &Path, settings: &Settings, python: &Path) -> bool {
    matches_stubs_interpreter(&Dirs::new(local_data_dir, local_data_dir), root, settings, python)
}

fn matches_stubs_interpreter(dirs: &Dirs, root: &Path, settings: &Settings, python: &Path) -> bool {
    let Some((_, snapshot)) = current(dirs, root, settings) else { return false };
    let Some(home) = ide_sdk::venv_of(python) else { return false };
    if snapshot.neutral_python.as_deref() != Some(python) || home.parent() != Some(&dirs.cache.join("neutral")) {
        return false;
    }
    ide_core::canonicalize(&home)
        .ok()
        .zip(ide_core::canonicalize(&dirs.cache).ok())
        .is_some_and(|(home, cache)| home.parent() == Some(&cache.join("neutral")))
}

/// Language server configuration: basedpyright / pyright see the container's libraries.
pub(crate) fn configure_server(
    cfg: &mut ide_language::LanguageServerConfig,
    local_data_dir: &Path,
    root: &Path,
    settings: &Settings,
) {
    if settings.languages.python.run_target().is_none() {
        return;
    }
    let current = current(&Dirs::new(local_data_dir, local_data_dir), root, settings);
    snapshots::configure_server(cfg, current.as_ref().map(|(d, s)| (d.as_path(), s)));
}

/// The folder of `target`'s snapshots, when `target` is the project interpreter's
/// (no file is read: [`snapshots::current`] reads it).
pub(crate) fn snapshots_of(host: &Host, root: &Path, settings: &Settings, target: &str) -> Option<PathBuf> {
    (settings.languages.python.run_target() == Some(target)).then(|| Dirs::of(host).target(root, target))
}

/// External Libraries: the snapshot's folders, named after the run target.
pub(crate) fn library_group(host: &Host, root: &Path, settings: &Settings) -> Option<ide_sdk::libraries::LibraryGroup> {
    let target = settings.languages.python.run_target()?;
    let (dir, snapshot) = current(&Dirs::of(host), root, settings)?;
    let name = settings.run_targets.iter().find(|t| t.id == target).map_or(target, |t| t.name.as_str());
    snapshots::library_group(name, &dir, &snapshot)
}

/// The project interpreter when it is a Docker or Compose run target's, with its snapshot.
/// Off the calling thread: a WSL interpreter's packages are read over `\\wsl.localhost`.
#[command(trust = trusted)]
pub async fn sdk_container_python(host: &Host, window: &str) -> IdeResult<Option<ContainerPython>> {
    host.require_trust(window)?;
    let project = host.project(window)?;
    let (dirs, root, settings) = (Dirs::of(host), project.root.clone(), project.settings.effective());
    host.blocking(move || Ok(describe(&dirs, &root, &settings))).await
}

fn describe(dirs: &Dirs, root: &Path, settings: &Settings) -> Option<ContainerPython> {
    let target = settings.languages.python.run_target()?;
    let name = settings.run_targets.iter().find(|t| t.id == target).map(|t| t.name.clone()).unwrap_or_default();
    let dir = dirs.target(root, target);
    let mut out = ContainerPython {
        target: target.to_owned(),
        name,
        version: None,
        image: None,
        executable: None,
        folders: Vec::new(),
        packages: Vec::new(),
        stubs_python: None,
        updating: updating(&dir),
    };
    if let Some((dir, snapshot)) = snapshots::current(&dir) {
        out.folders = snapshots::local_folders(&dir, &snapshot).into_iter().map(Into::into).collect();
        out.packages = snapshots::packages(&dir, &snapshot);
        out.version = Some(snapshot.probe.version);
        out.executable = Some(snapshot.probe.executable);
        out.stubs_python = snapshot.neutral_python.filter(|p| p.is_file()).map(Into::into);
        out.image = snapshot.distro.is_none().then_some(snapshot.image);
    }
    Some(out)
}

/// Copies the container's Python libraries again (after the image changed).
#[command(trust = trusted)]
pub async fn sdk_container_python_refresh(host: &Host, window: &str) -> IdeResult<Option<ContainerPython>> {
    // A new snapshot even of an image that has one already; the language servers then pick it up.
    host.require_trust(window)?;
    let project = host.project(window)?;
    update(Dirs::of(host), &project, true).await?;
    let (dirs, root, settings) = (Dirs::of(host), project.root.clone(), project.settings.effective());
    host.blocking(move || Ok(describe(&dirs, &root, &settings))).await
}

/// Takes a snapshot when the project interpreter is a run target's and the current image
/// has none yet (a new choice, a rebuilt image), in the background. Errors are notified.
pub(crate) fn ensure(host: &Host, project: &Arc<Project>) {
    if !project.is_trusted() || project.settings.effective().languages.python.run_target().is_none() {
        return;
    }
    let (dirs, project) = (Dirs::of(host), project.clone());
    let settings = project.settings.effective();
    let wsl = settings
        .languages
        .python
        .run_target()
        .and_then(|id| settings.run_targets.iter().find(|t| t.id == id))
        .is_some_and(|t| t.kind == RunTargetKind::Wsl);
    let title =
        if wsl { "Cannot read the WSL Python's libraries" } else { "Cannot copy the container's Python libraries" };
    host.runtime.spawn(async move {
        if let Err(e) = update(dirs, &project, false).await
            && e.kind != ide_core::error::ErrorKind::Cancelled
        {
            project.sink.emit(IdeEvent::Notify {
                level: NotifyLevel::Warning,
                title: title.into(),
                body: Some(e.message),
            });
        }
    });
}

async fn update(dirs: Dirs, project: &Arc<Project>, force: bool) -> IdeResult<()> {
    let settings = project.settings.effective();
    let Some(id) = settings.languages.python.run_target() else { return Ok(()) };
    let target = ide_remote::service::run_target(&settings, id)?;
    if target.kind == RunTargetKind::Ssh {
        return Err(IdeError::invalid(format!(
            "Run target '{}' is an SSH host: only a Docker, Compose or WSL run target can be the project interpreter",
            target.name
        )));
    }
    let dir = dirs.target(&project.root, id);
    if !UPDATING.lock().unwrap_or_else(|e| e.into_inner()).insert(dir.clone()) {
        return Ok(());
    }
    let _done = Updating(dir.clone());
    let endpoint = match target.kind {
        RunTargetKind::Wsl => None,
        _ => Some(crate::ops::run::container::endpoint(&dirs.data, &target)?),
    };
    let task = TaskId::next();
    let title = format!("Python libraries of {}", target.name);
    let (root, sink) = (project.root.clone(), project.sink.clone());
    let progress = move |message: &str, done: bool| {
        sink.emit(IdeEvent::Task {
            id: task,
            title: title.clone(),
            message: Some(message.to_owned()),
            fraction: None,
            done,
            cancellable: false,
        })
    };
    let report = progress.clone();
    let result = tokio::task::spawn_blocking(move || {
        let report = |message: &str| report(message, false);
        match endpoint {
            Some(endpoint) => take(&endpoint, &root, &target, &dir, &dirs.cache, force, &report),
            None => take_wsl(&root, &target, &dir, &dirs.cache, &report),
        }
    })
    .await
    .map_err(|e| IdeError::internal(e.to_string()))
    .and_then(|r| r);
    progress(if result.is_ok() { "Done" } else { "Failed" }, true);
    if result? {
        project.lsp.reconfigure().await;
    }
    Ok(())
}

struct Updating(PathBuf);

impl Drop for Updating {
    fn drop(&mut self) {
        UPDATING.lock().unwrap_or_else(|e| e.into_inner()).remove(&self.0);
    }
}

/// Removes the probe container, also when copying failed.
struct Container<'a> {
    endpoint: &'a ide_docker::DockerEndpoint,
    name: String,
}

impl Drop for Container<'_> {
    fn drop(&mut self) {
        let args = ["rm", "--force", "--volumes", &self.name].map(String::from);
        if let Err(e) = ide_docker::cli(self.endpoint, None, &args, QUICK, None) {
            tracing::warn!("cannot remove container {}: {}", self.name, e.message);
        }
    }
}

/// Takes the snapshot in `target_dir` and makes it the one in use; `false` when the image
/// had one already and it is in use (unless `force`).
fn take(
    endpoint: &ide_docker::DockerEndpoint,
    root: &Path,
    target: &RunTarget,
    target_dir: &Path,
    cache: &Path,
    force: bool,
    progress: &dyn Fn(&str),
) -> IdeResult<bool> {
    crate::ops::run::container::require_local(endpoint, target)?;
    let container_root = crate::ops::run::container::container_root(endpoint, root, target)?;
    let name = format!("openidea-python-{}", unique());
    let args = ide_remote::docker::python_probe_args(target, root, &name, snapshots::PROBE)?;
    progress("Starting the container's Python");
    let container = Container { endpoint, name };
    let out = ide_docker::cli(endpoint, Some(root), &args, PROBE_TIMEOUT, None);
    let probe = snapshots::parse_probe(&out?)?;
    let inspect = ["inspect".into(), "--format".into(), "{{.Image}}".into(), container.name.clone()];
    let image = ide_docker::cli(endpoint, None, &inspect, QUICK, None)?.trim().to_owned();
    if image.is_empty() {
        return Err(IdeError::internal(format!("docker inspect printed no image for {}", container.name)));
    }
    let dir = target_dir.join(snapshots::dir_name(&image));
    let before = snapshots::current(target_dir).map(|(_, s)| s.image);
    if !force && snapshots::read(&dir).is_some() {
        snapshots::make_current(target_dir, &image)?;
        return Ok(before.as_deref() != Some(image.as_str()));
    }
    let partial = target_dir.join(format!("{}.partial", snapshots::dir_name(&image)));
    if partial.exists() {
        std::fs::remove_dir_all(&partial)?;
    }
    std::fs::create_dir_all(&partial)?;
    let mut folders = Vec::new();
    for folder in snapshots::folders_to_copy(&probe, &container_root) {
        progress(&format!("Copying {folder}"));
        let local = snapshots::local_folder(&partial, &folder);
        let Some(parent) = local.parent() else { continue };
        std::fs::create_dir_all(parent)?;
        // Into an existing folder: `docker cp` puts the source folder in it under its own name.
        let args = ["cp".into(), format!("{}:{folder}", container.name), format!("{}/", parent.to_string_lossy())];
        match ide_docker::cli(endpoint, None, &args, COPY_TIMEOUT, None) {
            Ok(_) => folders.push(folder),
            Err(e) => tracing::warn!("cannot copy {folder} from {}: {}", container.name, e.message),
        }
    }
    drop(container);
    progress("Preparing the language server's interpreter");
    let snapshot = Snapshot {
        neutral_python: snapshots::neutral_python(cache, &probe.version),
        image: image.clone(),
        probe,
        folders,
        distro: None,
    };
    snapshots::write(&partial, &snapshot)?;
    if dir.exists() {
        std::fs::remove_dir_all(&dir)?;
    }
    std::fs::rename(&partial, &dir)?;
    snapshots::make_current(target_dir, &image)?;
    Ok(true)
}

/// Records where the WSL target's Python finds its libraries and makes that the snapshot in
/// use; `false` when nothing changed. Nothing is copied, so packages installed later show up.
fn take_wsl(
    root: &Path,
    target: &RunTarget,
    target_dir: &Path,
    cache: &Path,
    progress: &dyn Fn(&str),
) -> IdeResult<bool> {
    if !cfg!(windows) {
        return Err(IdeError::unavailable(format!(
            "Run target '{}' is a WSL distribution: WSL needs Windows",
            target.name
        )));
    }
    let linux_root = ide_remote::wsl::project_root(target, root)?;
    let distro = target.distro.trim();
    progress("Starting the WSL Python");
    let out = ide_core::wsl::exec(distro, &[ide_remote::wsl::python(target), "-c", snapshots::PROBE], WSL_TIMEOUT)?;
    let probe = snapshots::parse_probe(&out)?;
    let id = format!("wsl-{}-{}", probe.executable, probe.version);
    let snapshot = Snapshot {
        image: id.clone(),
        folders: wsl_folders(&probe, &linux_root),
        neutral_python: snapshots::neutral_python(cache, &probe.version),
        distro: Some(distro.to_owned()),
        probe,
    };
    // What the language server is given: the probe's other details (its raw `sys.path` order,
    // say) are kept in the snapshot but don't restart it.
    let libraries = |s: &Snapshot| (s.image.clone(), s.folders.clone(), s.neutral_python.clone(), s.distro.clone());
    let changed = snapshots::current(target_dir).map(|(_, s)| libraries(&s)) != Some(libraries(&snapshot));
    let dir = target_dir.join(snapshots::dir_name(&id));
    std::fs::create_dir_all(&dir)?;
    snapshots::write(&dir, &snapshot)?;
    snapshots::make_current(target_dir, &id)?;
    Ok(changed)
}

/// The library folders of a WSL Python: as a container's, plus a virtualenv's in the project
/// (`.venv/lib/python3.12/site-packages`), which a container mount would hold anyway.
fn wsl_folders(probe: &snapshots::Probe, linux_root: &str) -> Vec<String> {
    let root = linux_root.trim_end_matches('/');
    let in_project = |f: &str| root.is_empty() || f == root || f.starts_with(&format!("{root}/"));
    let packages = |f: &str| f.split('/').any(|c| c == "site-packages" || c == "dist-packages");
    snapshots::folders_to_copy(probe, "").into_iter().filter(|f| !in_project(f) || packages(f)).collect()
}

/// The Pythons found in a WSL distribution, for Add Python Interpreter: the ones on its
/// `PATH`, in `/usr/bin` and `/usr/local/bin`, pyenv's, and the project's virtualenv. Empty off Windows.
#[command(trust = trusted)]
pub async fn sdk_wsl_pythons(host: &Host, window: &str, distro: String) -> IdeResult<Vec<String>> {
    host.require_trust(window)?;
    if !cfg!(windows) {
        return Ok(Vec::new());
    }
    let root = host.project(window)?.root.clone();
    host.blocking(move || {
        let distro = distro.trim();
        let linux_root = ide_core::wsl::linux_path(&root, distro).unwrap_or_default();
        let script = ["sh", "-c", ide_remote::wsl::FIND_PYTHONS, "sh", &linux_root];
        Ok(ide_remote::wsl::parse_pythons(&ide_core::wsl::exec(distro, &script, WSL_TIMEOUT)?))
    })
    .await
}

/// Distinguishes probe containers.
fn unique() -> String {
    use std::sync::atomic::{AtomicU32, Ordering};
    static COUNT: AtomicU32 = AtomicU32::new(0);
    let secs = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_secs());
    format!("{:x}-{}-{}", secs & 0xff_ffff, std::process::id(), COUNT.fetch_add(1, Ordering::Relaxed))
}

#[cfg(test)]
mod describe_tests {
    use super::*;

    #[test]
    fn reports_the_neutral_interpreter_that_takes_stub_packages() {
        let tmp = tempfile::tempdir().unwrap();
        let dirs = Dirs::new(tmp.path(), tmp.path());
        let root = tmp.path().join("project");
        let mut settings = Settings::default();
        settings.languages.python.interpreter = "target:web".into();
        let target = dirs.target(&root, "web");
        assert_eq!(describe(&dirs, &root, &settings).unwrap().stubs_python, None, "no snapshot yet");

        let home = dirs.cache.join("neutral").join("default");
        let python = home.join("bin").join("python");
        std::fs::create_dir_all(python.parent().unwrap()).unwrap();
        std::fs::write(&python, "").unwrap();
        std::fs::write(home.join("pyvenv.cfg"), "").unwrap();
        let dir = target.join(snapshots::dir_name("sha256:abc"));
        std::fs::create_dir_all(&dir).unwrap();
        let snapshot =
            Snapshot { image: "sha256:abc".into(), neutral_python: Some(python.clone()), ..Snapshot::default() };
        snapshots::write(&dir, &snapshot).unwrap();
        snapshots::make_current(&target, "sha256:abc").unwrap();

        assert!(matches_stubs_interpreter(&dirs, &root, &settings, &python));
        let other = dirs.cache.join("neutral").join("other");
        std::fs::create_dir_all(other.join("bin")).unwrap();
        std::fs::write(other.join("pyvenv.cfg"), "").unwrap();
        assert!(!matches_stubs_interpreter(&dirs, &root, &settings, &other.join("bin/python")));
        let wrong_venv = target.join("outside");
        std::fs::create_dir_all(wrong_venv.join("bin")).unwrap();
        std::fs::write(wrong_venv.join("pyvenv.cfg"), "").unwrap();
        let wrong_python = wrong_venv.join("bin/python");
        snapshots::write(&dir, &Snapshot { neutral_python: Some(wrong_python.clone()), ..snapshot.clone() }).unwrap();
        assert!(!matches_stubs_interpreter(&dirs, &root, &settings, &wrong_python));
        snapshots::write(&dir, &snapshot).unwrap();
        let described = describe(&dirs, &root, &settings).unwrap();
        assert_eq!(described.stubs_python, Some(python.into()));
    }
}

#[cfg(test)]
mod wsl_tests {
    #[test]
    fn a_virtualenv_in_the_project_is_read_and_its_sources_are_not() {
        let probe = super::snapshots::Probe {
            version: "3.12.3".into(),
            executable: "/mnt/c/p/.venv/bin/python".into(),
            stdlib: vec![Some("/usr/lib/python3.12".into())],
            path: ["/mnt/c/p/src", "/usr/lib/python3.12", "/mnt/c/p/.venv/lib/python3.12/site-packages", "/opt/extra"]
                .map(String::from)
                .to_vec(),
        };
        assert_eq!(
            super::wsl_folders(&probe, "/mnt/c/p"),
            ["/mnt/c/p/.venv/lib/python3.12/site-packages", "/opt/extra"]
        );
    }
}

ide_command::domain!(sdk_container_python: sdk_container_python, sdk_container_python_refresh, sdk_wsl_pythons);
