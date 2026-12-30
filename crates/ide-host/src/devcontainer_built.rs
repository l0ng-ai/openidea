//! What a dev container was built from: its configuration is remembered when `devcontainer up`
//! creates the container and compared the next time the folder is opened in it. `devcontainer up`
//! itself starts an existing container without looking at the configuration again.

use crate::ops::devcontainer::project_override_key;
use ide_core::{IdeError, IdeResult};
use ide_docker::DockerEndpoint;
use ide_remote::devcontainer::{CONFIG_LABEL, FOLDER_LABEL, Target, Up, label_value};
use ide_workspace::devcontainer::{load_with_config, substitute};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use specta::Type;
use std::collections::BTreeMap;
use std::path::{Component, Path, PathBuf};
use std::time::Duration;

const FILE: &str = "devcontainer-built.json";
const COMPOSE_TIMEOUT: Duration = Duration::from_secs(20);
static LOCK: parking_lot::Mutex<()> = parking_lot::Mutex::new(());
/// The configurations (by [`project_override_key`]) `devcontainer up` runs for now.
static STARTING: parking_lot::Mutex<Vec<String>> = parking_lot::Mutex::new(Vec::new());

/// Properties of `devcontainer.json` whose change doesn't ask for a rebuild: the CLI or the IDE
/// reads them again on every open, or they don't change what is in the container. (The CLI runs
/// `postStartCommand` and `postAttachCommand` as they were when the container was created.)
const NO_REBUILD: &[&str] = &[
    "$schema",
    "customizations",
    "forwardPorts",
    "initializeCommand",
    "name",
    "otherPortsAttributes",
    "portsAttributes",
    "postAttachCommand",
    "postStartCommand",
    "remoteEnv",
    "shutdownAction",
    "userEnvProbe",
    "waitFor",
];

/// An existing dev container whose configuration changed since it was built.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct DevContainerConfigChange {
    pub container: String,
    /// The changed files, relative to the project folder (as they are when outside it).
    pub files: Vec<String>,
}

/// The files a container is built from, with a hash of each (`None`: missing).
type Files = BTreeMap<String, Option<String>>;

#[derive(Clone, Debug, Serialize, Deserialize)]
struct Built {
    container: String,
    files: Files,
}

#[derive(Default, Serialize, Deserialize)]
struct Store {
    /// By [`project_override_key`]: a configuration has one container.
    #[serde(default)]
    projects: BTreeMap<String, Built>,
}

fn read_store(data_dir: &Path) -> Store {
    std::fs::read(data_dir.join(FILE)).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
}

fn save(data_dir: &Path, folder: &Path, config: &str, built: Built) -> IdeResult<()> {
    let _guard = LOCK.lock();
    let mut store = read_store(data_dir);
    store.projects.insert(project_override_key(folder, config), built);
    std::fs::create_dir_all(data_dir)?;
    let json = serde_json::to_vec_pretty(&store).map_err(|e| IdeError::internal(e.to_string()))?;
    let tmp = data_dir.join(format!("{FILE}.tmp.{}", std::process::id()));
    std::fs::write(&tmp, json)?;
    std::fs::rename(&tmp, data_dir.join(FILE)).inspect_err(|_| drop(std::fs::remove_file(&tmp)))?;
    Ok(())
}

fn hash(bytes: &[u8]) -> String {
    blake3::hash(bytes).to_hex().to_string()
}

/// A text file's hash; the line endings a checkout chose don't count.
fn hash_file(path: &Path) -> Option<String> {
    std::fs::read(path).ok().map(|b| hash(String::from_utf8_lossy(&b).replace("\r\n", "\n").as_bytes()))
}

/// Hash of the properties of `devcontainer.json` that need a rebuild, whatever their order and
/// comments. Variables stay as written: `${localEnv:SSH_AUTH_SOCK}` differs after every login.
fn hash_config(text: &str) -> Option<String> {
    let Value::Object(top) = serde_json::from_str(&ide_core::jsonc::strip(text)).ok()? else { return None };
    let mut json: Value = top.into_iter().filter(|(k, _)| !NO_REBUILD.contains(&k.as_str())).collect();
    // Of the requirements only the GPU changes how the container is created.
    if let Some(requirements) = json.get_mut("hostRequirements") {
        *requirements = requirements.get("gpu").cloned().unwrap_or_default();
        if requirements.is_null() {
            json.as_object_mut()?.remove("hostRequirements");
        }
    }
    json.sort_all_objects();
    Some(hash(json.to_string().as_bytes()))
}

/// The Dockerfile `devcontainer.json` names, relative to its folder.
fn dockerfile(json: &Value) -> Option<String> {
    let name = json.pointer("/build/dockerfile").or_else(|| json.get("dockerFile"))?;
    Some(name.as_str()?.to_owned())
}

/// `docker compose config` of the files at `dir`, in every profile, as the CLI starts them.
fn compose_config(ep: &DockerEndpoint, dir: &Path, files: &[String]) -> IdeResult<String> {
    let mut args = ["compose", "--profile", "*"].map(str::to_owned).to_vec();
    args.extend(files.iter().flat_map(|f| ["--file".to_owned(), f.clone()]));
    args.extend(["config", "--format", "json"].map(str::to_owned));
    ide_docker::cli(ep, Some(dir), &args, COMPOSE_TIMEOUT, None)
}

/// The Dockerfile of `service` in the output of `docker compose config --format json`.
fn compose_dockerfile(resolved: &str, service: &str) -> Option<PathBuf> {
    let json: Value = serde_json::from_str(resolved).ok()?;
    let build = json.get("services")?.get(service)?.get("build")?;
    if build.get("dockerfile_inline").is_some() {
        return None;
    }
    let context = Path::new(build.get("context")?.as_str()?);
    let name = build.get("dockerfile").and_then(Value::as_str).unwrap_or("Dockerfile");
    // Otherwise a Git or registry context.
    context.is_absolute().then(|| context.join(name))
}

/// `path` without `.` and `..`, whether or not it exists.
fn lexical(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for part in path.components() {
        match part {
            Component::CurDir => {}
            Component::ParentDir => drop(out.pop()),
            part => out.push(part),
        }
    }
    out
}

/// The files the container of `(folder, config)` is built from; `None` without a readable
/// configuration.
fn files(ep: &DockerEndpoint, folder: &Path, config: &str) -> Option<Files> {
    let loaded = load_with_config(folder, config).ok().flatten()?;
    let text = std::fs::read_to_string(&loaded.path).ok()?;
    let dir = loaded.path.parent()?;
    let real = ide_core::canonicalize(folder).unwrap_or_else(|_| folder.to_owned());
    let shown = |path: &Path| {
        let path = lexical(path);
        ide_core::ipc_path::to_ipc(path.strip_prefix(folder).or_else(|_| path.strip_prefix(&real)).unwrap_or(&path))
    };
    let local = |path: &str| substitute(path, folder, &|name| std::env::var(name).ok());
    let compose: Vec<String> = loaded.docker_compose_files.iter().map(|f| local(f)).collect();
    let mut files = Files::from([(shown(&loaded.path), Some(hash_config(&text)?))]);
    let mut others: Vec<PathBuf> = compose.iter().map(|f| dir.join(f)).collect();
    if let (Some(service), false) = (&loaded.service, others.is_empty()) {
        others.extend(compose_config(ep, dir, &compose).ok().and_then(|json| compose_dockerfile(&json, service)));
    } else {
        let json: Value = serde_json::from_str(&ide_core::jsonc::strip(&text)).ok()?;
        others.extend(dockerfile(&json).map(|f| dir.join(local(&f))));
    }
    files.extend(others.iter().map(|p| (shown(p), hash_file(p))));
    Some(files)
}

fn changed_files(built: &Files, now: &Files) -> Vec<String> {
    // A file only one side has came with a change to a file that names it.
    built.iter().filter(|(path, hash)| now.get(*path).is_some_and(|h| h != *hash)).map(|(p, _)| p.clone()).collect()
}

/// Whether a container with `labels` is the one the CLI starts for `target`.
fn is_container_of(labels: &BTreeMap<String, String>, target: &Target) -> bool {
    let label = |key: &str| labels.get(key).map(|v| label_value(v));
    label(FOLDER_LABEL).as_ref() == Some(&target.folder_label())
        && label(CONFIG_LABEL).is_none_or(|c| Some(c) == target.config_label())
}

/// The ids of the containers of `(folder, config)`, running or not.
fn containers(ep: &DockerEndpoint, folder: &Path, config: &str) -> IdeResult<Vec<String>> {
    let path = load_with_config(folder, config).map_err(IdeError::invalid)?.map(|c| c.path);
    // Native separators, as the CLI writes the label.
    let target = Target::new(folder.components().collect::<PathBuf>(), path);
    let all = ide_docker::containers(ep, &[FOLDER_LABEL.to_owned()])?;
    Ok(all.into_iter().filter(|c| is_container_of(&c.labels, &target)).map(|c| c.id).collect())
}

/// Marks a configuration as being started until dropped.
struct Starting(String);

impl Starting {
    fn mark(folder: &Path, config: &str) -> Self {
        let key = project_override_key(folder, config);
        STARTING.lock().push(key.clone());
        Self(key)
    }
}

impl Drop for Starting {
    fn drop(&mut self) {
        let mut starting = STARTING.lock();
        if let Some(at) = starting.iter().position(|key| *key == self.0) {
            starting.remove(at);
        }
    }
}

/// Runs `up` (`devcontainer up` of `(folder, config)`) and, when it created the container,
/// remembers the configuration it was built from.
pub fn remember_built(
    data_dir: &Path,
    ep: &DockerEndpoint,
    folder: &Path,
    config: &str,
    up: impl FnOnce() -> IdeResult<Up>,
) -> IdeResult<Up> {
    let _starting = Starting::mark(folder, config);
    remember(data_dir, folder, config, || files(ep, folder, config), || containers(ep, folder, config), up)
}

fn remember(
    data_dir: &Path,
    folder: &Path,
    config: &str,
    files: impl Fn() -> Option<Files>,
    containers: impl Fn() -> IdeResult<Vec<String>>,
    up: impl FnOnce() -> IdeResult<Up>,
) -> IdeResult<Up> {
    let Some(mut built) = files() else { return up() };
    let before = containers();
    let result = up();
    let Ok(before) = before else { return result };
    // A failed lifecycle command leaves a container that the next start reuses.
    let after = match &result {
        Ok(up) => vec![up.container.clone()],
        Err(_) => containers().unwrap_or_default(),
    };
    let Some(container) = after.into_iter().find(|id| !before.contains(id)) else { return result };
    // `initializeCommand` ran before the build and may have written the files it uses.
    if runs_initialize_command(folder, config)
        && let Some(files) = files()
    {
        built = files;
    }
    if let Err(error) = save(data_dir, folder, config, Built { container, files: built }) {
        tracing::warn!(%error, "cannot remember what the dev container was built from");
    }
    result
}

fn runs_initialize_command(folder: &Path, config: &str) -> bool {
    let text = load_with_config(folder, config).ok().flatten().and_then(|c| std::fs::read_to_string(c.path).ok());
    let json = text.and_then(|t| serde_json::from_str::<Value>(&ide_core::jsonc::strip(&t)).ok());
    json.is_some_and(|json| json.get("initializeCommand").is_some_and(|c| !c.is_null()))
}

/// The existing container of `(folder, config)` when its configuration changed since the IDE
/// built it. `None` also for a container the IDE didn't build.
pub fn config_change(
    data_dir: &Path,
    ep: &DockerEndpoint,
    folder: &Path,
    config: &str,
) -> IdeResult<Option<DevContainerConfigChange>> {
    let Some(built) = read_store(data_dir).projects.remove(&project_override_key(folder, config)) else {
        return Ok(None);
    };
    let Some(now) = files(ep, folder, config) else { return Ok(None) };
    let files = changed_files(&built.files, &now);
    if files.is_empty() || !containers(ep, folder, config)?.contains(&built.container) {
        return Ok(None);
    }
    Ok(Some(DevContainerConfigChange { container: built.container, files }))
}

/// Removes `container`, a container of `(folder, config)`, so that the next start builds a new
/// one. Nothing is removed when that start could not run.
pub fn remove_container(
    data_dir: &Path,
    ep: &DockerEndpoint,
    folder: &Path,
    config: &str,
    container: &str,
) -> IdeResult<()> {
    crate::devcontainer::cli(data_dir, Default::default())?;
    if !containers(ep, folder, config)?.iter().any(|id| id == container) {
        return Err(IdeError::unavailable("The dev container changed in the meantime. Open the project again."));
    }
    if STARTING.lock().contains(&project_override_key(folder, config)) {
        return Err(IdeError::unavailable("The dev container is being started. Try again when it has started."));
    }
    ide_docker::remove(ep, ide_docker::DockerObject::Container, &[container.to_owned()], true)
}

#[cfg(test)]
mod tests {
    use super::*;

    const CONFIG: &str = ".devcontainer/devcontainer.json";

    fn project(files: &[(&str, &str)]) -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        for (path, text) in files {
            write(dir.path(), path, text);
        }
        dir
    }

    fn write(root: &Path, path: &str, text: &str) {
        let path = root.join(path);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, text).unwrap();
    }

    fn read(root: &Path) -> Files {
        files(&DockerEndpoint::Default, root, "").unwrap()
    }

    fn up(container: &str) -> IdeResult<Up> {
        Ok(Up { container: container.into(), user: "root".into(), folder: "/w".into() })
    }

    #[test]
    fn a_changed_dockerfile_or_configuration_is_reported() {
        let dir = project(&[
            (CONFIG, r#"{"build":{"dockerfile":"../docker/Dockerfile"},"mounts":["a"]}"#),
            ("docker/Dockerfile", "FROM debian\nRUN true\n"),
        ]);
        let built = read(dir.path());
        assert!(changed_files(&built, &read(dir.path())).is_empty());

        write(dir.path(), "docker/Dockerfile", "FROM debian\r\nRUN true\r\n");
        assert!(changed_files(&built, &read(dir.path())).is_empty(), "line endings");

        write(dir.path(), "docker/Dockerfile", "FROM debian\nRUN false\n");
        assert_eq!(changed_files(&built, &read(dir.path())), ["docker/Dockerfile"]);

        write(dir.path(), CONFIG, r#"{"build":{"dockerfile":"../docker/Dockerfile"},"mounts":["b"]}"#);
        assert_eq!(changed_files(&built, &read(dir.path())), [CONFIG, "docker/Dockerfile"]);

        std::fs::remove_file(dir.path().join("docker/Dockerfile")).unwrap();
        assert_eq!(changed_files(&built, &read(dir.path())), [CONFIG, "docker/Dockerfile"]);
    }

    #[test]
    fn a_configuration_naming_another_dockerfile_is_the_changed_file() {
        let dir =
            project(&[(CONFIG, r#"{"dockerFile":"A"}"#), (".devcontainer/A", "FROM a"), (".devcontainer/B", "FROM b")]);
        let built = read(dir.path());
        write(dir.path(), CONFIG, r#"{"dockerFile":"B"}"#);
        assert_eq!(changed_files(&built, &read(dir.path())), [CONFIG]);
    }

    #[test]
    fn order_comments_and_properties_that_need_no_rebuild_do_not_count() {
        let same = |a: &str, b: &str| hash_config(a).unwrap() == hash_config(b).unwrap();
        let config = r#"{"image":"debian","containerEnv":{"A":"1","B":"2"}}"#;
        assert!(same(config, "{ // comment\n\"containerEnv\": {\"B\":\"2\",\"A\":\"1\"},\n\"image\": \"debian\", }"));
        assert!(same(
            config,
            r#"{"image":"debian","containerEnv":{"A":"1","B":"2"},"remoteEnv":{"X":"1"},"postStartCommand":"a","postAttachCommand":"b"}"#
        ));
        assert!(!same(config, r#"{"image":"debian","containerEnv":{"A":"1","B":"3"}}"#));
        assert!(!same(r#"{"runArgs":["a","b"]}"#, r#"{"runArgs":["b","a"]}"#), "the order of an array counts");
        assert!(!same(config, r#"{"image":"debian","containerEnv":{"A":"1","B":"2"},"postCreateCommand":"a"}"#));
        assert!(same(config, r#"{"image":"debian","containerEnv":{"A":"1","B":"2"},"hostRequirements":{"cpus":4}}"#));
        assert!(!same(
            config,
            r#"{"image":"debian","containerEnv":{"A":"1","B":"2"},"hostRequirements":{"gpu":true}}"#
        ));
        assert!(!same(config, r#"{"image":"debian","containerEnv":{"A":"1","B":"2"},"remoteUser":"node"}"#));
        assert_eq!(hash_config("{ broken"), None);
    }

    #[test]
    fn a_compose_configuration_is_built_from_its_compose_files() {
        let dir = project(&[
            (CONFIG, r#"{"dockerComposeFile":["../compose.yaml","local.yaml"],"service":"app"}"#),
            ("compose.yaml", "services:\n  app:\n    image: debian\n"),
        ]);
        let built = read(dir.path());
        write(dir.path(), "compose.yaml", "services:\n  app:\n    image: alpine\n");
        assert_eq!(changed_files(&built, &read(dir.path())), ["compose.yaml"]);
    }

    #[test]
    fn the_dockerfile_of_a_compose_service_comes_from_the_resolved_project() {
        let context = std::env::temp_dir();
        let resolved = |build: Value| serde_json::json!({ "services": { "app": { "build": build } } }).to_string();
        let named = resolved(serde_json::json!({ "context": context, "dockerfile": "app.Dockerfile" }));
        assert_eq!(compose_dockerfile(&named, "app"), Some(context.join("app.Dockerfile")));
        assert_eq!(compose_dockerfile(&named, "db"), None);
        let default = resolved(serde_json::json!({ "context": context }));
        assert_eq!(compose_dockerfile(&default, "app"), Some(context.join("Dockerfile")));
        let remote = resolved(serde_json::json!({ "context": "https://example.com/app.git" }));
        assert_eq!(compose_dockerfile(&remote, "app"), None);
        let inline = resolved(serde_json::json!({ "context": context, "dockerfile_inline": "FROM debian" }));
        assert_eq!(compose_dockerfile(&inline, "app"), None);
        assert_eq!(compose_dockerfile(r#"{"services":{"app":{"image":"debian"}}}"#, "app"), None);
    }

    #[test]
    fn only_a_container_the_start_created_is_remembered() {
        let data = tempfile::tempdir().unwrap();
        let dir = project(&[(CONFIG, r#"{"image":"debian"}"#)]);
        let built = || {
            let mut projects = read_store(data.path()).projects;
            projects.remove(&project_override_key(dir.path(), CONFIG)).map(|b| b.container)
        };
        let start = |before: IdeResult<&[&str]>, after: &[&str], result: IdeResult<Up>| {
            let calls = std::cell::Cell::new(0);
            let owned = |ids: &[&str]| ids.iter().map(|id| (*id).to_owned()).collect::<Vec<_>>();
            let containers = || {
                calls.set(calls.get() + 1);
                if calls.get() == 1 { before.clone().map(owned) } else { Ok(owned(after)) }
            };
            remember(data.path(), dir.path(), "", || Some(read(dir.path())), containers, || result)
        };
        let failed = || Err(IdeError::unavailable("failed"));

        start(Ok(&["other", "old"]), &[], up("old")).unwrap();
        assert_eq!(built(), None, "a container built before is unknown");
        start(failed().map(|()| [].as_slice()), &[], up("a")).unwrap();
        assert_eq!(built(), None);
        start(Ok(&["old"]), &[], up("a")).unwrap();
        assert_eq!(built().as_deref(), Some("a"));
        start(Ok(&["old"]), &["old"], failed().map(|()| unreachable!())).unwrap_err();
        assert_eq!(built().as_deref(), Some("a"));
        start(Ok(&["old"]), &["old", "b"], failed().map(|()| unreachable!())).unwrap_err();
        assert_eq!(built().as_deref(), Some("b"), "the failed start left a container");
    }

    #[test]
    fn files_the_initialize_command_wrote_are_what_the_container_was_built_from() {
        let data = tempfile::tempdir().unwrap();
        for (command, expected) in [(r#","initializeCommand":"./gen""#, "generated"), ("", "before")] {
            let config = format!(r#"{{"dockerFile":"Dockerfile"{command}}}"#);
            let dir = project(&[(CONFIG, &config), (".devcontainer/Dockerfile", "before")]);
            let run = || {
                write(dir.path(), ".devcontainer/Dockerfile", "generated");
                up("a")
            };
            remember(data.path(), dir.path(), "", || Some(read(dir.path())), || Ok(Vec::new()), run).unwrap();
            let built = read_store(data.path()).projects.remove(&project_override_key(dir.path(), "")).unwrap();
            assert_eq!(built.files[".devcontainer/Dockerfile"], Some(hash(expected.as_bytes())), "{command}");
        }
    }

    #[test]
    fn a_dockerfile_path_may_use_variables() {
        let dir = project(&[
            (CONFIG, r#"{"build":{"dockerfile":"${localWorkspaceFolder}/docker/Dockerfile"}}"#),
            ("docker/Dockerfile", "FROM a"),
        ]);
        assert_eq!(read(dir.path())["docker/Dockerfile"], Some(hash(b"FROM a")));
    }

    #[test]
    fn containers_are_matched_by_the_labels_of_the_cli() {
        let labels = |pairs: &[(&str, &str)]| pairs.iter().map(|(k, v)| ((*k).into(), (*v).into())).collect();
        let target = Target::relative(Path::new("/work/app"), CONFIG);
        let config = target.config_label().unwrap();
        assert!(is_container_of(&labels(&[(FOLDER_LABEL, "/work/app"), (CONFIG_LABEL, &config)]), &target));
        assert!(is_container_of(&labels(&[(FOLDER_LABEL, "/work/app")]), &target));
        assert!(!is_container_of(&labels(&[(FOLDER_LABEL, "/work/app"), (CONFIG_LABEL, "/other.json")]), &target));
        assert!(!is_container_of(&labels(&[(FOLDER_LABEL, "/work/app2"), (CONFIG_LABEL, &config)]), &target));
    }

    #[cfg(windows)]
    #[test]
    fn a_windows_folder_is_matched_with_the_lower_case_drive_of_the_label() {
        let folder: PathBuf = Path::new("C:/work/app").components().collect();
        let target = Target::new(folder, Some(PathBuf::from("C:/work/app").join(CONFIG)));
        let labels = BTreeMap::from([
            (FOLDER_LABEL.to_owned(), r"c:\work\app".to_owned()),
            (CONFIG_LABEL.to_owned(), r"c:\work\app\.devcontainer\devcontainer.json".to_owned()),
        ]);
        assert!(is_container_of(&labels, &target));
    }

    #[test]
    fn a_configuration_is_marked_while_it_starts() {
        let dir = project(&[(CONFIG, r#"{"image":"debian"}"#)]);
        let key = project_override_key(dir.path(), "");
        let marked = || STARTING.lock().contains(&key);
        let first = Starting::mark(dir.path(), "");
        let second = Starting::mark(dir.path(), CONFIG);
        drop(first);
        assert!(marked());
        drop(second);
        assert!(!marked());
    }
}
