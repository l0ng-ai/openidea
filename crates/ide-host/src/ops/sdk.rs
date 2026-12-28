//! Interpreters / toolchains (`ide-sdk`): discovery, Python virtualenvs and packages.
use super::{blocking, blocking_value, join_error};
use crate::Host;
use crate::ops::Channel;
use ide_command::command;

use ide_core::{IdeError, IdeResult, RequestId};
use ide_sdk::dotnet::DotnetStatus;
use ide_sdk::python::PythonPackage;
use ide_sdk::{Sdk, SdkKind};
use std::collections::HashMap;
use std::hash::{Hash, Hasher};
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};

pub mod container_php;
pub mod container_python;
pub use container_php::{ContainerPhp, sdk_container_php};
pub use container_python::{ContainerPython, sdk_container_python, sdk_container_python_refresh, sdk_wsl_pythons};

/// Executables found for "run this file", and where single files are compiled to.
#[derive(Clone, Debug, serde::Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct LocatedTools {
    pub tools: Vec<ide_sdk::locate::LocatedTool>,
    pub compile_dir: ide_core::IpcPath,
    /// macOS SDK for `clang -isysroot`; absent off macOS or when no SDK is installed.
    pub macos_sysroot: Option<ide_core::IpcPath>,
}

/// An interpreter another project uses: the project root and the SDK itself.
#[derive(Clone, Debug, serde::Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ProjectInterpreter {
    pub project: ide_core::IpcPath,
    pub sdk: Sdk,
}

/// How long a detected SDK list is reused before discovery runs again. Kept short so a newly
/// created environment (in another folder or on `PATH`) shows up promptly.
const SDK_DETECT_TTL: Duration = Duration::from_secs(5);

/// Most cached lists kept before expired ones are swept on the next insert.
const SDK_DETECT_CAP: usize = 64;

/// Everything [`ide_sdk::detect`] and the configured / registered interpreter merge depend on.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct SdkDetectKey {
    kind: SdkKind,
    root: Option<PathBuf>,
    /// The project's resolved interpreter (configured or project virtualenv), merged into the list.
    current: Option<PathBuf>,
    /// User-registered interpreters of `kind`, in order.
    registered: Vec<PathBuf>,
    /// Environment fingerprint (see [`sdk_detect_env_fingerprint`]).
    env: u64,
}

type SdkDetectCache = HashMap<SdkDetectKey, (Instant, Vec<Sdk>)>;

static SDK_DETECT_CACHE: LazyLock<Mutex<SdkDetectCache>> = LazyLock::new(|| Mutex::new(HashMap::new()));

/// Drops every cached [`sdk_detect`] list, so the next call runs discovery again.
pub(crate) fn invalidate_sdk_detect_cache() {
    sdk_detect_cache_clear(&SDK_DETECT_CACHE);
}

fn sdk_detect_cache_clear(cache: &Mutex<SdkDetectCache>) {
    cache.lock().unwrap_or_else(|e| e.into_inner()).clear();
}

fn sdk_detect_cache_get(cache: &Mutex<SdkDetectCache>, now: Instant, key: &SdkDetectKey) -> Option<Vec<Sdk>> {
    let guard = cache.lock().unwrap_or_else(|e| e.into_inner());
    let (at, sdks) = guard.get(key)?;
    (now.saturating_duration_since(*at) < SDK_DETECT_TTL).then(|| sdks.clone())
}

fn sdk_detect_cache_put(cache: &Mutex<SdkDetectCache>, now: Instant, key: SdkDetectKey, sdks: Vec<Sdk>) {
    let mut guard = cache.lock().unwrap_or_else(|e| e.into_inner());
    if guard.len() >= SDK_DETECT_CAP {
        guard.retain(|_, (at, _)| now.saturating_duration_since(*at) < SDK_DETECT_TTL);
        if guard.len() >= SDK_DETECT_CAP {
            guard.clear();
        }
    }
    guard.insert(key, (now, sdks));
}

/// Runs `detect` unless `key` has a fresh cached answer. Failures are not cached.
fn sdk_detect_cached(
    cache: &Mutex<SdkDetectCache>,
    key: SdkDetectKey,
    detect: impl FnOnce() -> IdeResult<Vec<Sdk>>,
) -> IdeResult<Vec<Sdk>> {
    if let Some(sdks) = sdk_detect_cache_get(cache, Instant::now(), &key) {
        return Ok(sdks);
    }
    let sdks = detect()?;
    sdk_detect_cache_put(cache, Instant::now(), key, sdks.clone());
    Ok(sdks)
}

/// Environment variables SDK discovery reads; `PATH` is also hashed as the resolved search path.
const SDK_DETECT_ENV_VARS: &[&str] = &[
    "HOME",
    "USERPROFILE",
    "PATH",
    "PATHEXT",
    "VIRTUAL_ENV",
    "PYENV_ROOT",
    "CONDA_PREFIX",
    "CONDA_EXE",
    "WORKON_HOME",
    "XDG_DATA_HOME",
    "XDG_CACHE_HOME",
    "PIPENV_CUSTOM_VENV_NAME",
    "POETRY_CACHE_DIR",
    "POETRY_VIRTUALENVS_PATH",
    "HATCH_DATA_DIR",
    "HATCH_ENV_TYPE_VIRTUAL_PATH",
    "UV_PYTHON_INSTALL_DIR",
    "APPDATA",
    "LOCALAPPDATA",
    "ProgramData",
    "ProgramFiles",
    "ProgramFiles(x86)",
    "ProgramW6432",
    "SystemDrive",
    "MISE_DATA_DIR",
    "MISE_CONFIG_DIR",
    "MISE_GLOBAL_CONFIG_FILE",
    "ASDF_DATA_DIR",
    "XDG_CONFIG_HOME",
    "VFOX_HOME",
    "RBENV_ROOT",
    "rvm_path",
    "NVM_HOME",
    "NVM_SYMLINK",
    "RUSTUP_HOME",
    "JAVA_HOME",
    "MAVEN_HOME",
    "M2_HOME",
    "GRADLE_USER_HOME",
    "MVND_HOME",
    "GOFLAGS",
    "COMSPEC",
];

/// Fingerprint of the environment discovery reads, so Reload Environment or a changed `PATH`
/// does not serve a stale list.
fn sdk_detect_env_fingerprint() -> u64 {
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    for &key in SDK_DETECT_ENV_VARS {
        key.hash(&mut hasher);
        match ide_core::process::host_var_os(key) {
            Some(value) => {
                true.hash(&mut hasher);
                value.as_os_str().as_encoded_bytes().hash(&mut hasher);
            }
            None => false.hash(&mut hasher),
        }
    }
    ide_core::tool_path::search_path().as_os_str().as_encoded_bytes().hash(&mut hasher);
    hasher.finish()
}

/// Installed interpreters / toolchains of `kind`; project-local ones first.
#[command(trust = outside_restricted)]
pub async fn sdk_detect(host: &Host, window: &str, kind: SdkKind) -> IdeResult<Vec<Sdk>> {
    host.require_trust_if_project(window)?;
    let project = host.project(window).ok();
    if kind == SdkKind::Jdk {
        host.apply_added_jdks();
    }
    let root = project.as_ref().map(|p| p.root.clone());
    // The interpreter the project uses is a choice even where detection doesn't look (a
    // virtualenv in a subfolder, one picked by path), so it shows by name and version.
    let current = match (&project, kind) {
        (Some(p), SdkKind::Python) => ide_sdk::apply::python_interpreter(&p.root, &p.settings.effective()),
        _ => None,
    };
    // Explicitly added interpreters belong to the user, not to the project being opened.
    // Include them in discovery for every selector, even after a different interpreter is chosen.
    let mut languages = host.global_settings.effective().languages;
    let registered: Vec<String> = match kind {
        SdkKind::Python => languages.python.interpreters,
        SdkKind::Jdk => Vec::new(), // Already included via apply_added_jdks.
        _ => serde_json::json!(kind).as_str().and_then(|key| languages.sdks.remove(key)).unwrap_or_default(),
    };
    let registered: Vec<PathBuf> =
        registered.into_iter().map(PathBuf::from).filter(|path| path.is_absolute()).collect();
    blocking(move || {
        let key = SdkDetectKey {
            kind,
            root: root.clone(),
            current: current.clone(),
            registered: registered.clone(),
            env: sdk_detect_env_fingerprint(),
        };
        let detect = || {
            let mut sdks = ide_sdk::detect(kind, root.as_deref());
            for path in current.into_iter().chain(registered) {
                if !sdks.iter().any(|s| *s.path == *path)
                    && let Some(sdk) = ide_sdk::inspect_sdk(kind, &path, root.as_deref())
                    && !sdks.iter().any(|s| s.path == sdk.path)
                {
                    sdks.push(sdk);
                }
            }
            Ok(sdks)
        };
        // Only Python's run dialogs ask again and again. The other kinds are listed right after a
        // toolchain was downloaded or removed, which a remembered list would not show.
        if kind == SdkKind::Python { sdk_detect_cached(&SDK_DETECT_CACHE, key, detect) } else { detect() }
    })
    .await
}

#[cfg(test)]
mod sdk_detect_cache_tests {
    use super::*;
    use crate::HostConfig;
    use std::path::Path;
    use std::sync::atomic::{AtomicUsize, Ordering};

    fn fake_venv(root: &Path, name: &str) -> PathBuf {
        let venv = root.join(name);
        let (bin, exe) = if cfg!(windows) { ("Scripts", "python.exe") } else { ("bin", "python") };
        let python = venv.join(bin).join(exe);
        std::fs::create_dir_all(python.parent().unwrap()).unwrap();
        std::fs::write(venv.join("pyvenv.cfg"), "home = /usr/bin\nversion = 3.12.1\n").unwrap();
        std::fs::write(&python, "").unwrap();
        python
    }

    fn detect_key(kind: SdkKind, root: Option<PathBuf>, registered: Vec<PathBuf>) -> SdkDetectKey {
        SdkDetectKey { kind, root, current: None, registered, env: 7 }
    }

    fn sdk(path: &str) -> Sdk {
        Sdk {
            path: path.into(),
            name: "Python 3.12".into(),
            version: Some("3.12.1".into()),
            source: "venv".into(),
            home: None,
            extra: None,
        }
    }

    #[test]
    fn cache_reuses_a_result_within_the_ttl_and_separates_keys() {
        let cache: Mutex<SdkDetectCache> = Mutex::new(HashMap::new());
        let calls = AtomicUsize::new(0);
        let detect = |result: Vec<Sdk>| -> IdeResult<Vec<Sdk>> {
            calls.fetch_add(1, Ordering::Relaxed);
            Ok(result)
        };
        let first = detect_key(SdkKind::Python, Some(PathBuf::from("/work/app")), Vec::new());
        let cached = sdk("/work/app/.venv/bin/python");
        assert_eq!(
            sdk_detect_cached(&cache, first.clone(), || detect(vec![cached.clone()])).unwrap(),
            vec![cached.clone()]
        );
        assert_eq!(sdk_detect_cached(&cache, first, || detect(vec![sdk("/other")])).unwrap(), vec![cached]);
        assert_eq!(calls.load(Ordering::Relaxed), 1);

        // Another registered interpreter (or root or kind) is another entry.
        let other = detect_key(SdkKind::Python, Some(PathBuf::from("/work/app")), vec![PathBuf::from("/opt/python")]);
        assert_eq!(
            sdk_detect_cached(&cache, other, || detect(vec![sdk("/opt/python")])).unwrap(),
            vec![sdk("/opt/python")]
        );
        assert_eq!(calls.load(Ordering::Relaxed), 2);

        // Past the TTL the list is detected again; clearing drops it at once.
        let now = Instant::now();
        let node_key = detect_key(SdkKind::Node, None, Vec::new());
        sdk_detect_cache_put(&cache, now, node_key.clone(), vec![sdk("/node")]);
        assert!(sdk_detect_cache_get(&cache, now + Duration::from_millis(500), &node_key).is_some());
        assert!(sdk_detect_cache_get(&cache, now + SDK_DETECT_TTL, &node_key).is_none());
        sdk_detect_cache_clear(&cache);
        assert!(sdk_detect_cache_get(&cache, now, &node_key).is_none());
    }

    fn attempt(calls: &AtomicUsize) -> IdeResult<Vec<Sdk>> {
        if calls.fetch_add(1, Ordering::Relaxed) == 0 {
            Err(IdeError::invalid("detection failed"))
        } else {
            Ok(vec![sdk("/python")])
        }
    }

    #[test]
    fn cache_does_not_keep_a_failed_detection() {
        let cache: Mutex<SdkDetectCache> = Mutex::new(HashMap::new());
        let calls = AtomicUsize::new(0);
        let key = detect_key(SdkKind::Python, None, Vec::new());
        assert!(sdk_detect_cached(&cache, key.clone(), || attempt(&calls)).is_err());
        assert_eq!(sdk_detect_cached(&cache, key.clone(), || attempt(&calls)).unwrap(), vec![sdk("/python")]);
        // The success is cached now.
        assert_eq!(sdk_detect_cached(&cache, key, || attempt(&calls)).unwrap(), vec![sdk("/python")]);
        assert_eq!(calls.load(Ordering::Relaxed), 2);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn sdk_detect_reuses_its_answer_until_settings_change() {
        let temp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(temp.path()).unwrap();
        let root = base.join("project");
        std::fs::create_dir(&root).unwrap();
        let venv = fake_venv(&root, ".venv");
        let host = Host::new(HostConfig { local_data_dir: base.join("local"), ..HostConfig::for_test(&base) });
        host.trust.decide(&root, true, false).unwrap();
        host.open_project("main", &root).unwrap();

        let first = sdk_detect(&host, "main", SdkKind::Python).await.unwrap();
        assert!(first.iter().any(|s| s.path.0 == venv), "{first:?}");

        // A new project environment would be detected now; the cached list is reused.
        let other = fake_venv(&root, "venv");
        let again = sdk_detect(&host, "main", SdkKind::Python).await.unwrap();
        assert_eq!(again, first);
        assert!(!again.iter().any(|s| s.path.0 == other), "{again:?}");

        // Registering an interpreter changes the key and runs detection again.
        let registered = fake_venv(&base, "registered");
        host.global_settings
            .set(ide_workspace::SettingsScope::Global, "languages.python.interpreters", serde_json::json!([registered]))
            .unwrap();
        let refreshed = sdk_detect(&host, "main", SdkKind::Python).await.unwrap();
        assert!(refreshed.iter().any(|s| s.path.0 == other), "{refreshed:?}");

        // Changing the project's interpreter setting does too.
        let third = fake_venv(&root, "env");
        let cached = sdk_detect(&host, "main", SdkKind::Python).await.unwrap();
        assert_eq!(cached, refreshed);
        assert!(!cached.iter().any(|s| s.path.0 == third), "{cached:?}");
        let configured = fake_venv(&root, ".venv-alt");
        let project = host.project("main").unwrap();
        project
            .settings
            .set(
                ide_workspace::SettingsScope::Project,
                "languages.python.interpreter",
                serde_json::to_value(&configured).unwrap(),
            )
            .unwrap();
        let detected = sdk_detect(&host, "main", SdkKind::Python).await.unwrap();
        assert!(detected.iter().any(|s| s.path.0 == third), "{detected:?}");
        host.close_project("main");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn sdk_detect_does_not_cache_a_failed_call() {
        let temp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(temp.path()).unwrap();
        let root = base.join("project");
        std::fs::create_dir(&root).unwrap();
        let venv = fake_venv(&root, ".venv");
        let host = Host::new(HostConfig { local_data_dir: base.join("local"), ..HostConfig::for_test(&base) });
        host.open_project("main", &root).unwrap();
        assert!(sdk_detect(&host, "main", SdkKind::Python).await.is_err());
        host.set_project_trust(&root, true, false).await.unwrap();
        let detected = sdk_detect(&host, "main", SdkKind::Python).await.unwrap();
        assert!(detected.iter().any(|s| s.path.0 == venv), "{detected:?}");
        host.close_project("main");
    }
}

/// Inspect a path chosen in the SDK dialog before applying settings.
#[command(trust = outside_restricted)]
pub async fn sdk_inspect(host: &Host, window: &str, kind: SdkKind, path: PathBuf) -> IdeResult<Option<Sdk>> {
    host.require_trust_if_project(window)?;
    let root = host.project(window).ok().map(|p| p.root.clone());
    blocking_value(move || ide_sdk::inspect_sdk(kind, &path, root.as_deref())).await
}

/// The .NET SDK `dotnet` resolves in the project, the installed ones and the `global.json` that
/// applies. Runs `dotnet` in the project folder, where `global.json` may name SDK folders inside it.
#[command(trust = outside_restricted)]
pub async fn sdk_dotnet_status(host: &Host, window: &str) -> IdeResult<DotnetStatus> {
    host.require_trust_if_project(window)?;
    let root = host.project(window)?.root.clone();
    blocking(move || Ok(ide_sdk::dotnet::status(&root))).await
}

/// Writes `sdk.version` to the project's `global.json`, creating the file if needed.
#[command(trust = outside_restricted)]
pub async fn sdk_dotnet_pin(host: &Host, window: &str, version: String) -> IdeResult<()> {
    host.require_trust_if_project(window)?;
    let root = host.project(window)?.root.clone();
    blocking(move || {
        ide_sdk::dotnet::pin(&root, &version).map_err(|e| IdeError::invalid(format!("Cannot write global.json: {e}")))
    })
    .await
}

/// Manage User Secrets: the `secrets.json` of a `UserSecretsId`, created with `{}` when missing.
#[command(trust = trusted)]
pub async fn sdk_dotnet_user_secrets(host: &Host, window: &str, id: String) -> IdeResult<ide_core::IpcPath> {
    host.require_trust(window)?;
    blocking(move || ide_sdk::dotnet::user_secrets(&id).map(Into::into).map_err(IdeError::invalid)).await
}

/// The Python interpreters of the recently opened projects, each with its project.
#[command(trust = outside_restricted)]
pub async fn sdk_python_project_interpreters(host: &Host, window: &str) -> IdeResult<Vec<ProjectInterpreter>> {
    // Newest first. The open project is skipped: `sdk_detect` lists its own.
    host.require_trust_if_project(window)?;
    let current = host.project(window).ok().map(|p| p.root.clone());
    let config = host.config_dir.clone();
    // Probing runs the project's interpreter (and its settings may name any program): only
    // projects trusted in their own right, not ones last opened in Restricted Mode.
    let roots: Vec<PathBuf> = ide_workspace::RecentProjects::load(&config)
        .list()
        .into_iter()
        .map(|p| p.path.into_path_buf())
        .filter(|root| current.as_deref() != Some(root.as_path()))
        .filter(|root| host.trust.window_trusted(root).unwrap_or(false))
        .collect();
    blocking_value(move || {
        // Each project resolves its configured interpreter, else its own virtualenv. The
        // probes run `python`, so keep them off the async runtime and bound how many run at
        // once: the recent list can hold ~30 projects, and each probe starts a process.
        const PROBES: usize = 4;
        let results = Mutex::new(Vec::with_capacity(roots.len()));
        let next = AtomicUsize::new(0);
        std::thread::scope(|scope| {
            for _ in 0..roots.len().min(PROBES) {
                scope.spawn(|| {
                    loop {
                        let index = next.fetch_add(1, Ordering::Relaxed);
                        let Some(root) = roots.get(index) else { break };
                        let settings = ide_workspace::SettingsStore::load(&config, Some(root)).effective();
                        let Some(python) = ide_sdk::apply::python_interpreter(root, &settings) else { continue };
                        let Some(sdk) = ide_sdk::python_interpreter_sdk(&python, Some(root)) else { continue };
                        results
                            .lock()
                            .unwrap()
                            .push((index, ProjectInterpreter { project: root.as_path().into(), sdk }));
                    }
                });
            }
        });
        let mut found = results.into_inner().unwrap();
        found.sort_by_key(|(index, _)| *index);
        found.into_iter().map(|(_, interpreter)| interpreter).collect()
    })
    .await
}

/// An existing Python executable or virtualenv folder as an SDK; `None` if Python cannot run.
#[command(trust = outside_restricted)]
pub async fn sdk_python_interpreter(host: &Host, window: &str, path: PathBuf) -> IdeResult<Option<Sdk>> {
    host.require_trust_if_project(window)?;
    let root = host.project(window).ok().map(|p| p.root.clone());
    blocking(move || Ok(ide_sdk::python_interpreter_sdk(&path, root.as_deref()))).await
}

/// `sys.path` of the interpreter `python`, for All Interpreters › Show Paths.
#[command(trust = outside_restricted)]
pub async fn sdk_python_sys_path(
    host: &Host,
    window: &str,
    python: PathBuf,
    request: RequestId,
) -> IdeResult<Vec<ide_core::IpcPath>> {
    host.require_trust_if_project(window)?;
    let cancel = host.begin_project_request(window, request);
    let result = blocking(move || {
        let paths = ide_sdk::libraries::python_sys_path(&python, &cancel);
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        let paths = paths.ok_or_else(|| {
            IdeError::invalid(format!(
                "Cannot read sys.path of {}: the interpreter failed or did not answer in time",
                python.display()
            ))
        })?;
        Ok(paths.iter().map(|p| p.as_path().into()).collect())
    })
    .await;
    host.end_request(request);
    result
}

/// For each folder added to an interpreter's paths, why it stays off the import path
/// (`None`: it is used). The folders may not be saved yet.
#[command(trust = outside_restricted)]
pub async fn sdk_python_user_path_problems(
    host: &Host,
    window: &str,
    paths: Vec<String>,
) -> IdeResult<Vec<Option<ide_sdk::apply::UserPathProblem>>> {
    host.require_trust_if_project(window)?;
    blocking_value(move || paths.iter().map(|p| ide_sdk::apply::user_path(p).err()).collect()).await
}

/// Memoized [`effective_python_recent`] answers per `(config_dir, project root, near)`, with the
/// instant each was resolved (the answer itself is `None` when no interpreter applies).
type EffectivePythonCache = HashMap<(PathBuf, PathBuf, Option<PathBuf>), (Instant, Option<PathBuf>)>;

/// How long an effective-Python answer is reused before the workspace, settings files and
/// virtualenvs are probed again.
const EFFECTIVE_PYTHON_TTL: Duration = Duration::from_secs(1);

/// Most entries kept before expired ones are swept on the next insert.
const EFFECTIVE_PYTHON_CAP: usize = 256;

/// The interpreter of the workspace member `near` belongs to, else the project's.
///
/// Always reads the workspace file and settings, so runs, debug sessions, the Packages view and
/// package installs see an interpreter change at once. Editor requests that repeat per keystroke
/// use [`effective_python_recent`].
pub(crate) fn effective_python(
    config_dir: &std::path::Path,
    project: &crate::Project,
    near: Option<&std::path::Path>,
) -> Option<PathBuf> {
    effective_python_uncached(config_dir, project, near)
}

/// [`effective_python`] memoized for 1 second per `(config_dir, project root, near)`: library
/// lookups on hover and import actions avoid re-reading the workspace file, merging settings
/// files and probing ancestor virtualenvs on every call, while edits become visible within a
/// second.
pub(crate) fn effective_python_recent(
    config_dir: &std::path::Path,
    project: &crate::Project,
    near: Option<&std::path::Path>,
) -> Option<PathBuf> {
    static CACHE: Mutex<Option<EffectivePythonCache>> = Mutex::new(None);
    effective_python_cached(&CACHE, Instant::now(), config_dir, project, near)
}

fn effective_python_cached(
    cache: &Mutex<Option<EffectivePythonCache>>,
    now: Instant,
    config_dir: &std::path::Path,
    project: &crate::Project,
    near: Option<&std::path::Path>,
) -> Option<PathBuf> {
    let key = (config_dir.to_path_buf(), project.root.clone(), near.map(std::path::Path::to_path_buf));
    {
        let guard = cache.lock().unwrap();
        if let Some((at, python)) = guard.as_ref().and_then(|map| map.get(&key))
            && now.saturating_duration_since(*at) < EFFECTIVE_PYTHON_TTL
        {
            return python.clone();
        }
    }
    let python = effective_python_uncached(config_dir, project, near);
    {
        let mut guard = cache.lock().unwrap();
        let map = guard.get_or_insert_with(HashMap::new);
        if map.len() >= EFFECTIVE_PYTHON_CAP {
            map.retain(|_, (at, _)| now.saturating_duration_since(*at) < EFFECTIVE_PYTHON_TTL);
            if map.len() >= EFFECTIVE_PYTHON_CAP {
                map.clear();
            }
        }
        map.insert(key, (now, python.clone()));
    }
    python
}

fn effective_python_uncached(
    config_dir: &std::path::Path,
    project: &crate::Project,
    near: Option<&std::path::Path>,
) -> Option<PathBuf> {
    let project_root = &project.root;
    let member = ide_workspace::workspace::Workspace::load(project_root).ok().flatten().and_then(|w| {
        let near = near?;
        w.projects.into_iter().filter(|root| near.starts_with(root)).max_by_key(|root| root.components().count())
    });
    let (root, settings) = match member {
        Some(root) => {
            let settings = ide_workspace::SettingsStore::load(config_dir, Some(&root)).effective();
            (root, settings)
        }
        None => (project_root.clone(), project.settings.effective()),
    };
    // A member with no Python of its own falls back to the primary project's
    // (the same chain run configurations use), so every answer names one interpreter.
    ide_sdk::apply::python_interpreter_near(&root, near, &settings).or_else(|| {
        (&root != project_root)
            .then(|| ide_sdk::apply::python_interpreter(project_root, &project.settings.effective()))
            .flatten()
    })
}

/// The interpreter the project uses: the configured one, else its virtualenv.
#[command(trust = trusted)]
pub async fn sdk_python_effective(
    host: &Host,
    window: &str,
    near: Option<PathBuf>,
) -> IdeResult<Option<ide_core::IpcPath>> {
    host.require_trust(window)?;
    let project = host.project(window)?;
    let config_dir = host.config_dir.clone();
    // Loading a member's settings needs more stack than a sync command's main thread has left.
    blocking(move || Ok(effective_python(&config_dir, &project, near.as_deref()).map(Into::into))).await
}

/// The PHP interpreter chosen in Settings › Languages & Frameworks › PHP; `None`: the `php` on `PATH`.
#[command(trust = trusted)]
pub fn sdk_php_effective(host: &Host, window: &str) -> IdeResult<Option<ide_core::IpcPath>> {
    host.require_trust(window)?;
    let project = host.project(window)?;
    let settings = project.settings.effective();
    Ok(ide_sdk::apply::setting_path(&project.root, &settings.languages.php.interpreter).map(Into::into))
}

/// The version of the PHP interpreter `php` and of the Xdebug it loads, run in `cwd` (default: the
/// project root). Also from Settings on the Welcome screen.
#[command(trust = outside_restricted)]
pub async fn sdk_php_xdebug(
    host: &Host,
    window: &str,
    php: PathBuf,
    cwd: Option<PathBuf>,
) -> IdeResult<ide_sdk::php::PhpXdebug> {
    host.require_trust_if_project(window)?;
    let cwd = cwd.or_else(|| host.project(window).ok().map(|p| p.root.clone()));
    blocking(move || ide_sdk::php::xdebug(&php, cwd.as_deref())).await
}

/// The PHP language level of the project `path` belongs to (a workspace member, by path, as
/// the language server configuration picks it).
#[derive(Clone, Debug, serde::Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct PhpLanguageLevels {
    /// The one Intelephense checks against; `None`: its default.
    pub effective: Option<ide_sdk::php::PhpLanguageLevel>,
    /// The one Auto picks, from `composer.json`.
    pub auto: Option<ide_sdk::php::PhpLanguageLevel>,
    /// The workspace member `path` belongs to: its own settings choose the level, not the
    /// workspace's. `None`: the opened project.
    pub member: Option<ide_core::IpcPath>,
}

/// The PHP language level of the project `path` belongs to: the effective one and Auto's.
#[command(trust = trusted)]
pub async fn sdk_php_language_level(host: &Host, window: &str, path: PathBuf) -> IdeResult<PhpLanguageLevels> {
    let project = host.project(window)?;
    let (project_root, project_settings) = (project.root.clone(), project.settings.effective());
    let config_dir = host.config_dir.clone();
    blocking_value(move || {
        let member = ide_workspace::workspace::Workspace::load(&project_root).ok().flatten().and_then(|w| {
            w.projects.into_iter().filter(|p| path.starts_with(p)).max_by_key(|p| p.components().count())
        });
        let (root, settings) = match &member {
            Some(member) => (member, ide_workspace::SettingsStore::load(&config_dir, Some(member)).effective()),
            None => (&project_root, project_settings),
        };
        PhpLanguageLevels {
            effective: ide_sdk::php::language_level(root, &settings),
            auto: ide_sdk::php::composer_level_with_settings(root, &settings),
            member: member.map(ide_core::IpcPath),
        }
    })
    .await
}

/// The Composer project `path` belongs to, when its dependencies need `composer install`.
#[derive(Clone, Debug, serde::Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ComposerInstallState {
    pub root: ide_core::IpcPath,
    pub reason: ide_sdk::php::ComposerInstall,
}

/// The Composer project `path` belongs to, when its dependencies need `composer install`.
#[command(trust = trusted)]
pub async fn sdk_php_composer_install(
    host: &Host,
    window: &str,
    path: PathBuf,
) -> IdeResult<Option<ComposerInstallState>> {
    // `None` in an untrusted project too: `composer install` runs the project's scripts.
    let project = host.project(window)?;
    if !project.is_trusted() {
        return Ok(None);
    }
    let (root, settings) = (project.root.clone(), project.settings.effective());
    blocking_value(move || {
        ide_sdk::php::composer_install_with_settings(&path, &root, &settings)
            .map(|(root, reason)| ComposerInstallState { root: ide_core::IpcPath::from(root), reason })
    })
    .await
}

type LibraryBuild = (super::build::workspace::Scope, ide_build::BuildModel);

/// Reports and Gradle user homes belong to individual workspace members.
fn library_builds(
    root: &std::path::Path,
    cache: &std::path::Path,
    config: &std::path::Path,
    settings: ide_core::settings::Settings,
    cancel: &ide_core::CancellationToken,
) -> Vec<LibraryBuild> {
    super::build::workspace::scopes_in(root, cache, config, settings)
        .unwrap_or_default()
        .into_iter()
        .take_while(|_| !cancel.is_cancelled())
        .map(|scope| {
            let model = super::build::load(&scope);
            (scope, model)
        })
        .collect()
}

fn build_libraries(
    builds: &[LibraryBuild],
    classpaths: &std::collections::HashMap<PathBuf, Vec<PathBuf>>,
    cancel: &ide_core::CancellationToken,
) -> Vec<ide_sdk::libraries::LibraryGroup> {
    let mut groups = Vec::new();
    for (scope, model) in builds {
        if cancel.is_cancelled() {
            break;
        }
        let deps: Vec<_> =
            ide_build::dependency_coordinates_with_classpaths(&scope.root, model, &scope.cache, classpaths)
                .into_iter()
                .map(|c| ide_sdk::libraries::BuildDependency {
                    gradle: c.gradle,
                    group: c.group_id,
                    artifact: c.artifact_id,
                    version: c.version,
                })
                .collect();
        if cancel.is_cancelled() {
            break;
        }
        groups.extend(ide_sdk::libraries::dependency_groups(&scope.root, &scope.settings, &deps));
    }
    ide_sdk::libraries::merge_groups(groups)
}

async fn stream_build_libraries(
    mut builds: Vec<LibraryBuild>,
    classpaths: impl std::future::Future<Output = std::collections::HashMap<PathBuf, Vec<PathBuf>>>,
    cancel: &ide_core::CancellationToken,
    fanout: Channel<Vec<ide_sdk::libraries::LibraryGroup>>,
) -> Result<Vec<ide_sdk::libraries::LibraryGroup>, tokio::task::JoinError> {
    // A slow Java import must not hide known Maven jars or Gradle reports. Give a ready
    // server a short head start so its selected versions appear without a provisional pass.
    tokio::pin!(classpaths);
    let mut streamed = false;
    let paths = match tokio::time::timeout(std::time::Duration::from_millis(200), &mut classpaths).await {
        Ok(paths) => paths,
        Err(_) => {
            let token = cancel.clone();
            let (models, known) = tokio::task::spawn_blocking(move || {
                let groups = build_libraries(&builds, &Default::default(), &token);
                (builds, groups)
            })
            .await?;
            builds = models;
            if !known.is_empty() && !cancel.is_cancelled() {
                let _ = fanout.send(known.clone());
                streamed = true;
            }
            let paths = classpaths.await;
            if paths.is_empty() {
                return Ok(known);
            }
            paths
        }
    };
    let token = cancel.clone();
    let groups = tokio::task::spawn_blocking(move || build_libraries(&builds, &paths, &token)).await?;
    // Batches are additive. Only the final response can replace an earlier version.
    if !streamed && !cancel.is_cancelled() {
        let _ = fanout.send(groups.clone());
    }
    Ok(groups)
}

/// SDK / library source folders shown under "External Libraries" in the Project view,
/// with the Maven / Gradle dependency jars of the build model.
#[command(trust = trusted)]
pub async fn sdk_project_libraries(
    host: &Host,
    window: &str,
    request: RequestId,
    on_groups: Channel<Vec<ide_sdk::libraries::LibraryGroup>>,
) -> IdeResult<Vec<ide_sdk::libraries::LibraryGroup>> {
    host.require_trust(window)?;
    let project = host.project(window)?;
    let (root, cache, settings) = (project.root.clone(), project.build_cache_dir(), project.settings.effective());
    let config = host.config_dir.clone();
    let cancel = host.begin_project_request(window, request);
    let (exclusions, matcher) = match project.cached_excluded_dirs(&settings) {
        Some(hit) => hit,
        None => {
            let (project, settings) = (project.clone(), settings.clone());
            match host.blocking(move || Ok(project.excluded_dirs(&settings))).await {
                Ok(dirs) => dirs,
                Err(e) => {
                    host.end_request(request);
                    return Err(e);
                }
            }
        }
    };
    let container = container_python::library_group(host, &root, &settings);
    let settings_key = serde_json::to_string(&(
        &settings.languages,
        &settings.project_structure,
        project.lsp.java_classpath_revision(),
    ))
    .unwrap_or_default();
    let result = project
        .libraries_flight
        .run(
            // A scan with other excluded folders is never joined.
            |epoch| (epoch, settings_key.clone(), exclusions),
            &cancel,
            on_groups,
            |leader_cancel, fanout| {
                let lsp = project.lsp.clone();
                let (root, cache, settings, container, config, matcher) =
                    (root.clone(), cache.clone(), settings.clone(), container.clone(), config.clone(), matcher.clone());
                async move {
                    let libraries = {
                        let (root, settings, cancel, on_groups) =
                            (root.clone(), settings.clone(), leader_cancel.clone(), fanout.clone());
                        tokio::task::spawn_blocking(move || {
                            if let Some(group) = &container {
                                let _ = on_groups.send(vec![group.clone()]);
                            }
                            let skip_dir =
                                |dir: &std::path::Path| crate::project::is_excluded_dir(&root, &matcher, dir);
                            let groups = ide_sdk::libraries::project_libraries_stream(
                                &root,
                                &settings,
                                &[],
                                &skip_dir,
                                &cancel,
                                &|groups| {
                                    let _ = on_groups.send(groups);
                                },
                            );
                            container.into_iter().chain(groups).collect::<Vec<_>>()
                        })
                    };
                    let dependencies = async {
                        let cancel = leader_cancel.clone();
                        let builds = tokio::task::spawn_blocking(move || {
                            library_builds(&root, &cache, &config, settings, &cancel)
                        })
                        .await?;
                        let modules = builds
                            .iter()
                            .flat_map(|(scope, model)| {
                                model.gradle.iter().flat_map(|g| &g.projects).map(|p| scope.root.join(&p.dir))
                            })
                            .collect();
                        let classpaths = lsp.imported_java_libraries(modules, &leader_cancel);
                        stream_build_libraries(builds, classpaths, &leader_cancel, fanout).await
                    };
                    let (libraries, dependencies) = tokio::join!(libraries, dependencies);
                    if leader_cancel.is_cancelled() {
                        return Err(IdeError::cancelled());
                    }
                    Ok(ide_sdk::libraries::merge_groups(
                        [libraries.map_err(join_error)?, dependencies.map_err(join_error)?].concat(),
                    ))
                }
            },
        )
        .await;
    host.end_request(request);
    let groups = result?;
    if host.project(window).is_ok_and(|current| std::sync::Arc::ptr_eq(&current, &project)) {
        host.mcp_reports
            .set_libraries(window, groups.iter().flat_map(|g| g.roots.iter().map(|r| r.path.0.clone())).collect());
    }
    Ok(groups)
}

/// Looks up `names` (bare command names): `node_modules/.bin` above `near`, then the search path.
/// Also from Settings on the Welcome screen (the PHP interpreter).
#[command(trust = outside_restricted)]
pub async fn sdk_locate_tools(
    host: &Host,
    window: &str,
    names: Vec<String>,
    near: Option<PathBuf>,
) -> IdeResult<LocatedTools> {
    host.require_trust_if_project(window)?;
    blocking(move || {
        Ok(LocatedTools {
            tools: ide_sdk::locate::locate_tools(&names, near.as_deref()),
            compile_dir: ide_sdk::locate::compile_dir()?.into(),
            macos_sysroot: ide_sdk::locate::macos_sysroot().map(Into::into),
        })
    })
    .await
}

/// The environments the window's project defines for Hatch, `default` first (hatch must be on PATH).
#[command(trust = outside_restricted)]
pub async fn sdk_python_hatch_envs(host: &Host, window: &str, request: RequestId) -> IdeResult<Vec<String>> {
    host.require_trust_if_project(window)?;
    let root = host.project(window)?.root.clone();
    let cancel = host.begin_project_request(window, request);
    let result = blocking(move || ide_sdk::python::hatch_envs(&root, &cancel)).await;
    host.end_request(request);
    result
}

/// Creates a Python environment and streams its output through `on_output`.
/// With Pipenv, `install_packages` also installs the packages declared in the project's `Pipfile`.
/// With venv / uv, `system_site_packages` lets the environment see the base interpreter's packages.
#[allow(clippy::too_many_arguments)]
#[command(trust = outside_restricted)]
pub async fn sdk_python_create_venv(
    host: &Host,
    window: &str,
    tool: ide_sdk::python::VenvTool,
    base: PathBuf,
    location: PathBuf,
    install_packages: bool,
    system_site_packages: bool,
    request: RequestId,
    on_output: Channel<String>,
) -> IdeResult<Sdk> {
    host.require_trust_if_project(window)?;
    let cancel = host.begin_project_request(window, request);
    let result = blocking(move || {
        ide_sdk::python::create_venv(tool, &base, &location, install_packages, system_site_packages, &cancel, &|line| {
            let _ = on_output.send(line);
        })
    })
    .await;
    host.end_request(request);
    if result.is_ok() {
        invalidate_sdk_detect_cache();
    }
    result
}

#[command(trust = outside_restricted)]
pub async fn sdk_python_packages(
    host: &Host,
    window: &str,
    python: PathBuf,
    outdated: bool,
    request: RequestId,
) -> IdeResult<Vec<PythonPackage>> {
    host.require_trust_if_project(window)?;
    let cancel = host.begin_project_request(window, request);
    let result = blocking(move || ide_sdk::python::list_packages(&python, outdated, &cancel)).await;
    host.end_request(request);
    result
}

/// A package index other than PyPI that installing from `python` uses; `None` for PyPI.
#[command(trust = outside_restricted)]
pub async fn sdk_python_package_index(
    host: &Host,
    window: &str,
    python: PathBuf,
    request: RequestId,
) -> IdeResult<Option<String>> {
    host.require_trust_if_project(window)?;
    let project_root = host.project(window).ok().map(|p| p.root.clone());
    let cancel = host.begin_project_request(window, request);
    let result = blocking(move || ide_sdk::python::configured_index(&python, project_root.as_deref(), &cancel)).await;
    host.end_request(request);
    result
}

/// Python type checkers; they read installed packages when they start.
const PYTHON_CHECKERS: [&str; 4] = ["basedpyright", "pyright", "ty", "pyrefly"];

/// Restarts the project's running Python type checkers after its packages changed, so they
/// pick up the installed packages they read when they start.
async fn restart_python_checkers(project: &crate::Project) {
    for server in project.lsp.servers().into_iter().filter(|s| PYTHON_CHECKERS.contains(&s.name.as_str())) {
        if let Err(e) = project.lsp.restart(server.id).await {
            tracing::debug!("{}: restart after installing a package: {e}", server.name);
        }
    }
}

/// Installs (`uninstall = false`, in editable mode with `editable`) or removes a package; output
/// streams through `on_output`.
#[allow(clippy::too_many_arguments)]
#[command(trust = outside_restricted)]
pub async fn sdk_python_pip(
    host: &Host,
    window: &str,
    python: PathBuf,
    requirement: String,
    uninstall: bool,
    upgrade: bool,
    editable: bool,
    request: RequestId,
    on_output: Channel<String>,
) -> IdeResult<()> {
    host.require_trust_if_project(window)?;
    let project = host.project(window).ok();
    let project_root = project.as_ref().map(|p| p.root.clone());
    let stubs_context = project
        .as_ref()
        .filter(|_| !uninstall && !upgrade && !editable && requirement == "django-types")
        .map(|p| (p.root.clone(), p.settings.effective()));
    let local_data_dir = host.local_data_dir.clone();
    let cancel = host.begin_project_request(window, request);
    let result = blocking(move || {
        let send = |line: String| {
            let _ = on_output.send(line);
        };
        if uninstall {
            ide_sdk::python::uninstall_package(&python, &requirement, &cancel, &send)
        } else if stubs_context.as_ref().is_some_and(|(root, settings)| {
            container_python::is_stubs_interpreter(&local_data_dir, root, settings, &python)
        }) {
            ide_sdk::python::install_container_django_stubs(&python, &cancel, &send)
        } else {
            ide_sdk::python::install_package(
                &python,
                &requirement,
                upgrade,
                editable,
                project_root.as_deref(),
                &cancel,
                &send,
            )
        }
    })
    .await;
    host.end_request(request);
    result?;
    if let Some(project) = project {
        restart_python_checkers(&project).await;
    }
    Ok(())
}

/// Installs package `name`, which an unresolved import in the file `path` names, for the interpreter
/// that file uses (`uv add` in a uv project, else pip); output streams through `on_output`.
/// The project's Python type checkers then restart: they read installed packages when they start.
#[command(trust = trusted)]
pub async fn sdk_python_add_package(
    host: &Host,
    window: &str,
    path: PathBuf,
    name: String,
    request: RequestId,
    on_output: Channel<String>,
) -> IdeResult<()> {
    host.require_trust(window)?;
    let project = host.project(window)?;
    let config_dir = host.config_dir.clone();
    let cancel = host.begin_project_request(window, request);
    let result = blocking({
        let project = project.clone();
        move || {
            let python = effective_python(&config_dir, &project, Some(&path))
                .ok_or_else(|| IdeError::unavailable("no Python interpreter is selected for this project"))?;
            let dir = path.parent().unwrap_or(&project.root);
            ide_sdk::python::add_package(&python, &name, dir, &project.root, &cancel, &|line| {
                let _ = on_output.send(line);
            })
        }
    })
    .await;
    host.end_request(request);
    result?;
    restart_python_checkers(&project).await;
    Ok(())
}

/// Installs the lines of a requirements file (options and requirements); output streams through `on_output`.
#[command(trust = outside_restricted)]
pub async fn sdk_python_install_requirements(
    host: &Host,
    window: &str,
    python: PathBuf,
    lines: Vec<String>,
    request: RequestId,
    on_output: Channel<String>,
) -> IdeResult<()> {
    host.require_trust_if_project(window)?;
    let project = host.project(window).ok();
    let cancel = host.begin_project_request(window, request);
    let result = blocking(move || {
        ide_sdk::python::install_requirements(&python, &lines, &cancel, &|line| {
            let _ = on_output.send(line);
        })
    })
    .await;
    host.end_request(request);
    result?;
    if let Some(project) = project {
        restart_python_checkers(&project).await;
    }
    Ok(())
}

/// The JDK whose home is `path`, as the SDK list shows it; `None` when it is no JDK home. SDKs
/// are IDE-wide, so Add JDK from Disk works from the Welcome screen as well (#7361).
#[command(trust = outside_restricted)]
pub async fn sdk_jdk_at(path: String) -> IdeResult<Option<Sdk>> {
    // A macOS bundle too, or the folder just above the home (Add JDK from Disk…).
    blocking_value(move || ide_sdk::java::jdk_at_or_inside(std::path::Path::new(&path)).map(|j| ide_sdk::jdk_sdk(&j)))
        .await
}

/// `flutter --version --machine` of the Flutter SDK at `path`, or of the `flutter` on the
/// search path when `path` is empty; `None` when there is no Flutter SDK. Also from Settings on
/// the Welcome screen, as the SDK list.
#[command(trust = outside_restricted)]
pub async fn sdk_flutter_at(
    host: &Host,
    window: &str,
    path: String,
) -> IdeResult<Option<ide_sdk::flutter::FlutterVersion>> {
    let root = host.project(window).ok().map(|p| p.root.clone());
    blocking_value(move || {
        let root = root.unwrap_or_default();
        let sdk = match ide_sdk::apply::setting_path(&root, &path) {
            Some(sdk) => Some(sdk),
            None => ide_core::tool_path::find_command("flutter", &ide_core::tool_path::search_path_in(&root), &root)
                .and_then(|f| ide_sdk::flutter::sdk_of(&f)),
        };
        sdk.and_then(|sdk| ide_sdk::flutter::version(&sdk))
    })
    .await
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use crate::HostConfig;
    use std::path::Path;

    #[tokio::test]
    async fn slow_classpaths_stream_known_dependencies_then_replace_the_selected_version() {
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap();
        let home = root.join("gradle-home");
        std::fs::write(root.join("build.gradle"), "dependencies { implementation 'g:lib:1' }").unwrap();
        let jar = |version: &str| {
            let dir = home.join(format!("caches/modules-2/files-2.1/g/lib/{version}/abc"));
            std::fs::create_dir_all(&dir).unwrap();
            let file = dir.join(format!("lib-{version}.jar"));
            std::fs::write(&file, "").unwrap();
            file
        };
        jar("1");
        let selected = jar("2");
        let mut settings = ide_core::settings::Settings::default();
        settings.languages.java.gradle.user_home = home.display().to_string();
        let cancel = ide_core::CancellationToken::new();
        let builds = library_builds(&root, &root.join("cache"), &root.join("config"), settings, &cancel);
        let (send, mut batches) = tokio::sync::mpsc::unbounded_channel();
        let (release, reply) = tokio::sync::oneshot::channel();
        let groups = Channel::new(move |batch| {
            let _ = send.send(batch);
        });
        let scan = stream_build_libraries(builds, async { reply.await.unwrap() }, &cancel, groups);
        let check = async {
            let first = tokio::time::timeout(std::time::Duration::from_secs(3), batches.recv())
                .await
                .expect("known dependencies should arrive before the server replies")
                .unwrap();
            assert_eq!(first.len(), 1);
            assert_eq!(first[0].name, "Gradle: g:lib:1");
            release.send(std::collections::HashMap::from([(root, vec![selected])])).unwrap();
        };
        let (result, ()) = tokio::join!(scan, check);
        let result = result.unwrap();
        assert_eq!(result.len(), 1);
        assert_eq!(result[0].name, "Gradle: g:lib:2");
        assert!(batches.try_recv().is_err(), "do not append the selected version to the provisional batch");
    }

    #[test]
    fn external_libraries_use_workspace_members_gradle_reports() {
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap();
        let member = root.join("member");
        let cache = root.join("cache");
        let config = root.join("config");
        std::fs::create_dir_all(&member).unwrap();
        std::fs::write(member.join("build.gradle"), "dependencies { implementation 'g:example' }").unwrap();
        ide_workspace::workspace::Workspace::save(&root, "Workspace", vec![member.clone()], true).unwrap();
        let home = root.join("gradle-home");
        ide_workspace::SettingsStore::load(&config, Some(&member))
            .set(ide_workspace::SettingsScope::Project, "languages.java.gradle.userHome", serde_json::json!(home))
            .unwrap();
        let dir = home.join("caches/modules-2/files-2.1/g/example/1/abc");
        std::fs::create_dir_all(&dir).unwrap();
        let jar = dir.join("example-1.jar");
        std::fs::write(&jar, "").unwrap();
        let cancel = ide_core::CancellationToken::new();
        let builds = || library_builds(&root, &cache, &config, Default::default(), &cancel);
        let paths = std::collections::HashMap::from([(member.clone(), vec![jar])]);
        let groups = build_libraries(&builds(), &paths, &cancel);
        assert!(groups.iter().any(|g| g.name == "Gradle: g:example:1"), "{groups:?}");

        let build = ide_build::gradle::load(&member).unwrap();
        let report = ide_build::GradleReport {
            project: ":".into(),
            configuration: "runtimeClasspath".into(),
            dependencies: vec![ide_build::GradleDependency {
                group: "g".into(),
                name: "example".into(),
                selected: Some("1".into()),
                ..Default::default()
            }],
        };
        let member_cache = cache.join(crate::project::project_key(&member));
        std::fs::create_dir_all(&member_cache).unwrap();
        ide_build::save_gradle_report(&member, &member_cache, &build, &report).unwrap();
        let groups = build_libraries(&builds(), &Default::default(), &cancel);
        assert!(groups.iter().any(|g| g.name == "Gradle: g:example:1"), "{groups:?}");
    }

    fn fake_venv(root: &Path, name: &str) -> PathBuf {
        use std::os::unix::fs::PermissionsExt;
        let venv = root.join(name);
        std::fs::create_dir_all(venv.join("bin")).unwrap();
        std::fs::write(venv.join("pyvenv.cfg"), "home = /usr/bin\nversion = 3.12.1\n").unwrap();
        let python = venv.join("bin/python");
        std::fs::write(&python, "#!/bin/sh\necho 3.12.1\n").unwrap();
        std::fs::set_permissions(&python, std::fs::Permissions::from_mode(0o755)).unwrap();
        python
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_launch_takes_the_user_paths_of_the_interpreter_it_uses() {
        use crate::ops::python::{debug_python, with_user_paths};
        let temp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(temp.path()).unwrap();
        let (root, bare, own) = (base.join("project"), base.join("bare"), base.join("own"));
        let (for_main, for_own) = (base.join("for-main"), base.join("for-own"));
        for dir in [&root, &bare, &own, &for_main, &for_own] {
            std::fs::create_dir(dir).unwrap();
        }
        let (main_python, own_python) = (fake_venv(&root, ".venv"), fake_venv(&own, ".venv"));
        ide_workspace::workspace::Workspace::attach(&root, "ws", vec![root.clone(), bare.clone(), own.clone()])
            .unwrap();
        let host = Host::new(HostConfig { local_data_dir: base.join("local"), ..HostConfig::for_test(&base) });
        host.trust.decide(&root, true, false).unwrap();
        host.open_project("main", &root).unwrap();
        let project = host.project("main").unwrap();
        let text = |p: &Path| p.to_string_lossy().into_owned();
        project
            .settings
            .set(
                ide_workspace::SettingsScope::Global,
                "languages.python.interpreterPaths",
                serde_json::json!({ text(&main_python): [text(&for_main)], text(&own_python): [text(&for_own)] }),
            )
            .unwrap();
        let paths = |command: Option<&str>, near: &Path| {
            with_user_paths(Vec::new(), &host.config_dir, &project, command, Some(near))
        };

        // A member without a Python of its own runs on the primary project's interpreter;
        // a member with its own virtualenv on that one.
        assert_eq!(paths(None, &root), std::slice::from_ref(&for_main));
        assert_eq!(paths(None, &bare), std::slice::from_ref(&for_main));
        assert_eq!(paths(None, &own), std::slice::from_ref(&for_own));
        // The interpreter a launch names wins over where it runs; a manager's command does not name one.
        assert_eq!(paths(Some(&text(&own_python)), &bare), std::slice::from_ref(&for_own));
        assert_eq!(paths(Some("uv"), &own), std::slice::from_ref(&for_own));
        assert_eq!(paths(Some("python3"), &bare), std::slice::from_ref(&for_main));
        // What is already on the path is neither repeated nor dropped.
        let kept = with_user_paths(vec![root.clone(), for_main.clone()], &host.config_dir, &project, None, Some(&root));
        assert_eq!(kept, [root.clone(), for_main]);

        // Debug resolves a relative command against its working directory before sending it.
        let debug_interpreter = bare.join("..").join(own_python.strip_prefix(&base).unwrap());
        let mut launch = ide_dap::LaunchConfig {
            name: "Python".into(),
            adapter: "debugpy".into(),
            request: "launch".into(),
            program: None,
            args: vec![],
            cwd: Some(bare.as_path().into()),
            env: Default::default(),
            extra_json: Some(serde_json::json!({ "python": text(&debug_interpreter) }).to_string()),
            elevated: false,
        };
        assert_eq!(debug_python(&launch), Some(text(&debug_interpreter)));
        assert_eq!(paths(debug_python(&launch).as_deref(), &bare), [for_own]);
        launch.extra_json = Some(serde_json::json!({ "python": ["uv", "run", "python"] }).to_string());
        assert_eq!(debug_python(&launch), None);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_hand_picked_venv_is_resolved_like_a_detected_interpreter() {
        let temp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(temp.path()).unwrap();
        let root = base.join("project");
        std::fs::create_dir(&root).unwrap();
        let host = Host::new(HostConfig { local_data_dir: base.join("local"), ..HostConfig::for_test(&base) });
        host.trust.decide(&root, true, false).unwrap();
        host.open_project("main", &root).unwrap();

        let sdk = sdk_python_interpreter(&host, "main", fake_venv(&root, ".venv")).await.unwrap().unwrap();
        assert_eq!((sdk.name.as_str(), sdk.source.as_str()), ("Python 3.12 (project)", "venv"));
        let python = fake_venv(&base, "erp19py3.12");
        let sdk = sdk_python_interpreter(&host, "main", python.parent().unwrap().parent().unwrap().into())
            .await
            .unwrap()
            .unwrap();
        assert_eq!((sdk.name.as_str(), sdk.source.as_str()), ("Python 3.12 (erp19py3.12)", "venv"));
        assert_eq!(&*sdk.path, python.as_path());
        host.project("main")
            .unwrap()
            .settings
            .set(
                ide_workspace::SettingsScope::Project,
                "languages.python.interpreter",
                serde_json::to_value(&sdk.path).unwrap(),
            )
            .unwrap();
        host.close_project("main");
        host.open_project("main", &root).unwrap();
        let detected = sdk_detect(&host, "main", SdkKind::Python).await.unwrap();
        assert!(detected.iter().any(|s| s.path == sdk.path && s.name == sdk.name));
        assert_eq!(sdk_python_effective(&host, "main", None).await.unwrap(), Some(sdk.path));
        assert!(sdk_python_interpreter(&host, "main", root.join("README.md")).await.unwrap().is_none());
        host.close_project("main");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn registered_python_interpreters_remain_detectable_after_switch_and_reopen() {
        let temp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(temp.path()).unwrap();
        let root = base.join("project");
        let a = fake_venv(&root, ".venv");
        let b = fake_venv(&root, ".venv-alt");
        let missing = root.join("missing/bin/python");
        let host = Host::new(HostConfig { local_data_dir: base.join("local"), ..HostConfig::for_test(&base) });
        host.trust.decide(&root, true, false).unwrap();
        host.global_settings
            .set(
                ide_workspace::SettingsScope::Global,
                "languages.python.interpreters",
                serde_json::json!([a, b, b, missing]),
            )
            .unwrap();
        host.open_project("main", &root).unwrap();
        let project = host.project("main").unwrap();
        for python in [&b, &a] {
            project
                .settings
                .set(
                    ide_workspace::SettingsScope::Project,
                    "languages.python.interpreter",
                    serde_json::to_value(python).unwrap(),
                )
                .unwrap();
        }
        host.close_project("main");
        host.open_project("main", &root).unwrap();
        let detected = sdk_detect(&host, "main", SdkKind::Python).await.unwrap();
        assert_eq!(detected.iter().filter(|s| *s.path == a).count(), 1);
        assert_eq!(detected.iter().filter(|s| *s.path == b).count(), 1);
        assert!(!detected.iter().any(|s| *s.path == missing));
        assert_eq!(sdk_python_effective(&host, "main", None).await.unwrap(), Some(a.into()));
        host.close_project("main");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn another_projects_interpreter_is_listed_with_its_project() {
        let temp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(temp.path()).unwrap();
        let root = base.join("project");
        let other = base.join("shop");
        std::fs::create_dir_all(other.join(".openidea")).unwrap();
        std::fs::create_dir_all(&root).unwrap();
        let python = fake_venv(&other, ".venv");
        std::fs::write(
            other.join(".openidea/settings.toml"),
            "[languages.python]\ninterpreter = \".venv/bin/python\"\n",
        )
        .unwrap();
        // The projects the user opened before this one.
        let config = base.join("config");
        std::fs::create_dir_all(&config).unwrap();
        let recent = serde_json::json!([
            { "path": other.to_str().unwrap(), "name": "shop", "openedAtMs": 2.0, "branch": null },
            { "path": root.to_str().unwrap(), "name": "project", "openedAtMs": 1.0, "branch": null },
        ]);
        std::fs::write(config.join("recent.json"), serde_json::to_vec(&recent).unwrap()).unwrap();

        let host = Host::new(HostConfig { local_data_dir: base.join("local"), ..HostConfig::for_test(&base) });
        host.trust.decide(&root, true, false).unwrap();
        host.open_project("main", &root).unwrap();

        // A project last opened in Restricted Mode: its interpreter is never run.
        host.trust.decide(&other, false, false).unwrap();
        assert!(sdk_python_project_interpreters(&host, "main").await.unwrap().is_empty());
        host.trust.decide(&other, true, false).unwrap();
        let list = sdk_python_project_interpreters(&host, "main").await.unwrap();
        assert_eq!(list.len(), 1, "{list:?}");
        assert_eq!(&*list[0].project, other.as_path());
        assert_eq!(&*list[0].sdk.path, python.as_path());
        assert_eq!(list[0].sdk.name, "Python 3.12 (shop)");
        host.close_project("main");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn project_libraries_skip_excluded_folders_without_reopen() {
        let temp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(temp.path()).unwrap();
        let root = base.join("project");
        for dir in ["", "scratch/clone"] {
            let package = root.join(dir);
            std::fs::create_dir_all(package.join("node_modules/dep")).unwrap();
            std::fs::write(package.join("package.json"), r#"{"dependencies":{"dep":"1"}}"#).unwrap();
        }
        // A workspace member in the excluded folder is skipped too.
        std::fs::write(root.join("package.json"), r#"{"workspaces":["scratch/*"],"dependencies":{"dep":"1"}}"#)
            .unwrap();
        let host = Host::new(HostConfig { local_data_dir: base.join("local"), ..HostConfig::for_test(&base) });
        host.trust.decide(&root, true, false).unwrap();
        host.open_project("main", &root).unwrap();
        let listed = |groups: &[ide_sdk::libraries::LibraryGroup]| -> Vec<PathBuf> {
            groups.iter().flat_map(|g| &g.roots).map(|r| r.path.0.clone()).collect()
        };

        let before = sdk_project_libraries(&host, "main", RequestId(1), Channel::new(|_| {})).await.unwrap();
        assert!(listed(&before).iter().any(|p| p.starts_with(root.join("scratch"))), "{before:?}");

        host.project("main")
            .unwrap()
            .settings
            .set(ide_workspace::SettingsScope::Project, "projectStructure.excluded", serde_json::json!(["scratch"]))
            .unwrap();
        let after = listed(&sdk_project_libraries(&host, "main", RequestId(2), Channel::new(|_| {})).await.unwrap());
        assert!(after.contains(&root.join("node_modules/dep")), "{after:?}");
        assert!(!after.iter().any(|p| p.starts_with(root.join("scratch"))), "{after:?}");

        let settings = &host.project("main").unwrap().settings;
        settings
            .set(ide_workspace::SettingsScope::Project, "projectStructure.excluded", serde_json::json!([]))
            .unwrap();
        let back = listed(&sdk_project_libraries(&host, "main", RequestId(3), Channel::new(|_| {})).await.unwrap());
        assert!(back.iter().any(|p| p.starts_with(root.join("scratch"))), "{back:?}");
        settings.set(ide_workspace::SettingsScope::Project, "files.exclude", serde_json::json!(["scratch"])).unwrap();
        let files = listed(&sdk_project_libraries(&host, "main", RequestId(4), Channel::new(|_| {})).await.unwrap());
        assert!(files.contains(&root.join("node_modules/dep")), "{files:?}");
        assert!(!files.iter().any(|p| p.starts_with(root.join("scratch"))), "{files:?}");
        host.close_project("main");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn project_libraries_follow_detected_roots_written_without_a_new_epoch() {
        let temp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(temp.path()).unwrap();
        let root = base.join("project");
        for dir in ["", "scratch/clone"] {
            std::fs::create_dir_all(root.join(dir).join("node_modules/dep")).unwrap();
            std::fs::write(root.join(dir).join("package.json"), r#"{"dependencies":{"dep":"1"}}"#).unwrap();
        }
        let host = Host::new(HostConfig { local_data_dir: base.join("local"), ..HostConfig::for_test(&base) });
        host.trust.decide(&root, true, false).unwrap();
        host.open_project("main", &root).unwrap();
        let project = host.project("main").unwrap();
        let (generation, matcher) = project.excluded_dirs(&project.settings.effective());
        let again = project.excluded_dirs(&project.settings.effective());
        assert_eq!(again.0, generation);
        assert!(std::sync::Arc::ptr_eq(&again.1, &matcher));
        let listed = |groups: Vec<ide_sdk::libraries::LibraryGroup>| -> Vec<PathBuf> {
            groups.into_iter().flat_map(|g| g.roots).map(|r| r.path.0).collect()
        };
        let before = listed(sdk_project_libraries(&host, "main", RequestId(1), Channel::new(|_| {})).await.unwrap());
        assert!(before.iter().any(|p| p.starts_with(root.join("scratch"))), "{before:?}");

        // A watcher batch bumps the scan epoch before it writes the detected roots.
        project.detected_roots.write().push(ide_workspace::SourceFolder {
            path: "scratch".into(),
            kind: ide_workspace::roots::RootKind::Excluded,
            detected_from: Some("build.gradle".into()),
        });
        let after = listed(sdk_project_libraries(&host, "main", RequestId(2), Channel::new(|_| {})).await.unwrap());
        assert!(after.contains(&root.join("node_modules/dep")), "{after:?}");
        assert!(!after.iter().any(|p| p.starts_with(root.join("scratch"))), "{after:?}");
        assert_ne!(project.excluded_dirs(&project.settings.effective()).0, generation);
        host.close_project("main");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn excluded_folders_follow_a_pom_edit() {
        use std::time::{Duration, Instant};
        let temp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(temp.path()).unwrap();
        let root = base.join("project");
        std::fs::create_dir_all(root.join("a/child/target")).unwrap();
        std::fs::write(root.join("a/pom.xml"), "<project/>").unwrap();
        std::fs::write(root.join("a/child/pom.xml"), "<project/>").unwrap();
        let host = Host::new(HostConfig { local_data_dir: base.join("local"), ..HostConfig::for_test(&base) });
        host.trust.decide(&root, true, false).unwrap();
        host.open_project("main", &root).unwrap();
        let project = host.project("main").unwrap();
        project
            .settings
            .set(
                ide_workspace::SettingsScope::Project,
                "languages.java.maven.unlinkedProjects",
                serde_json::json!(["a/pom.xml"]),
            )
            .unwrap();
        // Only the detected build output, not the default `**/target`.
        project.settings.set(ide_workspace::SettingsScope::Project, "files.exclude", serde_json::json!([])).unwrap();
        let excluded = || {
            let (_, matcher) = project.excluded_dirs(&project.settings.effective());
            crate::project::is_excluded_dir(&root, &matcher, &root.join("a/child/target"))
        };
        assert!(excluded(), "`child` is linked: its build output is excluded");

        // `child` becomes a module of the unlinked project: its folders are no longer excluded.
        // Written once the watcher is up, as the other watcher tests do.
        tokio::time::sleep(Duration::from_millis(1500)).await;
        std::fs::write(root.join("a/pom.xml"), "<project><modules><module>child</module></modules></project>").unwrap();
        let deadline = Instant::now() + Duration::from_secs(30);
        while excluded() {
            assert!(Instant::now() < deadline, "the exclusions kept the old POM");
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        host.close_project("main");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_member_excluded_in_its_own_window_reloads_the_workspace_window() {
        use std::time::{Duration, Instant};
        let temp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(temp.path()).unwrap();
        let (root, nested) = (base.join("app"), base.join("app/mod"));
        for dir in [&root, &nested, &nested.join("scratch")] {
            std::fs::create_dir_all(dir.join("node_modules/dep")).unwrap();
            std::fs::write(dir.join("package.json"), r#"{"dependencies":{"dep":"1"}}"#).unwrap();
        }
        ide_workspace::workspace::Workspace::attach(&root, "app", vec![root.clone(), nested.clone()]).unwrap();
        use std::sync::Arc;
        let reloads = Arc::new(Mutex::new(Vec::<String>::new()));
        let seen = reloads.clone();
        let sink_for = move |window: &str| -> ide_core::event::SharedSink {
            let (seen, window) = (seen.clone(), window.to_owned());
            Arc::new(move |e: ide_core::IdeEvent| {
                if matches!(e, ide_core::IdeEvent::ProjectRootsChanged { .. }) {
                    seen.lock().unwrap().push(window.clone());
                }
            })
        };
        let host = Host::new(HostConfig {
            sink_for: Box::new(sink_for),
            local_data_dir: base.join("local"),
            ..HostConfig::for_test(&base)
        });
        for dir in [&root, &nested] {
            host.trust.decide(dir, true, false).unwrap();
        }
        host.open_project("a", &root).unwrap();
        host.open_project("b", &nested).unwrap();
        reloads.lock().unwrap().clear();

        crate::ops::project::set_settings(
            &host,
            "b",
            ide_workspace::SettingsScope::Project,
            "projectStructure.excluded",
            r#"["scratch"]"#,
        )
        .unwrap();
        let deadline = Instant::now() + Duration::from_secs(5);
        while !reloads.lock().unwrap().iter().any(|w| w == "a") && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(20));
        }
        assert!(reloads.lock().unwrap().iter().any(|w| w == "a"), "{:?}", reloads.lock().unwrap());
        let groups = sdk_project_libraries(&host, "a", RequestId(1), Channel::new(|_| {})).await.unwrap();
        let listed: Vec<PathBuf> = groups.iter().flat_map(|g| &g.roots).map(|r| r.path.0.clone()).collect();
        assert!(!listed.iter().any(|p| p.starts_with(nested.join("scratch"))), "{listed:?}");
        host.close_project("a");
        host.close_project("b");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn project_libraries_skip_folders_a_nested_workspace_project_excludes() {
        let temp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(temp.path()).unwrap();
        let (root, nested) = (base.join("app"), base.join("app/mod"));
        for dir in [&root, &nested, &nested.join("scratch")] {
            std::fs::create_dir_all(dir.join("node_modules/dep")).unwrap();
            std::fs::write(dir.join("package.json"), r#"{"dependencies":{"dep":"1"}}"#).unwrap();
        }
        std::fs::create_dir_all(nested.join(".openidea")).unwrap();
        std::fs::write(nested.join(".openidea/settings.toml"), "[projectStructure]\nexcluded = [\"scratch\"]\n")
            .unwrap();
        ide_workspace::workspace::Workspace::attach(&root, "app", vec![root.clone(), nested.clone()]).unwrap();
        let host = Host::new(HostConfig { local_data_dir: base.join("local"), ..HostConfig::for_test(&base) });
        for dir in [&root, &nested] {
            host.trust.decide(dir, true, false).unwrap();
        }
        host.open_project("main", &root).unwrap();

        let groups = sdk_project_libraries(&host, "main", RequestId(1), Channel::new(|_| {})).await.unwrap();
        let listed: Vec<PathBuf> = groups.iter().flat_map(|g| &g.roots).map(|r| r.path.0.clone()).collect();
        assert!(listed.contains(&nested.join("node_modules/dep")), "{listed:?}");
        assert!(!listed.iter().any(|p| p.starts_with(nested.join("scratch"))), "{listed:?}");
        host.close_project("main");
    }

    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn watcher_invalidates_cached_java_source_scan_for_nested_java_file() {
        use std::os::unix::fs::PermissionsExt;
        use std::time::{Duration, Instant};

        let temp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(temp.path()).unwrap();
        let root = base.join("project");
        std::fs::create_dir_all(root.join("src/com")).unwrap();

        let jdk = base.join("jdk21");
        std::fs::create_dir_all(jdk.join("bin")).unwrap();
        std::fs::write(jdk.join("release"), "JAVA_VERSION=\"21.0.1\"\n").unwrap();
        let java_bin = jdk.join("bin/java");
        std::fs::write(&java_bin, "#!/bin/sh\necho 'openjdk version \"21.0.1\"' >&2\n").unwrap();
        std::fs::set_permissions(&java_bin, std::fs::Permissions::from_mode(0o755)).unwrap();

        let host = Host::new(HostConfig { local_data_dir: base.join("local"), ..HostConfig::for_test(&base) });
        host.trust.decide(&root, true, false).unwrap();
        host.open_project("main", &root).unwrap();
        host.project("main")
            .unwrap()
            .settings
            .set(
                ide_workspace::SettingsScope::Project,
                "languages.java.jdk",
                serde_json::to_value(jdk.to_string_lossy().as_ref()).unwrap(),
            )
            .unwrap();

        // Initially no `.java` files exist; `has_sources` caches `false` under the active watcher.
        let initial = sdk_project_libraries(&host, "main", RequestId(1), Channel::new(|_| {})).await.unwrap();
        assert!(!initial.iter().any(|g| g.kind == "jdk"), "{initial:?}");

        // Create a `.java` file two levels down (`src/com/App.java` — `root`'s mtime is unchanged).
        std::fs::write(root.join("src/com/App.java"), "class App {}").unwrap();

        let deadline = Instant::now() + Duration::from_secs(5);
        let mut found_jdk = false;
        let mut req = 2u32;
        while Instant::now() < deadline {
            let groups = sdk_project_libraries(&host, "main", RequestId(req), Channel::new(|_| {})).await.unwrap();
            req += 1;
            if groups.iter().any(|g| g.kind == "jdk") {
                found_jdk = true;
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert!(found_jdk, "watcher should invalidate cached has_sources for nested .java creation");
        host.close_project("main");
    }
}

/// Cache tests for [`effective_python_recent`]. They only create virtualenv files and read
/// settings, so they run on every platform (the module above needs Unix shell scripts).
#[cfg(test)]
mod effective_python_cache_tests {
    use super::*;
    use crate::HostConfig;
    use std::path::Path;

    fn fake_venv(root: &Path, name: &str) -> PathBuf {
        let venv = root.join(name);
        let (bin, exe) = if cfg!(windows) { ("Scripts", "python.exe") } else { ("bin", "python") };
        let python = venv.join(bin).join(exe);
        std::fs::create_dir_all(python.parent().unwrap()).unwrap();
        std::fs::write(venv.join("pyvenv.cfg"), "home = /usr/bin\nversion = 3.12.1\n").unwrap();
        std::fs::write(&python, "").unwrap();
        python
    }

    fn effective_python_project(base: &Path, root: &Path) -> (Host, std::sync::Arc<crate::Project>) {
        let host = Host::new(HostConfig { local_data_dir: base.join("local"), ..HostConfig::for_test(base) });
        host.trust.decide(root, true, false).unwrap();
        host.open_project("main", root).unwrap();
        let project = host.project("main").unwrap();
        (host, project)
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn effective_python_cache_keeps_its_answer_until_the_ttl_expires() {
        use std::time::{Duration, Instant};
        let temp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(temp.path()).unwrap();
        let root = base.join("app");
        let member = base.join("member");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::create_dir_all(member.join("src")).unwrap();
        let root_python = fake_venv(&root, ".venv");
        let member_python = fake_venv(&member, ".venv");
        ide_workspace::workspace::Workspace::attach(&root, "ws", vec![root.clone(), member.clone()]).unwrap();
        let (host, project) = effective_python_project(&base, &root);
        let config = host.config_dir.clone();
        let cache: Mutex<Option<EffectivePythonCache>> = Mutex::new(None);
        let near = member.join("src/app.py");
        let start = Instant::now();

        assert_eq!(effective_python_cached(&cache, start, &config, &project, Some(&near)), Some(member_python.clone()));

        // Dropping the member from the workspace on disk would resolve to the primary
        // project's interpreter; within the TTL the cached member answer stays.
        ide_workspace::workspace::Workspace::save(&root, "ws", vec![root.clone()], false).unwrap();
        assert_eq!(effective_python_uncached(&config, &project, Some(&near)), Some(root_python.clone()));
        assert_eq!(
            effective_python_cached(&cache, start + Duration::from_millis(500), &config, &project, Some(&near)),
            Some(member_python)
        );

        // After the TTL the workspace is read again and the change is seen.
        assert_eq!(
            effective_python_cached(&cache, start + Duration::from_secs(2), &config, &project, Some(&near)),
            Some(root_python)
        );
        host.close_project("main");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn effective_python_cache_rereads_member_settings_after_the_ttl() {
        use std::time::{Duration, Instant};
        let temp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(temp.path()).unwrap();
        let root = base.join("app");
        let member = base.join("member");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::create_dir_all(&member).unwrap();
        let first = base.join("python-first");
        let second = base.join("python-second");
        for python in [&first, &second] {
            std::fs::write(python, "#!/bin/sh\necho 3.12.1\n").unwrap();
        }
        ide_workspace::workspace::Workspace::attach(&root, "ws", vec![root.clone(), member.clone()]).unwrap();
        let (host, project) = effective_python_project(&base, &root);
        let config = host.config_dir.clone();
        let set_member_python = |python: &Path| {
            ide_workspace::SettingsStore::load(&config, Some(&member))
                .set(
                    ide_workspace::SettingsScope::Project,
                    "languages.python.interpreter",
                    serde_json::Value::String(python.to_string_lossy().into_owned()),
                )
                .unwrap();
        };
        set_member_python(&first);
        let cache: Mutex<Option<EffectivePythonCache>> = Mutex::new(None);
        let near = member.join("src/app.py");
        let start = Instant::now();

        assert_eq!(effective_python_cached(&cache, start, &config, &project, Some(&near)), Some(first.clone()));

        // Rewriting the member's settings.toml would resolve to the second interpreter;
        // within the TTL the cached answer stays, and the uncached path sees the change.
        set_member_python(&second);
        assert_eq!(effective_python_uncached(&config, &project, Some(&near)), Some(second.clone()));
        assert_eq!(
            effective_python_cached(&cache, start + Duration::from_millis(500), &config, &project, Some(&near)),
            Some(first)
        );

        // After the TTL the settings file is read again and the change is seen.
        assert_eq!(
            effective_python_cached(&cache, start + Duration::from_secs(2), &config, &project, Some(&near)),
            Some(second)
        );
        host.close_project("main");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn effective_python_cache_separates_near_paths_and_project_roots() {
        use std::time::Instant;
        let temp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(temp.path()).unwrap();
        let (root, left, right, other) = (base.join("app"), base.join("left"), base.join("right"), base.join("other"));
        for dir in [&root, &left, &right, &other] {
            std::fs::create_dir_all(dir).unwrap();
        }
        let root_python = fake_venv(&root, ".venv");
        let left_python = fake_venv(&left, ".venv");
        let right_python = fake_venv(&right, ".venv");
        let other_python = fake_venv(&other, ".venv");
        ide_workspace::workspace::Workspace::attach(&root, "ws", vec![root.clone(), left.clone(), right.clone()])
            .unwrap();

        let host = Host::new(HostConfig { local_data_dir: base.join("local"), ..HostConfig::for_test(&base) });
        host.trust.decide(&root, true, false).unwrap();
        host.trust.decide(&other, true, false).unwrap();
        host.open_project("main", &root).unwrap();
        host.open_project("second", &other).unwrap();
        let project = host.project("main").unwrap();
        let other_project = host.project("second").unwrap();
        let cache: Mutex<Option<EffectivePythonCache>> = Mutex::new(None);
        let now = Instant::now();
        let near = |member: &Path| member.join("src/app.py");

        // Same project root, different near paths: one entry per member.
        assert_eq!(
            effective_python_cached(&cache, now, &host.config_dir, &project, Some(&near(&left))),
            Some(left_python)
        );
        assert_eq!(
            effective_python_cached(&cache, now, &host.config_dir, &project, Some(&near(&right))),
            Some(right_python)
        );
        assert_eq!(
            effective_python_cached(&cache, now, &host.config_dir, &project, Some(&near(&root))),
            Some(root_python.clone())
        );
        // Same config_dir and near, different project roots: separate entries too.
        assert_eq!(effective_python_cached(&cache, now, &host.config_dir, &project, None), Some(root_python));
        assert_eq!(effective_python_cached(&cache, now, &host.config_dir, &other_project, None), Some(other_python));
        host.close_project("main");
        host.close_project("second");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn effective_python_cache_memoizes_none_until_the_ttl_expires() {
        use std::time::{Duration, Instant};
        let temp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(temp.path()).unwrap();
        let root = base.join("app");
        std::fs::create_dir_all(&root).unwrap();
        let (host, project) = effective_python_project(&base, &root);
        let config = host.config_dir.clone();
        project
            .settings
            .set(ide_workspace::SettingsScope::Project, "languages.python.interpreter", serde_json::json!("target:web"))
            .unwrap();
        let cache: Mutex<Option<EffectivePythonCache>> = Mutex::new(None);
        let start = Instant::now();

        assert_eq!(effective_python_cached(&cache, start, &config, &project, None), None);

        // An interpreter appears after the first call; the cached `None` stays until the TTL.
        let python = fake_venv(&root, ".venv");
        project
            .settings
            .set(ide_workspace::SettingsScope::Project, "languages.python.interpreter", serde_json::Value::Null)
            .unwrap();
        assert_eq!(effective_python_uncached(&config, &project, None), Some(python.clone()));
        assert_eq!(effective_python_cached(&cache, start + Duration::from_millis(500), &config, &project, None), None);
        assert_eq!(
            effective_python_cached(&cache, start + Duration::from_secs(2), &config, &project, None),
            Some(python)
        );
        host.close_project("main");
    }
}

ide_command::domain!(
    sdk:
    sdk_detect,
    sdk_inspect,
    sdk_dotnet_pin,
    sdk_dotnet_status,
    sdk_dotnet_user_secrets,
    sdk_flutter_at,
    sdk_jdk_at,
    sdk_locate_tools,
    sdk_php_composer_install,
    sdk_php_effective,
    sdk_php_language_level,
    sdk_php_xdebug,
    sdk_project_libraries,
    sdk_python_create_venv,
    sdk_python_effective,
    sdk_python_hatch_envs,
    sdk_python_interpreter,
    sdk_python_packages,
    sdk_python_package_index,
    sdk_python_pip,
    sdk_python_add_package,
    sdk_python_install_requirements,
    sdk_python_project_interpreters,
    sdk_python_sys_path,
    sdk_python_user_path_problems,
);
