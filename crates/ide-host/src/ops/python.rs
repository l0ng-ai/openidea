use crate::project::Project;
use ide_core::IdeResult;
use ide_dap::LaunchConfig;
use ide_workspace::roots::{RootKind, SourceFolder};
use parking_lot::Mutex;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

/// The project's import roots, put on `PYTHONPATH` by runs, debug sessions and consoles.
pub(super) fn paths(project: &Project) -> Vec<PathBuf> {
    import_roots(&project.root, project.content_roots(), &project.roots().roots)
}

/// [`paths`] for editor requests, which may answer from the last second's roots.
pub(super) fn recent_paths(project: &Project) -> Vec<PathBuf> {
    cached_import_roots(project, Instant::now())
}

/// Import roots per project root, with the instant they were computed.
type ImportRootsCache = HashMap<PathBuf, (Instant, Vec<PathBuf>)>;

/// [`paths`] memoized per project root for a second: navigation and fixture requests repeat it
/// on hot paths (every document change, every keystroke in a test signature), and recomputing
/// reads the workspace file and runs build-system root discovery. The short TTL keeps settings,
/// workspace and `__init__.py` edits near-immediate.
fn cached_import_roots(project: &Project, now: Instant) -> Vec<PathBuf> {
    static CACHE: Mutex<Option<ImportRootsCache>> = Mutex::new(None);
    const TTL: Duration = Duration::from_secs(1);
    const CAP: usize = 256;
    if let Some((at, roots)) = CACHE.lock().as_ref().and_then(|m| m.get(&project.root))
        && now.saturating_duration_since(*at) < TTL
    {
        return roots.clone();
    }
    let roots = paths(project);
    {
        let mut cache = CACHE.lock();
        let map = cache.get_or_insert_with(HashMap::new);
        if map.len() >= CAP {
            map.retain(|_, (at, _)| now.saturating_duration_since(*at) < TTL);
            if map.len() >= CAP {
                map.clear();
            }
        }
        map.insert(project.root.clone(), (now, roots.clone()));
    }
    roots
}

/// A project's Python interpreter and the `site-packages` folders it sees.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct PythonEnvironment {
    #[cfg_attr(not(test), allow(dead_code))]
    pub(super) interpreter: PathBuf,
    pub(super) site_packages: Vec<PathBuf>,
}

/// What a cached [`PythonEnvironment`] was resolved for: the project root, the file (`near`)
/// whose workspace member applies, the config folder its settings come from, and the configured
/// interpreter setting (a changed setting misses the cache at once).
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct PythonEnvironmentKey {
    root: PathBuf,
    near: Option<PathBuf>,
    config_dir: Option<PathBuf>,
    setting: String,
}

/// Resolved Python environments per key, with the instant they were computed.
type PythonEnvironmentCache = HashMap<PythonEnvironmentKey, (Instant, PythonEnvironment)>;

/// How long a resolved interpreter and its `site-packages` are reused.
const PYTHON_ENVIRONMENT_TTL: Duration = Duration::from_secs(1);

/// Most entries kept before expired ones are swept on the next insert.
const PYTHON_ENVIRONMENT_CAP: usize = 256;

static PYTHON_ENVIRONMENTS: Mutex<Option<PythonEnvironmentCache>> = Mutex::new(None);

/// The project's Python interpreter and the `site-packages` folders it sees, reused for a
/// second: the stub gutter and pytest fixture requests repeat the lookup on hot paths (every
/// document change, every keystroke in a test signature), and resolving it walks the settings,
/// virtualenv folders and pinned tool configs before reading `site-packages`. Keyed by project
/// root (and `near`, for library lookups), so projects stay separate; a changed interpreter
/// setting misses at once, and a lookup that finds no interpreter is not cached.
pub(super) fn recent_python(project: &Project) -> Option<PythonEnvironment> {
    cached_project_python(&PYTHON_ENVIRONMENTS, project, Instant::now())
}

/// [`recent_python`] for the interpreter of the workspace member holding `near`.
pub(super) fn recent_effective_python(config_dir: &Path, project: &Project, near: &Path) -> Option<PythonEnvironment> {
    cached_effective_python(&PYTHON_ENVIRONMENTS, config_dir, project, near, Instant::now())
}

fn cached_project_python(
    cache: &Mutex<Option<PythonEnvironmentCache>>,
    project: &Project,
    now: Instant,
) -> Option<PythonEnvironment> {
    let key = PythonEnvironmentKey {
        root: project.root.clone(),
        near: None,
        config_dir: None,
        setting: configured_interpreter(project),
    };
    cached_python_environment(cache, now, key, || {
        let python = ide_sdk::apply::python_interpreter(&project.root, &project.settings.effective())?;
        Some(resolved_python(python))
    })
}

fn cached_effective_python(
    cache: &Mutex<Option<PythonEnvironmentCache>>,
    config_dir: &Path,
    project: &Project,
    near: &Path,
    now: Instant,
) -> Option<PythonEnvironment> {
    let key = PythonEnvironmentKey {
        root: project.root.clone(),
        near: Some(near.to_path_buf()),
        config_dir: Some(config_dir.to_path_buf()),
        setting: configured_interpreter(project),
    };
    cached_python_environment(cache, now, key, || {
        let python = super::sdk::effective_python(config_dir, project, Some(near))?;
        Some(resolved_python(python))
    })
}

/// `languages.python.interpreter` as currently set; part of the cache key so a changed setting is
/// picked up without waiting for the TTL.
fn configured_interpreter(project: &Project) -> String {
    project.settings.read_effective(|settings| settings.languages.python.interpreter.clone())
}

fn resolved_python(interpreter: PathBuf) -> PythonEnvironment {
    let site_packages = super::python_stubs::interpreter_site_packages(&interpreter);
    PythonEnvironment { interpreter, site_packages }
}

fn cached_python_environment(
    cache: &Mutex<Option<PythonEnvironmentCache>>,
    now: Instant,
    key: PythonEnvironmentKey,
    resolve: impl FnOnce() -> Option<PythonEnvironment>,
) -> Option<PythonEnvironment> {
    if let Some((at, environment)) = cache.lock().as_ref().and_then(|map| map.get(&key))
        && now.saturating_duration_since(*at) < PYTHON_ENVIRONMENT_TTL
    {
        return Some(environment.clone());
    }
    let Some(environment) = resolve() else {
        // Do not cache a failed lookup: a virtualenv created while the project is open is seen
        // by the next request.
        let mut guard = cache.lock();
        if let Some(map) = guard.as_mut() {
            map.remove(&key);
        }
        return None;
    };
    let mut guard = cache.lock();
    let map = guard.get_or_insert_with(HashMap::new);
    if map.len() >= PYTHON_ENVIRONMENT_CAP {
        map.retain(|_, (at, _)| now.saturating_duration_since(*at) < PYTHON_ENVIRONMENT_TTL);
        if map.len() >= PYTHON_ENVIRONMENT_CAP {
            map.clear();
        }
    }
    map.insert(key, (now, environment.clone()));
    Some(environment)
}

/// `root`, the content roots, then the Source and Test roots. A detected root that is itself a
/// package (it holds `__init__.py`, like an Odoo addon or its `tests` folder) is left out:
/// importing from it would give its modules a second top-level name, and a project with
/// thousands of them made `PYTHONPATH` longer than a process environment can hold (#7083).
/// Folders the user marked always count.
fn import_roots(root: &Path, content_roots: Vec<PathBuf>, roots: &[SourceFolder]) -> Vec<PathBuf> {
    let mut paths = vec![root.to_path_buf()];
    paths.extend(content_roots);
    let mut seen: HashSet<PathBuf> = paths.iter().cloned().collect();
    for folder in roots {
        if !matches!(folder.kind, RootKind::Source | RootKind::Test) {
            continue;
        }
        let path = root.join(&folder.path);
        if folder.detected_from.is_some() && path.join("__init__.py").is_file() {
            continue;
        }
        if seen.insert(path.clone()) {
            paths.push(path);
        }
    }
    paths
}

/// `paths` plus the folders added to the paths of the interpreter a launch uses (All
/// Interpreters › Show Paths): `command` when it names a Python executable, else the
/// interpreter of the project or workspace member at `near`. Run, Debug and the console
/// resolve it the same way, so the same file imports the same modules in each.
pub(super) fn with_user_paths(
    mut paths: Vec<PathBuf>,
    config_dir: &Path,
    project: &Project,
    command: Option<&str>,
    near: Option<&Path>,
) -> Vec<PathBuf> {
    if let Some(python) = launch_python(config_dir, project, command, near) {
        for path in ide_sdk::apply::interpreter_user_paths(&python, &project.settings.effective()) {
            if !paths.contains(&path) {
                paths.push(path);
            }
        }
    }
    paths
}

/// The interpreter a launch uses: `command` when it names a Python executable, else the
/// interpreter of the project or workspace member at `near`.
fn launch_python(config_dir: &Path, project: &Project, command: Option<&str>, near: Option<&Path>) -> Option<PathBuf> {
    let named = command
        .filter(|c| ide_sdk::apply::is_python_command(c))
        .map(PathBuf::from)
        .filter(|p| p.is_absolute() && p.is_file())
        .map(|p| ide_core::project_roots::resolve(&project.root, &p));
    named.or_else(|| super::sdk::effective_python(config_dir, project, near))
}

/// The conda environment of the interpreter a launch uses ([`launch_python`]), to activate.
pub(super) fn conda_prefix(
    config_dir: &Path,
    project: &Project,
    command: Option<&str>,
    near: Option<&Path>,
) -> Option<PathBuf> {
    conda_environment(config_dir, project, command, near).map(|conda| conda.prefix)
}

pub(super) fn conda_environment(
    config_dir: &Path,
    project: &Project,
    command: Option<&str>,
    near: Option<&Path>,
) -> Option<ide_run::CondaEnvironment> {
    let interpreter = launch_python(config_dir, project, command, near)?;
    let prefix = ide_sdk::apply::conda_env_prefix(&interpreter)?;
    Some(ide_run::CondaEnvironment { interpreter, prefix })
}

/// The interpreter a debugpy launch names (`"python": "<executable>"`), if it names one.
pub(super) fn debug_python(config: &LaunchConfig) -> Option<String> {
    let extra: serde_json::Value = serde_json::from_str(config.extra_json.as_deref()?).ok()?;
    extra.get("python")?.as_str().map(str::to_owned)
}

/// Adds the project's import paths, and the Plots tool window's backend (`plots`, with the folder
/// the debuggee starts in), to a debugpy launch's environment.
pub(super) fn prepare_debug(
    config: &mut LaunchConfig,
    paths: &[PathBuf],
    plots: Option<(&ide_run::plots::Plots, &Path)>,
    conda: Option<&Path>,
) -> IdeResult<()> {
    // Adapter-specific env takes precedence over the common launch fields in DAP.
    let mut extra: Option<serde_json::Value> = config.extra_json.as_deref().and_then(|s| serde_json::from_str(s).ok());
    // A custom adapter may run on another host; local paths are not portable.
    if extra.as_ref().is_some_and(|e| e.get("debugServer").is_some()) {
        return Ok(());
    }
    let plots = plots.filter(|_| !config.env.contains_key("MPLBACKEND"));
    if let Some(env) = extra.as_mut().and_then(|e| e.get_mut("env")) {
        if env.is_null() {
            *env = serde_json::json!({});
        }
        let Some(object) = env.as_object_mut() else {
            return Ok(());
        };
        let mut vars: BTreeMap<String, String> =
            object.iter().filter_map(|(k, v)| Some((k.clone(), v.as_str()?.to_owned()))).collect();
        let inherit = !vars.contains_key("PYTHONPATH");
        let user_set: std::collections::HashSet<String> = vars.keys().cloned().collect();
        ide_run::python_path::extend(&mut vars, paths, inherit)?;
        if let Some(prefix) = conda {
            // debugpy hands this env to the debuggee: PATH must keep the inherited entries.
            ide_run::python_path::activate_conda(&mut vars, prefix, true, |k| user_set.contains(k))?;
        }
        if let Some((plots, dir)) = plots {
            ide_run::plots::add(&mut vars, plots, Some(dir))?;
        }
        for (key, value) in vars {
            object.insert(key, serde_json::json!(value));
        }
        config.extra_json = extra.map(|e| e.to_string());
    } else {
        let user_set: std::collections::HashSet<String> = config.env.keys().cloned().collect();
        ide_run::python_path::extend(&mut config.env, paths, true)?;
        if let Some(prefix) = conda {
            ide_run::python_path::activate_conda(&mut config.env, prefix, true, |k| user_set.contains(k))?;
        }
        if let Some((plots, dir)) = plots {
            ide_run::plots::add(&mut config.env, plots, Some(dir))?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    #[test]
    fn detected_package_folders_are_not_import_roots() {
        use ide_workspace::roots::{RootKind, SourceFolder};
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        for file in ["src/pkg/__init__.py", "addon/__init__.py", "addon/tests/__init__.py", "marked/__init__.py"] {
            let path = root.join(file);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, "").unwrap();
        }
        std::fs::create_dir_all(root.join("tests")).unwrap();
        let folder = |path: &str, kind, detected: bool| SourceFolder {
            path: path.into(),
            kind,
            detected_from: detected.then(|| "pyproject.toml".into()),
        };
        let roots = [
            folder("src", RootKind::Source, true),
            folder("tests", RootKind::Test, true),
            folder("addon", RootKind::Source, true),
            folder("addon/tests", RootKind::Test, true),
            folder("marked", RootKind::Source, false),
            folder("build", RootKind::Excluded, true),
            folder("src", RootKind::Source, true),
        ];
        assert_eq!(
            super::import_roots(root, vec![], &roots),
            [root.to_path_buf(), root.join("src"), root.join("tests"), root.join("marked")],
            "detected packages are left out, a folder the user marked stays, no duplicates"
        );
    }

    use super::*;

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn import_roots_are_cached_until_the_ttl_expires() {
        use crate::{Host, HostConfig};
        let temp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(temp.path()).unwrap();
        let root = base.join("project");
        std::fs::create_dir_all(root.join("src")).unwrap();
        std::fs::write(root.join("pyproject.toml"), "[project]\nname = \"demo\"\n").unwrap();
        let host = Host::new(HostConfig::for_test(&base));
        let project = host.open_project("main", &root).unwrap();

        let now = Instant::now();
        assert_eq!(cached_import_roots(&project, now), [root.clone(), root.join("src")]);

        // A newly created __init__.py makes src a detected package, which is left out of the
        // import roots; the cache serves the previous result until its TTL passes.
        std::fs::write(root.join("src/__init__.py"), "").unwrap();
        assert_eq!(
            cached_import_roots(&project, now + Duration::from_millis(999)),
            [root.clone(), root.join("src")],
            "a cached entry is served inside the TTL"
        );
        assert_eq!(
            cached_import_roots(&project, now + Duration::from_secs(1)),
            [root],
            "an expired entry is recomputed"
        );
        host.close_project("main");
    }

    /// A fake virtualenv with its interpreter and one `site-packages` folder.
    fn fake_python_env(root: &Path, name: &str) -> (PathBuf, PathBuf, PathBuf) {
        let env = root.join(name);
        let (bin, exe) = if cfg!(windows) { ("Scripts", "python.exe") } else { ("bin", "python") };
        let python = env.join(bin).join(exe);
        std::fs::create_dir_all(python.parent().unwrap()).unwrap();
        std::fs::write(env.join("pyvenv.cfg"), "home = /usr/bin\n").unwrap();
        std::fs::write(&python, "").unwrap();
        let site = if cfg!(windows) {
            env.join("Lib").join("site-packages")
        } else {
            env.join("lib").join("python3.12").join("site-packages")
        };
        std::fs::create_dir_all(&site).unwrap();
        (env, python, site)
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn python_environment_is_cached_until_the_ttl_expires() {
        use crate::{Host, HostConfig};
        let temp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(temp.path()).unwrap();
        let root = base.join("project");
        std::fs::create_dir_all(&root).unwrap();
        let (env, python, site) = fake_python_env(&root, ".venv");
        let host = Host::new(HostConfig::for_test(&base));
        host.trust.decide(&root, true, false).unwrap();
        let project = host.open_project("main", &root).unwrap();
        let cache: Mutex<Option<PythonEnvironmentCache>> = Mutex::new(None);
        let now = Instant::now();

        let first = cached_project_python(&cache, &project, now).expect("the project virtualenv is found");
        assert_eq!(first.interpreter, python);
        assert_eq!(first.site_packages, std::slice::from_ref(&site));

        // A new site-packages folder appears; the cached entry answers inside the TTL.
        let added = env.join("lib").join("python3.13").join("site-packages");
        std::fs::create_dir_all(&added).unwrap();
        let cached = cached_project_python(&cache, &project, now + Duration::from_millis(999)).unwrap();
        assert_eq!(cached, first, "an entry is reused inside the TTL");
        assert!(!cached.site_packages.contains(&added));

        // After the TTL the interpreter is resolved again and reads the new folder.
        let expired = cached_project_python(&cache, &project, now + Duration::from_secs(1)).unwrap();
        assert_eq!(expired.interpreter, python);
        assert!(expired.site_packages.contains(&site));
        assert!(expired.site_packages.contains(&added));
        host.close_project("main");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn python_environment_recomputes_when_the_interpreter_setting_changes() {
        use crate::{Host, HostConfig};
        let temp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(temp.path()).unwrap();
        let root = base.join("project");
        std::fs::create_dir_all(&root).unwrap();
        let (_, first_python, first_site) = fake_python_env(&root, "env-one");
        let (_, second_python, second_site) = fake_python_env(&root, "env-two");
        let host = Host::new(HostConfig::for_test(&base));
        host.trust.decide(&root, true, false).unwrap();
        let project = host.open_project("main", &root).unwrap();
        let set_interpreter = |python: &Path| {
            project
                .settings
                .set(
                    ide_workspace::SettingsScope::Project,
                    "languages.python.interpreter",
                    serde_json::json!(python.to_string_lossy().into_owned()),
                )
                .unwrap();
        };
        set_interpreter(&first_python);
        let cache: Mutex<Option<PythonEnvironmentCache>> = Mutex::new(None);
        let now = Instant::now();

        let first = cached_project_python(&cache, &project, now).unwrap();
        assert_eq!(first.interpreter, first_python);
        assert_eq!(first.site_packages, [first_site]);

        // A changed setting misses the cache at once, before the TTL passes.
        set_interpreter(&second_python);
        let second = cached_project_python(&cache, &project, now).unwrap();
        assert_eq!(second.interpreter, second_python);
        assert_eq!(second.site_packages, [second_site]);
        host.close_project("main");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn python_environments_are_cached_per_project_root() {
        use crate::{Host, HostConfig};
        let temp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(temp.path()).unwrap();
        let left_root = base.join("left");
        let right_root = base.join("right");
        std::fs::create_dir_all(&left_root).unwrap();
        std::fs::create_dir_all(&right_root).unwrap();
        let (_, left_python, left_site) = fake_python_env(&left_root, ".venv");
        let (_, right_python, right_site) = fake_python_env(&right_root, ".venv");
        let host = Host::new(HostConfig::for_test(&base));
        host.trust.decide(&left_root, true, false).unwrap();
        host.trust.decide(&right_root, true, false).unwrap();
        let left = host.open_project("left", &left_root).unwrap();
        let right = host.open_project("right", &right_root).unwrap();
        let cache: Mutex<Option<PythonEnvironmentCache>> = Mutex::new(None);
        let now = Instant::now();

        let left_env = cached_project_python(&cache, &left, now).unwrap();
        let right_env = cached_project_python(&cache, &right, now).unwrap();
        assert_eq!((left_env.interpreter, left_env.site_packages), (left_python, vec![left_site]));
        assert_eq!((right_env.interpreter, right_env.site_packages), (right_python, vec![right_site]));
        host.close_project("left");
        host.close_project("right");
    }

    #[test]
    fn python_environment_failures_are_not_cached() {
        use std::cell::Cell;
        let cache: Mutex<Option<PythonEnvironmentCache>> = Mutex::new(None);
        let key = PythonEnvironmentKey {
            root: PathBuf::from("project"),
            near: None,
            config_dir: None,
            setting: String::new(),
        };
        let now = Instant::now();
        let calls = Cell::new(0);
        let lookup = || {
            cached_python_environment(&cache, now, key.clone(), || {
                calls.set(calls.get() + 1);
                if calls.get() == 1 {
                    None
                } else {
                    Some(PythonEnvironment {
                        interpreter: PathBuf::from("project/.venv/bin/python"),
                        site_packages: vec![PathBuf::from("project/.venv/lib/python3.12/site-packages")],
                    })
                }
            })
        };

        assert!(lookup().is_none());
        assert_eq!(calls.get(), 1);
        let found = lookup().expect("the failed lookup was not cached");
        assert_eq!(found.interpreter, Path::new("project/.venv/bin/python"));
        assert_eq!(found.site_packages, [PathBuf::from("project/.venv/lib/python3.12/site-packages")]);
        assert_eq!(calls.get(), 2, "the second call resolved again");
        assert_eq!(lookup(), Some(found));
        assert_eq!(calls.get(), 2, "a resolved environment is reused inside the TTL");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn python_environment_for_a_member_is_cached_until_the_ttl_expires() {
        use super::*;
        use crate::{Host, HostConfig};
        let temp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(temp.path()).unwrap();
        let root = base.join("app");
        let member = base.join("member");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::create_dir_all(member.join("src")).unwrap();
        let (_, root_python, root_site) = fake_python_env(&root, ".venv");
        let (_, member_python, member_site) = fake_python_env(&member, ".venv");
        ide_workspace::workspace::Workspace::attach(&root, "ws", vec![root.clone(), member.clone()]).unwrap();
        let host = Host::new(HostConfig { local_data_dir: base.join("local"), ..HostConfig::for_test(&base) });
        host.trust.decide(&root, true, false).unwrap();
        host.open_project("main", &root).unwrap();
        let project = host.project("main").unwrap();
        let cache: Mutex<Option<PythonEnvironmentCache>> = Mutex::new(None);
        let near = member.join("src/app.py");
        let start = Instant::now();

        let member_env = cached_effective_python(&cache, &host.config_dir, &project, &near, start).unwrap();
        assert_eq!(member_env.interpreter, member_python);
        assert_eq!(member_env.site_packages, [member_site]);

        // Dropping the member from the workspace on disk would resolve to the primary project's
        // interpreter; within the TTL the cached member answer stays.
        ide_workspace::workspace::Workspace::save(&root, "ws", vec![root.clone()], false).unwrap();
        assert_eq!(
            crate::ops::sdk::effective_python(&host.config_dir, &project, Some(&near)),
            Some(root_python.clone())
        );
        let cached =
            cached_effective_python(&cache, &host.config_dir, &project, &near, start + Duration::from_millis(500))
                .unwrap();
        assert_eq!(cached.interpreter, member_python);

        // After the TTL the workspace is read again and the change is seen.
        let expired =
            cached_effective_python(&cache, &host.config_dir, &project, &near, start + Duration::from_secs(2)).unwrap();
        assert_eq!(expired.interpreter, root_python);
        assert_eq!(expired.site_packages, [root_site]);
        host.close_project("main");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn python_environment_rereads_member_settings_after_the_ttl() {
        use super::*;
        use crate::{Host, HostConfig};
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
        let host = Host::new(HostConfig { local_data_dir: base.join("local"), ..HostConfig::for_test(&base) });
        host.trust.decide(&root, true, false).unwrap();
        host.open_project("main", &root).unwrap();
        let project = host.project("main").unwrap();
        let set_member_python = |python: &Path| {
            ide_workspace::SettingsStore::load(&host.config_dir, Some(&member))
                .set(
                    ide_workspace::SettingsScope::Project,
                    "languages.python.interpreter",
                    serde_json::Value::String(python.to_string_lossy().into_owned()),
                )
                .unwrap();
        };
        set_member_python(&first);
        let cache: Mutex<Option<PythonEnvironmentCache>> = Mutex::new(None);
        let near = member.join("src/app.py");
        let start = Instant::now();

        let first_env = cached_effective_python(&cache, &host.config_dir, &project, &near, start).unwrap();
        assert_eq!(first_env.interpreter, first);

        // Rewriting the member's settings.toml would resolve to the second interpreter; within
        // the TTL the cached answer stays, and the uncached path sees the change.
        set_member_python(&second);
        assert_eq!(crate::ops::sdk::effective_python(&host.config_dir, &project, Some(&near)), Some(second.clone()));
        let cached =
            cached_effective_python(&cache, &host.config_dir, &project, &near, start + Duration::from_millis(500))
                .unwrap();
        assert_eq!(cached.interpreter, first);

        // After the TTL the settings file is read again and the change is seen.
        let expired =
            cached_effective_python(&cache, &host.config_dir, &project, &near, start + Duration::from_secs(2)).unwrap();
        assert_eq!(expired.interpreter, second);
        host.close_project("main");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn python_environments_are_cached_per_member_path_and_project_root() {
        use super::*;
        use crate::{Host, HostConfig};
        let temp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(temp.path()).unwrap();
        let (root, left, right, other) = (base.join("app"), base.join("left"), base.join("right"), base.join("other"));
        for dir in [&root, &left, &right, &other] {
            std::fs::create_dir_all(dir).unwrap();
        }
        let (_, root_python, _) = fake_python_env(&root, ".venv");
        let (_, left_python, _) = fake_python_env(&left, ".venv");
        let (_, right_python, _) = fake_python_env(&right, ".venv");
        let (_, other_python, _) = fake_python_env(&other, ".venv");
        ide_workspace::workspace::Workspace::attach(&root, "ws", vec![root.clone(), left.clone(), right.clone()])
            .unwrap();
        let host = Host::new(HostConfig { local_data_dir: base.join("local"), ..HostConfig::for_test(&base) });
        host.trust.decide(&root, true, false).unwrap();
        host.trust.decide(&other, true, false).unwrap();
        host.open_project("main", &root).unwrap();
        host.open_project("second", &other).unwrap();
        let project = host.project("main").unwrap();
        let other_project = host.project("second").unwrap();
        let cache: Mutex<Option<PythonEnvironmentCache>> = Mutex::new(None);
        let now = Instant::now();
        let near = |member: &Path| member.join("src/app.py");
        let interpreter = |environment: Option<PythonEnvironment>| environment.map(|env| env.interpreter);

        // Same project root, different near paths: one entry per member.
        assert_eq!(
            interpreter(cached_effective_python(&cache, &host.config_dir, &project, &near(&left), now)),
            Some(left_python)
        );
        assert_eq!(
            interpreter(cached_effective_python(&cache, &host.config_dir, &project, &near(&right), now)),
            Some(right_python)
        );
        assert_eq!(
            interpreter(cached_effective_python(&cache, &host.config_dir, &project, &near(&root), now)),
            Some(root_python.clone())
        );
        // The project-wide lookup keeps its own entry, and another project root is separate too.
        assert_eq!(interpreter(cached_project_python(&cache, &project, now)), Some(root_python));
        assert_eq!(interpreter(cached_project_python(&cache, &other_project, now)), Some(other_python));
        host.close_project("main");
        host.close_project("second");
    }

    #[test]
    fn debug_activates_the_interpreters_conda_environment() {
        let root = std::env::temp_dir().join("project");
        let prefix = std::env::temp_dir().join("miniforge3").join("envs").join("ds");
        let mut config = LaunchConfig {
            name: "Python".into(),
            adapter: "debugpy".into(),
            request: "launch".into(),
            program: None,
            args: vec![],
            cwd: None,
            env: BTreeMap::new(),
            // A PYTHONPATH of its own must not cut PATH down to the environment's folders.
            extra_json: Some(
                serde_json::json!({"env": {"CONDA_DEFAULT_ENV": "mine", "PYTHONPATH": "src"}}).to_string(),
            ),
            elevated: false,
        };
        prepare_debug(&mut config, std::slice::from_ref(&root), None, Some(&prefix)).unwrap();
        let value: serde_json::Value = serde_json::from_str(config.extra_json.as_deref().unwrap()).unwrap();
        let env = &value["env"];
        assert_eq!(env["CONDA_PREFIX"], prefix.to_string_lossy().as_ref());
        assert_eq!(env["CONDA_DEFAULT_ENV"], "mine");
        let path = env.as_object().unwrap().iter().find(|(k, _)| k.eq_ignore_ascii_case("PATH")).unwrap().1;
        let path: Vec<_> = std::env::split_paths(path.as_str().unwrap()).collect();
        assert!(path[0].starts_with(&prefix), "{path:?}");
        let inherited = ide_run::system_env().into_iter().find(|(k, _)| k.eq_ignore_ascii_case("PATH")).unwrap().1;
        let system = std::env::split_paths(&inherited).next().unwrap();
        assert!(path.contains(&system), "{path:?} lacks {system:?}");
    }

    #[test]
    fn debug_preserves_remote_paths_and_handles_null_env() {
        let root = std::env::temp_dir().join("project");
        let mut config = LaunchConfig {
            name: "Python".into(),
            adapter: "debugpy".into(),
            request: "launch".into(),
            program: None,
            args: vec![],
            cwd: None,
            env: BTreeMap::new(),
            extra_json: Some(serde_json::json!({"env": null, "debugServer": "remote:5678"}).to_string()),
            elevated: false,
        };
        let before = config.extra_json.clone();
        prepare_debug(&mut config, std::slice::from_ref(&root), None, None).unwrap();
        assert_eq!(config.extra_json, before);
        assert!(config.env.is_empty());
        config.extra_json = Some(serde_json::json!({"env": null}).to_string());
        prepare_debug(&mut config, std::slice::from_ref(&root), None, None).unwrap();
        let value: serde_json::Value = serde_json::from_str(config.extra_json.as_deref().unwrap()).unwrap();
        let paths = std::env::split_paths(value["env"]["PYTHONPATH"].as_str().unwrap()).collect::<Vec<_>>();
        assert_eq!(paths[0], root);
    }

    #[test]
    fn debug_uses_the_effective_environment_field() {
        for extra in [false, true] {
            let root = std::env::temp_dir().join("project");
            let vendor = root.join("vendor");
            let vars = BTreeMap::from([("PYTHONPATH".into(), vendor.to_string_lossy().into_owned())]);
            let mut config = LaunchConfig {
                name: "Python".into(),
                adapter: "debugpy".into(),
                request: "launch".into(),
                program: Some("app/main.py".into()),
                args: vec![],
                cwd: None,
                env: vars.clone(),
                extra_json: extra.then(|| serde_json::json!({"env": vars}).to_string()),
                elevated: false,
            };
            prepare_debug(&mut config, std::slice::from_ref(&root), None, None).unwrap();
            let vars: BTreeMap<String, String> = if extra {
                let value: serde_json::Value = serde_json::from_str(config.extra_json.as_deref().unwrap()).unwrap();
                serde_json::from_value(value["env"].clone()).unwrap()
            } else {
                config.env
            };
            assert_eq!(std::env::split_paths(&vars["PYTHONPATH"]).collect::<Vec<_>>(), [root, vendor]);
        }
    }

    #[test]
    fn debug_adds_the_plots_backend_to_the_launch_env_unless_it_sets_one() {
        let root = std::env::temp_dir().join("project");
        if ide_core::process::host_var_os_in(&root, "MPLBACKEND").is_some() {
            eprintln!("skipped: this machine sets MPLBACKEND");
            return;
        }
        let plots = ide_run::plots::Plots { backend: root.join("backend"), dir: root.join("plots") };
        let launch = |extra: serde_json::Value, env: BTreeMap<String, String>| LaunchConfig {
            name: "Python".into(),
            adapter: "debugpy".into(),
            request: "launch".into(),
            program: Some("main.py".into()),
            args: vec![],
            cwd: None,
            env,
            extra_json: Some(extra.to_string()),
            elevated: false,
        };
        let env_of = |config: &LaunchConfig| -> serde_json::Value {
            serde_json::from_str::<serde_json::Value>(config.extra_json.as_deref().unwrap()).unwrap()["env"].clone()
        };

        // The launch's own variables stay as they are, other values included.
        let mut config = launch(serde_json::json!({"env": {"DEBUG": "1", "LEVEL": 3}}), BTreeMap::new());
        prepare_debug(&mut config, std::slice::from_ref(&root), Some((&plots, &root)), None).unwrap();
        let env = env_of(&config);
        assert_eq!((env["DEBUG"].as_str(), env["LEVEL"].as_i64()), (Some("1"), Some(3)));
        assert_eq!(env["MPLBACKEND"], "module://openidea_matplotlib_backend");
        assert_eq!(env["OPENIDEA_PLOTS_DIR"], plots.dir.to_string_lossy().as_ref());
        let path: Vec<_> = std::env::split_paths(env["PYTHONPATH"].as_str().unwrap()).collect();
        // A PYTHONPATH this machine sets follows.
        assert_eq!(path[..2], [plots.backend.clone(), root.clone()]);

        // A backend the launch names, in either environment field, is kept.
        let mut config = launch(serde_json::json!({"env": {"MPLBACKEND": "Agg"}}), BTreeMap::new());
        prepare_debug(&mut config, std::slice::from_ref(&root), Some((&plots, &root)), None).unwrap();
        let env = env_of(&config);
        assert_eq!(env["MPLBACKEND"], "Agg");
        assert!(env.get("OPENIDEA_PLOTS_DIR").is_none());
        let own = BTreeMap::from([("MPLBACKEND".into(), "TkAgg".into())]);
        let mut config = launch(serde_json::json!({}), own);
        prepare_debug(&mut config, std::slice::from_ref(&root), Some((&plots, &root)), None).unwrap();
        assert_eq!(config.env["MPLBACKEND"], "TkAgg");
        assert!(!config.env.contains_key("OPENIDEA_PLOTS_DIR"));
    }
}
