//! "External Libraries" of a project (IDEA's library / SDK roots in the
//! Project view): the folders holding the sources of the project's SDKs and
//! dependencies — the Python interpreter's standard library and site-packages,
//! the JDK, `node_modules` packages, Cargo crates and the Rust standard
//! library, GOROOT and the Go module cache, the Zig standard library and the
//! fetched packages of `build.zig.zon`.
//!
//! Ecosystems are detected in the project and its modules. SDK and graph probes
//! are cached until manifests or settings change; Node packages are read on refresh.
//!
//! Archives are listed as browsable roots (`<archive>!`, see `ide_vfs`): the
//! JDK's `src.zip` and the Maven / Gradle dependency jars (source attachments resolved by JDT).

use crate::exe;
use crate::exec::{QueryOutcome, query_in, query_in_cancellable, query_in_cancellable_outcome, which};
use ide_core::CancellationToken;
use ide_core::settings::Settings;
use quick_xml::{Reader, XmlVersion, events::Event};
use serde::{Deserialize, Serialize};
use specta::Type;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, SystemTime};

/// One SDK or library with its source folders (`< Python 3.12 (.venv) >`).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct LibraryGroup {
    /// Display name, e.g. `Python 3.12 (.venv)`.
    pub name: String,
    /// `python` | `jdk` | `nodeModules` | `nodeCore` | `rust` | `cargo` | `go` | `goModules` | `maven` | `gradle` | `classpath` | `zig` | `zigPackages`.
    pub kind: String,
    pub roots: Vec<LibraryRoot>,
    /// Grey text after the name (a JDK's full version, `17.0.9+9`).
    #[specta(optional)]
    pub detail: Option<String>,
    /// Untranslated grey text after `detail` (a JDK's home).
    #[specta(optional)]
    pub note: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct LibraryRoot {
    /// Folder name, e.g. `python3.12` or `site-packages`, the package (`serde 1.0.200`)
    /// or the archive (`src.zip`, `guava-33.0.0-jre-sources.jar`).
    pub name: String,
    /// A folder, or an archive's root (`<archive>!`).
    pub path: ide_core::IpcPath,
}

const QUERY_TIMEOUT: Duration = Duration::from_secs(10);
/// `cargo metadata` / `go list` load the whole dependency graph.
const GRAPH_TIMEOUT: Duration = Duration::from_secs(60);

/// Prints the interpreter's library folders as two JSON lines: `[stdlib, platstdlib, purelib,
/// platlib]`, then `sys.path`, and its version as `python --version` prints it (`Python 3.12.3`).
/// On Debian and Ubuntu the system interpreter's `purelib` is the usually empty
/// `/usr/local/lib/python3.X/dist-packages`; the packages apt installs, and the user's
/// site-packages, are only on `sys.path` (#6042).
const PYTHON_PATHS: &str = "import json,sys,sysconfig;p=sysconfig.get_paths();\
print(json.dumps([p.get(k) for k in ('stdlib','platstdlib','purelib','platlib')]));\
print(json.dumps([x for x in sys.path if isinstance(x,str) and x]));\
print('Python %d.%d.%d' % sys.version_info[:3])";

pub(crate) const JAVA_MANIFESTS: &[&str] =
    &["pom.xml", "build.gradle", "build.gradle.kts", "settings.gradle", "settings.gradle.kts"];
const PYTHON_MANIFESTS: &[&str] =
    &["pyproject.toml", "setup.py", "setup.cfg", "requirements.txt", "Pipfile", "environment.yml", ".python-version"];
const CARGO_MANIFESTS: &[&str] = &["Cargo.toml", "Cargo.lock", "rust-toolchain", "rust-toolchain.toml"];
const GO_MANIFESTS: &[&str] = &["go.mod", "go.sum", "go.work"];
const RUBY_MANIFESTS: &[&str] = &["Gemfile", "Gemfile.lock", ".ruby-version", ".tool-versions", "mise.toml"];
const ZIG_MANIFESTS: &[&str] = &["build.zig.zon", "build.zig"];

/// A Maven / Gradle dependency of the project, from the build model.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct BuildDependency {
    /// Resolved by Gradle (else Maven): looked up in the Gradle cache first.
    pub gradle: bool,
    pub group: String,
    pub artifact: String,
    pub version: String,
}

/// The project's SDK and dependency library groups. Runs the
/// toolchains (in parallel), so call it off the UI / command thread.
/// `dependencies` (from the build model) are listed when their jars are in the local repositories.
pub fn project_libraries(root: &Path, settings: &Settings, dependencies: &[BuildDependency]) -> Vec<LibraryGroup> {
    project_libraries_stream(root, settings, dependencies, &|_| false, &CancellationToken::new(), &|_| {})
}

/// Publishes each ecosystem independently; a failed or slow graph cannot hide other libraries.
/// Package roots in directories `skip_dir` matches (the project's excluded folders) are not scanned.
pub fn project_libraries_stream(
    root: &Path,
    settings: &Settings,
    dependencies: &[BuildDependency],
    skip_dir: &dyn Fn(&Path) -> bool,
    cancel: &CancellationToken,
    on_groups: &(dyn Fn(Vec<LibraryGroup>) + Sync),
) -> Vec<LibraryGroup> {
    type Detect = fn(&Path, &Path, &Settings, &CancellationToken) -> Vec<LibraryGroup>;
    let detectors: [Detect; 6] = [python_groups, jdk_groups, node_groups, go_groups, ruby_groups, zig_groups];
    let roots = library_project_roots(root, skip_dir, &settings.project_structure.linked_dirs(root), cancel);
    let settings = module_settings(root, settings);
    std::thread::scope(|s| {
        let handles: Vec<_> = detectors
            .iter()
            .map(|d| {
                let (roots, settings) = (&roots, &settings);
                s.spawn(move || {
                    let mut groups = Vec::new();
                    for dir in roots {
                        if cancel.is_cancelled() {
                            break;
                        }
                        let batch = d(dir, root, settings, cancel);
                        if !cancel.is_cancelled() && !batch.is_empty() {
                            on_groups(batch.clone());
                            groups.extend(batch);
                        }
                    }
                    groups
                })
            })
            .collect();
        let rust = s.spawn(|| {
            let project = root.canonicalize().unwrap_or_else(|_| root.to_path_buf());
            let mut seen = std::collections::HashSet::new();
            let mut groups = Vec::new();
            for dir in &roots {
                if cancel.is_cancelled() {
                    break;
                }
                if !dir.join("Cargo.toml").is_file() {
                    continue;
                }
                let bin = crate::apply::rust_bin(dir, &settings).map(|(bin, _)| bin);
                let workspace =
                    tool(bin, "cargo").map(|cargo| cargo_workspace(dir, &cargo, cancel)).unwrap_or_else(|| dir.clone());
                if cancel.is_cancelled() {
                    break;
                }
                if !seen.insert(workspace.clone()) {
                    continue;
                }
                // Resolving writes a Cargo.lock. A crate outside the project's workspace (one in its
                // `exclude`) without its own keeps none, as RustRover leaves crates it doesn't attach.
                let locked = workspace.canonicalize().unwrap_or_else(|_| workspace.clone()) != project
                    && !workspace.join("Cargo.lock").is_file();
                let batch = rust_groups(&workspace, &project, &settings, locked, cancel);
                if !cancel.is_cancelled() && !batch.is_empty() {
                    on_groups(batch.clone());
                    groups.extend(batch);
                }
            }
            groups
        });
        let deps = s.spawn(|| {
            if cancel.is_cancelled() {
                return Vec::new();
            }
            let mut groups = dependency_groups(root, &settings, dependencies);
            groups.extend(classpath_groups(&roots));
            groups.extend(project_structure_groups(root, &settings));
            if !cancel.is_cancelled() && !groups.is_empty() {
                on_groups(groups.clone());
            }
            groups
        });
        merge_groups(
            handles
                .into_iter()
                .chain([rust, deps])
                .flat_map(|h| {
                    h.join().unwrap_or_else(|error| {
                        tracing::warn!(?error, "external libraries provider panicked");
                        Vec::new()
                    })
                })
                .collect(),
        )
    })
}

/// The packages from outside the project that the Cargo workspace of the manifest in `dir` resolves
/// to, each named `name version`; the ones External Libraries lists. Never writes a lock file.
pub fn cargo_packages(dir: &Path, project: &Path, settings: &Settings, cancel: &CancellationToken) -> Vec<LibraryRoot> {
    let settings = module_settings(project, settings);
    let bin = crate::apply::rust_bin(dir, &settings).map(|(bin, _)| bin);
    let Some(cargo) = tool(bin, "cargo") else { return Vec::new() };
    let workspace = cargo_workspace(dir, &cargo, cancel);
    let project = project.canonicalize().unwrap_or_else(|_| project.to_path_buf());
    let groups = rust_groups(&workspace, &project, &settings, true, cancel);
    groups.into_iter().filter(|group| group.kind == "cargo").flat_map(|group| group.roots).collect()
}

fn library_project_roots(
    root: &Path,
    skip_dir: &dyn Fn(&Path) -> bool,
    linked: &[PathBuf],
    cancel: &CancellationToken,
) -> Vec<PathBuf> {
    use ide_core::project_roots::{SEARCH_DEPTH, discover_matching_skipping, expand_members, node_workspace_members};
    // The walk itself never skips where it starts.
    if skip_dir(root) {
        return Vec::new();
    }
    let marked = |dir: &Path| {
        [
            "package.json",
            "pnpm-workspace.yaml",
            "Cargo.toml",
            "go.work",
            "Gemfile",
            ".ruby-version",
            "pyproject.toml",
            "setup.py",
            "requirements.txt",
            ".python-version",
            "build.zig",
            "build.zig.zon",
            ".tool-versions",
            "mise.toml",
        ]
        .iter()
        .chain(JAVA_MANIFESTS)
        .any(|name| dir.join(name).is_file())
            || [".venv", "venv", ".pixi"].iter().any(|name| dir.join(name).is_dir())
            || dir == root
    };
    let mut roots = discover_matching_skipping(root, SEARCH_DEPTH, false, cancel, skip_dir, marked);
    roots.extend(linked.iter().filter(|dir| marked(dir)).cloned());
    // A workspace lists its members explicitly below. Standalone modules can live
    // deeper than the other ecosystems' discovery limit.
    if !root.join("go.work").is_file() {
        roots.extend(ide_core::go::discover_modules(root, skip_dir, cancel));
    }
    let mut scanned = std::collections::HashSet::new();
    let mut index = 0;
    while index < roots.len() && !cancel.is_cancelled() {
        let dir = roots[index].clone();
        index += 1;
        if !scanned.insert(dir.clone()) {
            continue;
        }
        let mut members = node_workspace_members(&dir);
        if let Some(manifest) = std::fs::read_to_string(dir.join("Cargo.toml"))
            .ok()
            .and_then(|text| toml::from_str::<toml::Value>(&text).ok())
        {
            let patterns: Vec<String> = manifest
                .get("workspace")
                .and_then(|w| w.get("members"))
                .and_then(toml::Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(toml::Value::as_str)
                .map(str::to_owned)
                .collect();
            members.extend(expand_members(&dir, &patterns, "Cargo.toml"));
        }
        if let Ok(work) = std::fs::read_to_string(dir.join("go.work")) {
            members.extend(ide_core::go::work_modules(&work).into_iter().map(|path| dir.join(path)));
        }
        roots.extend(
            members
                .into_iter()
                .map(|dir| ide_core::project_roots::resolve(&dir, Path::new("")))
                // A member is reached without walking its parents, which may be skipped.
                .filter(|dir| !scanned.contains(dir) && !dir.ancestors().take_while(|a| *a != root).any(skip_dir)),
        );
    }
    roots.sort();
    roots.dedup();
    roots
}

fn module_settings(root: &Path, settings: &Settings) -> Settings {
    let mut settings = settings.clone();
    let l = &mut settings.languages;
    for value in [
        &mut l.python.interpreter,
        &mut l.ruby.interpreter,
        &mut l.node.interpreter,
        &mut l.rust.toolchain,
        &mut l.rust.stdlib,
        &mut l.go.goroot,
        &mut l.go.gopath,
        &mut l.zig.zig,
        &mut l.java.jdk,
    ] {
        // `target:<id>` names a run target, not a path.
        if value.trim().starts_with(ide_core::settings::PythonSettings::TARGET_PREFIX) {
            continue;
        }
        if let Some(path) = crate::apply::setting_path(root, value) {
            *value = path.to_string_lossy().into_owned();
        }
    }
    settings
}

pub fn merge_groups(groups: Vec<LibraryGroup>) -> Vec<LibraryGroup> {
    let mut merged: Vec<LibraryGroup> = Vec::new();
    for group in groups {
        if let Some(existing) = merged.iter_mut().find(|g| g.kind == group.kind && g.name == group.name) {
            for root in group.roots {
                if !existing.roots.iter().any(|r| r.path == root.path) {
                    existing.roots.push(root);
                }
            }
        } else {
            merged.push(group);
        }
    }
    merged
}

// ------------------------------------------------------------------ cache

/// Size and modification time of each manifest (`None`: missing).
pub(crate) type Stamp = Vec<(PathBuf, Option<(SystemTime, u64)>)>;

struct Cached<T> {
    /// Settings the result depends on.
    key: String,
    stamp: Stamp,
    groups: T,
}

type ProbeCache<T> = LazyLock<Mutex<HashMap<(PathBuf, &'static str), Cached<T>>>>;

static CACHE: ProbeCache<Vec<LibraryGroup>> = LazyLock::new(Default::default);
struct CargoWorkspaceTargets {
    packages: Vec<PathBuf>,
    by_source: HashMap<PathBuf, Vec<CargoTarget>>,
}
type CargoTargets = Arc<CargoWorkspaceTargets>;
static CARGO_TARGETS: ProbeCache<CargoTargets> = LazyLock::new(Default::default);
static CARGO_TARGETS_GENERATION: AtomicU64 = AtomicU64::new(0);

struct CachedWorkspace {
    stamp: Stamp,
    workspace: Option<PathBuf>,
}

static CARGO_WORKSPACE_CACHE: LazyLock<Mutex<HashMap<(PathBuf, PathBuf), CachedWorkspace>>> =
    LazyLock::new(Default::default);

struct FailedCargo {
    key: String,
    stamp: Stamp,
}

static FAILED_CARGO_CACHE: LazyLock<Mutex<HashMap<PathBuf, FailedCargo>>> = LazyLock::new(Default::default);

struct CachedPythonProbe {
    stamp: Stamp,
    output: String,
}

const PYTHON_PROBE_CACHE_LIMIT: usize = 32;
static PYTHON_PROBE_CACHE: LazyLock<Mutex<HashMap<PathBuf, CachedPythonProbe>>> = LazyLock::new(Default::default);

/// The sources that make a folder without a manifest a project of a language: their file
/// extensions, and how many entries are looked at to find one.
#[derive(Clone, Copy, PartialEq, Eq, Hash)]
enum SourceScan {
    Java,
    Python,
}

impl SourceScan {
    fn accepts(self, path: &Path) -> bool {
        let extensions: &[&str] = match self {
            Self::Java => &["java"],
            Self::Python => &["py", "pyw", "pyi", "ipynb"],
        };
        path.extension().is_some_and(|e| extensions.iter().any(|x| e.eq_ignore_ascii_case(x)))
    }

    fn limit(self) -> usize {
        match self {
            Self::Java => 4000,
            // Scripts of a project in another language are often few.
            Self::Python => 20_000,
        }
    }
}

type SourceScanKey = (SourceScan, PathBuf, Vec<PathBuf>);

static SOURCES_CACHE: LazyLock<Mutex<HashMap<SourceScanKey, bool>>> = LazyLock::new(Default::default);

/// Actively watched project roots (refcounted across open windows). Caches whose validity
/// depends on filesystem notifications (`has_sources`, failed `cargo metadata`) are
/// only populated for directories under a registered watched root and invalidated by the
/// watcher rather than by time-based TTLs.
static WATCHED_ROOTS: LazyLock<Mutex<HashMap<PathBuf, usize>>> = LazyLock::new(Default::default);

/// Guard keeping `root` registered as watcher-backed for library probe caches until dropped.
pub struct WatchedLibraryRoot {
    root: PathBuf,
}

impl Drop for WatchedLibraryRoot {
    fn drop(&mut self) {
        let mut watched = WATCHED_ROOTS.lock().unwrap_or_else(|e| e.into_inner());
        let remove = match watched.get_mut(&self.root) {
            Some(count) if *count > 1 => {
                *count -= 1;
                false
            }
            Some(_) => {
                watched.remove(&self.root);
                true
            }
            None => false,
        };
        drop(watched);
        if remove {
            clear_watched_caches(&self.root);
        }
    }
}

fn canonical_or_owned(path: &Path) -> PathBuf {
    if let Ok(real) = ide_core::canonicalize(path) {
        return real;
    }
    let mut existing = path.to_path_buf();
    let mut tail = Vec::new();
    while let Some(name) = existing.file_name().map(std::ffi::OsStr::to_os_string) {
        if !existing.pop() {
            return path.to_path_buf();
        }
        tail.push(name);
        if let Ok(mut real) = ide_core::canonicalize(&existing) {
            for part in tail.into_iter().rev() {
                real.push(part);
            }
            return real;
        }
    }
    path.to_path_buf()
}

/// Registers `root` as actively watched by a healthy filesystem watcher, enabling
/// watcher-invalidated library probe caches for paths under `root`.
pub fn watch_library_root(root: &Path) -> WatchedLibraryRoot {
    let root = canonical_or_owned(root);
    let mut watched = WATCHED_ROOTS.lock().unwrap_or_else(|e| e.into_inner());
    *watched.entry(root.clone()).or_insert(0) += 1;
    WatchedLibraryRoot { root }
}

fn is_watched_path(path: &Path) -> bool {
    let path = canonical_or_owned(path);
    WATCHED_ROOTS.lock().unwrap_or_else(|e| e.into_inner()).keys().any(|root| path.starts_with(root))
}

fn all_watched(dirs: &[PathBuf]) -> bool {
    let watched = WATCHED_ROOTS.lock().unwrap_or_else(|e| e.into_inner());
    if watched.is_empty() {
        return false;
    }
    dirs.iter().all(|dir| {
        let canon = canonical_or_owned(dir);
        watched.keys().any(|root| canon.starts_with(root))
    })
}

fn clear_cargo_targets(root: &Path) {
    CARGO_TARGETS_GENERATION.fetch_add(1, Ordering::Relaxed);
    CARGO_TARGETS
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .retain(|(ws, _), _| !ws.starts_with(root) && !root.starts_with(ws));
}

fn clear_watched_caches(root: &Path) {
    clear_cargo_targets(root);
    SOURCES_CACHE
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .retain(|(_, _, dirs), _| !dirs.iter().any(|d| d.starts_with(root) || root.starts_with(d)));
    FAILED_CARGO_CACHE.lock().unwrap_or_else(|e| e.into_inner()).retain(|ws, _| !ws.starts_with(root));
    CARGO_WORKSPACE_CACHE
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .retain(|(dir, _), entry| entry.workspace.is_some() || !canonical_or_owned(dir).starts_with(root));
    CACHE
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .retain(|(dir, ecosystem), _| *ecosystem != "buildDependencies" || !canonical_or_owned(dir).starts_with(root));
}

fn is_scanned_source(path: &Path) -> bool {
    SourceScan::Java.accepts(path) || SourceScan::Python.accepts(path)
}

fn is_cargo_input(path: &Path) -> bool {
    let Some(name) = path.file_name().and_then(|n| n.to_str()) else { return false };
    CARGO_MANIFESTS.contains(&name)
        || (matches!(name, "config" | "config.toml")
            && path.parent().and_then(|p| p.file_name()).and_then(|n| n.to_str()) == Some(".cargo"))
}

/// Invalidates watcher-backed library probe caches for `root` after a watcher batch.
///
/// Pass `invalidate_all = true` when ignore rules or excluded directories changed.
pub fn invalidate_watched_paths(
    root: &Path,
    created: &[PathBuf],
    modified: &[PathBuf],
    removed: &[PathBuf],
    invalidate_all: bool,
) {
    let root = canonical_or_owned(root);
    if invalidate_all {
        clear_watched_caches(&root);
        return;
    }
    let source_paths: Vec<PathBuf> = created
        .iter()
        .filter(|p| is_scanned_source(p) || p.is_dir())
        .chain(modified.iter().filter(|p| is_scanned_source(p)))
        .chain(removed.iter())
        .map(|p| canonical_or_owned(p))
        .collect();
    if !source_paths.is_empty() {
        SOURCES_CACHE.lock().unwrap_or_else(|e| e.into_inner()).retain(|(_, _, dirs), _| {
            !dirs.iter().any(|dir| source_paths.iter().any(|p| dir.starts_with(p) || p.starts_with(dir)))
        });
    }
    let cargo_changed = created.iter().any(|p| is_cargo_input(p) || p.is_dir())
        || modified.iter().any(|p| is_cargo_input(p))
        || !removed.is_empty();
    if cargo_changed || created.iter().any(|p| p.extension().is_some_and(|e| e == "rs")) {
        clear_cargo_targets(&root);
    }
    if cargo_changed {
        FAILED_CARGO_CACHE.lock().unwrap_or_else(|e| e.into_inner()).retain(|ws, _| !ws.starts_with(&root));
        CARGO_WORKSPACE_CACHE
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .retain(|(dir, _), entry| entry.workspace.is_some() || !canonical_or_owned(dir).starts_with(&root));
    }
}

fn cargo_workspace(dir: &Path, cargo: &Path, cancel: &CancellationToken) -> PathBuf {
    let mut files = vec![cargo.to_path_buf()];
    files.extend(dir.ancestors().map(|ancestor| ancestor.join("Cargo.toml")));
    let now = stamp(&files);
    let id = (dir.to_path_buf(), cargo.to_path_buf());
    if let Some(entry) = CARGO_WORKSPACE_CACHE.lock().unwrap_or_else(|e| e.into_inner()).get(&id)
        && entry.stamp == now
        && (entry.workspace.is_some() || is_watched_path(dir))
    {
        return entry.workspace.clone().unwrap_or_else(|| dir.to_path_buf());
    }
    let outcome = query_in_cancellable_outcome(
        cargo,
        &["locate-project", "--workspace", "--message-format", "plain"],
        dir,
        &[],
        QUERY_TIMEOUT,
        cancel,
    );
    match outcome {
        QueryOutcome::Ok(out) => {
            let manifest = PathBuf::from(out);
            let workspace = manifest.is_file().then(|| manifest.parent().map(Path::to_path_buf)).flatten();
            CARGO_WORKSPACE_CACHE
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .insert(id, CachedWorkspace { stamp: now, workspace: workspace.clone() });
            workspace.unwrap_or_else(|| dir.to_path_buf())
        }
        QueryOutcome::Failed => {
            if is_watched_path(dir) {
                CARGO_WORKSPACE_CACHE
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .insert(id, CachedWorkspace { stamp: now, workspace: None });
            }
            dir.to_path_buf()
        }
        QueryOutcome::TimedOut | QueryOutcome::Cancelled => dir.to_path_buf(),
    }
}

fn cargo_home_dir(root: &Path) -> Option<PathBuf> {
    let home = ide_core::process::host_var_os_in(root, "CARGO_HOME")
        .map(PathBuf::from)
        .or_else(|| Some(crate::home_dir()?.join(".cargo")))?;
    Some(root.join(home))
}

/// Files and cache directories whose modification can turn an offline `cargo metadata`
/// failure into a success (manifests, `.cargo/config*`, `cargo` binary, and `$CARGO_HOME`
/// registry/git cache directories updated by `cargo fetch` / `cargo build`).
fn cargo_failure_stamp(root: &Path, cargo: &Path, manifests: &[PathBuf], cargo_home: Option<&Path>) -> Stamp {
    let mut paths: Vec<PathBuf> = manifests.to_vec();
    paths.push(cargo.to_path_buf());
    paths.push(root.join(".cargo/config.toml"));
    paths.push(root.join(".cargo/config"));
    if let Some(home) = cargo_home {
        for rel in ["registry/src", "registry/cache", "git/checkouts"] {
            let dir = home.join(rel);
            paths.push(dir.clone());
            if let Ok(entries) = std::fs::read_dir(&dir) {
                let mut children: Vec<PathBuf> = entries.flatten().map(|e| e.path()).collect();
                children.sort();
                paths.extend(children);
            }
        }
    }
    stamp(&paths)
}

pub fn invalidate_go(root: &Path) {
    CACHE.lock().unwrap_or_else(|e| e.into_inner()).remove(&(root.to_path_buf(), "go"));
}

pub(crate) fn stamp(files: &[PathBuf]) -> Stamp {
    files
        .iter()
        .map(|f| {
            let meta = std::fs::metadata(f).ok().and_then(|m| Some((m.modified().ok()?, m.len())));
            (f.clone(), meta)
        })
        .collect()
}

/// `detect()` unless the last result for `(root, ecosystem)` was computed with
/// the same `key` and unchanged `manifests`.
#[cfg(test)]
pub(crate) fn cached(
    root: &Path,
    ecosystem: &'static str,
    key: String,
    manifests: &[PathBuf],
    detect: impl FnOnce() -> Vec<LibraryGroup>,
) -> Vec<LibraryGroup> {
    cached_optional(root, ecosystem, key, manifests, || Some(detect())).unwrap_or_default()
}

fn cached_cancellable(
    root: &Path,
    ecosystem: &'static str,
    key: String,
    manifests: &[PathBuf],
    cancel: &CancellationToken,
    detect: impl FnOnce() -> Vec<LibraryGroup>,
) -> Vec<LibraryGroup> {
    cached_optional(root, ecosystem, key, manifests, || {
        let groups = detect();
        (!cancel.is_cancelled()).then_some(groups)
    })
    .unwrap_or_default()
}

/// What `ecosystem` last found under `root` with the same settings, from before its manifests changed.
fn last_found(root: &Path, ecosystem: &'static str, key: &str) -> Option<Vec<LibraryGroup>> {
    let cache = CACHE.lock().unwrap_or_else(|e| e.into_inner());
    cache.get(&(root.to_path_buf(), ecosystem)).filter(|c| c.key == key).map(|c| c.groups.clone())
}

fn cached_optional(
    root: &Path,
    ecosystem: &'static str,
    key: String,
    manifests: &[PathBuf],
    detect: impl FnOnce() -> Option<Vec<LibraryGroup>>,
) -> Option<Vec<LibraryGroup>> {
    cached_probe(&CACHE, root, ecosystem, key, manifests, detect)
}

fn cached_probe<T: Clone>(
    cache: &ProbeCache<T>,
    root: &Path,
    ecosystem: &'static str,
    key: String,
    manifests: &[PathBuf],
    detect: impl FnOnce() -> Option<T>,
) -> Option<T> {
    let id = (root.to_path_buf(), ecosystem);
    let now = stamp(manifests);
    if let Some(c) = cache.lock().unwrap_or_else(|e| e.into_inner()).get(&id)
        && c.key == key
        && c.stamp == now
    {
        return Some(c.groups.clone());
    }
    let groups = detect()?;
    cache.lock().unwrap_or_else(|e| e.into_inner()).insert(id, Cached { key, stamp: now, groups: groups.clone() });
    Some(groups)
}

/// `names` below `root` when at least one of them exists (the project uses that ecosystem).
fn manifests(root: &Path, names: &[&str]) -> Option<Vec<PathBuf>> {
    let files: Vec<PathBuf> = names.iter().map(|n| root.join(n)).collect();
    files.iter().any(|f| f.is_file()).then_some(files)
}

fn group(name: impl Into<String>, kind: &str, roots: Vec<LibraryRoot>) -> Option<LibraryGroup> {
    (!roots.is_empty()).then(|| LibraryGroup { name: name.into(), kind: kind.into(), roots, detail: None, note: None })
}

/// A configured toolchain `bin` dir's `name`, else `name` on the search path.
fn tool(bin: Option<PathBuf>, name: &str) -> Option<PathBuf> {
    bin.map(|b| b.join(exe(name))).filter(|p| p.is_file()).or_else(|| which(name))
}

// ------------------------------------------------------------------ python

/// The interpreter may come from global settings or a version pinned for the whole machine, which
/// doesn't make a Java or Rust project a Python one.
fn is_python_module(root: &Path, project: &Path, s: &Settings, cancel: &CancellationToken) -> bool {
    manifests(root, PYTHON_MANIFESTS).is_some()
        || crate::discover::project_venv_python(root).is_some()
        // The project's own scan covers its modules.
        || (root == project || manifests(root, &[".tool-versions", "mise.toml"]).is_some())
            && has_sources(SourceScan::Python, root, project, s, cancel)
}

fn python_groups(root: &Path, project: &Path, s: &Settings, cancel: &CancellationToken) -> Vec<LibraryGroup> {
    let Some(python) = crate::apply::python_interpreter(root, s) else { return Vec::new() };
    if !is_python_module(root, project, s, cancel) {
        return Vec::new();
    }
    let mut files = vec![python.clone()];
    files.extend(crate::venv_of(&python).map(|v| v.join("pyvenv.cfg")));
    let structure = &s.project_structure;
    let folders: Vec<PathBuf> = [root, project]
        .into_iter()
        .map(Path::to_path_buf)
        .chain(structure.content_roots.iter().chain(&structure.dependencies).map(|p| PathBuf::from(p.trim())))
        .collect();
    let user = outside_folders(crate::apply::interpreter_user_paths(&python, s), &folders);
    let key = std::iter::once(&python).chain(&user).map(|p| p.display().to_string()).collect::<Vec<_>>().join("\n");
    cached_cancellable(root, "python", key, &files, cancel, || {
        let mut group = python_libraries_cancellable(&python, Some(root), &folders, cancel);
        if let Some(group) = &mut group {
            group.roots.extend(library_roots(user));
        }
        group.into_iter().collect()
    })
}

/// `paths` without the ones inside, or around, one of the project's `folders`: a library root
/// opens its files read-only, and the project's own code stays editable.
fn outside_folders(paths: Vec<PathBuf>, folders: &[PathBuf]) -> Vec<PathBuf> {
    paths.into_iter().filter(|p| !folders.iter().any(|f| p.starts_with(f) || f.starts_with(p))).collect()
}

/// Standard library and site-packages folders of a Python interpreter, then the other folders on
/// its `sys.path` (other site dirs, `lib-dynload`, `.pth` entries) outside the project's `folders`.
pub fn python_libraries(python: &Path, root: Option<&Path>, folders: &[PathBuf]) -> Option<LibraryGroup> {
    python_libraries_cancellable(python, root, folders, &CancellationToken::new())
}

/// Raw [`PYTHON_PATHS`] output from `python`, shared across project module roots and refreshes
/// until the interpreter or its virtualenv configuration changes. `None` when it cannot run or
/// was cancelled.
fn python_probe_output(python: &Path, cancel: &CancellationToken) -> Option<String> {
    cached_python_probe(python, cancel, || {
        // In a neutral directory and without the IDE's own `PYTHONPATH`: the working directory
        // comes first on `sys.path` for `-c`, and neither belongs to the interpreter.
        let dir = crate::python::neutral_dir();
        match dir.as_ref() {
            Some(dir) => query_in_cancellable(
                python,
                &["-c", PYTHON_PATHS],
                dir.path(),
                &[("PYTHONPATH", "")],
                QUERY_TIMEOUT,
                cancel,
            ),
            None => query_in(python, &["-c", PYTHON_PATHS], None, &[("PYTHONPATH", "")], QUERY_TIMEOUT),
        }
    })
}

/// Cache lookup for `probe`, keyed by the interpreter and the files whose changes can alter its
/// output (`python` and, in a virtualenv, `pyvenv.cfg`). Uncached when their metadata is
/// unavailable; failures and cancelled probes are not stored.
fn cached_python_probe(
    python: &Path,
    cancel: &CancellationToken,
    probe: impl FnOnce() -> Option<String>,
) -> Option<String> {
    if cancel.is_cancelled() {
        return None;
    }
    let mut files = vec![python.to_path_buf()];
    files.extend(crate::venv_of(python).map(|venv| venv.join("pyvenv.cfg")));
    let now = stamp(&files);
    if now.iter().any(|(_, meta)| meta.is_none()) {
        let output = probe()?;
        return (!cancel.is_cancelled()).then_some(output);
    }
    if let Some(cached) =
        PYTHON_PROBE_CACHE.lock().unwrap_or_else(|e| e.into_inner()).get(python).filter(|c| c.stamp == now)
    {
        return Some(cached.output.clone());
    }
    let output = probe()?;
    if cancel.is_cancelled() {
        return None;
    }
    let mut cache = PYTHON_PROBE_CACHE.lock().unwrap_or_else(|e| e.into_inner());
    if cache.len() >= PYTHON_PROBE_CACHE_LIMIT {
        cache.clear();
    }
    cache.insert(python.to_path_buf(), CachedPythonProbe { stamp: now, output: output.clone() });
    Some(output)
}

fn python_libraries_cancellable(
    python: &Path,
    root: Option<&Path>,
    folders: &[PathBuf],
    cancel: &CancellationToken,
) -> Option<LibraryGroup> {
    let out = python_probe_output(python, cancel)?;
    if cancel.is_cancelled() {
        return None;
    }
    let name = match python_probe_version(&out) {
        Some(version) => crate::discover::python_sdk_from_version(python, "system", root, version).name,
        // An unexpected interpreter prints no usable version: ask it with `--version`,
        // which also falls back to `pyvenv.cfg`.
        None => crate::discover::python_sdk(python, "system", root).map(|s| s.name).unwrap_or_else(|| "Python".into()),
    };
    group(name, "python", library_roots(python_library_paths(&out, folders)))
}

/// The version [`PYTHON_PATHS`] printed (`3.12.3`), the same text `python --version` prints after
/// `Python `. The last valid version line wins, so hook output cannot shadow it; `None` lets the
/// caller probe `--version` instead.
pub(crate) fn python_probe_version(out: &str) -> Option<String> {
    out.lines()
        .rev()
        .filter_map(|l| l.trim().strip_prefix("Python "))
        .map(str::trim)
        .find(|v| is_python_version(v))
        .map(str::to_owned)
}

fn is_python_version(version: &str) -> bool {
    version.split('.').count() == 3
        && version.split('.').all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()))
}

/// The `sys.path` and `sysconfig` path lists [`PYTHON_PATHS`] printed, in that order. Hook output
/// may add lines; the last two `[`-prefixed lines are the probe's own.
fn python_probe_paths(out: &str) -> (Vec<PathBuf>, Vec<PathBuf>) {
    let mut lists = out.lines().filter(|l| l.trim_start().starts_with('[')).rev().take(2).map(parse_python_paths);
    (lists.next().unwrap_or_default(), lists.next().unwrap_or_default())
}

/// The paths [`PYTHON_PATHS`] printed: the `sysconfig` folders, then the `sys.path` ones outside
/// `folders` (an editable install's `.pth` puts the project's own sources there).
pub(crate) fn python_library_paths(out: &str, folders: &[PathBuf]) -> Vec<PathBuf> {
    let (sys_path, sysconfig) = python_probe_paths(out);
    sysconfig.into_iter().chain(outside_folders(sys_path, folders)).collect()
}

/// `sys.path` of `python`; `None` when it cannot run or was cancelled. Always asks the interpreter,
/// for the module roots too: an editable install adds a `.pth` entry without changing any file the
/// cached probe is stamped with.
pub fn python_sys_path(python: &Path, cancel: &CancellationToken) -> Option<Vec<PathBuf>> {
    PYTHON_PROBE_CACHE.lock().unwrap_or_else(|e| e.into_inner()).remove(python);
    let out = python_probe_output(python, cancel)?;
    Some(python_probe_paths(&out).0)
}

pub(crate) fn parse_python_paths(out: &str) -> Vec<PathBuf> {
    let json = out.lines().rev().find(|l| l.trim_start().starts_with('[')).unwrap_or("[]");
    serde_json::from_str::<Vec<Option<String>>>(json)
        .unwrap_or_default()
        .into_iter()
        .flatten()
        .map(PathBuf::from)
        .collect()
}

/// Existing folders among `paths`, deduplicated (also through symlinks), in order.
pub(crate) fn library_roots(paths: Vec<PathBuf>) -> Vec<LibraryRoot> {
    named_roots(
        paths
            .into_iter()
            .map(|p| {
                (p.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| p.display().to_string()), p)
            })
            .collect(),
    )
}

/// Existing folders among `(name, path)`, deduplicated (also through symlinks), in order.
pub(crate) fn named_roots(roots: Vec<(String, PathBuf)>) -> Vec<LibraryRoot> {
    let mut seen = std::collections::HashSet::new();
    roots
        .into_iter()
        .filter(|(_, p)| p.is_dir() && seen.insert(ide_core::canonicalize(p).unwrap_or_else(|_| p.clone())))
        .map(|(name, p)| LibraryRoot { name, path: p.into() })
        .collect()
}

// ------------------------------------------------------------------ ruby

fn ruby_groups(root: &Path, _project: &Path, s: &Settings, cancel: &CancellationToken) -> Vec<LibraryGroup> {
    let Some(files) = manifests(root, RUBY_MANIFESTS) else { return Vec::new() };
    if !root.join("Gemfile").is_file() && !root.join(".ruby-version").is_file() {
        return Vec::new();
    }
    let Some(ruby) = crate::apply::ruby_interpreter(root, s) else { return Vec::new() };
    cached_cancellable(root, "ruby", ruby.display().to_string(), &files, cancel, || {
        let name = crate::ruby::ruby_sdk(&ruby, "system").map(|s| s.name).unwrap_or_else(|| "Ruby".into());
        let (stdlib, gems) = crate::ruby::library_roots(&ruby, Some(root));
        let mut out = Vec::new();
        out.extend(group(name, "ruby", named_roots(stdlib)));
        out.extend(group("Gems", "gems", named_roots(gems)));
        out
    })
}

// ------------------------------------------------------------------ jdk

fn jdk_groups(root: &Path, project: &Path, s: &Settings, cancel: &CancellationToken) -> Vec<LibraryGroup> {
    // Java modules without a build manifest carry `.classpath` / `.project` / `.idea`, Project
    // Structure libraries, or `.java` sources instead. The configured JDK only picks which JDK:
    // it may come from global settings, so it doesn't make a Rust or Go project a Java one.
    let files = match manifests(root, JAVA_MANIFESTS) {
        Some(files) => files,
        None => {
            let java = [".classpath", ".project"].iter().any(|f| root.join(f).is_file())
                || idea_java_project(root)
                || !s.project_structure.libraries.is_empty()
                || has_sources(SourceScan::Java, root, project, s, cancel);
            if !java {
                return Vec::new();
            }
            [".classpath", ".project"].iter().map(|f| root.join(f)).collect()
        }
    };
    cached_cancellable(root, "jdk", s.languages.java.jdk.clone(), &files, cancel, || {
        let jdk = crate::apply::project_jdk(root, s).or_else(|| {
            crate::java::pick_jdk(&crate::java::installed_jdks(), crate::java::project_java_version(root)).cloned()
        });
        jdk.and_then(|j| jdk_library(&j)).into_iter().collect()
    })
}

/// A source file of `kind` in a Project Structure source root or in `root`. Source roots are marked in
/// any project (a Rust crate's `src` too), so only the files they hold say the module is Java.
/// Bounded like jdtls's trigger search; gitignored, hidden, and skipped dependency/build folders
/// (`target`, `node_modules`, `venv`, `.git`) are skipped. Results are cached only when every
/// scanned directory is covered by an active watcher (`watch_library_root`), and invalidated by
/// watcher events rather than by time.
fn has_sources(kind: SourceScan, root: &Path, project: &Path, s: &Settings, cancel: &CancellationToken) -> bool {
    if cancel.is_cancelled() {
        return false;
    }
    let root_canon = canonical_or_owned(root);
    let mut scan_dirs: Vec<PathBuf> = s
        .project_structure
        .source_roots
        .iter()
        .filter_map(|r| crate::apply::setting_path(project, r))
        .map(|p| canonical_or_owned(&p))
        .collect();
    scan_dirs.push(root_canon.clone());
    scan_dirs.retain(|dir| dir.is_dir());
    if scan_dirs.is_empty() {
        return false;
    }
    let use_cache = all_watched(&scan_dirs);
    let cache_key = (kind, root_canon, scan_dirs.clone());
    if use_cache && let Some(&found) = SOURCES_CACHE.lock().unwrap_or_else(|e| e.into_inner()).get(&cache_key) {
        return found;
    }
    let mut found = false;
    'dirs: for dir in &scan_dirs {
        let walker = ignore::WalkBuilder::new(dir)
            .max_depth(Some(32))
            .filter_entry(|entry| {
                if entry.depth() == 0 {
                    return true;
                }
                if entry.file_type().is_some_and(|t| t.is_dir()) {
                    let name = entry.file_name().to_string_lossy();
                    return !ide_core::project_roots::is_skipped_dir(&name) && name != "__pycache__";
                }
                true
            })
            .build();
        for entry in walker.take(kind.limit()) {
            if cancel.is_cancelled() {
                return false;
            }
            if let Ok(e) = entry
                && e.file_type().is_some_and(|t| t.is_file())
                && kind.accepts(e.path())
            {
                found = true;
                break 'dirs;
            }
        }
    }
    if use_cache && !cancel.is_cancelled() {
        SOURCES_CACHE.lock().unwrap_or_else(|e| e.into_inner()).insert(cache_key, found);
    }
    found
}

/// The class roots of Project Structure library entry `entry`: `dir/*.jar` and `dir/**/*.jar` list the
/// folder's jars, a folder holding jars (e.g. `WEB-INF/lib`) lists them all, anything else is itself.
pub fn library_class_paths(root: &Path, entry: &str) -> Vec<PathBuf> {
    if let Some((base, recursive)) = ide_core::settings::split_jar_glob(entry) {
        return crate::apply::setting_path(root, base)
            .map(|dir| ide_core::settings::jar_files(&dir, recursive))
            .unwrap_or_default();
    }
    let Some(path) = crate::apply::setting_path(root, entry.trim()) else { return Vec::new() };
    if path.is_dir() {
        let jars = ide_core::settings::jar_files(&path, true);
        if !jars.is_empty() {
            return jars;
        }
    }
    vec![path]
}

fn project_structure_groups(root: &Path, s: &Settings) -> Vec<LibraryGroup> {
    let mut out = Vec::new();
    let push_archive = |roots: &mut Vec<LibraryRoot>, path: &Path| {
        let label =
            path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| path.display().to_string());
        roots.push(LibraryRoot { name: label, path: ide_vfs::archive_root(path).into() });
    };
    for lib in &s.project_structure.libraries {
        let mut roots = Vec::new();
        for path in lib.classes.iter().flat_map(|entry| library_class_paths(root, entry)) {
            if path.is_file() {
                push_archive(&mut roots, &path);
            } else if path.is_dir() {
                let label = path
                    .file_name()
                    .map(|n| n.to_string_lossy().into_owned())
                    .unwrap_or_else(|| path.display().to_string());
                roots.push(LibraryRoot { name: label, path: path.into() });
            }
        }
        for entry in &lib.sources {
            let Some(path) = crate::apply::setting_path(root, entry) else { continue };
            let label = path
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_else(|| path.display().to_string());
            if path.is_file() {
                roots.push(LibraryRoot { name: label, path: ide_vfs::archive_root(&path).into() });
            } else if path.is_dir() {
                roots.push(LibraryRoot { name: label, path: path.into() });
            }
        }
        if !roots.is_empty() {
            let name = if lib.name.trim().is_empty() { roots[0].name.clone() } else { lib.name.trim().to_owned() };
            out.push(LibraryGroup { name, kind: "library".into(), roots, detail: None, note: None });
        }
    }
    out
}

/// JDT libraries of modules without a Maven / Gradle manifest: each `.classpath`
/// in `roots` (the project root and its discovered modules) becomes a group.
fn classpath_groups(roots: &[PathBuf]) -> Vec<LibraryGroup> {
    let mut out = Vec::new();
    for dir in roots {
        let file = dir.join(".classpath");
        let Ok(text) = std::fs::read_to_string(&file) else { continue };
        let mut seen = std::collections::HashSet::new();
        let entries: Vec<LibraryRoot> = classpath_entries(dir, &text)
            .into_iter()
            .filter(|path| seen.insert(ide_core::canonicalize(path).unwrap_or_else(|_| path.clone())))
            .filter_map(|path| {
                let name = path
                    .file_name()
                    .map(|n| n.to_string_lossy().into_owned())
                    .unwrap_or_else(|| path.display().to_string());
                if path.is_file() {
                    Some(LibraryRoot { name, path: ide_vfs::archive_root(&path).into() })
                } else {
                    path.is_dir().then(|| LibraryRoot { name, path: path.into() })
                }
            })
            .collect();
        if !entries.is_empty() {
            let name = dir
                .file_name()
                .map(|n| format!(".classpath ({})", n.to_string_lossy()))
                .unwrap_or_else(|| ".classpath".into());
            out.push(LibraryGroup { name, kind: "classpath".into(), roots: entries, detail: None, note: None });
        }
    }
    out
}

/// `path` (or its `sourcepath`, when it exists) of `.classpath` `kind="lib"`
/// entries resolved against the module dir; entries pointing nowhere are dropped.
pub(crate) fn classpath_entries(dir: &Path, text: &str) -> Vec<PathBuf> {
    let mut out = Vec::new();
    let mut reader = Reader::from_str(text);
    loop {
        match reader.read_event() {
            Ok(Event::Empty(ref tag)) | Ok(Event::Start(ref tag)) => {
                if !tag.local_name().as_ref().eq_ignore_ascii_case("classpathentry") {
                    continue;
                }
                let (mut kind, mut path, mut srcpath) = (String::new(), String::new(), String::new());
                for a in tag.attributes().flatten() {
                    let Ok(value) = a.normalized_value(XmlVersion::Implicit1_0) else { continue };
                    match a.key.as_ref() {
                        "kind" => kind = value.into_owned(),
                        "path" => path = value.into_owned(),
                        "sourcepath" => srcpath = value.into_owned(),
                        _ => {}
                    }
                }
                if kind != "lib" {
                    continue;
                }
                for p in [&srcpath, &path] {
                    let p = p.trim_matches('/');
                    if p.is_empty() {
                        continue;
                    }
                    let candidate = dir.join(p);
                    if candidate.exists() {
                        out.push(candidate);
                        break;
                    }
                }
            }
            Ok(Event::Eof) => break,
            Err(_) => break,
            _ => {}
        }
    }
    out
}

/// The JDK home and its sources (`lib/src.zip`, `src.zip` in JDK 8) as library roots.
/// An IntelliJ project (`.idea`) that is a Java one: a Java SDK or language level in
/// `misc.xml`, or a Java module file. GoLand, PyCharm and WebStorm write `.idea` too, so the
/// folder alone doesn't make a project need the JDK.
fn idea_java_project(root: &Path) -> bool {
    let idea = root.join(".idea");
    if !idea.is_dir() {
        return false;
    }
    let misc = std::fs::read_to_string(idea.join("misc.xml")).unwrap_or_default();
    if misc.contains("JavaSDK") || misc.contains("languageLevel=\"JDK_") {
        return true;
    }
    let java_module = |dir: &Path| {
        std::fs::read_dir(dir).into_iter().flatten().flatten().any(|e| {
            e.path().extension().is_some_and(|x| x == "iml")
                && std::fs::read_to_string(e.path()).is_ok_and(|t| t.contains("JAVA_MODULE"))
        })
    };
    java_module(root) || java_module(&idea)
}

pub(crate) fn jdk_library(jdk: &crate::java::Jdk) -> Option<LibraryGroup> {
    // IDEA lists an SDK by its name (`< temurin-21 >`) and puts its modules/packages
    // directly below it, with no JDK-home or src.zip container row in between.
    let release = std::fs::read_to_string(jdk.home.join("release")).unwrap_or_default();
    let name =
        jdk_suggested_name(&release).or_else(|| jdk_name(&jdk.home)).unwrap_or_else(|| format!("JDK {}", jdk.major));
    let src = ["lib/src.zip", "src.zip"].iter().map(|r| jdk.home.join(r)).find(|p| p.is_file());
    let roots = match src {
        Some(src) => {
            let modules: Vec<LibraryRoot> = ide_vfs::archive_top_folders(&src)
                .into_iter()
                .map(|name| LibraryRoot { path: ide_vfs::archive_entry_path(&src, &name).into(), name })
                .collect();
            if modules.is_empty() {
                // An unreadable/empty src.zip still leaves the JDK home browsable.
                named_roots(vec![(name.clone(), jdk.home.clone())])
            } else {
                modules
            }
        }
        None => named_roots(vec![(name.clone(), jdk.home.clone())]),
    };
    let version = release_value(&release, "JAVA_RUNTIME_VERSION")
        .or_else(|| release_value(&release, "JAVA_VERSION"))
        .unwrap_or_else(|| jdk.major.to_string());
    group(name, "jdk", roots).map(|g| LibraryGroup {
        detail: Some(version),
        note: Some(jdk.home.display().to_string()),
        ..g
    })
}

fn release_value(release: &str, key: &str) -> Option<String> {
    let line = release.lines().find_map(|l| l.trim().strip_prefix(key)?.strip_prefix('='))?;
    Some(line.trim().trim_matches('"').to_owned()).filter(|v| !v.is_empty())
}

/// IDEA's name for a detected JDK, from its `release` file: the vendor's short name and the
/// feature version (`temurin-17`, `corretto-21`, `corretto-1.8`); `None` for an unknown vendor.
pub(crate) fn jdk_suggested_name(release: &str) -> Option<String> {
    let implementor = release_value(release, "IMPLEMENTOR").unwrap_or_default();
    let implementor_version = release_value(release, "IMPLEMENTOR_VERSION").unwrap_or_default();
    let vendor = match implementor.as_str() {
        "Eclipse Adoptium" => "temurin",
        "Amazon.com Inc." => "corretto",
        "Azul Systems, Inc." => "azul",
        "BellSoft" => "liberica",
        "Microsoft" => "ms",
        "SAP SE" => "sap",
        "JetBrains s.r.o." => "jbr",
        "Alibaba" => "dragonwell",
        "Tencent" => "kona",
        "GraalVM Community" => "graalvm-ce",
        "AdoptOpenJDK" if release_value(release, "JVM_VARIANT").is_some_and(|v| v.eq_ignore_ascii_case("openj9")) => {
            "adopt-openj9"
        }
        "AdoptOpenJDK" => "adopt",
        "International Business Machines Corporation" | "IBM Corporation" if implementor_version.contains("Semeru") => {
            "semeru"
        }
        "International Business Machines Corporation" | "IBM Corporation" => "ibm",
        "Oracle Corporation" if release.contains("GRAALVM_VERSION") => "graalvm",
        "Oracle Corporation" if release_value(release, "BUILD_TYPE").as_deref() == Some("commercial") => "oracle",
        "Oracle Corporation" => "openjdk",
        _ => return None,
    };
    let version = release_value(release, "JAVA_VERSION")?;
    let feature = match version.strip_prefix("1.") {
        Some(rest) => format!("1.{}", rest.split(['.', '_']).next()?),
        None => version.split(['.', '+', '-']).next()?.to_owned(),
    };
    (!feature.is_empty()).then(|| format!("{vendor}-{feature}"))
}

/// `temurin-21` for `…/temurin-21.jdk/Contents/Home` (macOS bundles) or `…/temurin-21`.
pub(crate) fn jdk_name(home: &Path) -> Option<String> {
    let dir = if home.ends_with("Contents/Home") { home.parent()?.parent()? } else { home };
    let name = dir.file_name()?.to_string_lossy();
    Some(name.strip_suffix(".jdk").unwrap_or(&name).to_owned())
}

// ------------------------------------------------------------------ maven / gradle

pub fn dependency_groups(root: &Path, s: &Settings, deps: &[BuildDependency]) -> Vec<LibraryGroup> {
    if deps.is_empty() {
        return Vec::new();
    }
    let maven_repo = crate::apply::maven_local_repository(root, s).or_else(crate::apply::default_maven_repository);
    // The home Gradle runs with, not just the one this process inherited.
    let gradle_home = crate::apply::gradle_user_home(root, s);
    let files: Vec<PathBuf> = JAVA_MANIFESTS.iter().map(|n| root.join(n)).collect();
    let key = format!("{maven_repo:?}\n{gradle_home:?}\n{deps:?}");
    let id = (root.to_path_buf(), "buildDependencies");
    let cached = CACHE
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(&id)
        .filter(|c| c.key == key)
        .map(|c| (c.stamp.clone(), c.groups.clone()));
    if let Some((then, groups)) = cached
        && then == stamp(&then.iter().map(|(p, _)| p.clone()).collect::<Vec<_>>())
    {
        return groups;
    }
    // A sync can download a jar without changing a manifest. A miss tracks the version folders
    // and any existing Gradle hash folders where the jar could land. A removed jar can keep
    // showing until a manifest or a tracked folder changes.
    let mut now = stamp(&files);
    let mut deps: Vec<&BuildDependency> = deps.iter().collect();
    deps.sort();
    deps.dedup();
    let groups: Vec<LibraryGroup> = deps
        .into_iter()
        .filter_map(|d| {
            let mut folders = stamp(&version_folders(d, maven_repo.as_deref(), gradle_home.as_deref()));
            // A snapshot can change in place even after a successful lookup, with no POM change.
            let snapshot = !d.gradle && d.version.ends_with("-SNAPSHOT") && valid_coordinate(d);
            if snapshot && let Some(repo) = &maven_repo {
                let jar = maven_version_dir(repo, d).join(format!("{}-{}.jar", d.artifact, d.version));
                folders.extend(stamp(&[jar]));
            }
            let library = dependency_library(d, maven_repo.as_deref(), gradle_home.as_deref(), &mut folders);
            if library.is_none() || snapshot {
                now.extend(folders);
            }
            library
        })
        .collect();
    CACHE.lock().unwrap_or_else(|e| e.into_inner()).insert(id, Cached { key, stamp: now, groups: groups.clone() });
    groups
}

/// The folders `d`'s jar is looked up in (see [`maven_root`], [`gradle_jar`]).
fn version_folders(d: &BuildDependency, maven_repo: Option<&Path>, gradle_home: Option<&Path>) -> Vec<PathBuf> {
    if !valid_coordinate(d) {
        return Vec::new();
    }
    let maven = maven_repo.map(|r| maven_version_dir(r, d));
    let gradle =
        gradle_home.map(|h| h.join("caches/modules-2/files-2.1").join(&d.group).join(&d.artifact).join(&d.version));
    maven.into_iter().chain(gradle).collect()
}

/// One `Maven: g:a:v` / `Gradle: g:a:v` group per dependency whose jar is in a
/// local repository, its root being the binary jar so Java classes open through JDT's source provider.
#[cfg(test)]
pub(crate) fn dependency_libraries(
    deps: &[BuildDependency],
    maven_repo: Option<&Path>,
    gradle_home: Option<&Path>,
) -> Vec<LibraryGroup> {
    let mut deps: Vec<&BuildDependency> = deps.iter().collect();
    deps.sort();
    deps.dedup();
    deps.into_iter().filter_map(|d| dependency_library(d, maven_repo, gradle_home, &mut Vec::new())).collect()
}

/// `d`'s group, when its jar is in a local repository.
fn dependency_library(
    d: &BuildDependency,
    maven_repo: Option<&Path>,
    gradle_home: Option<&Path>,
    folders: &mut Stamp,
) -> Option<LibraryGroup> {
    let maven = || maven_repo.and_then(|r| maven_root(r, d));
    let mut gradle = || gradle_home.and_then(|h| gradle_jar(h, d, folders)).and_then(|jar| jar_root(&jar));
    let root = if d.gradle { gradle().or_else(maven) } else { maven().or_else(gradle) }?;
    let tool = if d.gradle { "Gradle" } else { "Maven" };
    group(format!("{tool}: {}:{}:{}", d.group, d.artifact, d.version), &tool.to_lowercase(), vec![root])
}

/// The `.toml` of a version catalog published as `group:artifact:version` (Gradle's
/// `version-catalog` plugin) that a build imports with `from("…")`: from Gradle's cache, else
/// the local Maven repository. `None` until a build has downloaded it.
pub fn published_version_catalog(root: &Path, s: &Settings, coordinates: &str) -> Option<PathBuf> {
    let mut parts = coordinates.trim().split(':');
    let d = BuildDependency {
        gradle: true,
        group: parts.next()?.to_owned(),
        artifact: parts.next()?.to_owned(),
        version: parts.next()?.to_owned(),
    };
    if parts.next().is_some() || !valid_coordinate(&d) {
        return None;
    }
    let file = format!("{}-{}.toml", d.artifact, d.version);
    let gradle = crate::apply::gradle_user_home(root, s);
    let cached = gradle.and_then(|home| {
        let dir = home.join("caches/modules-2/files-2.1").join(&d.group).join(&d.artifact).join(&d.version);
        let mut found: Vec<PathBuf> =
            std::fs::read_dir(dir).ok()?.flatten().map(|e| e.path().join(&file)).filter(|p| p.is_file()).collect();
        found.sort();
        found.into_iter().next()
    });
    cached.or_else(|| {
        let repo = crate::apply::maven_local_repository(root, s).or_else(crate::apply::default_maven_repository)?;
        let path = repo.join(d.group.replace('.', "/")).join(&d.artifact).join(&d.version).join(&file);
        path.is_file().then_some(path)
    })
}

/// No path separators, interpolations or `..` segments (coordinates become paths).
fn valid_coordinate(d: &BuildDependency) -> bool {
    [&d.group, &d.artifact, &d.version]
        .iter()
        .all(|p| !p.is_empty() && !p.contains(['/', '\\', '$']) && !p.split('.').any(str::is_empty))
}

fn jar_root(jar: &Path) -> Option<LibraryRoot> {
    let name = jar.file_name()?.to_string_lossy().into_owned();
    Some(LibraryRoot { name, path: ide_vfs::archive_root(jar).into() })
}

fn maven_version_dir(repo: &Path, d: &BuildDependency) -> PathBuf {
    repo.join(d.group.replace('.', "/")).join(&d.artifact).join(&d.version)
}

fn maven_root(repo: &Path, d: &BuildDependency) -> Option<LibraryRoot> {
    if !valid_coordinate(d) {
        return None;
    }
    let dir = maven_version_dir(repo, d);
    let stem = format!("{}-{}", d.artifact, d.version);
    let jar = dir.join(format!("{stem}.jar"));
    let binary = jar.is_file().then_some(jar.as_path());
    if !d.gradle
        && let Some(base) = stem.strip_suffix("-SNAPSHOT")
        && let Some(resolved) = snapshot_jar(&dir, base, binary)
    {
        // Keep JDT's classpath and source attachment path even when displaying the unique version.
        let resolved_path = dir.join(&resolved);
        let path = ide_vfs::archive_root(binary.unwrap_or(&resolved_path)).into();
        return Some(LibraryRoot { name: resolved, path });
    }
    if let Some(binary) = binary {
        return jar_root(binary);
    }
    let sources = dir.join(format!("{stem}-sources.jar"));
    sources.is_file().then_some(sources.as_path()).and_then(jar_root)
}

/// Maven may keep several builds alongside its normalized SNAPSHOT copy. Only label that
/// copy with a matching build. Without a normalized copy, use the newest local binary.
fn snapshot_jar(dir: &Path, base: &str, binary: Option<&Path>) -> Option<String> {
    let prefix = format!("{base}-");
    let mut candidates = std::fs::read_dir(dir)
        .ok()?
        .flatten()
        .filter_map(|entry| {
            let name = entry.file_name().into_string().ok()?;
            let version = name.strip_prefix(&prefix)?.strip_suffix(".jar")?;
            let (timestamp, build) = version.split_once('-')?;
            let (date, time) = timestamp.split_once('.')?;
            if date.len() != 8
                || time.len() != 6
                || ![date, time, build].iter().all(|s| s.bytes().all(|b| b.is_ascii_digit()))
            {
                return None;
            }
            Some((timestamp.to_owned(), build.parse::<u64>().ok()?, name))
        })
        .collect::<Vec<_>>();
    candidates.sort_unstable();
    candidates.into_iter().rev().map(|(_, _, name)| name).find(|name| {
        let path = dir.join(name);
        path.is_file() && binary.is_none_or(|jar| same_jar(jar, &path).unwrap_or(false))
    })
}

fn same_jar(a: &Path, b: &Path) -> std::io::Result<bool> {
    use std::io::Read;
    let mut a = std::fs::File::open(a)?;
    let mut b = std::fs::File::open(b)?;
    if a.metadata()?.len() != b.metadata()?.len() {
        return Ok(false);
    }
    let (mut left, mut right) = ([0; 8192], [0; 8192]);
    loop {
        let n = a.read(&mut left)?;
        if n == 0 {
            return Ok(true);
        }
        b.read_exact(&mut right[..n])?;
        if left[..n] != right[..n] {
            return Ok(false);
        }
    }
}

/// `<gradle home>/caches/modules-2/files-2.1/<group>/<artifact>/<version>/<hash>/<artifact>-<version>(-sources).jar`.
fn gradle_jar(home: &Path, d: &BuildDependency, folders: &mut Stamp) -> Option<PathBuf> {
    if !valid_coordinate(d) {
        return None;
    }
    let dir = home.join("caches/modules-2/files-2.1").join(&d.group).join(&d.artifact).join(&d.version);
    let mut hashes: Vec<PathBuf> = std::fs::read_dir(dir).ok()?.flatten().map(|e| e.path()).collect();
    hashes.sort();
    let find = || {
        [".jar", "-sources.jar"].iter().find_map(|suffix| {
            let file = format!("{}-{}{suffix}", d.artifact, d.version);
            hashes.iter().map(|h| h.join(&file)).find(|p| p.is_file())
        })
    };
    find().or_else(|| {
        folders.extend(stamp(&hashes));
        // The jar can be published between the lookup and the metadata read.
        find()
    })
}

// ------------------------------------------------------------------ node

fn node_groups(root: &Path, _project: &Path, s: &Settings, _cancel: &CancellationToken) -> Vec<LibraryGroup> {
    if !root.join("package.json").is_file() {
        return Vec::new();
    }
    let node = tool(crate::apply::node_dir(root, s), "node");
    node_libraries(root, node.as_deref())
}

/// `node_modules/<dep>` of the direct dependencies in `package.json`, and the
/// Node.js core typings (`@types/node`, from the project or the runtime's global `lib`).
pub(crate) fn node_libraries(root: &Path, node: Option<&Path>) -> Vec<LibraryGroup> {
    let manifest = std::fs::read_to_string(root.join("package.json")).unwrap_or_else(|error| {
        tracing::warn!(?root, %error, "cannot read package.json for external libraries");
        String::new()
    });
    let resolve =
        |name: &str| root.ancestors().map(|dir| dir.join("node_modules").join(name)).find(|path| path.is_dir());
    let deps = named_roots(
        package_dependencies(&manifest).into_iter().filter_map(|d| Some((d.clone(), resolve(&d)?))).collect(),
    );
    let mut core: Vec<_> = resolve("@types/node").into_iter().collect();
    // `<prefix>/bin/node` → `<prefix>/lib/node_modules`.
    if let Some(prefix) =
        node.and_then(|n| ide_core::canonicalize(n).ok()).and_then(|n| Some(n.parent()?.parent()?.to_path_buf()))
    {
        core.push(prefix.join("lib/node_modules/@types/node"));
    }
    let mut core = named_roots(core.into_iter().map(|p| ("@types/node".to_owned(), p)).collect());
    core.truncate(1);
    [group("Node.js Core", "nodeCore", core), group("node_modules", "nodeModules", deps)]
        .into_iter()
        .flatten()
        .collect()
}

/// Names of the direct dependencies (all dependency kinds), sorted, deduplicated.
pub(crate) fn package_dependencies(package_json: &str) -> Vec<String> {
    let json = match serde_json::from_str::<serde_json::Value>(package_json) {
        Ok(json) => json,
        Err(error) => {
            tracing::warn!(%error, "cannot parse package.json for external libraries");
            return Vec::new();
        }
    };
    let mut names: Vec<String> = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]
        .iter()
        .filter_map(|k| json.get(k)?.as_object())
        .flat_map(|o| o.keys().cloned())
        .filter(|n| !n.is_empty() && !n.contains("..") && !n.starts_with('/'))
        .collect();
    names.sort();
    names.dedup();
    names
}

// ------------------------------------------------------------------ rust

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize, Type)]
#[serde(rename_all = "lowercase")]
pub enum CargoTargetKind {
    Bin,
    Example,
    Test,
    Bench,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct CargoTarget {
    pub kind: CargoTargetKind,
    pub name: String,
    pub package_name: String,
    pub manifest_path: ide_core::IpcPath,
}

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct CargoTargetLookup {
    pub targets: Vec<CargoTarget>,
    /// Every candidate workspace was read; partial matches remain usable while a probe is retried.
    pub complete: bool,
}

#[derive(Deserialize)]
struct CargoTargetMetadata {
    packages: Vec<CargoTargetPackage>,
}

#[derive(Deserialize)]
struct CargoTargetPackage {
    name: String,
    manifest_path: PathBuf,
    targets: Vec<CargoSourceTarget>,
}

#[derive(Deserialize)]
struct CargoSourceTarget {
    src_path: PathBuf,
    name: String,
    kind: Vec<String>,
}

/// Runnable Cargo targets whose entry point is `file`, in scope order. An empty lookup is
/// authoritative only when the file belongs to a Cargo workspace. `None` lets callers fall back.
pub fn cargo_targets_for_file(
    scopes: &[(PathBuf, Settings)],
    file: &Path,
    cancel: &CancellationToken,
) -> Option<CargoTargetLookup> {
    use ide_core::project_roots::{SEARCH_DEPTH, discover_matching_skipping};

    let canonical_file = canonical_or_owned(file);
    let mut targets = Vec::new();
    let mut nearest_read = false;
    let mut complete = true;
    for (root, settings) in scopes {
        if cancel.is_cancelled() {
            return None;
        }
        // Nested content roots are discovered with their own settings.
        let skip = |dir: &Path| {
            scopes.iter().any(|(other, _)| other != root && other.starts_with(root) && dir.starts_with(other))
        };
        let has_manifest = |dir: &Path| dir.join("Cargo.toml").is_file();
        let nearest = file
            .parent()?
            .ancestors()
            .take_while(|p| p.starts_with(root))
            .find(|p| !skip(p) && has_manifest(p))
            .map(Path::to_path_buf);
        let dirs = discover_matching_skipping(root, SEARCH_DEPTH, false, cancel, skip, has_manifest);
        if nearest.is_none() && dirs.is_empty() {
            continue;
        }
        let bin = crate::apply::rust_bin(root, settings).map(|(bin, _)| bin);
        let Some(cargo) = tool(bin, "cargo") else {
            complete = false;
            continue;
        };
        let mut seen = std::collections::HashSet::new();
        let mut covered = std::collections::HashSet::new();
        for dir in nearest.iter().chain(dirs.iter().filter(|dir| Some(*dir) != nearest.as_ref())) {
            if cancel.is_cancelled() {
                return None;
            }
            if covered.contains(&canonical_or_owned(dir)) {
                continue;
            }
            let workspace = canonical_or_owned(&cargo_workspace(dir, &cargo, cancel));
            if !seen.insert(workspace.clone()) {
                continue;
            }
            let Some(workspace_targets) = cargo_workspace_targets(&workspace, dir, &dirs, &cargo, settings, cancel)
            else {
                complete = false;
                continue;
            };
            nearest_read |= Some(dir) == nearest.as_ref();
            covered.extend(workspace_targets.packages.iter().cloned());
            if let Some(matches) = workspace_targets.by_source.get(&canonical_file) {
                for target in matches {
                    if !targets.contains(target) {
                        targets.push(target.clone());
                    }
                }
            }
        }
    }
    if cancel.is_cancelled() || (targets.is_empty() && !nearest_read) {
        return None;
    }
    Some(CargoTargetLookup { targets, complete })
}

fn cargo_workspace_targets(
    workspace: &Path,
    dir: &Path,
    dirs: &[PathBuf],
    cargo: &Path,
    settings: &Settings,
    cancel: &CancellationToken,
) -> Option<CargoTargets> {
    // A result that finishes after the watcher invalidates it keeps its old cache key.
    let generation = CARGO_TARGETS_GENERATION.load(Ordering::Relaxed);
    let mut inputs = vec![cargo.to_path_buf(), workspace.join(".cargo/config.toml"), workspace.join(".cargo/config")];
    for package in dirs.iter().map(|dir| canonical_or_owned(dir)).filter(|dir| dir.starts_with(workspace)) {
        inputs.extend(CARGO_MANIFESTS.iter().map(|name| package.join(name)));
    }
    for dir in [workspace.to_path_buf(), canonical_or_owned(dir)] {
        inputs.extend(CARGO_MANIFESTS.iter().map(|name| dir.join(name)));
    }
    inputs.sort_unstable();
    inputs.dedup();
    let query = || {
        let json = query_in_cancellable(
            cargo,
            &["metadata", "--format-version", "1", "--no-deps", "--offline"],
            workspace,
            &[],
            QUERY_TIMEOUT,
            cancel,
        )?;
        let result: CargoTargetMetadata = serde_json::from_str(&json).ok()?;
        let mut by_source: HashMap<PathBuf, Vec<CargoTarget>> = HashMap::new();
        let mut packages = Vec::new();
        for package in result.packages {
            if let Some(dir) = package.manifest_path.parent() {
                packages.push(canonical_or_owned(dir));
            }
            for target in package.targets {
                let kind = target.kind.iter().find_map(|kind| match kind.as_str() {
                    "bin" => Some(CargoTargetKind::Bin),
                    "example" => Some(CargoTargetKind::Example),
                    "test" => Some(CargoTargetKind::Test),
                    "bench" => Some(CargoTargetKind::Bench),
                    _ => None,
                });
                if let Some(kind) = kind {
                    by_source.entry(canonical_or_owned(&target.src_path)).or_default().push(CargoTarget {
                        kind,
                        name: target.name,
                        package_name: package.name.clone(),
                        manifest_path: package.manifest_path.clone().into(),
                    });
                }
            }
        }
        Some(Arc::new(CargoWorkspaceTargets { packages, by_source }))
    };
    if is_watched_path(workspace) {
        let key = format!("{}\n{}\n{generation}", cargo.display(), settings.languages.rust.toolchain);
        cached_probe(&CARGO_TARGETS, workspace, "cargo-targets", key, &inputs, query)
    } else {
        query()
    }
}

const LOCKFILE_PATH: &str = "CARGO_RESOLVER_LOCKFILE_PATH";

/// Whether cargo may use a lock file other than `root`'s Cargo.lock: one named by
/// `CARGO_RESOLVER_LOCKFILE_PATH` or a cargo configuration, or one an `include`d configuration
/// could name.
fn lock_path_configured(root: &Path) -> bool {
    ide_core::process::host_var_os_in(root, LOCKFILE_PATH).is_some()
        || root.ancestors().map(|dir| dir.join(".cargo")).chain(cargo_home_dir(root)).any(|dir| {
            ["config", "config.toml"].iter().any(|name| {
                let text = std::fs::read_to_string(dir.join(name)).ok();
                text.and_then(|text| toml::from_str::<toml::Value>(&text).ok()).is_some_and(|config| {
                    config.get("include").is_some()
                        || config.get("resolver").and_then(|r| r.get("lockfile-path")).is_some()
                })
            })
        })
}

/// `cargo metadata` arguments and environment that resolve against a copy of the workspace's
/// Cargo.lock, as rust-analyzer does (`project-model/src/cargo_config_file.rs`): resolving rewrites
/// a stale lock, and a VCS update that put a changed lock aside then fails on it (#11730). `None`
/// for cargo before 1.82, which can't take a lock file path.
/// `Err` when `cargo -V` timed out or was cancelled, or the copy couldn't be made: none of
/// those says the graph can't be resolved, so none is cached as a failure.
fn lock_copy(root: &Path, cargo: &Path, cancel: &CancellationToken) -> Result<Option<LockCopy>, QueryOutcome> {
    let output = match query_in_cancellable_outcome(cargo, &["-V"], root, &[], QUERY_TIMEOUT, cancel) {
        QueryOutcome::Ok(output) => output,
        QueryOutcome::Failed => return Ok(None),
        outcome => return Err(outcome),
    };
    let Some(version) = crate::locate::parse_tool_version(&output) else { return Ok(None) };
    // Build metadata (`1.95.0+vendor-1`) says nothing about the release.
    let version = version.split('+').next().unwrap_or_default();
    let at_least = |minor| cargo_version_at_least(version, minor);
    // A 1.82 or 1.95 nightly may predate or follow the change of that release's lock file path option.
    let between = ["1.82.0-", "1.95.0-"].iter().any(|v| version.starts_with(v));
    if !at_least(82) || between {
        return Ok(None);
    }
    let source = root.join("Cargo.lock");
    let copy = || {
        // A folder of this user: the copy keeps the lock private, as a 0600 lock was.
        let dir = tempfile::tempdir_in(ide_core::private_temp::dir("cargo-lock").ok()?).ok()?;
        let lock = dir.path().join("Cargo.lock");
        // Read and write, not copy: a read-only lock stays writable in the copy.
        std::fs::write(&lock, std::fs::read(&source).ok()?).ok()?;
        Some((lock.to_str()?.to_owned(), dir))
    };
    let Some((lock, dir)) = copy() else { return Err(QueryOutcome::TimedOut) };
    let nightly = ("__CARGO_TEST_CHANNEL_OVERRIDE_DO_NOT_USE_THIS", "nightly".to_owned());
    let (args, env) = if at_least(97) {
        (Vec::new(), vec![(LOCKFILE_PATH, lock)])
    } else if at_least(95) {
        (vec!["-Zunstable-options".into(), "-Zlockfile-path".into()], vec![(LOCKFILE_PATH, lock), nightly])
    } else {
        (vec!["-Zunstable-options".into(), "--lockfile-path".into(), lock], vec![nightly])
    };
    Ok(Some(LockCopy { _dir: dir, args, env }))
}

struct LockCopy {
    _dir: tempfile::TempDir,
    args: Vec<String>,
    env: Vec<(&'static str, String)>,
}

/// Whether cargo `version` (`1.82.0`, `1.82.0-nightly`) is at least 1.`minor`.0, a
/// pre-release being below its release.
fn cargo_version_at_least(version: &str, minor: u64) -> bool {
    let (numbers, pre) = version.split_once('-').map_or((version, false), |(numbers, _)| (numbers, true));
    let mut parts = numbers.split('.').map(|part| part.parse::<u64>().ok());
    let (Some(Some(major)), Some(Some(at))) = (parts.next(), parts.next()) else { return false };
    let patch = parts.next().flatten().unwrap_or(0);
    (major, at, patch, !pre) >= (1, minor, 0, true)
}

/// `locked`: `cargo metadata --locked`, which fails instead of writing a Cargo.lock.
fn rust_groups(
    root: &Path,
    project: &Path,
    s: &Settings,
    locked: bool,
    cancel: &CancellationToken,
) -> Vec<LibraryGroup> {
    let Some(files) = manifests(root, CARGO_MANIFESTS) else { return Vec::new() };
    if !root.join("Cargo.toml").is_file() {
        return Vec::new();
    }
    let r = &s.languages.rust;
    let bin = crate::apply::rust_bin(root, s).map(|(b, _)| b);
    let mut out = cached_cancellable(root, "rust", format!("{}\n{}", r.toolchain, r.stdlib), &files, cancel, || {
        let mut out = Vec::new();
        if let Some(rustc) = tool(bin.clone(), "rustc") {
            let version = query_in_cancellable(&rustc, &["--version"], root, &[], QUERY_TIMEOUT, cancel);
            let library = crate::apply::setting_path(root, &r.stdlib).or_else(|| {
                let sysroot = query_in_cancellable(&rustc, &["--print", "sysroot"], root, &[], QUERY_TIMEOUT, cancel)?;
                Some(PathBuf::from(sysroot).join("lib/rustlib/src/rust/library"))
            });
            let name = match version.as_deref().and_then(|v| v.split_whitespace().nth(1)) {
                Some(v) => format!("Rust {v}"),
                None => "Rust".into(),
            };
            out.extend(library.and_then(|l| group(name, "rust", library_roots(vec![l]))));
        }
        out
    });
    if let Some(cargo) = tool(bin, "cargo") {
        let mut cargo_files = files.clone();
        cargo_files.push(cargo.clone());
        let workspace_canon = canonical_or_owned(root);
        let cargo_home = cargo_home_dir(root);
        let cache_failures = is_watched_path(project) && is_watched_path(&workspace_canon);
        let failure_key = format!(
            "{}\n{locked}\n{}",
            r.toolchain,
            cargo_home.as_ref().map(|h| h.display().to_string()).unwrap_or_default()
        );
        let copied = std::cell::Cell::new(false);
        let graph = cached_optional(root, "cargo", r.toolchain.clone(), &cargo_files, || {
            let failure_stamp =
                cache_failures.then(|| cargo_failure_stamp(root, &cargo, &files, cargo_home.as_deref()));
            if let Some(now) = &failure_stamp
                && let Some(failed) = FAILED_CARGO_CACHE.lock().unwrap_or_else(|e| e.into_inner()).get(&workspace_canon)
                && failed.key == failure_key
                && failed.stamp == *now
            {
                return None;
            }
            let has_lock = root.join("Cargo.lock").is_file();
            let query = |args: &[&str], env: &[(&str, &str)]| {
                query_in_cancellable_outcome(&cargo, args, root, env, GRAPH_TIMEOUT, cancel)
            };
            const METADATA: [&str; 4] = ["metadata", "--format-version", "1", "--offline"];
            let outcome = if !has_lock && !locked || lock_path_configured(root) {
                // Cargo creates a missing lock, or uses the one it is configured with, as before.
                let locked: &[&str] = if locked { &["--locked"] } else { &[] };
                query(&[&METADATA[..], locked].concat(), &[])
            } else {
                // An up-to-date lock resolves as cargo is configured to; a stale one against a copy.
                match query(&[&METADATA[..], &["--locked"]].concat(), &[]) {
                    QueryOutcome::Failed if has_lock => match lock_copy(root, &cargo, cancel) {
                        Ok(Some(copy)) => {
                            copied.set(true);
                            let args: Vec<&str> =
                                METADATA.into_iter().chain(copy.args.iter().map(String::as_str)).collect();
                            let env: Vec<(&str, &str)> =
                                copy.env.iter().map(|(key, value)| (*key, value.as_str())).collect();
                            query(&args, &env)
                        }
                        // No copy to resolve against: as before, cargo rewrites the stale lock.
                        Ok(None) if !locked => query(&METADATA, &[]),
                        Ok(None) => QueryOutcome::Failed,
                        Err(outcome) => outcome,
                    },
                    outcome => outcome,
                }
            };
            match outcome {
                QueryOutcome::Ok(json) => {
                    FAILED_CARGO_CACHE.lock().unwrap_or_else(|e| e.into_inner()).remove(&workspace_canon);
                    let roots = outside_project(parse_cargo_metadata(&json)?, project);
                    let groups: Vec<_> = group("Cargo dependencies", "cargo", named_roots(roots)).into_iter().collect();
                    Some(groups)
                }
                QueryOutcome::Failed => {
                    if let Some(now) = failure_stamp {
                        FAILED_CARGO_CACHE
                            .lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .insert(workspace_canon.clone(), FailedCargo { key: failure_key, stamp: now });
                    }
                    None
                }
                QueryOutcome::TimedOut | QueryOutcome::Cancelled => None,
            }
        });
        // An edited manifest that names crates not downloaded yet fails offline until the next
        // resolution writes Cargo.lock: the last graph stays meanwhile, as a failed sync keeps the model.
        if copied.get()
            && let Some(cached) =
                CACHE.lock().unwrap_or_else(|e| e.into_inner()).get_mut(&(root.to_path_buf(), "cargo"))
        {
            // Kept for a failure to fall back on, but resolved again next time: cargo used to
            // rewrite the stale lock, and that is what made the next refresh see a member's
            // changed manifest.
            cached.stamp.clear();
        }
        let graph = graph.or_else(|| last_found(root, "cargo", &r.toolchain));
        out.extend(graph.unwrap_or_else(|| {
            let roots = cargo_home.map(|home| cargo_lock_roots(root, &home)).unwrap_or_default();
            group("Cargo dependencies", "cargo", named_roots(roots)).into_iter().collect()
        }));
    }
    out
}

/// An incomplete offline graph still has useful downloaded sources recorded in Cargo.lock.
fn cargo_lock_roots(root: &Path, home: &Path) -> Vec<(String, PathBuf)> {
    let lock = std::fs::read_to_string(root.join("Cargo.lock")).ok();
    let Some(lock) = lock.and_then(|s| toml::from_str::<toml::Value>(&s).ok()) else {
        return Vec::new();
    };
    let Some(packages) = lock.get("package").and_then(toml::Value::as_array) else {
        return Vec::new();
    };
    let sources: Vec<PathBuf> =
        std::fs::read_dir(home.join("registry/src")).into_iter().flatten().flatten().map(|e| e.path()).collect();
    packages
        .iter()
        .filter_map(|p| {
            let source = p.get("source")?.as_str()?;
            // Other registries cannot be identified safely from a hashed cache folder alone.
            if source != "registry+https://github.com/rust-lang/crates.io-index" {
                return None;
            }
            let name = p.get("name")?.as_str()?;
            let version = p.get("version")?.as_str()?;
            let path = sources
                .iter()
                .filter(|dir| {
                    dir.file_name().is_some_and(|n| {
                        let n = n.to_string_lossy();
                        n.starts_with("index.crates.io-") || n.starts_with("github.com-")
                    })
                })
                .map(|dir| dir.join(format!("{name}-{version}")))
                .find(|dir| dir.join("Cargo.toml").is_file())?;
            Some((format!("{name} {version}"), path))
        })
        .collect()
}

/// Drops the path dependencies that lie inside the open project: a sibling crate of a separate
/// workspace (`vpn-core = { path = ".." }`) is the project's own code, not an external library.
/// A `vendor` copy stays a library, as for Go modules.
pub(crate) fn outside_project(roots: Vec<(String, PathBuf)>, project: &Path) -> Vec<(String, PathBuf)> {
    roots.into_iter().filter(|(_, dir)| !is_project_source(project, dir)).collect()
}

/// `(name version, source dir)` of the non-workspace packages in `cargo metadata` output, by name.
pub(crate) fn parse_cargo_metadata(json: &str) -> Option<Vec<(String, PathBuf)>> {
    #[derive(Deserialize)]
    struct Package {
        name: String,
        version: String,
        id: Option<String>,
        source: Option<String>,
        manifest_path: PathBuf,
    }
    #[derive(Deserialize)]
    struct Metadata {
        packages: Vec<Package>,
        #[serde(default)]
        workspace_members: Vec<String>,
    }
    let meta = match serde_json::from_str::<Metadata>(json) {
        Ok(meta) => meta,
        Err(error) => {
            tracing::warn!(%error, "cannot parse Cargo metadata for external libraries");
            return None;
        }
    };
    let mut out: Vec<(String, PathBuf)> = meta
        .packages
        .into_iter()
        .filter(|p| p.source.is_some() || p.id.as_ref().is_some_and(|id| !meta.workspace_members.contains(id)))
        .filter_map(|p| Some((format!("{} {}", p.name, p.version), p.manifest_path.parent()?.to_path_buf())))
        .collect();
    out.sort_by_cached_key(|(name, _)| name.to_lowercase());
    Some(out)
}

// ------------------------------------------------------------------ go

fn go_groups(root: &Path, project: &Path, s: &Settings, cancel: &CancellationToken) -> Vec<LibraryGroup> {
    let Some(mut files) = manifests(root, GO_MANIFESTS) else { return Vec::new() };
    if !root.join("go.mod").is_file() && !root.join("go.work").is_file() {
        return Vec::new();
    }
    if let Ok(work) = std::fs::read_to_string(root.join("go.work")) {
        for module in ide_core::go::work_modules(&work) {
            files.extend([root.join(&module).join("go.mod"), root.join(&module).join("go.sum")]);
        }
    }
    files.extend([root.join("go.work.sum"), root.join("vendor/modules.txt")]);
    let g = &s.languages.go;
    cached_cancellable(root, "go", serde_json::to_string(g).unwrap_or_default(), &files, cancel, || {
        let goroot = crate::apply::goroot(root, s);
        let Some(go) = tool(goroot.as_ref().map(|r| r.join("bin")), "go") else { return Vec::new() };
        let goroot_s = goroot.as_ref().map(|p| p.to_string_lossy().into_owned());
        let gopath = crate::apply::setting_path(root, &g.gopath).map(|p| p.to_string_lossy().into_owned());
        let module_env = crate::go::module_environment(root, &g.modules);
        let mut env: Vec<(&str, &str)> = module_env.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect();
        // Let Go select the same toolchain as gopls, without fetching modules or toolchains.
        // GONOPROXY would otherwise allow direct downloads even with GOPROXY=off.
        env.extend([("GOPROXY", "off"), ("GONOPROXY", "none")]);
        env.extend(goroot_s.as_deref().map(|v| ("GOROOT", v)));
        env.extend(gopath.as_deref().map(|v| ("GOPATH", v)));
        let mut out = Vec::new();
        let args = &["env", "GOROOT", "GOVERSION"];
        let vars = match query_in_cancellable_outcome(&go, args, root, &env, QUERY_TIMEOUT, cancel) {
            QueryOutcome::Ok(vars) => Some(vars),
            QueryOutcome::Failed => {
                // The requested toolchain may not be cached yet. Still show the bundled SDK.
                env.push(("GOTOOLCHAIN", "local"));
                query_in_cancellable(&go, args, root, &env, QUERY_TIMEOUT, cancel)
            }
            QueryOutcome::TimedOut | QueryOutcome::Cancelled => None,
        };
        if let Some(vars) = vars {
            let mut lines = vars.lines().map(str::trim);
            let (dir, version) = (lines.next().unwrap_or_default(), lines.next().unwrap_or_default());
            let name = match version.strip_prefix("go") {
                Some(v) if !v.is_empty() => format!("Go SDK {v}"),
                _ => "Go SDK".into(),
            };
            if !dir.is_empty() {
                out.extend(group(name, "go", library_roots(vec![Path::new(dir).join("src")])));
            }
        }
        let flags = module_env.get("GOFLAGS").map(String::as_str).unwrap_or("");
        let vendor = root.join("vendor");
        let use_vendor = vendor.is_dir()
            && (flags.split_whitespace().any(|f| f == "-mod=vendor")
                || (g.modules.auto_vendor && !flags.split_whitespace().any(|f| f.starts_with("-mod="))));
        if use_vendor {
            if let Ok(text) = std::fs::read_to_string(vendor.join("modules.txt")) {
                let modules = vendor_roots(&vendor, &text);
                out.extend(group("Go Modules", "goModules", named_roots(modules)));
            }
        } else if let Some(text) =
            query_in_cancellable(&go, &["list", "-m", "-e", "-json", "all"], root, &env, GRAPH_TIMEOUT, cancel)
        {
            out.extend(group("Go Modules", "goModules", named_roots(parse_go_modules(&text, project))));
        }
        out
    })
}

fn vendor_roots(vendor: &Path, text: &str) -> Vec<(String, PathBuf)> {
    let mut seen = std::collections::HashSet::new();
    text.lines()
        .filter_map(|line| {
            let module = line.strip_prefix("# ")?.split_whitespace().next()?;
            if module == "=>" || !seen.insert(module) {
                return None;
            }
            let path = vendor.join(module);
            path.is_dir().then(|| (module.to_string(), path))
        })
        .collect()
}

/// True when `path` is source the user owns: inside `project` and not a `vendor` copy.
fn is_project_source(project: &Path, path: &Path) -> bool {
    let project = project.canonicalize().unwrap_or_else(|_| project.to_path_buf());
    let path = path.canonicalize().unwrap_or_else(|_| path.to_path_buf());
    let Ok(relative) = path.strip_prefix(&project) else { return false };
    !relative.components().any(|component| component.as_os_str() == "vendor")
}

/// `(path@version, dir)` of the modules that are libraries: everything whose source is
/// outside the opened project. Source inside it is the user's own code — the target of a
/// `replace`, say — and stays editable; a `vendor` copy is the exception, checked in and
/// kept read-only.
pub(crate) fn parse_go_modules(text: &str, project: &Path) -> Vec<(String, PathBuf)> {
    #[derive(Deserialize)]
    #[serde(rename_all = "PascalCase")]
    struct Module {
        path: String,
        version: Option<String>,
        dir: Option<PathBuf>,
        #[serde(default)]
        main: bool,
    }
    serde_json::Deserializer::from_str(text)
        .into_iter::<Module>()
        .map_while(Result::ok)
        .filter(|m| !m.main)
        // A module whose source sits in the project is the user's own code, not a library.
        .filter(|m| m.dir.as_deref().is_none_or(|dir| !is_project_source(project, dir)))
        .filter_map(|m| {
            let name = match &m.version {
                Some(v) => format!("{}@{v}", m.path),
                None => m.path.clone(),
            };
            Some((name, m.dir?))
        })
        .collect()
}

// ------------------------------------------------------------------ zig

fn zig_groups(root: &Path, _project: &Path, s: &Settings, cancel: &CancellationToken) -> Vec<LibraryGroup> {
    let Some(files) = manifests(root, ZIG_MANIFESTS) else { return Vec::new() };
    let Some(zig) = tool(crate::apply::zig_bin(root, s), "zig") else { return Vec::new() };
    cached_cancellable(root, "zig", zig.display().to_string(), &files, cancel, || {
        let Some(env) = query_in_cancellable(&zig, &["env"], root, &[], QUERY_TIMEOUT, cancel)
            .as_deref()
            .and_then(crate::zig::parse_zig_env)
        else {
            return Vec::new();
        };
        let mut out = Vec::new();
        let version =
            env.version.clone().or_else(|| query_in_cancellable(&zig, &["version"], root, &[], QUERY_TIMEOUT, cancel));
        let name = match version.as_deref().map(str::trim) {
            Some(v) if !v.is_empty() => format!("Zig {v}"),
            _ => "Zig".into(),
        };
        out.extend(env.std_sources().and_then(|std| group(name, "zig", library_roots(vec![std]))));
        if let Some(cache) = env.global_cache_dir.as_deref() {
            let zon = std::fs::read_to_string(root.join("build.zig.zon")).unwrap_or_default();
            let deps = crate::zig::zon_dependencies(&zon);
            out.extend(group("Zig packages", "zigPackages", zig_package_roots(cache, &deps)));
        }
        out
    })
}

/// The fetched sources of a `build.zig.zon`'s dependencies: `p/<hash>` folders
/// (Zig ≤ 0.14 unpacks them) or the package root inside `p/<hash>.tar.gz` (Zig
/// ≥ 0.15 keeps packages as blobs, browsed through the archive VFS). Path
/// dependencies stay in the project tree; unfetched packages are simply absent —
/// listing libraries never downloads.
fn zig_package_roots(cache: &Path, deps: &[crate::zig::ZonDependency]) -> Vec<LibraryRoot> {
    let mut seen = std::collections::HashSet::new();
    deps.iter()
        .filter_map(|d| {
            let hash = d.hash.as_deref()?;
            let dir = cache.join("p").join(hash);
            if dir.is_dir() {
                let zon = std::fs::read_to_string(dir.join("build.zig.zon")).unwrap_or_default();
                let name =
                    match (crate::zig::zon_string_field(&zon, "name"), crate::zig::zon_string_field(&zon, "version")) {
                        (Some(name), Some(version)) => format!("{name} {version}"),
                        (Some(name), None) => name,
                        _ => hash.to_owned(),
                    };
                return Some((name, dir));
            }
            let blob = cache.join("p").join(format!("{hash}.tar.gz"));
            blob.is_file().then_some(hash).map(|hash| {
                // The blob's only top-level folder is the package (`<hash>/`); fall back to
                // the archive root should that layout ever change.
                let entry = if ide_vfs::read_archive_dir(&blob, hash).is_ok() { hash } else { "" };
                (package_label(d, hash), ide_vfs::archive_entry_path(&blob, entry))
            })
        })
        .filter(|(_, path)| seen.insert(path.to_string_lossy().into_owned()))
        .map(|(name, path)| LibraryRoot { name, path: path.into() })
        .collect()
}

/// `probe_pkg 0.1.0` from a Zig ≥ 0.15 package hash (`name-version-<hash>`).
fn package_label(dep: &crate::zig::ZonDependency, hash: &str) -> String {
    let Some((rest, _)) = hash.rsplit_once('-') else { return dep.name.clone() };
    let mut parts: Vec<&str> = rest.split('-').collect();
    let version = parts.pop().unwrap_or_default();
    match parts.is_empty() || !version.starts_with(|c: char| c.is_ascii_digit()) || !version.contains('.') {
        true => dep.name.clone(),
        false => format!("{} {version}", parts.join("-")),
    }
}

#[cfg(test)]
mod python_tests {
    use super::*;

    #[test]
    fn user_paths_inside_or_around_the_project_are_not_library_roots() {
        let folders = [PathBuf::from("/work/app"), PathBuf::from("/work/attached")];
        let paths = ["/work/app/stubs", "/work/app", "/work", "/work/attached/src", "/shared/lib", "/work/apple"];
        assert_eq!(
            outside_folders(paths.iter().map(PathBuf::from).collect(), &folders),
            [PathBuf::from("/shared/lib"), PathBuf::from("/work/apple")]
        );
    }

    #[test]
    fn external_libraries_list_user_paths_outside_the_project_only() {
        let Some(python) = crate::exec::which("python3") else { return };
        let tmp = tempfile::tempdir().unwrap();
        let base = tmp.path().canonicalize().unwrap();
        let (root, attached, shared) = (base.join("app"), base.join("attached"), base.join("shared"));
        for dir in [&root.join("stubs"), &attached.join("src"), &shared] {
            std::fs::create_dir_all(dir).unwrap();
        }
        let text = |p: &Path| p.to_string_lossy().into_owned();
        std::fs::write(root.join("app.py"), "").unwrap();
        let mut s = Settings::default();
        s.languages.python.interpreter = text(&python);
        s.project_structure.dependencies = vec![text(&attached)];
        s.languages.python.interpreter_paths =
            [(text(&python), vec![text(&root.join("stubs")), text(&attached.join("src")), text(&base), text(&shared)])]
                .into();
        let groups = python_groups(&root, &root, &s, &CancellationToken::new());
        let roots: Vec<&Path> = groups.iter().flat_map(|g| &g.roots).map(|r| Path::new(&*r.path)).collect();
        assert!(roots.contains(&shared.as_path()), "{roots:?}");
        // The project's own folders stay editable: a library root opens read-only.
        for inside in [root.join("stubs"), attached.join("src"), base.clone()] {
            assert!(!roots.contains(&inside.as_path()), "{roots:?}");
        }
    }

    /// The interpreter of global settings is not a library of every project (#13315).
    #[test]
    fn python_is_listed_for_python_modules_only() {
        let cases: &[(&str, &[&str], &str, bool)] = &[
            ("Maven", &["pom.xml", "src/main/java/A.java"], ".", false),
            ("Maven module", &["pom.xml", "scripts/a.py", "web/pom.xml"], "web", false),
            ("Maven with scripts", &["pom.xml", "tools/release/a.py"], ".", true),
            ("Python only in dependencies", &["package.json", "node_modules/gyp/a.py"], ".", false),
            ("Bare folder", &["main.py"], ".", true),
            ("Notebooks", &["a.ipynb"], ".", true),
            ("Manifest only", &["pyproject.toml"], ".", true),
            ("Python service", &["pom.xml", "ml/requirements.txt"], "ml", true),
        ];
        for (case, files, module, expected) in cases {
            let tmp = tempfile::tempdir().unwrap();
            let project = tmp.path().canonicalize().unwrap();
            for file in *files {
                let path = project.join(file);
                std::fs::create_dir_all(path.parent().unwrap()).unwrap();
                std::fs::write(path, "").unwrap();
            }
            let root = if *module == "." { project.clone() } else { project.join(module) };
            let listed = is_python_module(&root, &project, &Settings::default(), &CancellationToken::new());
            assert_eq!(listed, *expected, "{case}");
        }
    }

    #[test]
    fn sys_path_is_the_interpreters_own_and_can_be_cancelled() {
        let Some(python) = crate::exec::which("python3") else { return };
        let paths = python_sys_path(&python, &CancellationToken::new()).unwrap();
        // Site hooks can add non-filesystem entries for editable packages.
        assert!(paths.iter().any(|p| p.is_absolute()), "{paths:?}");
        let cancelled = CancellationToken::new();
        cancelled.cancel();
        assert_eq!(python_sys_path(&python, &cancelled), None);
        assert_eq!(python_sys_path(Path::new("/no/such/python"), &CancellationToken::new()), None);
    }

    #[cfg(unix)]
    fn fake_python(dir: &Path, log: &Path, body: &str) -> PathBuf {
        use std::os::unix::fs::PermissionsExt;
        let python = dir.join("fake-python");
        let script = format!("#!/bin/sh\necho \"$*\" >> '{}'\n{body}\n", log.display());
        std::fs::write(&python, script).unwrap();
        std::fs::set_permissions(&python, std::fs::Permissions::from_mode(0o755)).unwrap();
        python
    }

    /// A fake interpreter that answers `PYTHON_PATHS` and rejects other queries.
    #[cfg(unix)]
    fn probe_body(sysconfig: &[PathBuf], sys_path: &[PathBuf], version: &str) -> String {
        let sysconfig = serde_json::to_string(sysconfig).unwrap();
        let sys_path = serde_json::to_string(sys_path).unwrap();
        let prefix = "if [ \"$1\" = '-c' ]; then\ncat <<'PY'\n";
        let suffix = "PY\nelse\nexit 1\nfi";
        format!("{prefix}{sysconfig}\n{sys_path}\nPython {version}\n{suffix}")
    }

    /// Cold project cache: paths and version come from one interpreter spawn.
    #[cfg(unix)]
    #[test]
    fn python_libraries_probe_paths_and_version_in_one_spawn() {
        let tmp = tempfile::tempdir().unwrap();
        let base = tmp.path().canonicalize().unwrap();
        let root = base.join("app");
        let stdlib = base.join("lib/python3.12");
        let site = stdlib.join("site-packages");
        std::fs::create_dir_all(&site).unwrap();
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("pyproject.toml"), "").unwrap();
        let sysconfig = serde_json::to_string(&[Some(&stdlib), Some(&stdlib), Some(&site), None]).unwrap();
        let src = root.join("src");
        let sys_path = serde_json::to_string(&[Some(&stdlib), Some(&site), Some(&src)]).unwrap();
        let log = base.join("calls.log");
        let body = format!(
            "if [ \"$1\" = '-c' ]; then\ncat <<'PY'\n{sysconfig}\n{sys_path}\nPython 3.12.3\nPY\nelse\nexit 1\nfi"
        );
        let python = fake_python(&base, &log, &body);
        let mut s = Settings::default();
        s.languages.python.interpreter = python.to_string_lossy().into_owned();
        let groups = python_groups(&root, &root, &s, &CancellationToken::new());
        let calls = std::fs::read_to_string(&log).unwrap();
        assert_eq!(calls.lines().count(), 1, "{calls}");
        assert!(calls.starts_with("-c "), "{calls}");
        assert_eq!(groups.len(), 1);
        assert_eq!((groups[0].name.as_str(), groups[0].kind.as_str()), ("Python 3.12", "python"));
        let roots: Vec<&str> = groups[0].roots.iter().map(|r| r.name.as_str()).collect();
        assert_eq!(roots, ["python3.12", "site-packages"]);
    }

    /// Without a version line in the probe output, `--version` is queried as before.
    #[cfg(unix)]
    #[test]
    fn python_libraries_fall_back_to_a_version_query_without_a_probe_version() {
        let tmp = tempfile::tempdir().unwrap();
        let base = tmp.path().canonicalize().unwrap();
        let stdlib = base.join("lib/python3.11");
        let site = stdlib.join("site-packages");
        std::fs::create_dir_all(&site).unwrap();
        let sysconfig = serde_json::to_string(&[Some(&stdlib), Some(&site)]).unwrap();
        let log = base.join("calls.log");
        let body = format!(
            "if [ \"$1\" = '-c' ]; then\ncat <<'PY'\n{sysconfig}\n[]\nPY\nelif [ \"$1\" = '--version' ]; then\necho 'Python 3.11.2'\nelse\nexit 1\nfi"
        );
        let python = fake_python(&base, &log, &body);
        let group = python_libraries(&python, None, &[]).unwrap();
        assert_eq!(group.name, "Python 3.11");
        let calls = std::fs::read_to_string(&log).unwrap();
        let calls: Vec<&str> = calls.lines().collect();
        assert_eq!(calls.len(), 2, "{calls:?}");
        assert!(calls[0].starts_with("-c "), "{calls:?}");
        assert_eq!(calls[1], "--version");
    }

    /// Module roots sharing an interpreter spawn it once; each root filters its own folders.
    #[cfg(unix)]
    #[test]
    fn python_probe_output_is_shared_across_module_roots() {
        let tmp = tempfile::tempdir().unwrap();
        let base = tmp.path().canonicalize().unwrap();
        let root_a = base.join("shop/backend");
        let root_b = base.join("shop/frontend");
        let venv = root_a.join(".venv");
        let stdlib = base.join("lib/python3.12");
        let site = stdlib.join("site-packages");
        let src_a = root_a.join("src");
        let src_b = root_b.join("src");
        for dir in [&site, &src_a, &src_b, &venv.join("bin")] {
            std::fs::create_dir_all(dir).unwrap();
        }
        std::fs::write(venv.join("pyvenv.cfg"), "home = /usr/bin\n").unwrap();
        let log = base.join("calls.log");
        let body = probe_body(
            &[stdlib.clone(), site.clone()],
            &[stdlib.clone(), site.clone(), src_a.clone(), src_b.clone()],
            "3.12.3",
        );
        let python = fake_python(&venv.join("bin"), &log, &body);
        let group_a = python_libraries(&python, Some(&root_a), std::slice::from_ref(&root_a)).unwrap();
        let group_b = python_libraries(&python, Some(&root_b), std::slice::from_ref(&root_b)).unwrap();
        let calls = std::fs::read_to_string(&log).unwrap();
        assert_eq!(calls.lines().count(), 1, "{calls}");
        assert_eq!(group_a.name, "Python 3.12 (backend)");
        assert_eq!(group_b.name, "Python 3.12 (.venv)");
        let roots =
            |group: &LibraryGroup| group.roots.iter().map(|r| Path::new(&*r.path).to_path_buf()).collect::<Vec<_>>();
        let (a, b) = (roots(&group_a), roots(&group_b));
        assert!(a.contains(&site) && a.contains(&src_b) && !a.contains(&src_a), "{a:?}");
        assert!(b.contains(&site) && b.contains(&src_a) && !b.contains(&src_b), "{b:?}");
    }

    /// Rewriting the interpreter or a virtualenv's `pyvenv.cfg` invalidates the shared probe.
    #[cfg(unix)]
    #[test]
    fn python_probe_output_follows_interpreter_and_venv_changes() {
        let tmp = tempfile::tempdir().unwrap();
        let base = tmp.path().canonicalize().unwrap();
        let bin = base.join("bin");
        let stdlib = base.join("lib/python3.12");
        let site = stdlib.join("site-packages");
        std::fs::create_dir_all(&bin).unwrap();
        std::fs::create_dir_all(&site).unwrap();
        let log = base.join("calls.log");
        let calls = |log: &Path| std::fs::read_to_string(log).unwrap_or_default().lines().count();
        let body = probe_body(&[stdlib.clone(), site.clone()], &[stdlib.clone(), site.clone()], "3.12.3");
        let python = fake_python(&bin, &log, &body);
        assert_eq!(python_libraries(&python, None, &[]).unwrap().name, "Python 3.12");
        assert_eq!(calls(&log), 1);

        // Same path, rewritten with a different length and version: spawn again.
        let stdlib_13 = base.join("lib/python3.13");
        let site_13 = stdlib_13.join("site-packages");
        let dynload = stdlib_13.join("lib-dynload");
        std::fs::create_dir_all(&site_13).unwrap();
        std::fs::create_dir_all(&dynload).unwrap();
        let body_13 = probe_body(
            &[stdlib_13.clone(), site_13.clone()],
            &[stdlib_13.clone(), site_13.clone(), dynload.clone()],
            "3.13.0",
        );
        assert_ne!(body.len(), body_13.len());
        fake_python(&bin, &log, &body_13);
        let group = python_libraries(&python, None, &[]).unwrap();
        assert_eq!(group.name, "Python 3.13");
        assert!(group.roots.iter().any(|r| r.name == "lib-dynload"), "{group:?}");
        assert_eq!(calls(&log), 2);

        // A virtualenv's pyvenv.cfg is part of the key too.
        let venv = base.join(".venv");
        std::fs::create_dir_all(venv.join("bin")).unwrap();
        let cfg = venv.join("pyvenv.cfg");
        std::fs::write(&cfg, "home = /usr/bin\n").unwrap();
        let venv_log = base.join("venv-calls.log");
        let venv_body =
            probe_body(&[stdlib_13.clone(), site_13.clone()], &[stdlib_13.clone(), site_13.clone()], "3.13.0");
        let venv_python = fake_python(&venv.join("bin"), &venv_log, &venv_body);
        assert_eq!(python_libraries(&venv_python, None, &[]).unwrap().name, "Python 3.13 (.venv)");
        assert_eq!(calls(&venv_log), 1);
        std::fs::write(&cfg, "home = /usr/bin\nversion = 3.13.0\n").unwrap();
        assert_eq!(python_libraries(&venv_python, None, &[]).unwrap().name, "Python 3.13 (.venv)");
        assert_eq!(calls(&venv_log), 2);
    }

    /// Show Paths lists what an install just added to `sys.path`.
    #[cfg(unix)]
    #[test]
    fn python_sys_path_asks_the_interpreter_again() {
        let tmp = tempfile::tempdir().unwrap();
        let base = tmp.path().canonicalize().unwrap();
        let bin = base.join("bin");
        std::fs::create_dir_all(&bin).unwrap();
        let log = base.join("calls.log");
        let list = base.join("sys-path.json");
        std::fs::write(&list, "[\"/one\"]\n").unwrap();
        let python = fake_python(&bin, &log, &format!("echo '[]'; cat '{}'; echo 'Python 3.12.3'", list.display()));
        let cancel = CancellationToken::new();
        assert_eq!(python_sys_path(&python, &cancel).unwrap(), [PathBuf::from("/one")]);
        std::fs::write(&list, "[\"/one\", \"/editable\"]\n").unwrap();
        assert_eq!(python_sys_path(&python, &cancel).unwrap(), [PathBuf::from("/one"), PathBuf::from("/editable")]);
    }

    #[test]
    fn cached_python_probe_shares_output_until_metadata_changes() {
        let tmp = tempfile::tempdir().unwrap();
        let venv = tmp.path().join(".venv");
        std::fs::create_dir_all(venv.join("bin")).unwrap();
        let python = venv.join("bin/python");
        std::fs::write(&python, "one").unwrap();
        let cfg = venv.join("pyvenv.cfg");
        std::fs::write(&cfg, "home = /usr/bin\n").unwrap();
        let calls = std::cell::Cell::new(0);
        let probe = || {
            calls.set(calls.get() + 1);
            Some(format!("output {}", calls.get()))
        };
        let cancel = CancellationToken::new();
        assert_eq!(cached_python_probe(&python, &cancel, probe).as_deref(), Some("output 1"));
        assert_eq!(cached_python_probe(&python, &cancel, probe).as_deref(), Some("output 1"));
        assert_eq!(calls.get(), 1);

        // A rewritten interpreter (new length) invalidates the cached output.
        std::fs::write(&python, "version two").unwrap();
        assert_eq!(cached_python_probe(&python, &cancel, probe).as_deref(), Some("output 2"));
        assert_eq!(calls.get(), 2);

        // A rewritten virtualenv configuration invalidates it too.
        std::fs::write(&cfg, "home = /usr/bin\nversion = 3.13.0\n").unwrap();
        assert_eq!(cached_python_probe(&python, &cancel, probe).as_deref(), Some("output 3"));
        assert_eq!(calls.get(), 3);

        // Cancelling skips both the probe and the cached output.
        let cancelled = CancellationToken::new();
        cancelled.cancel();
        assert_eq!(cached_python_probe(&python, &cancelled, probe), None);
        assert_eq!(calls.get(), 3);

        // Failures and probes cancelled before returning an output are not cached.
        let fresh = tmp.path().join("fresh/python");
        std::fs::create_dir_all(fresh.parent().unwrap()).unwrap();
        std::fs::write(&fresh, "one").unwrap();
        assert_eq!(cached_python_probe(&fresh, &cancel, || None), None);
        assert_eq!(cached_python_probe(&fresh, &cancel, probe).as_deref(), Some("output 4"));
        assert_eq!(calls.get(), 4);

        let later = tmp.path().join("later/python");
        std::fs::create_dir_all(later.parent().unwrap()).unwrap();
        std::fs::write(&later, "one").unwrap();
        let stop = CancellationToken::new();
        let cancelling = || {
            stop.cancel();
            Some("late".to_owned())
        };
        assert_eq!(cached_python_probe(&later, &stop, cancelling), None);
        assert_eq!(cached_python_probe(&later, &CancellationToken::new(), probe).as_deref(), Some("output 5"));
        assert_eq!(calls.get(), 5);
    }
}

#[cfg(test)]
mod jdk_tests {
    use super::*;

    /// The JDK is listed for Java modules only; the configured JDK picks which one.
    #[test]
    fn jdk_is_listed_for_java_modules_only() {
        let write = |root: &Path, rel: &str, text: &str| {
            let path = root.join(rel);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, text).unwrap();
        };
        let java_iml = r#"<module type="JAVA_MODULE" version="4" />"#;
        // (case, files, module checked, source roots, expects the JDK)
        type Case<'a> = (&'a str, &'a [(&'a str, &'a str)], &'a str, &'a [&'a str], bool);
        let cases: &[Case] = &[
            ("Rust only", &[("Cargo.toml", "[package]"), ("src/main.rs", "")], ".", &[], false),
            ("Rust with a source root", &[("Cargo.toml", "[package]"), ("src/main.rs", "")], ".", &["src"], false),
            ("Rust, .java in a hidden folder", &[("Cargo.toml", ""), (".gen/A.java", "")], ".", &[], false),
            ("Go .idea (no Java SDK)", &[("go.mod", ""), (".idea/misc.xml", "<project/>")], ".", &[], false),
            ("Maven", &[("pom.xml", "<project/>")], ".", &[], true),
            ("Gradle", &[("build.gradle.kts", "")], ".", &[], true),
            ("Eclipse .classpath only", &[(".classpath", "<classpath/>")], ".", &[], true),
            ("Eclipse .project only", &[(".project", "<projectDescription/>")], ".", &[], true),
            (
                "Java .idea misc.xml",
                &[(".idea/misc.xml", r#"<component project-jdk-type="JavaSDK"/>"#)],
                ".",
                &[],
                true,
            ),
            ("Java .iml", &[(".idea/modules.xml", "<project/>"), ("app.iml", java_iml)], ".", &[], true),
            ("Bare folder with .java", &[("Main.java", "class Main {}")], ".", &[], true),
            ("Java source root", &[("code/a/B.java", "")], ".", &["code"], true),
            ("Monorepo: Rust root", &[("Cargo.toml", ""), ("service/pom.xml", "")], ".", &[], false),
            ("Monorepo: Java module", &[("Cargo.toml", ""), ("service/pom.xml", "")], "service", &[], true),
        ];
        for (case, files, module, source_roots, expected) in cases {
            let tmp = tempfile::tempdir().unwrap();
            let project = tmp.path().canonicalize().unwrap();
            let jdk = project.join("jdk1.8.0_331");
            std::fs::create_dir_all(jdk.join("bin")).unwrap();
            crate::java::write_test_java(&jdk);
            std::fs::write(jdk.join("release"), "JAVA_VERSION=\"1.8.0_331\"\n").unwrap();
            for (rel, text) in *files {
                write(&project, rel, text);
            }
            let mut s = Settings::default();
            // As global settings carry it into every project.
            s.languages.java.jdk = jdk.to_string_lossy().into_owned();
            s.project_structure.source_roots = source_roots.iter().map(|r| (*r).to_owned()).collect();
            let groups = jdk_groups(&project.join(module), &project, &s, &CancellationToken::new());
            assert_eq!(groups.iter().any(|g| g.kind == "jdk"), *expected, "{case}: {groups:?}");
        }
    }
}

#[cfg(test)]
mod cargo_target_tests {
    use super::*;

    #[test]
    fn cargo_targets_include_a_sibling_packages_declared_source_path() {
        let project = tempfile::tempdir().unwrap();
        let root = project.path();
        for (dir, manifest) in [
            (
                "a",
                "[package]\nname = 'a'\nversion = '0.1.0'\n[workspace]\n[[example]]\nname = 'shared'\npath = '../b/src/main.rs'\n",
            ),
            ("b", "[package]\nname = 'b'\nversion = '0.1.0'\n[workspace]\n"),
        ] {
            std::fs::create_dir_all(root.join(dir).join("src")).unwrap();
            std::fs::write(root.join(dir).join("Cargo.toml"), manifest).unwrap();
            std::fs::write(root.join(dir).join("src/main.rs"), "fn main() {}").unwrap();
        }
        let _watch = watch_library_root(root);
        let scopes = [(root.to_path_buf(), Settings::default())];
        let targets = cargo_targets_for_file(&scopes, &root.join("b/src/main.rs"), &CancellationToken::new()).unwrap();
        assert!(targets.complete);
        let mut actual: Vec<_> =
            targets.targets.iter().map(|t| (t.package_name.as_str(), t.name.as_str(), t.kind)).collect();
        actual.sort_by_key(|(package, _, _)| *package);
        assert_eq!(actual, [("a", "shared", CargoTargetKind::Example), ("b", "b", CargoTargetKind::Bin)]);
    }

    #[cfg(unix)]
    #[test]
    fn cargo_targets_keep_matches_when_an_attached_roots_toolchain_fails() {
        use std::os::unix::fs::PermissionsExt;

        let project = tempfile::tempdir().unwrap();
        let primary = project.path().join("primary");
        let linked = project.path().join("linked");
        for package in [&primary, &linked.join("nested")] {
            std::fs::create_dir_all(package.join("src")).unwrap();
            std::fs::write(package.join("Cargo.toml"), "[package]\nname = 'app'\nversion = '0.1.0'\n").unwrap();
            std::fs::write(package.join("src/main.rs"), "fn main() {}").unwrap();
        }
        let cargo = linked.join("toolchain/bin/cargo");
        std::fs::create_dir_all(cargo.parent().unwrap()).unwrap();
        std::fs::write(&cargo, "#!/bin/sh\nexit 1\n").unwrap();
        std::fs::set_permissions(&cargo, std::fs::Permissions::from_mode(0o755)).unwrap();
        let mut settings = Settings::default();
        settings.languages.rust.toolchain = "toolchain".into();
        let file = primary.join("src/main.rs");
        let scopes = [(primary, Settings::default()), (linked, settings)];
        let targets = cargo_targets_for_file(&scopes, &file, &CancellationToken::new()).unwrap();
        assert!(!targets.complete);
        assert_eq!(targets.targets.len(), 1);
        assert_eq!(targets.targets[0].kind, CargoTargetKind::Bin);
    }

    #[test]
    fn cargo_targets_follow_manifest_paths_and_refresh_after_manifest_edits() {
        let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../fixtures/rust-cargo-targets");
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        for relative in [
            "Cargo.toml",
            "src/bin/tool/main.rs",
            "examples/aa/bb.rs",
            "examples/disabled.rs",
            "tests/declared/case.rs",
            "tests/disabled.rs",
            "benches/custom/run.rs",
        ] {
            let destination = root.join(relative);
            std::fs::create_dir_all(destination.parent().unwrap()).unwrap();
            std::fs::copy(fixture.join(relative), destination).unwrap();
        }
        let _watch = watch_library_root(root);
        let scopes = [(root.to_path_buf(), Settings::default())];
        let cancel = CancellationToken::new();
        let targets = |file: &str| cargo_targets_for_file(&scopes, &root.join(file), &cancel).unwrap().targets;
        for (file, kind, name) in [
            ("examples/aa/bb.rs", CargoTargetKind::Example, "bb"),
            ("src/bin/tool/main.rs", CargoTargetKind::Bin, "tool"),
            ("tests/declared/case.rs", CargoTargetKind::Test, "declared-test"),
            ("benches/custom/run.rs", CargoTargetKind::Bench, "declared-bench"),
        ] {
            let found = targets(file);
            assert_eq!(found.len(), 1, "{file}");
            assert_eq!((found[0].kind, found[0].name.as_str()), (kind, name));
            assert_eq!(found[0].package_name, "cargo-targets");
            assert_eq!(&*found[0].manifest_path, canonical_or_owned(&root.join("Cargo.toml")));
        }
        assert!(targets("examples/disabled.rs").is_empty());
        assert!(targets("tests/disabled.rs").is_empty());
        let manifest = root.join("Cargo.toml");
        let text = std::fs::read_to_string(&manifest).unwrap();
        std::fs::write(&manifest, text.replace("name = \"bb\"", "name = \"renamed-example\"")).unwrap();
        invalidate_watched_paths(root, &[], &[manifest], &[], false);
        assert_eq!(targets("examples/aa/bb.rs")[0].name, "renamed-example");
    }
}

#[cfg(test)]
mod go_cache_tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn go_libraries_follow_the_selected_toolchain_offline_and_fall_back_to_local() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        for dir in ["sdk/bin", "sdk/src", "cached/src", "vendor/example.com/lib"] {
            std::fs::create_dir_all(root.join(dir)).unwrap();
        }
        std::fs::write(root.join("go.mod"), "module example.com/app\ngo 1.27.5\n").unwrap();
        let go = root.join("sdk/bin/go");
        std::fs::write(
            &go,
            r#"#!/bin/sh
[ "$GOPROXY" = off ] || exit 1
case "$1" in
  env)
    if [ "$GOTOOLCHAIN" = local ]; then
      echo "$GOROOT"
      echo go1.26.4
    elif [ -d "$GOROOT/../cached" ]; then
      echo "${GOROOT%/*}/cached"
      echo go1.27.5
    else
      exit 1
    fi ;;
  list)
    [ "$GOTOOLCHAIN" = auto ] && [ "$GONOPROXY" = none ] || exit 1
    echo "{\"Path\":\"example.com/lib\",\"Dir\":\"${GOROOT%/*}/vendor/example.com/lib\"}" ;;
esac
"#,
        )
        .unwrap();
        std::fs::set_permissions(go, std::fs::Permissions::from_mode(0o755)).unwrap();
        let mut settings = Settings::default();
        let g = &mut settings.languages.go;
        g.goroot = "sdk".into();
        g.modules.auto_vendor = false;
        g.modules.env.insert("GOPROXY".into(), "direct".into());
        g.modules.env.insert("GONOPROXY".into(), "*".into());
        g.modules.env.insert("GOTOOLCHAIN".into(), "auto".into());
        let detect = |settings: &Settings| go_groups(root, root, settings, &CancellationToken::new());
        let groups = detect(&settings);
        assert_eq!(groups[0].name, "Go SDK 1.27.5");
        assert_eq!(groups[0].roots[0].path, root.join("cached/src"));
        assert_eq!(groups[1].kind, "goModules");

        settings.languages.go.modules.env.insert("GOTOOLCHAIN".into(), "local".into());
        assert_eq!(detect(&settings)[0].name, "Go SDK 1.26.4");
        std::fs::remove_dir_all(root.join("cached")).unwrap();
        settings.languages.go.modules.env.insert("GOTOOLCHAIN".into(), "auto".into());
        assert_eq!(detect(&settings)[0].roots[0].path, root.join("sdk/src"));
    }

    #[test]
    fn go_libraries_follow_deep_modules_and_respect_exclusions_and_workspace_membership() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let api = root.join("services/team/notes/api");
        let shared = root.join("shared");
        for dir in [&shared, &api, &root.join("services/excluded/team/lib"), &root.join("vendor/example.com/lib")] {
            std::fs::create_dir_all(dir).unwrap();
            std::fs::write(dir.join("go.mod"), "module example.com/test\n").unwrap();
        }
        let roots = || library_project_roots(root, &|dir| dir.ends_with("excluded"), &[], &CancellationToken::new());
        assert_eq!(roots(), [root.to_path_buf(), api.clone(), shared]);
        std::fs::write(root.join("go.work"), "go 1.22\nuse ./services/team/notes/api\n").unwrap();
        assert_eq!(roots(), [root.to_path_buf(), api]);
    }

    #[test]
    fn library_discovery_includes_declared_workspace_members_beyond_the_search_depth() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        std::fs::write(root.join("package.json"), r#"{"workspaces":["nested/very/deep/packages/*"]}"#).unwrap();
        std::fs::write(root.join("Cargo.toml"), "[workspace]\nmembers=['nested/very/deep/crates/*']\n").unwrap();
        std::fs::write(root.join("go.work"), "go 1.22\nuse ./nested/very/deep/go\n").unwrap();
        for (dir, marker) in [("packages/web", "package.json"), ("crates/api", "Cargo.toml"), ("go", "go.mod")] {
            let member = root.join("nested/very/deep").join(dir);
            std::fs::create_dir_all(&member).unwrap();
            std::fs::write(member.join(marker), "").unwrap();
        }
        let roots = library_project_roots(root, &|_| false, &[], &CancellationToken::new());
        for member in ["packages/web", "crates/api", "go"] {
            assert!(roots.contains(&root.join("nested/very/deep").join(member)), "{member}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn cancelled_sdk_queries_do_not_poison_the_next_refresh() {
        use std::os::unix::fs::PermissionsExt;
        use std::time::Instant;
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        std::fs::write(root.join("Cargo.toml"), "[package]\nname='app'\nversion='0.1.0'\n").unwrap();
        let bin = root.join("tools");
        std::fs::create_dir(&bin).unwrap();
        let library = root.join("stdlib");
        std::fs::create_dir(&library).unwrap();
        let started = root.join("rustc-started");
        for (name, script) in [
            ("rustc", format!("#!/bin/sh\ntouch '{}'\nexec sleep 60\n", started.display())),
            ("cargo", "#!/bin/sh\nexit 1\n".into()),
        ] {
            let path = bin.join(name);
            std::fs::write(&path, script).unwrap();
            std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        let mut settings = Settings::default();
        settings.languages.rust.toolchain = "tools".into();
        settings.languages.rust.stdlib = "stdlib".into();
        let cancel = CancellationToken::new();
        std::thread::scope(|scope| {
            let task = scope.spawn(|| project_libraries_stream(root, &settings, &[], &|_| false, &cancel, &|_| {}));
            let deadline = Instant::now() + Duration::from_secs(5);
            while !started.is_file() && Instant::now() < deadline {
                std::thread::sleep(Duration::from_millis(5));
            }
            cancel.cancel();
            task.join().unwrap();
            assert!(started.is_file());
        });
        std::fs::write(bin.join("rustc"), "#!/bin/sh\necho 'rustc 1.2.3'\n").unwrap();
        let groups = project_libraries(root, &settings, &[]);
        assert_eq!(groups.len(), 1);
        assert_eq!(groups[0].name, "Rust 1.2.3");
        assert_eq!(groups[0].roots[0].path, library);
    }

    #[test]
    fn libraries_keep_downloaded_crates_when_an_offline_graph_is_incomplete() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("project");
        let home = tmp.path().join("cargo");
        std::fs::create_dir_all(&root).unwrap();
        let serde = home.join("registry/src/index.crates.io-test/serde-1.0.200");
        std::fs::create_dir_all(&serde).unwrap();
        std::fs::write(serde.join("Cargo.toml"), "").unwrap();
        std::fs::write(
            root.join("Cargo.lock"),
            r#"
            version = 4
            [[package]]
            name = "serde"
            version = "1.0.200"
            source = "registry+https://github.com/rust-lang/crates.io-index"
            [[package]]
            name = "not-downloaded"
            version = "9.0.0"
            source = "registry+https://github.com/rust-lang/crates.io-index"
        "#,
        )
        .unwrap();
        assert_eq!(cargo_lock_roots(&root, &home), [("serde 1.0.200".into(), serde)]);
    }

    #[cfg(unix)]
    #[test]
    fn failed_cargo_queries_are_retried_without_manifest_changes() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        std::fs::write(root.join("Cargo.toml"), "[workspace]\nmembers=['members/*']\n").unwrap();
        let member = root.join("members/app");
        std::fs::create_dir_all(&member).unwrap();
        std::fs::write(member.join("Cargo.toml"), "[package]\nname='app'\nversion='0.1.0'\n").unwrap();
        let bin = root.join("tools");
        std::fs::create_dir(&bin).unwrap();
        for name in ["cargo", "rustc"] {
            let path = bin.join(name);
            std::fs::write(&path, "#!/bin/sh\nexit 1\n").unwrap();
            std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        let mut settings = Settings::default();
        settings.languages.rust.toolchain = "tools".into();
        assert!(project_libraries(root, &settings, &[]).is_empty());
        // Outside the project: a path dependency inside it is the project's own code.
        let external = tempfile::tempdir().unwrap();
        let source = external.path().join("local");
        std::fs::create_dir(&source).unwrap();
        let json = serde_json::json!({"packages": [{"id":"dep", "name":"dep", "version":"1.0.0", "source":null,
            "manifest_path":source.join("Cargo.toml")}], "workspace_members":[]});
        let calls = root.join("metadata-calls");
        std::fs::write(bin.join("cargo"), format!("#!/bin/sh\nif [ \"$1\" = locate-project ]; then echo '{}'; exit; fi\necho called >> '{}'\ncat <<'JSON'\n{json}\nJSON\n", root.join("Cargo.toml").display(), calls.display())).unwrap();
        let groups = project_libraries(root, &settings, &[]);
        assert_eq!(groups.len(), 1);
        assert_eq!(groups[0].kind, "cargo");
        assert_eq!(groups[0].roots[0].path, source);
        assert_eq!(std::fs::read_to_string(calls).unwrap().lines().count(), 1);

        // The manifest now names a crate that isn't downloaded: the offline graph fails, the last one stays.
        std::fs::write(
            bin.join("cargo"),
            format!(
                "#!/bin/sh\nif [ \"$1\" = locate-project ]; then echo '{}'; exit; fi\nexit 101\n",
                root.join("Cargo.toml").display()
            ),
        )
        .unwrap();
        std::fs::write(root.join("Cargo.toml"), "[workspace]\nmembers=['members/*']\n# edited\n").unwrap();
        let groups = project_libraries(root, &settings, &[]);
        assert_eq!(groups.len(), 1);
        assert_eq!(groups[0].roots[0].path, source);
    }

    #[cfg(unix)]
    #[test]
    fn cargo_metadata_writes_no_lock_file_for_a_crate_outside_the_workspace() {
        use std::os::unix::fs::PermissionsExt;
        // Cargo would write a lock it is configured with, outside this test.
        if lock_path_configured(&std::env::temp_dir()) {
            return;
        }
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        std::fs::write(root.join("Cargo.toml"), "[workspace]\nmembers=['app']\nexclude=['vendored']\n").unwrap();
        for name in ["app", "vendored"] {
            std::fs::create_dir(root.join(name)).unwrap();
            std::fs::write(root.join(name).join("Cargo.toml"), format!("[package]\nname='{name}'\nversion='0.1.0'\n"))
                .unwrap();
        }
        let bin = root.join("tools");
        std::fs::create_dir(&bin).unwrap();
        let calls = root.join("metadata-calls");
        let version = root.join("cargo-version");
        std::fs::write(&version, "cargo 1.100.1 (3acc79c0c 2026-11-05)\n").unwrap();
        // Like cargo: an excluded crate is its own workspace.
        let cargo = format!(
            "#!/bin/sh\nif [ \"$1\" = locate-project ]; then case \"$(pwd -P)\" in */vendored) echo \"$(pwd -P)/Cargo.toml\";; *) echo '{}';; esac; exit; fi\nif [ \"$1\" = -V ]; then cat '{}'; exit; fi\necho \"$(pwd -P) $* $CARGO_RESOLVER_LOCKFILE_PATH\" >> '{}'\nexit 1\n",
            root.join("Cargo.toml").display(),
            version.display(),
            calls.display()
        );
        for (name, script) in [("cargo", cargo.as_str()), ("rustc", "#!/bin/sh\nexit 1\n")] {
            std::fs::write(bin.join(name), script).unwrap();
            std::fs::set_permissions(bin.join(name), std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        let mut settings = Settings::default();
        settings.languages.rust.toolchain = "tools".into();
        let metadata = |dir: &Path| {
            let prefix = format!("{} metadata ", dir.display());
            let calls = std::fs::read_to_string(&calls).unwrap();
            calls.lines().rev().find_map(|l| l.strip_prefix(&prefix).map(str::to_owned))
        };

        project_libraries(&root, &settings, &[]);
        // The project's own workspace resolves as before, writing its Cargo.lock if it has none.
        assert_eq!(metadata(&root).as_deref(), Some("--format-version 1 --offline "));
        assert_eq!(metadata(&root.join("vendored")).as_deref(), Some("--format-version 1 --offline --locked "));

        // A crate with its own Cargo.lock resolves against a copy of it, by cargo version.
        std::fs::write(root.join("vendored/Cargo.lock"), "version = 4\n").unwrap();
        let edits = std::cell::Cell::new(0);
        let resolve = |cargo: &str| {
            std::fs::write(&version, cargo).unwrap();
            // A new manifest each time: the graph is cached by it.
            edits.set(edits.get() + 1);
            let manifest = format!("[package]\nname='vendored'\nversion='0.1.0'\n{}\n", "#".repeat(edits.get()));
            std::fs::write(root.join("vendored/Cargo.toml"), manifest).unwrap();
            project_libraries(&root, &settings, &[]);
            metadata(&root.join("vendored")).unwrap()
        };
        let copy = |args: &str| {
            let (args, lock) = args.rsplit_once(' ').unwrap();
            assert!(lock.ends_with("Cargo.lock") && !Path::new(lock).starts_with(&root), "{lock}");
            args.to_owned()
        };
        assert_eq!(copy(&resolve("cargo 1.100.1 (3acc79c0c 2026-11-05)")), "--format-version 1 --offline");
        assert_eq!(copy(&resolve("cargo 1.99.0-nightly (ab12cd34e 2026-08-04)")), "--format-version 1 --offline");
        assert_eq!(
            copy(&resolve("cargo 1.97.0-nightly (ab12cd34e 2026-05-01)")),
            "--format-version 1 --offline -Zunstable-options -Zlockfile-path"
        );
        assert_eq!(
            copy(&resolve("cargo 1.96.1 (0123abcde 2026-07-01)")),
            "--format-version 1 --offline -Zunstable-options -Zlockfile-path"
        );
        let args = resolve("cargo 1.94.0 (0123abcde 2026-02-01)");
        let lock = args.strip_prefix("--format-version 1 --offline -Zunstable-options --lockfile-path ").unwrap();
        assert!(lock.trim_end().ends_with("Cargo.lock") && !Path::new(lock.trim_end()).starts_with(&root), "{args}");
        assert_eq!(
            copy(&resolve("cargo 1.95.0+vendor-1 (0123abcde 2026-04-01)")),
            "--format-version 1 --offline -Zunstable-options -Zlockfile-path"
        );
        // Cargo without a lock file path, or one that doesn't say its version, resolves as before.
        for cargo in [
            "cargo 1.81.0 (2dbb1af80 2024-08-20)",
            "cargo 1.82.0-nightly (2f738d617 2024-08-13)",
            "cargo 1.95.0-nightly (f298b8c82 2026-02-24)",
            "not cargo",
        ] {
            assert_eq!(resolve(cargo), "--format-version 1 --offline ", "{cargo}");
        }
        // A lock file cargo is configured with, or may be, resolves as on main; a comment naming one isn't one.
        std::fs::create_dir(root.join("vendored/.cargo")).unwrap();
        let config = root.join("vendored/.cargo/config.toml");
        std::fs::write(&config, "# resolver.lockfile-path is unset\n").unwrap();
        assert_eq!(copy(&resolve("cargo 1.100.1 (3acc79c0c 2026-11-05)")), "--format-version 1 --offline");
        for text in ["[resolver]\nlockfile-path = \"locks/Cargo.lock\"\n", "include = [\"other.toml\"]\n"] {
            std::fs::write(&config, text).unwrap();
            assert_eq!(resolve("cargo 1.100.1 (3acc79c0c 2026-11-05)"), "--format-version 1 --offline ");
        }
        assert_eq!(std::fs::read_to_string(root.join("vendored/Cargo.lock")).unwrap(), "version = 4\n");
    }

    #[test]
    fn listing_cargo_dependencies_leaves_a_stale_lock_file_as_it_is() {
        // Cargo would write a lock it is configured with, outside this test.
        if lock_path_configured(&std::env::temp_dir()) {
            return;
        }
        // A real cargo: a VCS update that put a changed Cargo.lock aside fails if it is rewritten (#11730).
        if std::process::Command::new("cargo").arg("-V").output().map_or(true, |o| !o.status.success()) {
            return;
        }
        let tmp = tempfile::tempdir().unwrap();
        let base = tmp.path().canonicalize().unwrap();
        let root = base.join("ws");
        let krate = |dir: &Path, name: &str, version: &str, deps: &str| {
            std::fs::create_dir_all(dir.join("src")).unwrap();
            let manifest = format!(
                "[package]\nname = \"{name}\"\nversion = \"{version}\"\nedition = \"2021\"\n\n[dependencies]\n{deps}"
            );
            std::fs::write(dir.join("Cargo.toml"), manifest).unwrap();
            std::fs::write(dir.join("src/lib.rs"), "").unwrap();
        };
        krate(&base.join("dep"), "dep", "0.2.0", "");
        krate(&base.join("dep2"), "dep2", "0.3.0", "");
        krate(&root.join("app"), "app", "0.1.0", "dep = { path = \"../../dep\" }\n");
        std::fs::write(root.join("Cargo.toml"), "[workspace]\nmembers = [\"app\"]\nresolver = \"2\"\n").unwrap();
        let status = std::process::Command::new("cargo")
            .args(["metadata", "--format-version", "1", "--offline"])
            .current_dir(&root)
            .stdout(std::process::Stdio::null())
            .status()
            .unwrap();
        assert!(status.success());
        // The lock names an older version of `dep`: resolving rewrites it.
        let lock = root.join("Cargo.lock");
        let stale = std::fs::read_to_string(&lock).unwrap().replace("version = \"0.2.0\"", "version = \"0.1.0\"");
        std::fs::write(&lock, &stale).unwrap();
        let listed = || {
            let groups = project_libraries(&root, &Settings::default(), &[]);
            assert_eq!(std::fs::read_to_string(&lock).unwrap(), stale);
            let cargo = groups.into_iter().find(|g| g.kind == "cargo").expect("Cargo dependencies");
            cargo.roots.into_iter().map(|r| r.name).collect::<Vec<_>>()
        };
        assert_eq!(listed(), ["dep 0.2.0"]);
        // A member's manifest changes while the lock is still stale.
        krate(&root.join("app"), "app", "0.1.0", "dep2 = { path = \"../../dep2\" }\n");
        assert_eq!(listed(), ["dep2 0.3.0"]);
        // A crate that isn't downloaded fails offline: the last graph stays.
        krate(&root.join("app"), "app", "0.1.0", "dep2 = { path = \"../../dep2\" }\nnot-downloaded-11730 = \"1\"\n");
        assert_eq!(listed(), ["dep2 0.3.0"]);
    }

    #[cfg(unix)]
    #[test]
    fn libraries_publish_node_and_maven_while_cargo_is_running_and_cancel_it() {
        use std::os::unix::fs::PermissionsExt;
        use std::sync::mpsc;
        use std::time::Instant;

        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        std::fs::write(root.join("Cargo.toml"), "[package]\nname='app'\nversion='0.1.0'\n").unwrap();
        std::fs::write(root.join("package.json"), r#"{"dependencies":{"dep":"1"}}"#).unwrap();
        std::fs::create_dir_all(root.join("node_modules/dep")).unwrap();
        let bin = root.join("tools");
        std::fs::create_dir(&bin).unwrap();
        let started = root.join("cargo-started");
        for (name, script) in [
            ("rustc", "#!/bin/sh\nexit 1\n".to_owned()),
            (
                "cargo",
                format!(
                    "#!/bin/sh\nif [ \"$1\" = locate-project ]; then echo '{}'; exit; fi\ntouch '{}'\nexec sleep 60\n",
                    root.join("Cargo.toml").display(),
                    started.display()
                ),
            ),
        ] {
            let path = bin.join(name);
            std::fs::write(&path, script).unwrap();
            std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        let mut settings = Settings::default();
        settings.languages.rust.toolchain = "tools".into();
        settings.languages.java.maven.local_repository = root.join("m2").to_string_lossy().into_owned();
        let jar = root.join("m2/g/a/1/a-1.jar");
        std::fs::create_dir_all(jar.parent().unwrap()).unwrap();
        std::fs::write(jar, "").unwrap();
        let deps = [BuildDependency { gradle: false, group: "g".into(), artifact: "a".into(), version: "1".into() }];
        let cancel = CancellationToken::new();
        let (tx, rx) = mpsc::channel();
        std::thread::scope(|scope| {
            let task = scope.spawn(|| {
                project_libraries_stream(root, &settings, &deps, &|_| false, &cancel, &|g| {
                    tx.send(g).unwrap();
                })
            });
            // Generous: a loaded machine can take seconds to start the processes.
            let deadline = Instant::now() + Duration::from_secs(30);
            let mut kinds = Vec::new();
            while Instant::now() < deadline
                && !(kinds.contains(&"nodeModules".to_owned())
                    && kinds.contains(&"maven".to_owned())
                    && started.is_file())
            {
                if let Ok(groups) = rx.recv_timeout(Duration::from_millis(20)) {
                    kinds.extend(groups.into_iter().map(|g| g.kind));
                }
            }
            let cancelled = Instant::now();
            cancel.cancel();
            task.join().unwrap();
            assert!(started.is_file(), "cargo query should have started");
            assert!(kinds.contains(&"nodeModules".to_owned()));
            assert!(kinds.contains(&"maven".to_owned()));
            // The fake cargo sleeps for 60 s: only cancellation ends the query this soon.
            assert!(cancelled.elapsed() < Duration::from_secs(10), "cancellation should stop the graph query promptly");
        });
    }

    #[test]
    fn finds_published_version_catalogs_in_the_gradle_cache_and_maven_repository() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let mut s = Settings::default();
        s.languages.java.gradle.user_home = root.join("gradle").to_string_lossy().into_owned();
        s.languages.java.maven.local_repository = root.join("m2").to_string_lossy().into_owned();
        let cached = root.join("gradle/caches/modules-2/files-2.1/com.acme/catalog/1.2/abc123/catalog-1.2.toml");
        std::fs::create_dir_all(cached.parent().unwrap()).unwrap();
        std::fs::write(&cached, "[libraries]").unwrap();
        assert_eq!(published_version_catalog(root, &s, "com.acme:catalog:1.2"), Some(cached));
        let local = root.join("m2/com/acme/other/2.0/other-2.0.toml");
        std::fs::create_dir_all(local.parent().unwrap()).unwrap();
        std::fs::write(&local, "[libraries]").unwrap();
        assert_eq!(published_version_catalog(root, &s, " com.acme:other:2.0 "), Some(local));
        for missing in ["com.acme:catalog:9", "com.acme:catalog", "a:b:c:d", "../x:y:z"] {
            assert_eq!(published_version_catalog(root, &s, missing), None, "{missing}");
        }
    }

    #[test]
    fn dependency_jars_come_from_the_configured_gradle_home() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let mut s = Settings::default();
        s.languages.java.gradle.user_home = root.join("gradle").to_string_lossy().into_owned();
        // Only in the home Gradle runs with, not in `$GRADLE_USER_HOME` / `~/.gradle`.
        let jar = root.join("gradle/caches/modules-2/files-2.1/com.acme/lib/1.0/abc123/lib-1.0.jar");
        std::fs::create_dir_all(jar.parent().unwrap()).unwrap();
        std::fs::write(&jar, b"jar").unwrap();

        let deps =
            [BuildDependency { gradle: true, group: "com.acme".into(), artifact: "lib".into(), version: "1.0".into() }];
        let groups = dependency_groups(root, &s, &deps);
        assert_eq!(groups.len(), 1, "{groups:?}");
        assert_eq!(groups[0].name, "Gradle: com.acme:lib:1.0");
        assert_eq!(groups[0].roots[0].name, "lib-1.0.jar");
    }

    #[test]
    fn a_dependency_jar_downloaded_after_the_listing_shows_up() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        std::fs::write(root.join("build.gradle"), "").unwrap();
        let mut s = Settings::default();
        s.languages.java.gradle.user_home = root.join("gradle").to_string_lossy().into_owned();
        s.languages.java.maven.local_repository = root.join("m2").to_string_lossy().into_owned();
        let write = |path: PathBuf| {
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(&path, b"x").unwrap();
            path
        };
        let gradle_jar =
            |artifact: &str, hash: &str| {
                write(root.join(format!(
                    "gradle/caches/modules-2/files-2.1/com.acme/{artifact}/1.0/{hash}/{artifact}-1.0.jar"
                )))
            };
        let dep = |gradle: bool, group: &str, artifact: &str| BuildDependency {
            gradle,
            group: group.into(),
            artifact: artifact.into(),
            version: "1.0".into(),
        };
        let deps = [
            dep(true, "com.acme", "lib"),
            dep(true, "com.acme", "added"),
            dep(false, "com.acme", "pomonly"),
            // Never resolvable: it must not keep the listing from being cached.
            dep(true, "..", "bad"),
        ];
        let lib = gradle_jar("lib", "a1");
        // Gradle has the pom of `added`, not its jar yet; Maven only the pom of `pomonly`.
        write(root.join("gradle/caches/modules-2/files-2.1/com.acme/added/1.0/b2/added-1.0.pom"));
        // Gradle can create the jar's hash directory before publishing the jar into it.
        std::fs::create_dir_all(root.join("gradle/caches/modules-2/files-2.1/com.acme/added/1.0/c3")).unwrap();
        write(root.join("m2/com/acme/pomonly/1.0/pomonly-1.0.pom"));
        let names = || dependency_groups(root, &s, &deps).into_iter().map(|g| g.name).collect::<Vec<_>>();
        assert_eq!(names(), ["Gradle: com.acme:lib:1.0"]);
        // Cached despite the missing jars: a change no stamp covers doesn't show.
        std::fs::remove_file(&lib).unwrap();
        assert_eq!(names(), ["Gradle: com.acme:lib:1.0"]);
        assert_eq!(names(), ["Gradle: com.acme:lib:1.0"]);
        // A sync downloads the jar of a dependency just added to a subproject's build script:
        // Neither the build manifest nor the version folder changes when the jar appears.
        gradle_jar("added", "c3");
        assert_eq!(names(), ["Gradle: com.acme:added:1.0"]);
        write(root.join("m2/com/acme/pomonly/1.0/pomonly-1.0.jar"));
        assert_eq!(names(), ["Maven: com.acme:pomonly:1.0", "Gradle: com.acme:added:1.0"]);
        // A change to what the watcher covers (ignore rules, excluded folders) drops the listing.
        std::fs::remove_file(root.join("m2/com/acme/pomonly/1.0/pomonly-1.0.jar")).unwrap();
        clear_watched_caches(&canonical_or_owned(root));
        assert_eq!(names(), ["Gradle: com.acme:added:1.0"]);
    }

    #[test]
    fn vendor_roots_include_local_replacements_once() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join("example.com/local")).unwrap();
        let text = "# example.com/local v0.0.0 => ../local\n## explicit; go 1.22\nexample.com/local\n# example.com/local => ../local\n";
        assert_eq!(
            vendor_roots(dir.path(), text),
            vec![("example.com/local".into(), dir.path().join("example.com/local"))]
        );
    }

    #[test]
    fn go_commands_invalidate_the_graph_even_when_manifests_are_unchanged() {
        let dir = tempfile::tempdir().unwrap();
        let count = std::cell::Cell::new(0);
        let detect = || {
            count.set(count.get() + 1);
            Vec::new()
        };
        cached(dir.path(), "go", "same".into(), &[], detect);
        cached(dir.path(), "go", "same".into(), &[], detect);
        assert_eq!(count.get(), 1);
        invalidate_go(dir.path());
        cached(dir.path(), "go", "same".into(), &[], detect);
        assert_eq!(count.get(), 2);
    }

    #[cfg(unix)]
    #[test]
    fn cargo_locate_project_and_watched_failed_metadata_are_cached_and_invalidated() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        std::fs::write(root.join("Cargo.toml"), "[package]\nname='app'\nversion='0.1.0'\n").unwrap();
        let bin = root.join("tools");
        std::fs::create_dir(&bin).unwrap();
        let locate_calls = root.join("locate-calls");
        let meta_calls = root.join("meta-calls");
        let cargo = format!(
            "#!/bin/sh\nif [ \"$1\" = locate-project ]; then echo x >> '{}'; echo '{}'; exit 0; fi\necho x >> '{}'\nexit 101\n",
            locate_calls.display(),
            root.join("Cargo.toml").display(),
            meta_calls.display(),
        );
        for (name, script) in [("cargo", cargo.as_str()), ("rustc", "#!/bin/sh\nexit 1\n")] {
            let path = bin.join(name);
            std::fs::write(&path, script).unwrap();
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        let mut settings = Settings::default();
        settings.languages.rust.toolchain = "tools".into();

        // While watched, both locate-project and deterministic metadata failures are cached.
        let guard = watch_library_root(&root);
        assert!(project_libraries(&root, &settings, &[]).is_empty());
        assert_eq!(std::fs::read_to_string(&locate_calls).unwrap().lines().count(), 1);
        assert_eq!(std::fs::read_to_string(&meta_calls).unwrap().lines().count(), 1);

        assert!(project_libraries(&root, &settings, &[]).is_empty());
        assert_eq!(std::fs::read_to_string(&locate_calls).unwrap().lines().count(), 1);
        assert_eq!(std::fs::read_to_string(&meta_calls).unwrap().lines().count(), 1);

        // Watcher notification for a Cargo.toml change clears the failure cache immediately
        // (e.g. a previously missing path dependency appearing elsewhere in the workspace).
        let sibling_manifest = root.join("deps/missing/Cargo.toml");
        invalidate_watched_paths(&root, std::slice::from_ref(&sibling_manifest), &[], &[], false);
        assert!(project_libraries(&root, &settings, &[]).is_empty());
        assert_eq!(std::fs::read_to_string(&locate_calls).unwrap().lines().count(), 1);
        assert_eq!(std::fs::read_to_string(&meta_calls).unwrap().lines().count(), 2);

        // Editing Cargo.toml invalidates locate-project as well.
        std::fs::write(root.join("Cargo.toml"), "[package]\nname='app'\nversion='0.2.0'\n# edited\n").unwrap();
        assert!(project_libraries(&root, &settings, &[]).is_empty());
        assert_eq!(std::fs::read_to_string(&locate_calls).unwrap().lines().count(), 2);
        assert_eq!(std::fs::read_to_string(&meta_calls).unwrap().lines().count(), 3);

        // Dropping the watch guard disables and clears watcher-backed caches immediately.
        drop(guard);
        assert!(project_libraries(&root, &settings, &[]).is_empty());
        assert_eq!(std::fs::read_to_string(&meta_calls).unwrap().lines().count(), 4);
    }

    #[test]
    fn has_sources_skips_dependency_dirs_honours_cancel_and_invalidates_via_watcher() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        for skipped in ["node_modules", "target", "venv", "__pycache__"] {
            let file = root.join(skipped).join("Ignored.java");
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            std::fs::write(file, "class Ignored {}").unwrap();
        }
        let settings = Settings::default();
        let _guard = watch_library_root(root);
        assert!(!has_sources(SourceScan::Java, root, root, &settings, &CancellationToken::new()));

        // Adding a `.java` file two levels down does not change `root`'s mtime;
        // watcher invalidation must immediately clear the cached negative result.
        let nested = root.join("src/com/example/App.java");
        std::fs::create_dir_all(nested.parent().unwrap()).unwrap();
        std::fs::write(&nested, "class App {}").unwrap();
        invalidate_watched_paths(root, std::slice::from_ref(&nested), &[], &[], false);
        assert!(has_sources(SourceScan::Java, root, root, &settings, &CancellationToken::new()));

        // Removing the nested `.java` file invalidates the cached positive result too.
        std::fs::remove_file(&nested).unwrap();
        invalidate_watched_paths(root, &[], &[], std::slice::from_ref(&nested), false);
        assert!(!has_sources(SourceScan::Java, root, root, &settings, &CancellationToken::new()));

        // A cancelled walk returns false and never poisons the cache.
        let java_dir = tempfile::tempdir().unwrap();
        let _java_guard = watch_library_root(java_dir.path());
        std::fs::write(java_dir.path().join("Main.java"), "class Main {}").unwrap();
        let cancelled = CancellationToken::new();
        cancelled.cancel();
        assert!(!has_sources(SourceScan::Java, java_dir.path(), java_dir.path(), &settings, &cancelled));
        assert!(has_sources(SourceScan::Java, java_dir.path(), java_dir.path(), &settings, &CancellationToken::new()));
    }

    #[test]
    fn has_sources_checks_project_source_roots_for_every_root() {
        let tmp = tempfile::tempdir().unwrap();
        let project = tmp.path();
        std::fs::create_dir_all(project.join("java-src")).unwrap();
        std::fs::write(project.join("java-src/App.java"), "class App {}").unwrap();
        std::fs::create_dir_all(project.join("module")).unwrap();
        let mut settings = Settings::default();
        settings.project_structure.source_roots = vec!["java-src".into()];
        let module = project.join("module");
        assert!(has_sources(SourceScan::Java, &module, project, &settings, &CancellationToken::new()));
    }

    #[test]
    fn classpath_entries_resolve_lib_paths_against_the_module() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        std::fs::write(root.join("guava.jar"), "").unwrap();
        std::fs::create_dir_all(root.join("classes")).unwrap();
        std::fs::create_dir_all(root.join("lib")).unwrap();
        std::fs::write(root.join("lib/servlet.jar"), "").unwrap();
        let text = r#"<?xml version="1.0" encoding="UTF-8"?>
<classpath>
    <classpathentry kind="src" path="src"/>
    <classpathentry kind="con" path="org.eclipse.jdt.launching.JRE_CONTAINER"/>
    <classpathentry kind="lib" path="guava.jar" sourcepath="sources.zip"/>
    <classpathentry kind="lib" path="classes"/>
    <classpathentry kind="lib" path="/lib/servlet.jar"/>
    <classpathentry kind="lib" path="missing.jar"/>
    <classpathentry kind="output" path="bin"/>
</classpath>"#;
        std::fs::write(root.join("sources.zip"), "").unwrap();
        assert_eq!(
            classpath_entries(root, text),
            vec![root.join("sources.zip"), root.join("classes"), root.join("lib/servlet.jar")]
        );
    }

    #[test]
    fn classpath_groups_lists_jars_per_module() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        std::fs::write(root.join(".classpath"), r#"<classpath><classpathentry kind="lib" path="a.jar"/></classpath>"#)
            .unwrap();
        std::fs::write(root.join("a.jar"), "").unwrap();
        let module = root.join("module-b");
        std::fs::create_dir_all(&module).unwrap();
        std::fs::write(
            module.join(".classpath"),
            r#"<classpath><classpathentry kind="lib" path="../shared.jar"/></classpath>"#,
        )
        .unwrap();
        std::fs::write(root.join("shared.jar"), "").unwrap();
        let groups = classpath_groups(&[root.to_path_buf(), module]);
        assert_eq!(groups.len(), 2);
        assert_eq!(groups[0].kind, "classpath");
        assert_eq!(groups[0].roots.len(), 1);
        assert!(groups[0].roots[0].path.to_string_lossy().ends_with("a.jar!"));
        assert_eq!(groups[1].roots.len(), 1);
    }
}

#[cfg(test)]
mod idea_project_tests {
    use super::*;

    #[test]
    fn an_idea_folder_marks_a_java_project_only_when_it_declares_java() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        assert!(!idea_java_project(root));
        // GoLand / PyCharm write `.idea` without any Java in it.
        std::fs::create_dir_all(root.join(".idea")).unwrap();
        std::fs::write(root.join(".idea/misc.xml"), r#"<project version="4"><component name="GOROOT" /></project>"#)
            .unwrap();
        std::fs::write(root.join(".idea/demo.iml"), r#"<module type="WEB_MODULE" version="4" />"#).unwrap();
        assert!(!idea_java_project(root));
        // A Java module file, at the root or in `.idea`.
        std::fs::write(root.join("app.iml"), r#"<module type="JAVA_MODULE" version="4" />"#).unwrap();
        assert!(idea_java_project(root));
        std::fs::remove_file(root.join("app.iml")).unwrap();
        // The project JDK in misc.xml.
        std::fs::write(
            root.join(".idea/misc.xml"),
            r#"<project version="4"><component name="ProjectRootManager" languageLevel="JDK_17" project-jdk-name="17" project-jdk-type="JavaSDK" /></project>"#,
        )
        .unwrap();
        assert!(idea_java_project(root));
    }
}

#[cfg(test)]
mod zig_tests {
    use super::*;
    use crate::zig::ZonDependency;

    /// Writes a Zig package blob (`p/<hash>.tar.gz`) with a `<hash>/` root folder.
    fn write_package_blob(cache: &Path, hash: &str, files: &[(&str, &str)]) {
        use flate2::write::GzEncoder;
        let blob = cache.join("p").join(format!("{hash}.tar.gz"));
        std::fs::create_dir_all(blob.parent().unwrap()).unwrap();
        let enc = GzEncoder::new(std::fs::File::create(blob).unwrap(), flate2::Compression::default());
        let mut tar = tar::Builder::new(enc);
        for (name, text) in files {
            let mut header = tar::Header::new_gnu();
            header.set_size(text.len() as u64);
            header.set_mode(0o644);
            header.set_cksum();
            tar.append_data(&mut header, name, text.as_bytes()).unwrap();
        }
        tar.into_inner().unwrap().finish().unwrap();
    }

    #[test]
    fn zig_packages_come_from_the_global_cache_without_fetching() {
        let tmp = tempfile::tempdir().unwrap();
        let cache = tmp.path();
        let (hash, old) = ("zap-0.1.0-ISc0DC0BAAD0X6wRO4jcg4yLywsgmBYSlOsNhFDSnwV8", "1220b7c0");
        write_package_blob(cache, hash, &[(&format!("{hash}/src/lib.zig"), "pub fn hello() {}\n")]);
        let unpacked = cache.join("p").join(old);
        std::fs::create_dir_all(&unpacked).unwrap();
        std::fs::write(unpacked.join("build.zig.zon"), r#".{ .name = .old_pkg, .version = "0.2.0" }"#).unwrap();
        let deps = [
            ZonDependency { name: "zap".into(), hash: Some(hash.into()), path: None, lazy: false },
            ZonDependency { name: "shared".into(), hash: None, path: Some("../shared".into()), lazy: false },
            ZonDependency { name: "gone".into(), hash: Some("gone-1.0.0-BBBBBBBBBB".into()), path: None, lazy: true },
            ZonDependency { name: "old".into(), hash: Some(old.into()), path: None, lazy: false },
        ];
        let roots = zig_package_roots(cache, &deps);
        let summary: Vec<(String, String)> =
            roots.iter().map(|r| (r.name.clone(), r.path.to_string_lossy().into_owned())).collect();
        let blob = cache.join("p").join(format!("{hash}.tar.gz"));
        assert_eq!(
            summary,
            [
                ("zap 0.1.0".into(), format!("{}!/{hash}", blob.display())),
                ("old_pkg 0.2.0".into(), unpacked.to_string_lossy().into_owned())
            ]
        );
    }

    #[test]
    fn zig_package_labels_parse_from_the_hash() {
        let dep = |name: &str| ZonDependency { name: name.into(), hash: None, path: None, lazy: false };
        assert_eq!(package_label(&dep("zap"), "zap-0.1.0-ISc0DC0BAAD0X6wRO4jcg4yLywsgmBYSlOsNhFDSnwV8"), "zap 0.1.0");
        assert_eq!(
            package_label(&dep("diffz"), "diffz-0.0.1-G2tlISvOAQDORzPTSxDgiKwlHuADKeJMdJrw4kRfLufj"),
            "diffz 0.0.1"
        );
        assert_eq!(
            package_label(&dep("zig-anytype"), "zig-anytype-0.1.0-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"),
            "zig-anytype 0.1.0"
        );
        assert_eq!(package_label(&dep("old"), "1220b7c0"), "old");
    }

    #[cfg(unix)]
    #[test]
    fn zig_libraries_list_the_stdlib_and_fetched_packages() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let stdlib = root.join("stdlib");
        std::fs::create_dir_all(&stdlib).unwrap();
        std::fs::write(root.join("build.zig"), "").unwrap();
        let hash = "zap-0.1.0-ISc0DC0BAAD0X6wRO4jcg4yLywsgmBYSlOsNhFDSnwV8";
        let cache = root.join("zig-cache");
        write_package_blob(&cache, hash, &[(&format!("{hash}/src/lib.zig"), "pub fn hello() {}\n")]);
        std::fs::write(
            root.join("build.zig.zon"),
            r#".{
    .name = .app,
    .dependencies = .{
        // the package cache holds this one
        .zap = .{ .url = "https://example.com/zap.tar.gz", .hash = "zap-0.1.0-ISc0DC0BAAD0X6wRO4jcg4yLywsgmBYSlOsNhFDSnwV8" },
        .local = .{ .path = "../shared" },
        .gone = .{ .url = "https://example.com/gone.tar.gz", .hash = "gone-1.0.0-BBBBBBBBBB" },
    },
}
"#,
        )
        .unwrap();
        let bin = root.join("tools");
        std::fs::create_dir(&bin).unwrap();
        let zig = bin.join("zig");
        std::fs::write(
            &zig,
            format!(
                "#!/bin/sh\ncase \"$1\" in\n  env) printf '%s\\n' '.{{\n    .zig_exe = \"{}\",\n    .std_dir = \"{}\",\n    .global_cache_dir = \"{}\",\n    .version = \"0.16.0\",\n}}' ;;\n  version) echo 0.16.0 ;;\nesac\n",
                zig.display(),
                stdlib.display(),
                cache.display(),
            ),
        )
        .unwrap();
        std::fs::set_permissions(&zig, std::fs::Permissions::from_mode(0o755)).unwrap();
        let mut settings = Settings::default();
        settings.languages.zig.zig = "tools".into();
        let groups = zig_groups(root, root, &settings, &CancellationToken::new());
        let summary: Vec<(&str, &str, Vec<&str>)> = groups
            .iter()
            .map(|g| (g.name.as_str(), g.kind.as_str(), g.roots.iter().map(|r| r.name.as_str()).collect()))
            .collect();
        assert_eq!(
            summary,
            [("Zig 0.16.0", "zig", vec!["stdlib"]), ("Zig packages", "zigPackages", vec!["zap 0.1.0"])]
        );
        let packages = groups.iter().find(|g| g.kind == "zigPackages").unwrap();
        assert_eq!(
            packages.roots[0].path.to_string_lossy(),
            format!("{}!/{hash}", cache.join("p").join(format!("{hash}.tar.gz")).display())
        );
    }
}
