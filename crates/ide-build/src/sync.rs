//! Reading the effective build from Maven / Gradle itself ("Reload" in the tool
//! windows): `mvn help:effective-pom dependency:tree -Dverbose` and `gradle tasks --all`,
//! run in the background with progress and cancellation. Results are cached
//! per project (`maven.json`, `gradle.json` in the cache directory) and merged
//! into the static model by [`crate::load`]; a changed build file marks them stale.

use crate::compile;
use crate::gradle::{self, GradleModel, GradleTask, ReportedProject, parse_reported_projects};
use crate::maven::{self, MavenDependency, MavenModel, MavenPlugin, MavenProject};
use crate::process::{self, Output};
use ide_core::maven_config::MavenConfig;
use ide_core::{CancellationToken, IdeError, IdeResult};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use specta::Type;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::io::{BufRead, BufReader, BufWriter, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::SystemTime;

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SyncProgress {
    pub message: String,
    /// 0..1, or `None` when indeterminate.
    pub fraction: Option<f32>,
    /// One line of the build tool's output; `message` and `fraction` then carry nothing.
    pub line: Option<String>,
    /// The Gradle build this progress is about, as `GradleModel::dir` names it in the published
    /// model; `None` for Maven and sbt.
    pub build: Option<String>,
    /// A change in the state of that build's sync: started, a step, finished.
    pub event: Option<BuildSyncEvent>,
}

impl SyncProgress {
    pub fn step(message: impl Into<String>, fraction: Option<f32>) -> Self {
        Self { message: message.into(), fraction, line: None, build: None, event: None }
    }

    pub fn line(line: impl Into<String>) -> Self {
        Self { message: String::new(), fraction: None, line: Some(line.into()), build: None, event: None }
    }

    pub fn event(event: BuildSyncEvent) -> Self {
        Self { message: String::new(), fraction: None, line: None, build: None, event: Some(event) }
    }
}

/// The sync of one Gradle build, as the Build tool window's Sync tab shows it: when it started,
/// its steps, and how it ended.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase", tag = "kind")]
pub enum BuildSyncEvent {
    /// The build's sync began. `name` is its root project's name.
    #[serde(rename_all = "camelCase")]
    Started { name: String, started_at_ms: u64 },
    /// A step began: waiting for another build, loading the tasks, configuring a project.
    Step { title: String },
    #[serde(rename_all = "camelCase")]
    Finished { duration_ms: u64, outcome: BuildSyncOutcome },
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase", tag = "status")]
pub enum BuildSyncOutcome {
    Succeeded,
    /// At least one failure, in the order the build tool reported them.
    Failed {
        failures: Vec<BuildSyncFailure>,
    },
    Cancelled,
}

/// One failure of a sync: Gradle's `* What went wrong:` section, with its stack trace when Gradle
/// printed one (`--stacktrace`, `org.gradle.logging.stacktrace`).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct BuildSyncFailure {
    /// The innermost cause, one line: "Dependency requires at least JVM runtime version 25. …".
    pub cause: String,
    /// The whole section, then the stack trace.
    pub detail: String,
    /// "Gradle runs on Java 17, but this build needs JDK 25 or newer.", when the failure says so.
    pub hint: Option<String>,
}

/// `program arg arg`, the first line of a sync's output.
fn command_line(program: &str, args: &[String]) -> String {
    std::iter::once(program).chain(args.iter().map(String::as_str)).collect::<Vec<_>>().join(" ")
}

#[derive(Clone, Debug, Default)]
pub struct SyncOptions {
    pub maven_settings: ide_core::settings::MavenSettings,
    /// `-o` / `--offline`.
    pub offline: bool,
    /// Maven profiles (`-P`), `!id` deactivates.
    pub profiles: Vec<String>,
    /// Extra environment (`JAVA_HOME`).
    pub env: BTreeMap<String, String>,
    /// Full version of the JDK running Maven, as used when loading the model.
    pub jdk_version: Option<String>,
    /// Maven launcher replacing the project's `mvnw` / `mvn` (Settings › Maven home).
    pub maven_command: Option<String>,
    /// Resolved Gradle launcher from Settings.
    pub gradle_command: Option<String>,
    /// Maven options before the goals (`-s`, `-Dmaven.repo.local=`).
    pub maven_options: Vec<String>,
    /// The local repository the model is loaded with; the default one when none.
    pub maven_repo: Option<PathBuf>,
    /// The other projects open in the window.
    pub others: std::sync::Arc<maven::OpenParents>,
    /// Use the results a recent sync had for a top-level Maven project with the same inputs,
    /// instead of running Maven on it again.
    pub changed_only: bool,
}

/// Maven classpath order matters. Omitted nodes and their subtrees never reach javac.
fn resolution(tree: &[MavenDependency]) -> u64 {
    use std::hash::{Hash, Hasher};
    fn visit(tree: &[MavenDependency], hash: &mut impl Hasher) {
        for dep in tree.iter().filter(|dep| dep.resolved()) {
            (&dep.group_id, &dep.artifact_id, &dep.version, &dep.kind, &dep.classifier, &dep.scope, dep.optional)
                .hash(hash);
            visit(&dep.children, hash);
        }
    }
    let mut hash = std::hash::DefaultHasher::new();
    visit(tree, &mut hash);
    hash.finish()
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
struct CachedMavenProject {
    key: String,
    #[serde(default)]
    pom: Option<String>,
    plugins: Vec<MavenPlugin>,
    /// Effective direct dependencies, with transitive ones when `dependency:tree` ran.
    dependencies: Vec<MavenDependency>,
}

/// What Maven reported for a top-level project: its effective POM, its modules and the dependency
/// trees of the unlinked ones. The rest as a line of JSON, then the POM as it is (it is too large to
/// hold twice, escaped and not), in a file of [`MAVEN_RESULTS`] named by the [`reactor_inputs`] of
/// the run, for a later sync to use ([`SyncOptions::changed_only`]).
type MavenResult = (String, Vec<CachedMavenProject>, Vec<Vec<MavenDependency>>);

/// A dependency of a Maven project whose POM Maven found nowhere. Maven only warns about it and
/// goes on without the dependency's own dependencies.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct MissingPom {
    /// `groupId:artifactId:version`.
    pub dependency: String,
    /// Names of the projects that use it.
    pub modules: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct CachedMissingPom {
    #[serde(flatten)]
    pom: MissingPom,
    /// Where the local repository keeps the artifact itself, which can be published without a POM.
    file: PathBuf,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
struct MavenCache {
    /// Bumped whenever what the cache holds stops matching what the model would be
    /// built as now (plugin goals read from a descriptor, say): an older cache is
    /// dropped instead of shadowing the model.
    #[serde(default)]
    version: u32,
    hash: String,
    at_ms: f64,
    error: Option<String>,
    projects: Vec<CachedMavenProject>,
    /// By POM, since separate reactors can share coordinates. Absent in older caches.
    #[serde(default)]
    resolutions: Option<BTreeMap<String, u64>>,
    #[serde(default)]
    missing_poms: Vec<CachedMissingPom>,
    /// The trees list omitted occurrences (`-Dverbose`); older caches are reloaded.
    #[serde(default)]
    verbose: bool,
    /// [`MavenModel::jdk_activations`] of the sync; `None` in caches from before they were recorded.
    #[serde(default)]
    jdk_activations: Option<BTreeSet<String>>,
    /// Hash of the `.mvn` option files of the sync; `None` in caches from before they were hashed.
    #[serde(default)]
    option_hash: Option<String>,
    /// The [`MavenResult`]s of the last [`KEPT_SYNCS`] different syncs, the latest first.
    #[serde(default)]
    history: Vec<Vec<String>>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
struct GradleCache {
    hash: String,
    at_ms: f64,
    error: Option<String>,
    tasks: Vec<(String, GradleTask)>,
    /// The projects as Gradle evaluated them; empty in caches from before they were read.
    #[serde(default)]
    projects: Vec<ReportedProject>,
    /// The projects report how their resources are processed; older caches are stale.
    #[serde(default)]
    resources: bool,
    /// The source sets report the `Test` tasks running them; older caches are stale.
    #[serde(default)]
    test_tasks: bool,
    /// The projects report their Android model (an ordinary project has none); older caches are stale.
    #[serde(default)]
    android: bool,
    /// `tasks` has those of included builds; older caches are stale when there is one.
    #[serde(default)]
    included_tasks: bool,
    /// After a failed sync, the Android modules of the last successful one.
    #[serde(default)]
    last_android: Vec<ReportedProject>,
}

/// What the sbt report plugin printed for the last sync of one build.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
struct SbtCache {
    at_ms: f64,
    error: Option<String>,
    #[serde(default)]
    projects: Vec<crate::sbt::ReportedSbtProject>,
    /// The build files as evaluated ([`hash_sbt_files`]); empty in caches written before it.
    #[serde(default)]
    hash: String,
    /// The resolved dependencies of the projects; empty in caches from before they were read.
    #[serde(default)]
    deps: Vec<crate::sbt::ReportedSbtDependencies>,
    /// The projects report their test tasks; older caches are stale.
    #[serde(default)]
    test_tasks: bool,
}

/// Like [`hash_gradle_files`]: a comment or whitespace edit does not make the sync stale.
fn hash_sbt_files(files: &[PathBuf]) -> String {
    hash_contents(files, |f| {
        let text = std::fs::read_to_string(f).unwrap_or_default();
        let script = f.extension().is_some_and(|e| e == "sbt" || e == "scala");
        if script { gradle::script_fingerprint(&text) } else { text }.into_bytes()
    })
}

/// Marks `build` (in `root`) as evaluated, records the test tasks its last sync reported, and
/// whether its build files changed since.
pub fn apply_sbt_cache(root: &Path, cache_dir: &Path, build: &mut crate::sbt::SbtBuild) {
    let Some(cache) = read_cache::<SbtCache>(&crate::sbt::cache_dir(cache_dir, &build.dir), SBT_CACHE) else {
        return;
    };
    build.synced_at = Some(cache.at_ms);
    crate::sbt::merge_test_tasks(build, &cache.projects, root);
    // A successful sync from before the projects reported their test tasks has not seen which
    // task runs a custom configuration's tests, so it offers a reload.
    build.stale = cache.hash != hash_sbt_files(&crate::sbt::build_files(&root.join(&build.dir)))
        || (cache.error.is_none() && !cache.test_tasks);
}

/// The projects of the last sbt sync of `cache_dir`, memoised on the cache file's mtime and
/// length so the UI's root lookups do not re-read it on every call.
pub fn reported_sbt_projects(cache_dir: &Path) -> Arc<Vec<crate::sbt::ReportedSbtProject>> {
    type Memo = HashMap<PathBuf, (Option<SystemTime>, u64, Arc<Vec<crate::sbt::ReportedSbtProject>>)>;
    static MEMO: LazyLock<Mutex<Memo>> = LazyLock::new(Default::default);
    let path = cache_dir.join(SBT_CACHE);
    let Ok(meta) = std::fs::metadata(&path) else {
        MEMO.lock().unwrap_or_else(|e| e.into_inner()).remove(&path);
        return Arc::default();
    };
    let stamp = (meta.modified().ok(), meta.len());
    let mut memo = MEMO.lock().unwrap_or_else(|e| e.into_inner());
    if let Some((modified, len, projects)) = memo.get(&path)
        && (*modified, *len) == stamp
    {
        return projects.clone();
    }
    let projects = Arc::new(read_cache::<SbtCache>(cache_dir, SBT_CACHE).map(|c| c.projects).unwrap_or_default());
    memo.insert(path, (stamp.0, stamp.1, projects.clone()));
    projects
}

/// Merges the external libraries the last sbt sync of each build resolved into the model's
/// projects, so the tool window lists them without running sbt. Projects absent from the cache
/// keep none.
pub fn apply_sbt_dependencies(cache_dir: &Path, builds: &mut [crate::sbt::SbtBuild]) {
    for build in builds.iter_mut() {
        let dir = crate::sbt::cache_dir(cache_dir, &build.dir);
        let Some(cache) = read_cache::<SbtCache>(&dir, SBT_CACHE) else { continue };
        for deps in &cache.deps {
            if let Some(p) = build.projects.iter_mut().find(|p| p.id == deps.id) {
                p.dependencies = deps.dependencies.clone();
            }
        }
    }
}

/// Init script printing every project, its source sets and Java version once configured.
const MODEL_INIT_SCRIPT: &str = include_str!("gradle-model.gradle");

const MAVEN_CACHE: &str = "maven.json";
const MAVEN_CACHE_VERSION: u32 = 1;
const MAVEN_RESULTS: &str = "maven-results";
/// The results of 100 modules take about 5 MB.
const KEPT_SYNCS: usize = 10;

/// The goals that read the effective POM into `effective` and the verbose dependency trees;
/// `repo` is the local repository the build resolves from and `maven` the version of the Maven
/// that runs them, when known. Both goals name their plugin by coordinates: offline, a prefix
/// resolves only from group metadata the repository may lack. The tree uses a pinned
/// `maven-dependency-plugin` whose `-Dverbose` lists the occurrences Maven omitted (conflicts,
/// duplicates; dropped in 3.0, back since 3.2), the newest that `maven` can load; offline it is
/// used only when an earlier sync downloaded it, otherwise the newest compatible version in the
/// local repository is. Offline without a cached compatible 3.x `maven-help-plugin`,
/// `effective-pom` is skipped so `mvn -o` still resolves the dependency tree instead of failing
/// to download the help plugin.
fn maven_sync_goals(
    effective: &Path,
    offline: bool,
    repo: Option<&Path>,
    maven: Option<maven::MavenVersion>,
) -> Vec<String> {
    let version = maven::pinned_plugin("maven-dependency-plugin", maven);
    let jar =
        format!("org/apache/maven/plugins/maven-dependency-plugin/{version}/maven-dependency-plugin-{version}.jar");
    let pinned = !offline || repo.is_some_and(|repo| repo.join(jar).is_file());
    let tree = if pinned {
        format!("org.apache.maven.plugins:maven-dependency-plugin:{version}:tree")
    } else {
        repo.and_then(|repo| maven::newest_local_plugin(repo, "maven-dependency-plugin", 2, maven)).map_or_else(
            || "dependency:tree".to_owned(),
            |v| format!("org.apache.maven.plugins:maven-dependency-plugin:{v}:tree"),
        )
    };
    let has_help =
        !offline || repo.is_some_and(|repo| maven::newest_local_plugin(repo, "maven-help-plugin", 3, maven).is_some());
    let mut goals = Vec::with_capacity(4);
    if has_help {
        goals.push(maven::plugin_goal("help:effective-pom", repo, maven));
        goals.push(format!("-Doutput={}", effective.to_string_lossy()));
    }
    goals.push(tree);
    goals.push("-Dverbose".into());
    goals
}

/// The settings' Maven options for the sync runs: the thread count (`-T`, also
/// `--threads`) is left out, because the sync pins its own `-T1` — its console
/// output is parsed as one stream, which a parallel build interleaves.
fn sync_maven_options(options: &[String]) -> Vec<String> {
    let mut out = Vec::with_capacity(options.len());
    let mut args = options.iter();
    while let Some(arg) = args.next() {
        if arg == "-T" || arg == "--threads" {
            args.next(); // the count itself
        } else if (arg.starts_with("-T") && arg.len() > 2) || arg.starts_with("--threads=") {
            // `--threads=4` / `-T4`: the count is part of the argument.
        } else {
            out.push(arg.clone());
        }
    }
    out
}
const GRADLE_CACHE: &str = "gradle.json";
const SBT_CACHE: &str = "sbt.json";
const MAVEN_PROFILES: &str = "maven-profiles.json";
const MAVEN_OFFLINE: &str = "maven-offline.json";

/// The Maven profiles (`-P` entries, `!id` deactivates) the project was last synced
/// with: what the IDE resolves it with besides `mvn` (the Java language server, Build Project).
pub fn maven_profiles(cache_dir: &Path) -> Vec<String> {
    read_cache(cache_dir, MAVEN_PROFILES).unwrap_or_default()
}

/// Records the profiles of a sync for [`maven_profiles`]; `true` when they changed.
pub fn save_maven_profiles(cache_dir: &Path, profiles: &[String]) -> IdeResult<bool> {
    save_if_changed(cache_dir, MAVEN_PROFILES, &profiles.to_vec())
}

/// Whether the project was last synced offline (`-o`): the Java language server and IDE-driven
/// Maven builds then resolve it offline too.
pub fn maven_offline(cache_dir: &Path) -> bool {
    read_cache(cache_dir, MAVEN_OFFLINE).unwrap_or(false)
}

/// Records the offline mode of a sync for [`maven_offline`]; `true` when it changed.
pub fn save_maven_offline(cache_dir: &Path, offline: bool) -> IdeResult<bool> {
    save_if_changed(cache_dir, MAVEN_OFFLINE, &offline)
}

fn save_if_changed<T: Serialize + DeserializeOwned + PartialEq + Default>(
    dir: &Path,
    name: &str,
    value: &T,
) -> IdeResult<bool> {
    if read_cache::<T>(dir, name).unwrap_or_default() == *value {
        return Ok(false);
    }
    std::fs::create_dir_all(dir)?;
    let json = serde_json::to_vec(value).map_err(|e| IdeError::internal(e.to_string()))?;
    std::fs::write(dir.join(name), json)?;
    Ok(true)
}

pub(crate) fn read_cache<T: DeserializeOwned>(dir: &Path, name: &str) -> Option<T> {
    serde_json::from_slice(&std::fs::read(dir.join(name)).ok()?).ok()
}

pub(crate) fn write_cache<T: Serialize>(dir: &Path, name: &str, value: &T) -> IdeResult<()> {
    std::fs::create_dir_all(dir)?;
    let json = serde_json::to_vec(value).map_err(|e| IdeError::internal(e.to_string()))?;
    let tmp = dir.join(format!("{name}.tmp"));
    std::fs::write(&tmp, json)?;
    ide_core::replace::rename_over(&tmp, &dir.join(name))?;
    Ok(())
}

fn read_result(file: &Path) -> Option<MavenResult> {
    let mut text = BufReader::new(flate2::read::GzDecoder::new(std::fs::File::open(file).ok()?));
    let mut json = Vec::new();
    text.read_until(b'\n', &mut json).ok()?;
    let (projects, unlinked) = serde_json::from_slice(&json).ok()?;
    drop(json);
    let mut effective_pom = String::new();
    text.read_to_string(&mut effective_pom).ok()?;
    Some((effective_pom, projects, unlinked))
}

/// Compressed: the effective POM of 100 modules is about 50 MB.
fn pack_result(
    effective_pom: &str,
    projects: &[CachedMavenProject],
    unlinked: &[Vec<MavenDependency>],
) -> std::io::Result<Vec<u8>> {
    let gz = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
    let mut out = BufWriter::new(gz);
    serde_json::to_writer(&mut out, &(projects, unlinked))?;
    out.write_all(b"\n")?;
    out.write_all(effective_pom.as_bytes())?;
    out.into_inner().map_err(std::io::IntoInnerError::into_error)?.finish()
}

fn write_result(file: &Path, packed: &[u8]) -> std::io::Result<()> {
    let tmp = file.with_extension("tmp");
    std::fs::write(&tmp, packed)?;
    ide_core::replace::rename_over(&tmp, file)
}

/// FNV-1a over the paths and contents of `files` (missing files count as empty).
fn hash_files(files: &[PathBuf]) -> String {
    hash_contents(files, |f| std::fs::read(f).unwrap_or_default())
}

/// Identifies the scripts run with Isolated Projects kept: a build they failed on is tried again with newer ones.
fn isolated_scripts_key() -> String {
    let text = format!("{MODEL_INIT_SCRIPT}{}", gradle::CANONICAL_PATHS_SCRIPT);
    let hash = text.bytes().fold(0xcbf29ce484222325u64, |h, b| (h ^ u64::from(b)).wrapping_mul(0x100000001b3));
    format!("{hash:016x}")
}

/// Written by a sync that failed with Isolated Projects kept: the scripts and the build files' hash.
const ISOLATED_FAILED: &str = "isolated-failed";

/// Hashes the build files of the projects `projects` (a sync's report) adds to the build's settings,
/// whatever model the caller loaded: the writing sync, the next sync and the probe see the same set.
fn isolated_failed_stamp(root: &Path, dir: &str, projects: &[ReportedProject]) -> Option<String> {
    let mut model = gradle::load_build(root, Path::new(dir))?;
    gradle::merge_reported_projects(root, &mut model, projects);
    Some(format!("{} {}", isolated_scripts_key(), hash_gradle_files(&gradle::build_files(root, &model))))
}

/// Whether the last sync of this build failed with Isolated Projects kept and its build files haven't
/// changed since: the sync and the classpath probe then go straight to today's arguments.
pub(crate) fn isolated_projects_failed(root: &Path, cache: &Path, model: &GradleModel) -> bool {
    let cache = gradle::cache_dir(cache, &model.dir);
    std::fs::read_to_string(cache.join(ISOLATED_FAILED))
        .is_ok_and(|stamp| Some(stamp) == isolated_failed_stamp(root, &model.dir, &reported_gradle_projects(&cache)))
}

/// Like IDEA's auto-import CRC: editing a comment or reformatting a build script
/// does not make the last sync stale.
pub(crate) fn hash_gradle_files(files: &[PathBuf]) -> String {
    hash_contents(files, |f| {
        let text = std::fs::read_to_string(f).unwrap_or_default();
        let script = f.extension().is_some_and(|e| e == "gradle" || e == "kts");
        if script { gradle::script_fingerprint(&text) } else { text }.into_bytes()
    })
}

fn hash_contents(files: &[PathBuf], read: impl Fn(&Path) -> Vec<u8>) -> String {
    hash_parts(files.iter().flat_map(|f| [f.to_string_lossy().into_owned().into_bytes(), read(f)]))
}

fn hash_parts(parts: impl IntoIterator<Item = Vec<u8>>) -> String {
    let mut h: u64 = 0xcbf29ce484222325;
    for part in parts {
        for b in part.iter().chain(&[0]) {
            h ^= u64::from(*b);
            h = h.wrapping_mul(0x100000001b3);
        }
    }
    format!("{h:016x}")
}

/// Where the `settings.xml` of the Maven installation of `program` can be.
fn installed_settings(program: &Path) -> Vec<PathBuf> {
    let home = ide_core::canonicalize(program).ok().and_then(|p| Some(p.parent()?.parent()?.to_path_buf()));
    home.iter().flat_map(|home| ["conf", "libexec/conf"].map(|c| home.join(c).join("settings.xml"))).collect()
}

/// The local repository of the Maven run `command` in `dir`, as Maven chooses it. `None` when that
/// can't be told.
fn run_repository(root: &Path, dir: &Path, command: &str, options: &SyncOptions) -> Option<PathBuf> {
    let home = dirs::home_dir()?;
    let var =
        |name: &str| options.env.get(name).map(Into::into).or_else(|| ide_core::process::host_var_os_in(dir, name));
    let config = MavenConfig::file(dir);
    let files = [&config, &config.with_file_name("jvm.config")].map(|f| std::fs::read_to_string(f).unwrap_or_default());
    let [opts, args] = ["MAVEN_OPTS", "MAVEN_ARGS"].map(|v| var(v).unwrap_or_default().to_string_lossy().into_owned());
    let written = [files.join("\n"), opts, args.clone()].join("\n");
    // `maven.repo.local.tail` and `.head` add a repository.
    if written.contains("maven.repo.local.") {
        return None;
    }
    if let Some(repo) = options.maven_options.iter().find_map(|a| a.strip_prefix("-Dmaven.repo.local=")) {
        return Some(PathBuf::from(repo));
    }
    if let Some(repo) = MavenConfig::local_repository_in(dir, &home, var) {
        return Some(repo);
    }
    let has = |text: &str, names: [&str; 2]| text.split_whitespace().any(|w| names.iter().any(|n| w.starts_with(n)));
    if written.contains("maven.repo.local")
        || has(&written, ["-gs", "--global-settings"])
        || has(&args, ["-s", "--settings"])
    {
        return None;
    }
    // A relative file in Settings is in the folder that is open.
    let base = if options.maven_settings.user_settings.trim().is_empty() { dir } else { root };
    let mut settings = Vec::from_iter(maven::user_settings_file(base, &options.maven_settings));
    settings.extend(installed_settings(&process::program_path(command, &options.env, dir)));
    let named = settings.iter().find_map(|file| maven::local_repository_of(file));
    Some(named.unwrap_or_else(|| home.join(".m2/repository")))
}

/// The reactor of `top` as it is now, and the hash of what the Maven run `command args` on it
/// starts from, resolving from `repo`. The reason when that can't be told, so the project always runs.
fn reactor_inputs(
    root: &Path,
    top: &MavenProject,
    own: &[&MavenProject],
    unlinked: &maven::UnlinkedProjects,
    (command, args, repo): (&str, &[String], Option<&Path>),
    options: &SyncOptions,
    activation: &maven::ProfileActivation,
) -> Result<(maven::Reactor, String), &'static str> {
    let dir = root.join(&top.dir);
    let config = MavenConfig::file(&dir);
    let own_settings = MavenConfig::user_settings_in(&dir);
    let written =
        [&config, &config.with_file_name("jvm.config")].map(|f| std::fs::read_to_string(f).unwrap_or_default());
    let written = written.join("\n");
    let has =
        |text: &str, options: [&str; 2]| text.split_whitespace().any(|w| options.iter().any(|o| w.starts_with(o)));
    let inherited: BTreeMap<_, _> =
        ide_core::process::host_vars_in(&dir).chain(ide_core::process::shell_env_in(&dir)).collect();
    let env = |name: &str| {
        let inherited =
            || inherited.iter().find(|(key, _)| key.eq_ignore_ascii_case(name)).map(|(_, value)| value.clone());
        options.env.get(name).map(Into::into).or_else(inherited)
    };
    let program = process::program_path(command, &options.env, &dir);
    let installed = installed_settings(&program);
    let mut settings = installed.clone();
    // A project with a `.mvn` of its own doesn't read the one of the folder.
    settings.extend([root, &dir].iter().filter_map(|dir| maven::user_settings_file(dir, &options.maven_settings)));
    settings.extend(own_settings.clone());
    // On the command line this option wins; `maven.repo.local.tail` and `.head` add a repository to it.
    let named = ide_core::maven_config::local_repository_option(&options.maven_options).is_some();
    let unknown = if named { "maven.repo.local." } else { "maven.repo.local" };
    // A repository of its own is not the one the model is read with, and Maven versions differ in
    // how they split the options and what a relative path starts from.
    if written.contains("maven.repo.local")
        || own_settings.as_deref().and_then(maven::local_repository_of).is_some()
        || has(&written, ["-gs", "--global-settings"])
        || has(&written, ["-s", "--settings"]) && (own_settings.is_none() || !config.starts_with(&dir))
    {
        return Err("the options in .mvn choose the local repository or the settings");
    }
    let real = |path: &Path| ide_core::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    // Whichever settings.xml wins, Maven uses this repository when they name the same one.
    if !named
        && installed
            .iter()
            .filter_map(|file| maven::local_repository_of(file))
            .any(|other| repo.is_none_or(|repo| real(&other) != real(repo)))
    {
        return Err("the settings.xml of the Maven installation names another local repository");
    }
    // The model expands variables with the environment of the IDE.
    let mut texts = settings.iter().filter(|_| !named).filter_map(|file| maven::local_repository_text(file));
    if texts.any(|text| {
        let mut names = text.split("${env.").skip(1).filter_map(|rest| Some(rest.split_once('}')?.0));
        names.any(|name| env(name) != std::env::var_os(name))
    }) {
        return Err("Maven's environment gives another value to a variable in the local repository of a settings.xml");
    }
    let args_in_env: std::ffi::OsString = env("MAVEN_ARGS").unwrap_or_default();
    let args_in_env = args_in_env.to_string_lossy();
    if has(&args_in_env, ["-s", "--settings"]) || has(&args_in_env, ["-gs", "--global-settings"]) {
        return Err("MAVEN_ARGS names a settings.xml");
    }
    if ["MAVEN_OPTS", "MAVEN_ARGS", "JAVA_TOOL_OPTIONS", "JDK_JAVA_OPTIONS"]
        .iter()
        .filter_map(|name| env(name))
        .any(|options: std::ffi::OsString| options.to_string_lossy().contains(unknown))
    {
        return Err("the options in the environment name a local repository");
    }
    if settings.iter().any(|file| maven::settings_check_files(file)) {
        return Err("a file turns on a profile of a settings.xml, or it can't be read");
    }
    let mut reactor = maven::read_reactor(root, repo.map(Path::to_path_buf), activation, root.join(&top.pom))?;
    // A linked POM can go by another path in the model.
    if !own.iter().all(|p| reactor.projects.iter().any(|read| read.pom == p.pom)) {
        return Err("a module is listed under another path");
    }
    reactor.files.extend(settings);
    // One that is missing can appear while Maven starts.
    reactor.files.extend(["jvm.config", "extensions.xml"].map(|name| config.with_file_name(name)));
    reactor.files.extend([program.clone(), config]);
    // An update of the JDK in place.
    reactor.files.extend(env("JAVA_HOME").map(|home| Path::new(&home).join("release")));
    let args: Vec<_> = args.iter().filter(|a| !a.starts_with("-Doutput=")).collect();
    let shown: Vec<_> = reactor.projects.iter().map(|p| (p.key(), &p.pom, unlinked.contains(&p.pom))).collect();
    let run = (&program, maven::maven_version(command), &options.jdk_version, args, &options.env, inherited);
    let rest = format!("{run:?} {shown:?} {:?}", reactor.conditions);
    let hash = hash_parts([hash_files(&reactor.files).into_bytes(), rest.into_bytes()]);
    Ok((reactor, hash))
}

/// The dependencies in `trees` that are not `own` projects of the run, so come from the repositories.
fn external_dependencies<'a>(
    trees: impl Iterator<Item = &'a Vec<MavenDependency>>,
    own: &[MavenProject],
) -> Vec<&'a MavenDependency> {
    let mut pending: Vec<_> = trees.flatten().collect();
    let mut external = Vec::new();
    while let Some(dep) = pending.pop() {
        pending.extend(&dep.children);
        if !own.iter().any(|p| {
            p.group_id == dep.group_id && p.artifact_id == dep.artifact_id && Some(&p.version) == dep.version.as_ref()
        }) {
            external.push(dep);
        }
    }
    external
}

/// Whether `dep` can be installed again without a change here: a SNAPSHOT, or a project of `folder`.
fn can_move(dep: &MavenDependency, folder: &[MavenProject]) -> bool {
    dep.version.as_ref().is_none_or(|v| v.ends_with("SNAPSHOT"))
        || folder.iter().any(|p| p.group_id == dep.group_id && p.artifact_id == dep.artifact_id)
}

/// Checks that a later sync can use the results of a run that printed `text` and `trees`, or says why not.
fn check_run(
    reactor: &maven::Reactor,
    trees: &[(String, Vec<MavenDependency>)],
    text: &str,
    folder: &[MavenProject],
) -> Result<(), String> {
    let expected: HashSet<String> = reactor.projects.iter().map(MavenProject::key).collect();
    let lines: HashSet<&str> = text.lines().map(str::trim_end).collect();
    if expected.len() != reactor.projects.len() {
        return Err("two modules have the same group and artifact".into());
    }
    if expected != trees.iter().map(|(key, _)| key.clone()).collect()
        || !reactor
            .projects
            .iter()
            .all(|p| lines.contains(&*format!("[INFO] {}:{}:{}", p.key(), p.packaging, p.version)))
    {
        return Err("Maven reports other modules or versions than the POMs have".into());
    }
    let external = external_dependencies(trees.iter().map(|(_, tree)| tree), &reactor.projects);
    if let Some(dep) = external.into_iter().find(|dep| can_move(dep, folder)) {
        return Err(format!("{} can change without a change in the project", coordinates(dep)));
    }
    // Maven goes on without the dependencies of a POM it can't read.
    match pom_warning(text) {
        Some(warning) => {
            Err(format!("the POM of {} is missing or invalid", warning.split(" is ").next().unwrap_or(warning)))
        }
        None => Ok(()),
    }
}

/// Maven can exit successfully with an incomplete transitive graph.
fn pom_warning(text: &str) -> Option<&str> {
    text.lines().find_map(|line| line.strip_prefix("[WARNING] The POM for "))
}

/// The dependencies the projects in `trees` use whose POM a run that printed `text` didn't find.
/// `name` names a project by its key, `None` for one that is left out. Maven notes a failed lookup in
/// the local repository it uses: without that note `repo` can be another one, and the artifact can be
/// in the one it used.
fn missing_poms(
    text: &str,
    trees: &[(String, Vec<MavenDependency>)],
    repo: &Path,
    name: impl Fn(&str) -> Option<String>,
) -> Vec<CachedMissingPom> {
    // `[WARNING] The POM for g:a:jar:1 is missing, no dependency information available`
    let warned: HashSet<String> = text
        .lines()
        .filter_map(|line| line.strip_prefix("[WARNING] The POM for ")?.split_once(" is missing"))
        .filter_map(|(artifact, _)| {
            let (group, rest) = artifact.split_once(':')?;
            Some(format!("{group}:{}:{}", rest.split(':').next()?, rest.rsplit(':').next()?))
        })
        .collect();
    let mut missing: Vec<CachedMissingPom> = Vec::new();
    if warned.is_empty() {
        return missing;
    }
    let file = |dep: &MavenDependency, kind: &str, classifier: Option<&str>| {
        maven::artifact_file(repo, &dep.group_id, &dep.artifact_id, dep.version.as_deref()?, kind, classifier)
    };
    for (key, tree) in trees {
        let Some(module) = name(key) else { continue };
        let mut pending: Vec<_> = tree.iter().rev().collect();
        while let Some(dep) = pending.pop() {
            pending.extend(dep.children.iter().rev());
            let dependency = coordinates(dep);
            if !dep.resolved() || !warned.contains(&dependency) {
                continue;
            }
            if !file(dep, "pom.lastUpdated", None).is_some_and(|note| note.is_file()) {
                continue;
            }
            let Some(file) = file(dep, &dep.kind, dep.classifier.as_deref()) else { continue };
            // Artifacts of one POM (`jar`, `tests`) are downloaded one by one.
            if let Some(known) = missing.iter_mut().find(|m| m.pom.dependency == dependency && m.file == file) {
                if !known.pom.modules.contains(&module) {
                    known.pom.modules.push(module.clone());
                }
                continue;
            }
            missing.push(CachedMissingPom { pom: MissingPom { dependency, modules: vec![module.clone()] }, file });
        }
    }
    missing
}

/// Leaves out the missing POMs of the model's own projects: one that was never installed is read
/// from its sources. A version with an unknown `${…}` can be any.
pub fn drop_own_missing_poms(model: &mut MavenModel) {
    let projects = &model.projects;
    model.missing_poms.retain(|missing| {
        !projects.iter().any(|p| {
            missing
                .dependency
                .rsplit_once(':')
                .is_some_and(|(key, version)| key == p.key() && (version == p.version || p.version.contains("${")))
        })
    });
}

/// `text` without the user names and passwords of its URLs.
fn without_credentials(text: &str) -> String {
    let mut parts = text.split("://");
    let mut out = parts.next().unwrap_or_default().to_owned();
    for part in parts {
        let url = part.split(|c: char| c.is_whitespace()).next().unwrap_or_default();
        out.push_str("://");
        out.push_str(&part[url.rfind('@').map_or(0, |at| at + 1)..]);
    }
    out
}

fn coordinates(dep: &MavenDependency) -> String {
    format!("{}:{}:{}", dep.group_id, dep.artifact_id, dep.version.as_deref().unwrap_or("?"))
}

fn now_ms() -> f64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0.0, |d| d.as_millis() as f64)
}

/// Merges the cached effective build into `model`.
pub fn apply_maven_cache(root: &Path, cache_dir: &Path, model: &mut MavenModel) {
    let Some(cache) = read_cache::<MavenCache>(cache_dir, MAVEN_CACHE) else { return };
    if cache.version != MAVEN_CACHE_VERSION {
        return; // built by an older IDE: what it holds no longer matches the model
    }
    model.synced_at = Some(cache.at_ms);
    model.sync_error = cache.error.as_deref().map(without_credentials);
    // Checked now: the Java language server can have downloaded the artifact since.
    model.missing_poms = cache.missing_poms.into_iter().filter(|m| !m.file.is_file()).map(|m| m.pom).collect();
    drop_own_missing_poms(model);
    // Keep an older cache usable, but include it in the next workspace reload until options are hashed.
    model.untracked_inputs |= cache.option_hash.is_none();
    // Another JDK can switch profiles of the same build files.
    let changed = cache.hash != hash_files(&maven::build_files(root, model))
        || cache.jdk_activations.is_some_and(|jdks| jdks != model.jdk_activations)
        || cache.option_hash.is_some_and(|hash| hash != hash_files(&model.option_files));
    model.stale = !cache.verbose || changed;
    // A cache older than the current build files: its effective-POM plugins and
    // resolved dependencies would hide what the POMs declare now (a just added
    // dependency never appears). The static parse stays until Reload.
    if changed {
        return;
    }
    for p in &mut model.projects {
        let key = p.key();
        // Failed reactors may have no displayed projects at all. Keep their last good digest.
        p.resolution = cache.resolutions.as_ref().and_then(|saved| saved.get(&p.pom).copied());
        if let Some(c) = cache.projects.iter().find(|c| c.key == key && c.pom.as_ref().is_none_or(|pom| pom == &p.pom))
        {
            if !c.plugins.is_empty() {
                p.plugins = c.plugins.clone();
            }
            if cache.resolutions.is_none() && cache.verbose && cache.error.is_none() {
                p.resolution = Some(resolution(&c.dependencies));
            }
            p.dependencies = c.dependencies.clone();
        }
    }
}

/// The projects of the last Gradle sync; after a failed one, the Android modules of the last
/// successful sync, so their variants, devices and source roots stay available.
/// Parsed once per change of the cache file (modification time and size): content and source
/// roots are read on hot paths (every references search, Find in Files, repository scans).
pub fn reported_gradle_projects(cache_dir: &Path) -> Arc<Vec<ReportedProject>> {
    reported_gradle_cache(cache_dir).0
}

/// What the last Gradle sync of a build says of its Android modules: `Some(true)` when it reported
/// one (or a failed sync kept one), `Some(false)` when a successful sync that read the Android
/// model reported none, `None` when it can't tell (no sync, a failed first one, an older cache).
pub fn reported_android(cache_dir: &Path) -> Option<bool> {
    let (projects, model_read) = reported_gradle_cache(cache_dir);
    if projects.iter().any(|p| p.android.is_some()) { Some(true) } else { model_read.then_some(false) }
}

/// The reported projects, and whether a successful sync that read the Android model reported them.
fn reported_gradle_cache(cache_dir: &Path) -> (Arc<Vec<ReportedProject>>, bool) {
    type Memo = HashMap<PathBuf, (Option<SystemTime>, u64, Arc<Vec<ReportedProject>>, bool)>;
    static MEMO: LazyLock<Mutex<Memo>> = LazyLock::new(Default::default);
    let path = cache_dir.join(GRADLE_CACHE);
    let Ok(meta) = std::fs::metadata(&path) else {
        MEMO.lock().unwrap_or_else(|e| e.into_inner()).remove(&path);
        return (Arc::default(), false);
    };
    let stamp = (meta.modified().ok(), meta.len());
    let mut memo = MEMO.lock().unwrap_or_else(|e| e.into_inner());
    if let Some((modified, len, projects, model_read)) = memo.get(&path)
        && (*modified, *len) == stamp
    {
        return (projects.clone(), *model_read);
    }
    let (projects, model_read) = read_cache::<GradleCache>(cache_dir, GRADLE_CACHE).map_or_else(
        || (Vec::new(), false),
        |c| {
            if c.projects.is_empty() { (c.last_android, false) } else { (c.projects, c.android && c.error.is_none()) }
        },
    );
    let projects = Arc::new(projects);
    memo.insert(path, (stamp.0, stamp.1, projects.clone(), model_read));
    (projects, model_read)
}

/// Merges the cached task list into `model`.
pub fn apply_gradle_cache(root: &Path, cache_dir: &Path, model: &mut GradleModel) {
    let Some(cache) = read_cache::<GradleCache>(cache_dir, GRADLE_CACHE) else { return };
    gradle::merge_reported_projects(root, model, &cache.projects);
    gradle::restore_projects(root, model, &cache.last_android);
    if !cache.tasks.is_empty() {
        for p in &mut model.projects {
            let tasks: Vec<GradleTask> =
                cache.tasks.iter().filter(|(path, _)| *path == p.path).map(|(_, t)| t.clone()).collect();
            if !tasks.is_empty() {
                p.tasks = tasks;
            }
        }
    }
    // A successful sync from before projects were cached has not seen computed includes,
    // nor, before resources were read, which launches need Gradle to process them, nor, before
    // test tasks were read, which task runs the tests of a test suite, nor, before the Android
    // model was read, the Android modules and their build variants (asked of Android builds only:
    // every other one would offer a reload it doesn't need), nor, before their unit test tasks
    // were read, which variants have unit tests, nor, before they were read, the tasks of included builds.
    let no_unit_test_tasks =
        |p: &ReportedProject| p.android.as_ref().is_some_and(|android| android.unit_test_tasks.is_none());
    let has_included_tasks = |p: &ReportedProject| p.build.as_ref().is_some_and(|b| !b.ends_with(":buildSrc"));
    let outdated = cache.error.is_none()
        && (cache.projects.is_empty()
            || !cache.resources
            || !cache.test_tasks
            || (!cache.android && crate::android::build_names_android_plugin(&root.join(&model.dir)))
            || (!cache.included_tasks && cache.projects.iter().any(has_included_tasks))
            || cache.projects.iter().any(no_unit_test_tasks));
    model.synced_at = Some(cache.at_ms);
    model.sync_error = cache.error;
    model.stale = outdated || cache.hash != hash_gradle_files(&gradle::build_files(root, model));
}

// ---------------------------------------------------------------- processes

fn run(
    program: &str,
    args: &[String],
    cwd: &Path,
    env: &BTreeMap<String, String>,
    cancel: &CancellationToken,
    mut on_line: impl FnMut(&str),
) -> IdeResult<Output> {
    process::run(program, args, cwd, env, cancel, |_, line| on_line(line))
}

/// Gradle's per-task and per-project lifecycle lines: shown in the sync log, but not parsed or
/// summarized (`error_summary` takes `> ` lines for the causes of a failure).
fn without_gradle_progress(text: &str) -> String {
    let progress =
        |l: &str| ["> Task ", "> Configure project", "> Transform ", "> Resolve "].iter().any(|p| l.starts_with(p));
    let mut out = String::with_capacity(text.len());
    for line in text.split_inclusive('\n').filter(|l| !progress(l)) {
        out.push_str(line);
    }
    out
}

/// What a sync records when a *successful* child run's output was truncated: parsing a
/// truncated listing would silently produce an incomplete model, so it is surfaced, not hidden.
pub(crate) fn truncation_note(out: &Output) -> Option<String> {
    out.truncated.then(|| {
        format!(
            "the build printed more than the retained {} MiB of output; the model may be incomplete",
            crate::process::MAX_TEXT_BYTES / (1024 * 1024)
        )
    })
}

/// The first error line of a failed build's console text.
pub(crate) fn error_headline(text: String) -> String {
    let summary = error_summary(&Output { success: false, text, truncated: false });
    summary.lines().next().unwrap_or_default().to_owned()
}

/// The first error lines of a failed build, for the tool window.
pub(crate) fn error_summary(output: &Output) -> String {
    let text = &output.text;
    // The JVM's "could not find or load main class" (localized) when `gradlew` has no jar.
    if text.contains("org.gradle.wrapper.GradleWrapperMain") {
        return "gradle/wrapper/gradle-wrapper.jar is missing (often excluded by a `*.jar` rule in .gitignore). \
                Restore it, run `gradle wrapper` with an installed Gradle, or choose Distribution: Local installation \
                in Settings › Build, Execution, Deployment › Gradle."
            .to_owned();
    }
    // sbt's compiler errors of a build definition (`/p/build.sbt:106: error: not found: value x`),
    // printed without an `[error]` prefix; the `[error]` lines after them only say `EvalException`.
    let definition: Vec<&str> =
        text.lines().map(str::trim).filter(|l| l.contains(".sbt:") && l.contains(": error: ")).take(4).collect();
    if !definition.is_empty() {
        let mut summary = definition.join("\n");
        if output.truncated {
            summary.push_str("\n[the build printed more than the retained output; this summary may miss lines]");
        }
        return summary;
    }
    // Prioritize concrete compiler diagnostics (kotlinc `e: `, javac `: error: `) ahead of
    // Gradle task banners so the actionable reason is always shown first.
    let mut prioritized: Vec<&str> = Vec::new();
    for raw in text.lines() {
        let l = raw.trim();
        if (l.starts_with("e: ") || l.contains(": error: ") || l.starts_with("error: ")) && !prioritized.contains(&l) {
            prioritized.push(l);
            if prioritized.len() >= 12 {
                break;
            }
        }
    }
    if !prioritized.is_empty() {
        let mut summary = prioritized.join("\n");
        if output.truncated {
            summary.push_str("\n[the build printed more than the retained output; this summary may miss lines]");
        }
        return summary;
    }
    if let Some(mut summary) = gradle_failure(text) {
        if output.truncated {
            summary.push_str("\n[the build printed more than the retained output; this summary may miss lines]");
        }
        return summary;
    }
    let mut general: Vec<&str> = Vec::new();
    // Maven's line naming the POM that the next errors are about; the errors lead.
    let mut project = None;
    for raw in text.lines() {
        let trimmed = raw.trim_start();
        let is_gradle_progress = trimmed.starts_with("> Task ")
            || trimmed.starts_with("> Configure project")
            || trimmed.starts_with("> Transform ")
            || trimmed.starts_with("> Resolve ");
        let keep = trimmed.starts_with("[ERROR]")
            || trimmed.starts_with("[error]")
            || trimmed.starts_with("FAILURE:")
            || trimmed.starts_with("* What went wrong")
            || trimmed.starts_with("Caused by:")
            || (trimmed.starts_with("> ") && !is_gradle_progress);
        if !keep {
            continue;
        }
        let mut cleaned = trimmed.strip_prefix("[error]").unwrap_or(trimmed).trim();
        // Maven repeats the mark on the errors of a POM it can't read.
        while let Some(rest) = cleaned.strip_prefix("[ERROR]") {
            cleaned = rest.trim();
        }
        if cleaned.is_empty()
            || cleaned.starts_with("Re-run Maven")
            || cleaned.starts_with("To see the full stack trace")
            // Maven's reactor summary and its links; the errors are between them.
            || cleaned == "BUILD FAILURE"
            || (cleaned.contains(" FAILURE [") && cleaned.contains("..."))
            || cleaned.starts_with("For more information about the errors")
            || cleaned.starts_with("-> [Help ")
            || cleaned.starts_with("[Help ")
            // Headings of the errors in the POMs.
            || cleaned.starts_with("Some problems were encountered while processing the POMs")
            || (cleaned.starts_with("The build could not read ") && cleaned.contains(" project"))
            // sbt's interactive retry prompt when project loading fails.
            || cleaned.starts_with("(r)etry")
        {
            continue;
        }
        if cleaned.starts_with("The project ") && (cleaned.ends_with(" error") || cleaned.ends_with(" errors")) {
            general.extend(project.replace(cleaned));
            continue;
        }
        if !general.contains(&cleaned) {
            general.push(cleaned);
            general.extend(project.take());
            if general.len() >= 20 {
                break;
            }
        }
    }
    general.extend(project);
    let mut summary = if general.is_empty() {
        text.lines().rev().find(|l| !l.trim().is_empty()).unwrap_or("the build failed").trim().to_owned()
    } else {
        general.join("\n")
    };
    if output.truncated {
        summary.push_str("\n[the build printed more than the retained output; this summary may miss lines]");
    }
    summary
}

/// Lines of one `* What went wrong:` section kept in a summary; the rest is in the sync log.
const FAILURE_LINES: usize = 12;

/// A `* What went wrong:` section of Gradle's report, and the `* Exception is:` stack trace that
/// follows it, if any.
struct GradleSection<'a> {
    lines: Vec<&'a str>,
    trace: Vec<&'a str>,
}

impl GradleSection<'_> {
    /// Gradle nests each cause under the one it explains (`> Could not resolve all artifacts …` /
    /// `   > Could not resolve x` / `      > Dependency requires …`), so the last `> ` line is the
    /// root cause.
    fn cause(&self) -> &str {
        self.lines.iter().rev().find_map(|l| l.trim_start().strip_prefix("> ")).unwrap_or_else(|| self.lines[0].trim())
    }
}

fn gradle_sections(text: &str) -> Vec<GradleSection<'_>> {
    let mut sections: Vec<GradleSection> = Vec::new();
    // Into the last section's lines, or its stack trace.
    let mut into: Option<bool> = None;
    for line in text.lines() {
        let trimmed = line.trim();
        if trimmed == "* What went wrong:" {
            sections.push(GradleSection { lines: Vec::new(), trace: Vec::new() });
            into = Some(false);
            continue;
        }
        if trimmed == "* Exception is:" && !sections.is_empty() {
            into = Some(true);
            continue;
        }
        let (Some(trace), Some(section)) = (into, sections.last_mut()) else { continue };
        // `* Try:`, `BUILD FAILED`, and with several failures `2: Task failed …` after a row of `=`.
        let numbered =
            trimmed.split_once(": ").is_some_and(|(n, _)| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()));
        if trimmed.starts_with("* ") || trimmed.starts_with("BUILD FAILED") || trimmed.starts_with("====") || numbered {
            into = None;
        } else if !trimmed.is_empty() {
            if trace { &mut section.trace } else { &mut section.lines }.push(line.trim_end());
        }
    }
    sections.retain(|s| !s.lines.is_empty());
    sections
}

/// The failures of a Gradle run, one per `* What went wrong:` section; a JVM that is too old is
/// told on the first one, or on the one that names the versions.
pub(crate) fn gradle_failures(text: &str) -> Vec<BuildSyncFailure> {
    let sections = gradle_sections(text);
    let mut hint_given = false;
    let mut failures: Vec<BuildSyncFailure> = sections
        .iter()
        .map(|section| {
            let mut detail = section.lines.join("\n");
            if !section.trace.is_empty() {
                detail.push_str("\n\n");
                detail.push_str(&section.trace.join("\n"));
            }
            let hint = gradle_jvm_hint(&detail);
            hint_given |= hint.is_some();
            BuildSyncFailure { cause: section.cause().to_owned(), detail, hint }
        })
        .collect();
    // Gradle's own advice (`Run this build using a Java 25 or newer JVM.`) is under `* Try:`.
    if !hint_given && let Some(first) = failures.first_mut() {
        first.hint = gradle_jvm_hint(text);
    }
    failures
}

/// The failures of a sync whose build tool failed: Gradle's sections, else the summary as one.
fn sync_failures(output: &Output) -> Vec<BuildSyncFailure> {
    let failures = gradle_failures(&output.text);
    if !failures.is_empty() {
        return failures;
    }
    let detail = error_summary(output);
    let cause = detail.lines().next().unwrap_or_default().to_owned();
    vec![BuildSyncFailure { cause, detail, hint: None }]
}

/// Gradle's `* What went wrong:` sections, root cause first; the section follows it for context.
/// A build that needs a newer JVM than Gradle runs on says so first, in the words the IDE's JDK
/// actions read ("needs JDK 25 or newer").
fn gradle_failure(text: &str) -> Option<String> {
    let sections = gradle_sections(text);
    let failures = gradle_failures(text);
    let first = failures.first()?;
    let mut summary = String::new();
    if let Some(hint) = failures.iter().find_map(|f| f.hint.as_deref()) {
        summary.push_str(hint);
        summary.push('\n');
    }
    summary.push_str(&first.cause);
    for section in &sections {
        if section.lines.len() == 1 && section.lines[0].trim().trim_start_matches("> ") == first.cause {
            continue;
        }
        summary.push_str("\n\n");
        summary.push_str(&section.lines.iter().take(FAILURE_LINES).copied().collect::<Vec<_>>().join("\n"));
        if section.lines.len() > FAILURE_LINES {
            summary.push_str("\n…");
        }
    }
    Some(summary)
}

/// "Gradle runs on Java 17, but this build needs JDK 25 or newer", when Gradle reports that the
/// build, a plugin or Gradle itself needs a newer JVM than the Gradle JVM, or that the Gradle JVM
/// is too new for this Gradle.
fn gradle_jvm_hint(text: &str) -> Option<String> {
    const CLASS_VERSION: &str = "Unsupported class file major version ";
    // Groovy compiling a script reads the classes of the JDK it runs on: `BUG! exception in phase
    // 'semantic analysis' in source unit '_BuildScript_' Unsupported class file major version 65`,
    // in older Gradle versions `General error during conversion: Unsupported class file major version 65`.
    let too_new = text
        .lines()
        .filter(|l| l.contains("BUG! exception in phase ") || l.contains("General error during "))
        .find_map(|l| number_after(l, CLASS_VERSION)?.checked_sub(44));
    if let Some(java) = too_new {
        return Some(format!(
            "This Gradle version does not support Java {java}. Choose an older Gradle JVM or use a newer Gradle version."
        ));
    }
    // `Dependency requires at least JVM runtime version 25. This build uses a Java 17 JVM.` (a
    // plugin built for a newer Java, such as Fabric Loom), `Gradle requires JVM 17 or later to run.
    // Your build is currently configured to use JVM 11.`, `Run this build using a Java 25 or newer
    // JVM.` (Gradle's own advice), `Unsupported class file major version 69` (a plugin's Java 25 classes).
    let need = number_after(text, "requires at least JVM runtime version ")
        .or_else(|| number_after(text, "Gradle requires JVM "))
        .or_else(|| number_after(text, "Run this build using a Java "))
        .or_else(|| number_after(text, CLASS_VERSION).and_then(|v| v.checked_sub(44)))?;
    let have = number_after(text, "This build uses a Java ")
        .or_else(|| number_after(text, "Your build is currently configured to use JVM "));
    Some(match have {
        Some(have) => format!("Gradle runs on Java {have}, but this build needs JDK {need} or newer."),
        None => format!("Gradle runs on an older Java, but this build needs JDK {need} or newer."),
    })
}

/// The number right after the first `prefix` in `text`.
fn number_after(text: &str, prefix: &str) -> Option<u32> {
    let rest = &text[text.find(prefix)? + prefix.len()..];
    let digits = rest.bytes().take_while(u8::is_ascii_digit).count();
    rest[..digits].parse().ok()
}

/// `[INFO] Building core 1.0-SNAPSHOT   [2/3]` → ("core 1.0-SNAPSHOT", 2, 3).
pub(crate) fn maven_building(line: &str) -> Option<(String, u32, u32)> {
    let body = line.strip_prefix("[INFO] Building ")?;
    let open = body.rfind('[')?;
    let (n, m) = body[open + 1..].trim_end_matches(']').split_once('/')?;
    Some((body[..open].trim().to_owned(), n.trim().parse().ok()?, m.trim().parse().ok()?))
}

/// Runs Maven on every top-level project and caches effective plugins and dependency trees.
pub fn sync_maven(
    root: &Path,
    cache_dir: &Path,
    options: &SyncOptions,
    cancel: &CancellationToken,
    progress: &dyn Fn(SyncProgress),
) -> IdeResult<()> {
    sync_maven_skipping(root, cache_dir, options, cancel, progress, |_| false)
}

/// Sync with the same discovery exclusions as the project model.
pub fn sync_maven_skipping(
    root: &Path,
    cache_dir: &Path,
    options: &SyncOptions,
    cancel: &CancellationToken,
    progress: &dyn Fn(SyncProgress),
    skip_dir: impl Fn(&Path) -> bool,
) -> IdeResult<()> {
    std::fs::create_dir_all(cache_dir)?;
    // Another window's sync writes the same files.
    let _lock = lock_sync(cache_dir, "Maven sync", cancel, progress)?;
    let activation =
        maven::ProfileActivation::new(root, &options.maven_settings, &options.profiles, options.jdk_version.clone());
    let linked = &options.maven_settings.linked_projects;
    let poms = maven::project_poms(root, linked, options.maven_settings.auto_discover, skip_dir);
    let repo = options.maven_repo.clone().or_else(maven::default_local_repo);
    let mut model = maven::load_from_poms(root, repo, &activation, &options.maven_settings, poms, &options.others);
    let unlinked = maven::UnlinkedProjects::from_model(&model, &options.maven_settings);
    unlinked.filter(&mut model);
    let mut cache = MavenCache {
        version: MAVEN_CACHE_VERSION,
        hash: hash_files(&maven::build_files(root, &model)),
        verbose: true,
        jdk_activations: Some(model.jdk_activations.clone()),
        option_hash: Some(hash_files(&model.option_files)),
        ..MavenCache::default()
    };
    let effective_pom = |n: usize| cache_dir.join(format!("effective-pom-{n}.xml"));
    let command = |top: &MavenProject| options.maven_command.clone().unwrap_or_else(|| top.command.clone());
    let args = |n: usize, top: &MavenProject, repo: Option<&Path>| {
        let command = command(top);
        // `-T1` keeps mvnd serial: its default parallel build interleaves the
        // `dependency:tree` output of concurrent modules, which the sync parses
        // as one stream. Plain mvn is serial already, and its multi-threaded
        // builder crashes on `-T1` with some plugin sets (NPE in
        // MultiThreadedBuilder, issue #9099) — so only the daemon gets the flag.
        let mut args: Vec<String> = vec!["-B".into(), "-fae".into(), "-Dstyle.color=never".into()];
        if maven::is_mvnd_command(&command) {
            args.push("-T1".into());
        }
        args.push(maven::LOCAL_REPO_TRACKING_ARG.into());
        args.extend(top.pom_args().into_iter().flatten().map(str::to_owned));
        args.extend(sync_maven_options(&options.maven_options));
        if options.offline {
            args.push("-o".into());
        }
        if !options.profiles.is_empty() {
            args.push(format!("-P{}", options.profiles.join(",")));
        }
        let version = maven::maven_version(&command);
        args.extend(maven_sync_goals(&effective_pom(n), options.offline, repo, version));
        args
    };
    let tops: Vec<&MavenProject> = model.projects.iter().filter(|p| !p.aggregated).collect();
    /// The rest of the [`MavenCache`] is large and not needed here.
    #[derive(Deserialize)]
    struct Kept {
        version: u32,
        #[serde(default)]
        history: Vec<Vec<String>>,
        #[serde(default)]
        resolutions: Option<BTreeMap<String, u64>>,
    }
    let previous = read_cache::<Kept>(cache_dir, MAVEN_CACHE).filter(|c| c.version == MAVEN_CACHE_VERSION);
    let mut resolutions = BTreeMap::new();
    if let Some(previous) = previous {
        cache.history = previous.history;
        resolutions = previous.resolutions.unwrap_or_default();
        let current: HashSet<_> = model.projects.iter().map(|p| &p.pom).collect();
        resolutions.retain(|pom, _| current.contains(pom));
    }
    let results = cache_dir.join(MAVEN_RESULTS);
    let (mut used, mut packed, mut dropped) = (Vec::new(), Vec::new(), Vec::new());
    let mut errors: Vec<String> = Vec::new();
    for (n, top) in tops.iter().enumerate() {
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        let effective = effective_pom(n);
        // Where the build resolves its jars, and therefore where the plugin goals are read from.
        let repo = maven::local_repository_for(&options.maven_options);
        let command = &command(top);
        let mut step = compile::maven_build_step(command, &[], &root.join(&top.dir));
        (step.args, step.env) = (args(n, top, repo.as_deref()), options.env.clone());
        compile::offer_local_parents(&model, top, &mut step)?;
        let args = step.args;
        // Read at the project's turn, before its run: a change while it runs belongs to the next sync.
        let own = maven::reactor_projects(&model, top);
        let reactor =
            reactor_inputs(root, top, &own, &unlinked, (command, &args, repo.as_deref()), options, &activation);
        let state = || {
            let (reactor, _) = reactor.as_ref().ok()?;
            // A file moved away and back keeps its modification time.
            #[cfg(unix)]
            let changed = |m: std::fs::Metadata| {
                use std::os::unix::fs::MetadataExt;
                Some((m.ctime(), m.ctime_nsec()))
            };
            #[cfg(not(unix))]
            let changed = |m: std::fs::Metadata| m.modified().ok();
            let files: Vec<_> = reactor.files.iter().map(|f| std::fs::metadata(f).ok().and_then(changed)).collect();
            let conditions: Vec<_> = reactor.conditions.iter().map(|(file, _)| file.exists()).collect();
            // A `.mvn` nearer to the project replaces the one that was read.
            Some((files, conditions, MavenConfig::file(&root.join(&top.dir))))
        };
        let before = state();
        let known = |inputs: &String| options.changed_only && cache.history.iter().flatten().any(|name| name == inputs);
        let name = &top.display_name;
        let say = |line: String| {
            tracing::info!("maven sync: {line}");
            progress(SyncProgress::line(line));
        };
        let kept = reactor.as_ref().ok().filter(|(_, inputs)| known(inputs)).and_then(|(reactor, inputs)| {
            let (effective_pom, projects, unlinked) = read_result(&results.join(inputs))?;
            let trees = projects.iter().map(|p| &p.dependencies).chain(&unlinked);
            let external = external_dependencies(trees, &reactor.projects);
            // The folder can have got the project of a dependency since.
            let moved = external.iter().find(|dep| can_move(dep, &model.projects));
            let files: BTreeMap<_, _> = external
                .iter()
                .filter(|dep| dep.resolved() && dep.scope != "system")
                .map(|dep| {
                    let (version, classifier) = (dep.version.as_deref().unwrap_or_default(), dep.classifier.as_deref());
                    let (group, artifact) = (&dep.group_id, &dep.artifact_id);
                    let file = repo
                        .as_deref()
                        .and_then(|repo| maven::artifact_file(repo, group, artifact, version, &dep.kind, classifier));
                    (file, dep)
                })
                .collect();
            let why = if let Some(dep) = moved {
                format!("{} is now a project of the folder", coordinates(dep))
            } else if let Some((_, dep)) =
                files.iter().find(|(file, _)| !file.as_ref().is_some_and(|file| file.is_file()))
            {
                format!("{} isn't in the local repository", coordinates(dep))
            } else {
                return Some((inputs, effective_pom, projects));
            };
            say(format!("{name}: Maven runs again, because {why}."));
            None
        });
        if let Some((inputs, effective_pom, projects)) = kept {
            say(format!(
                "{name}: using the results of an earlier sync with the same files. \
                 Reload All Maven Projects runs Maven again."
            ));
            // The goals come from the plugins' JARs, which can have been downloaded since.
            let mut plugins: HashMap<_, _> = maven::parse_effective_pom_in(&effective_pom, repo.as_deref())
                .into_iter()
                .map(|(key, plugins, _)| (key, plugins))
                .collect();
            cache.projects.extend(projects.into_iter().map(|mut project| {
                if let Some(pom) = &project.pom {
                    resolutions.insert(pom.clone(), resolution(&project.dependencies));
                }
                project.plugins = plugins.remove(&project.key).unwrap_or_default();
                project
            }));
            // Written again even in place: readers take a file older than the POM as out of date.
            std::fs::write(&effective, effective_pom)?;
            used.push(inputs.clone());
            continue;
        }
        let _ = std::fs::remove_file(&effective);
        // Before the run, so that no way out of this sync leaves results it has not confirmed.
        if let Ok((_, inputs)) = &reactor {
            let _ = std::fs::remove_file(results.join(inputs));
            dropped.push(inputs.clone());
        }
        progress(SyncProgress::step(format!("Reading {}", top.display_name), None));
        progress(SyncProgress::line(command_line(command, &args)));
        let out = run(command, &args, &root.join(&top.dir), &options.env, cancel, |line| {
            progress(SyncProgress::line(line));
            if let Some((name, i, total)) = maven_building(line) {
                let fraction = (i.saturating_sub(1) as f32 / total.max(1) as f32).min(1.0);
                progress(SyncProgress::step(format!("Building model of {name}"), Some(fraction)));
            } else if let Some(url) =
                line.strip_prefix("Downloading from ").and_then(|l| l.split_once(": ")).map(|(_, u)| u)
            {
                progress(SyncProgress::step(format!("Downloading {}", url.rsplit('/').next().unwrap_or(url)), None));
            }
        })?;
        let effective = std::fs::read_to_string(&effective).ok();
        let (effective_projects, floating) =
            effective.as_deref().map(|t| maven::read_effective_pom(t, repo.as_deref())).unwrap_or_default();
        let trees = maven::parse_dependency_tree(&out.text);
        let own: Vec<&MavenProject> = match &reactor {
            Ok((reactor, _)) => reactor.projects.iter().filter(|p| !unlinked.contains(&p.pom)).collect(),
            Err(_) => own,
        };
        let members: HashMap<_, _> = own.iter().map(|project| (project.key(), &project.pom)).collect();
        // A missing tree falls back to direct dependencies for display only. Never publish
        // that partial graph as a new classpath, even when Maven exited successfully.
        let reported: HashSet<_> = trees.iter().map(|(key, _)| key).collect();
        if out.success
            && truncation_note(&out).is_none()
            && pom_warning(&out.text).is_none()
            && members.len() == own.len()
            && reported.len() == trees.len()
            && members.keys().all(|key| reported.contains(key))
        {
            for (key, tree) in &trees {
                if let Some(pom) = members.get(key) {
                    resolutions.insert((*pom).clone(), resolution(tree));
                }
            }
        }
        let start = cache.projects.len();
        for (key, plugins, deps) in effective_projects {
            let Some(pom) = members.get(&key) else { continue };
            let dependencies = trees.iter().find(|(k, _)| *k == key).map(|(_, t)| t.clone()).unwrap_or(deps);
            cache.projects.push(CachedMavenProject { key, pom: Some((*pom).clone()), plugins, dependencies });
        }
        let checked = match &reactor {
            Ok((reactor, inputs)) => check_run(reactor, &trees, &out.text, &model.projects).map(|()| inputs),
            Err(why) => Err((*why).to_owned()),
        };
        if let Some(repo) = run_repository(root, &root.join(&top.dir), command, options) {
            cache.missing_poms.extend(missing_poms(&out.text, &trees, &repo, |key| {
                own.iter().find(|p| p.key() == key).map(|p| p.display_name.clone())
            }));
        }
        let mut unlinked_trees = Vec::new();
        // Modules whose effective POM could not be written still get their tree.
        for (key, tree) in trees {
            let Some(pom) = members.get(&key) else {
                unlinked_trees.push(tree);
                continue;
            };
            if !cache.projects[start..].iter().any(|c| c.key == key) {
                cache.projects.push(CachedMavenProject {
                    key,
                    pom: Some((*pom).clone()),
                    plugins: Vec::new(),
                    dependencies: tree,
                });
            }
        }
        if !out.success {
            errors.push(error_summary(&out));
        } else if let Some(note) = truncation_note(&out) {
            errors.push(note);
        } else {
            let kept = checked.and_then(|inputs| match effective {
                None => Err("Maven wrote no effective POM".to_owned()),
                Some(_) if floating => {
                    Err("a version is a range, LATEST or RELEASE, or the effective POM can't be read".into())
                }
                // A change while Maven ran, even one undone since, can be in the results.
                Some(_) if state() != before => Err("a POM or setting changed while Maven ran".into()),
                Some(effective_pom) => Ok((inputs, effective_pom)),
            });
            match kept {
                Ok((inputs, effective_pom)) => {
                    let result = pack_result(&effective_pom, &cache.projects[start..], &unlinked_trees)?;
                    packed.push((inputs.clone(), result));
                    used.push(inputs.clone());
                }
                Err(why) => say(format!("{name}: the next automatic reload runs Maven again, because {why}.")),
            }
        }
    }
    if cancel.is_cancelled() {
        return Err(IdeError::cancelled());
    }
    // Files of projects that are gone: a reader looks a project up in all of them.
    for file in std::fs::read_dir(cache_dir)?.flatten() {
        let name = file.file_name();
        let n = name.to_str().and_then(|n| n.strip_prefix("effective-pom-")?.strip_suffix(".xml")?.parse().ok());
        if n.is_some_and(|n: usize| n >= tops.len()) {
            let _ = std::fs::remove_file(file.path());
        }
    }
    let _ = std::fs::create_dir_all(&results);
    for (name, packed) in packed {
        if write_result(&results.join(&name), &packed).is_ok() {
            dropped.retain(|dropped| *dropped != name);
        }
    }
    cache.resolutions = Some(resolutions);
    cache.history.insert(0, used);
    let mut seen = HashSet::new();
    cache.history.retain_mut(|sync| {
        sync.retain(|name| !dropped.contains(name) && results.join(name).is_file());
        !sync.is_empty() && seen.insert(sync.clone())
    });
    cache.history.truncate(KEPT_SYNCS);
    cache.at_ms = now_ms();
    cache.error = (!errors.is_empty()).then(|| errors.join("\n"));
    write_cache(cache_dir, MAVEN_CACHE, &cache)?;
    for file in std::fs::read_dir(results).into_iter().flatten().flatten() {
        if !cache.history.iter().flatten().any(|name| file.file_name() == name.as_str()) {
            let _ = std::fs::remove_file(file.path());
        }
    }
    Ok(())
}

/// Runs `gradle tasks --all` and caches the task list.
pub fn sync_gradle(
    root: &Path,
    cache_dir: &Path,
    options: &SyncOptions,
    cancel: &CancellationToken,
    progress: &dyn Fn(SyncProgress),
) -> IdeResult<()> {
    let model = gradle::load(root).ok_or_else(|| IdeError::not_found("no Gradle build in this project"))?;
    sync_gradle_model(root, cache_dir, &model, options, cancel, progress)
}

/// Syncs this exact linked build; another build's task paths and cache cannot interfere.
pub fn sync_gradle_model(
    root: &Path,
    cache_dir: &Path,
    model: &GradleModel,
    options: &SyncOptions,
    cancel: &CancellationToken,
    progress: &dyn Fn(SyncProgress),
) -> IdeResult<()> {
    if cancel.is_cancelled() {
        return Err(IdeError::cancelled());
    }
    let name = model.projects.iter().find(|p| p.path == ":").map_or_else(
        || Path::new(&model.dir).file_name().map_or_else(String::new, |n| n.to_string_lossy().into_owned()),
        |p| p.name.clone(),
    );
    progress(SyncProgress::event(BuildSyncEvent::Started { name, started_at_ms: now_ms() as u64 }));
    let started = std::time::Instant::now();
    // Each step is also a step of this build's sync; so is each project Gradle configures.
    let progress = |mut p: SyncProgress| {
        if p.line.is_none() && p.event.is_none() {
            p.event = Some(BuildSyncEvent::Step { title: p.message.clone() });
        } else if let Some(project) = p.line.as_deref().and_then(|l| l.strip_prefix("> Configure ")) {
            p.event = Some(BuildSyncEvent::Step { title: format!("Configure {}", project.trim_end()) });
        }
        progress(p);
    };
    let result = crate::compile::with_build_slot(
        root,
        cancel,
        || progress(SyncProgress::step("Waiting for the running build of this project", None)),
        || sync_gradle_model_locked(root, cache_dir, model, options, cancel, &progress),
    );
    let outcome = match &result {
        Ok(failures) if failures.is_empty() => BuildSyncOutcome::Succeeded,
        Ok(failures) => BuildSyncOutcome::Failed { failures: failures.clone() },
        Err(_) if cancel.is_cancelled() => BuildSyncOutcome::Cancelled,
        Err(error) => BuildSyncOutcome::Failed {
            failures: vec![BuildSyncFailure {
                cause: error.message.clone(),
                detail: error.message.clone(),
                hint: None,
            }],
        },
    };
    let duration_ms = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
    progress(SyncProgress::event(BuildSyncEvent::Finished { duration_ms, outcome }));
    result.map(drop)
}

fn sync_gradle_model_locked(
    root: &Path,
    cache_dir: &Path,
    model: &GradleModel,
    options: &SyncOptions,
    cancel: &CancellationToken,
    progress: &dyn Fn(SyncProgress),
) -> IdeResult<Vec<BuildSyncFailure>> {
    let known_failing = isolated_projects_failed(root, cache_dir, model);
    let mut model = model.clone();
    let cache_dir = gradle::cache_dir(cache_dir, &model.dir);
    std::fs::create_dir_all(&cache_dir)?;
    let build_dir = root.join(&model.dir);
    let unavailable = std::cell::Cell::new(false);
    progress(SyncProgress::step("Loading Gradle tasks", None));
    // `per_project`: the build enables Isolated Projects and keeps it, with the configuration cache.
    let attempt = |per_project: bool| -> IdeResult<Output> {
        let extra = if per_project { gradle::CANONICAL_PATHS_SCRIPT } else { "" };
        // Apart: another sync of this build may be reading the other version.
        let init_script =
            cache_dir.join(if per_project { "openidea-model-isolated.gradle" } else { "openidea-model.gradle" });
        std::fs::write(&init_script, format!("{MODEL_INIT_SCRIPT}{extra}"))?;
        // Not `-q`: the lifecycle lines (configured projects, downloads) are what the sync log shows.
        let mut args: Vec<String> = vec!["--console=plain".into()];
        if per_project {
            args.push(gradle::ISOLATED_PROJECTS_ARG.into());
        } else {
            // The init script reports the evaluated projects, even when a build enables the configuration cache.
            args.extend(gradle::NO_CONFIGURATION_CACHE.map(String::from));
            args.extend(gradle::no_isolated_projects(&build_dir, &options.env));
        }
        args.extend([
            "--init-script".into(),
            init_script.to_string_lossy().into_owned(),
            "tasks".into(),
            "--all".into(),
        ]);
        if options.offline {
            args.push("--offline".into());
        }
        let command = options.gradle_command.as_deref().unwrap_or(&model.command);
        progress(SyncProgress::line(command_line(command, &args)));
        match process::run_for_project(root, command, &args, &build_dir, &options.env, cancel, |_, line| {
            // The model the init script reports is data for the parser, not something to read.
            if !line.starts_with(gradle::MODEL_LINE) {
                progress(SyncProgress::line(line));
            }
        }) {
            Ok(mut out) => {
                out.text = without_gradle_progress(&out.text);
                Ok(out)
            }
            Err(_) if cancel.is_cancelled() => Err(IdeError::cancelled()),
            Err(error) if error.kind == ide_core::error::ErrorKind::Unavailable => {
                unavailable.set(true);
                progress(SyncProgress::line(&error.message));
                Ok(Output { success: false, text: error.message, truncated: false })
            }
            Err(error) => Err(error),
        }
    };
    let isolated = gradle::enables_isolated_projects(&build_dir, &options.env);
    let mut out = attempt(isolated && !known_failing)?;
    if cancel.is_cancelled() {
        return Err(IdeError::cancelled());
    }
    let mut isolated_failed = false;
    // No report with Isolated Projects kept (a Gradle too old for the script, a build that disables
    // `tasks`, a violation of its own, a broken build): read it with Isolated Projects off, as before.
    // Remembered until the build files change, so a failing build pays for the second run once.
    if isolated && !known_failing && (!out.success || parse_reported_projects(&out.text).is_empty()) {
        isolated_failed = !unavailable.get();
        out = attempt(false)?;
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
    }
    let projects = if out.success { parse_reported_projects(&out.text) } else { Vec::new() };
    // Hash the build files of the reported projects, or the model is stale right after the sync.
    gradle::merge_reported_projects(root, &mut model, &projects);
    // Read and replaced in one go: a sync of another window that succeeded meanwhile is the last one.
    static COMMIT: Mutex<()> = Mutex::new(());
    let _commit = COMMIT.lock().unwrap_or_else(|e| e.into_inner());
    let last_android = if out.success {
        Vec::new()
    } else {
        // A module whose folder is gone (moved, deleted) is not one to keep.
        let kept = |p: &&ReportedProject| p.android.is_some() && Path::new(&p.dir).is_dir();
        reported_gradle_projects(&cache_dir).iter().filter(kept).cloned().collect()
    };
    if !out.success {
        // Hash what `apply_gradle_cache` will see: the scripts as read, plus the modules kept.
        let dir = PathBuf::from(&model.dir);
        model = gradle::load_build(root, &dir).unwrap_or(model);
        gradle::restore_projects(root, &mut model, &last_android);
    }
    let cache = GradleCache {
        hash: hash_gradle_files(&gradle::build_files(root, &model)),
        at_ms: now_ms(),
        error: if !out.success { Some(error_summary(&out)) } else { truncation_note(&out) },
        tasks: if out.success {
            let mut tasks = gradle::parse_tasks(&out.text);
            tasks.extend(gradle::parse_reported_tasks(&out.text));
            tasks
        } else {
            Vec::new()
        },
        projects,
        resources: true,
        test_tasks: true,
        android: true,
        included_tasks: true,
        last_android,
    };
    write_cache(&cache_dir, GRADLE_CACHE, &cache)?;
    let failures = if out.success { Vec::new() } else { sync_failures(&out) };
    // A fallback alone tells us nothing about isolated mode. Keep the original stamp so a
    // changed or missing project report invalidates it on the next sync or probe.
    if isolated && known_failing {
        return Ok(failures);
    }
    let stamp = cache_dir.join(ISOLATED_FAILED);
    // The projects as `isolated_projects_failed` reads them: a failed sync keeps the last Android modules.
    let reported = if cache.projects.is_empty() { &cache.last_android } else { &cache.projects };
    match isolated_failed.then(|| isolated_failed_stamp(root, &model.dir, reported)).flatten() {
        Some(text) => std::fs::write(&stamp, text)?,
        None => {
            let _ = std::fs::remove_file(&stamp);
        }
    }
    Ok(failures)
}

/// Runs this build's `openideaReport` task and caches what sbt evaluated. The report plugin is
/// injected from a temporary folder with `--addPluginSbtFile` (as IntelliJ does), so nothing is
/// written into the user's build; a build whose launcher cannot start is cached as an error
/// rather than failing the whole reload. Returns that error, if any.
pub fn sync_sbt(
    root: &Path,
    cache_dir: &Path,
    build: &crate::sbt::SbtBuild,
    options: &SyncOptions,
    cancel: &CancellationToken,
    progress: &dyn Fn(SyncProgress),
) -> IdeResult<Option<String>> {
    if cancel.is_cancelled() {
        return Err(IdeError::cancelled());
    }
    let build_root = root.join(&build.dir);
    let cache_dir = crate::sbt::cache_dir(cache_dir, &build.dir);
    std::fs::create_dir_all(&cache_dir)?;
    // One import at a time per build, across windows and processes: each loads and compiles
    // the same `project/` definition.
    let _lock = lock_sync(&build_root, "sbt import", cancel, progress)?;
    // Removed when dropped, on every exit path.
    let plugin = tempfile::Builder::new().prefix("openidea-sbt-").tempdir()?;
    let plugin_sbt = crate::sbt::write_report_plugin(plugin.path())?;
    // The inputs sbt starts evaluating, not the files after it exits: an edit saved during the
    // run stays stale. Recorded after a failure too, so the banner waits for the next edit.
    let input_hash = hash_sbt_files(&crate::sbt::build_files(&build_root));
    let args: Vec<String> = vec![
        "-batch".into(),
        "-Dsbt.color=false".into(),
        format!("--addPluginSbtFile={}", plugin_sbt.display()),
        "openideaReport".into(),
    ];
    let scope = if build.dir.is_empty() { String::new() } else { format!(" in {}", build.dir) };
    progress(SyncProgress::step(format!("Reading sbt projects{scope}"), None));
    progress(SyncProgress::line(command_line(&build.command, &args)));
    let out = match run(&build.command, &args, &build_root, &options.env, cancel, |line| {
        if !crate::sbt::is_report_line(line) {
            progress(SyncProgress::line(line));
        }
    }) {
        Ok(out) => out,
        Err(_) if cancel.is_cancelled() => return Err(IdeError::cancelled()),
        Err(error) if error.kind == ide_core::error::ErrorKind::Unavailable => {
            Output { success: false, text: error.message, truncated: false }
        }
        Err(error) => return Err(error),
    };
    if cancel.is_cancelled() {
        return Err(IdeError::cancelled());
    }
    let projects = if out.success { crate::sbt::parse_reported_projects(&out.text) } else { Vec::new() };
    // The build's own modules are not libraries: a `dependsOn` sibling is filtered out here.
    let deps = if out.success {
        crate::sbt::external_dependencies(&crate::sbt::parse_reported_sbt_dependencies(&out.text), &projects)
    } else {
        Vec::new()
    };
    let error = if !out.success { Some(error_summary(&out)) } else { truncation_note(&out) };
    let cache = SbtCache { at_ms: now_ms(), error: error.clone(), projects, hash: input_hash, deps, test_tasks: true };
    write_cache(&cache_dir, SBT_CACHE, &cache)?;
    Ok(error)
}

/// An exclusive OS lock on a file in this user's temp folder named after the canonical build
/// folder, released when the returned file is dropped (or its process dies).
fn lock_sync(
    build_root: &Path,
    what: &str,
    cancel: &CancellationToken,
    progress: &dyn Fn(SyncProgress),
) -> IdeResult<std::fs::File> {
    let canonical = ide_core::canonicalize(build_root).unwrap_or_else(|_| build_root.to_path_buf());
    let key = canonical
        .to_string_lossy()
        .bytes()
        .fold(0xcbf29ce484222325u64, |h, b| (h ^ u64::from(b)).wrapping_mul(0x100000001b3));
    let path =
        ide_core::private_temp::dir("sync")?.join(format!("{}-{key:016x}.lock", what.to_lowercase().replace(' ', "-")));
    let file = std::fs::OpenOptions::new().create(true).truncate(false).write(true).open(&path)?;
    let mut told = false;
    loop {
        match file.try_lock() {
            Ok(()) => return Ok(file),
            Err(std::fs::TryLockError::WouldBlock) => {}
            Err(std::fs::TryLockError::Error(e)) => return Err(e.into()),
        }
        if cancel.is_cancelled() {
            return Err(IdeError::cancelled());
        }
        if !told {
            progress(SyncProgress::step(format!("Waiting for another {what} of this build"), None));
            told = true;
        }
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn gradle_lifecycle_lines_stay_out_of_what_is_parsed() {
        let text = "Running Stonecutter 0.10.1\n> Task :buildSrc:compileJava UP-TO-DATE\n\n> Configure project :app\nFabric Loom: 1.19.7\n\
FAILURE: Build failed with an exception.\n* What went wrong:\n> Could not resolve com.example:lib:1.0.\n";
        let kept = without_gradle_progress(text);
        assert!(!kept.contains("> Task") && !kept.contains("> Configure project"), "{kept}");
        assert_eq!(
            error_summary(&Output { success: false, text: kept, truncated: false }),
            "Could not resolve com.example:lib:1.0."
        );
    }

    /// Fabric Loom 1.19 on a Java 17 Gradle JVM, as Gradle 9.8.1 prints it: the root cause is the
    /// last `> ` line, five lines down, and the JVM it needs leads the summary.
    #[test]
    fn a_gradle_failure_leads_with_its_root_cause() {
        let text = "FAILURE: Build failed with an exception.\n\n\
* What went wrong:\n\
A problem occurred configuring root project 'mod'.\n\
> Could not resolve all artifacts for configuration 'classpath'.\n   \
> Could not resolve net.fabricmc:fabric-loom:1.19.4.\n     \
Required by:\n         \
buildscript of root project 'mod' > net.fabricmc.fabric-loom:net.fabricmc.fabric-loom.gradle.plugin:1.19.4\n      \
> Dependency requires at least JVM runtime version 25. This build uses a Java 17 JVM.\n\n\
* Try:\n\
> Run this build using a Java 25 or newer JVM.\n\
> Run with --stacktrace option to get the stack trace.\n\n\
BUILD FAILED in 4s\n";
        let summary = error_summary(&Output { success: false, text: text.into(), truncated: false });
        let lines: Vec<&str> = summary.lines().collect();
        assert_eq!(lines[0], "Gradle runs on Java 17, but this build needs JDK 25 or newer.");
        assert_eq!(lines[1], "Dependency requires at least JVM runtime version 25. This build uses a Java 17 JVM.");
        assert_eq!(lines[3], "A problem occurred configuring root project 'mod'.");
        assert!(summary.contains("   > Could not resolve net.fabricmc:fabric-loom:1.19.4."), "{summary}");
        assert!(!summary.contains("* Try") && !summary.contains("--stacktrace") && !summary.contains("FAILURE"));
    }

    #[test]
    fn several_gradle_failures_and_other_jvm_messages() {
        let text = "FAILURE: Build completed with 2 failures.\n\n1: Task failed with an exception.\n-----------\n\
* What went wrong:\nExecution failed for task ':a:compileJava'.\n> Compilation failed; see the compiler output below.\n\n\
* Try:\n> Run with --info.\n==============================================================================\n\n\
2: Task failed with an exception.\n-----------\n* What went wrong:\nExecution failed for task ':b:test'.\n\
> There were failing tests.\n\n* Try:\n> Run with --scan.\n\nBUILD FAILED in 9s\n";
        let summary = error_summary(&Output { success: false, text: text.into(), truncated: false });
        assert_eq!(
            summary,
            "Compilation failed; see the compiler output below.\n\n\
             Execution failed for task ':a:compileJava'.\n> Compilation failed; see the compiler output below.\n\n\
             Execution failed for task ':b:test'.\n> There were failing tests."
        );
        assert_eq!(
            gradle_jvm_hint(
                "Gradle requires JVM 17 or later to run. Your build is currently configured to use JVM 11."
            ),
            Some("Gradle runs on Java 11, but this build needs JDK 17 or newer.".into())
        );
        assert_eq!(
            gradle_jvm_hint("> Unsupported class file major version 69"),
            Some("Gradle runs on an older Java, but this build needs JDK 25 or newer.".into())
        );
        for (line, java) in [
            // Gradle 7.5, 7.2 and 6.9.4.
            (
                "> BUG! exception in phase 'semantic analysis' in source unit '_BuildScript_' Unsupported class file major version 65",
                21,
            ),
            ("  General error during conversion: Unsupported class file major version 65", 21),
            ("  General error during semantic analysis: Unsupported class file major version 61", 17),
        ] {
            assert_eq!(
                gradle_jvm_hint(line),
                Some(format!(
                    "This Gradle version does not support Java {java}. \
                     Choose an older Gradle JVM or use a newer Gradle version."
                ))
            );
        }
        assert_eq!(gradle_jvm_hint("> Could not resolve com.example:lib:1.0."), None);
    }

    #[test]
    fn gradle_lifecycle_output_keeps_the_model_and_tasks() {
        let quiet = "@openidea-model\t{\"path\":\":app\",\"dir\":\"/p/app\"}\nBuild tasks\n-----------\napp:assemble - Assembles app\n\n";
        let output = format!("> Configure project :app\n> Task :tasks\n{quiet}BUILD SUCCESSFUL in 1s\n");
        let kept = without_gradle_progress(&output);
        assert_eq!(parse_reported_projects(&kept)[0].path, ":app");
        assert_eq!(gradle::parse_tasks(&kept)[0].1.name, "assemble");
        assert_eq!(gradle::parse_tasks(&kept), gradle::parse_tasks(quiet));
    }

    #[test]
    fn output_lines_are_progress_events_of_their_own() {
        let line = SyncProgress::line("[INFO] Scanning");
        assert_eq!((line.line.as_deref(), line.message.as_str(), line.fraction), (Some("[INFO] Scanning"), "", None));
        assert_eq!(SyncProgress::step("Loading", Some(0.5)).line, None);
    }

    #[cfg(unix)]
    #[test]
    fn unavailable_gradle_launchers_are_cached_without_stopping_other_builds() {
        use std::os::unix::fs::PermissionsExt;
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        for dir in ["a", "b"] {
            std::fs::create_dir(root.join(dir)).unwrap();
            std::fs::write(root.join(dir).join("build.gradle"), "").unwrap();
        }
        let wrapper = root.join("b/gradlew");
        std::fs::write(&wrapper, "#!/bin/sh\nprintf '%s\\n' 'Build tasks' '-----------' 'healthy - ok'\n").unwrap();
        std::fs::set_permissions(&wrapper, std::fs::Permissions::from_mode(0o755)).unwrap();
        let settings = ide_core::settings::GradleSettings {
            linked_projects: Some(vec!["a".into(), "b".into()]),
            ..Default::default()
        };
        let mut models = gradle::load_linked(root, &settings);
        models[0].command = root.join("a/missing-gradlew").to_string_lossy().into_owned();
        let cache = root.join("cache");
        let run = |model: &GradleModel| {
            sync_gradle_model(root, &cache, model, &SyncOptions::default(), &CancellationToken::new(), &|_| {})
        };
        for model in &models {
            run(model).unwrap();
        }
        let loaded = crate::load_linked(root, &cache, None, &Default::default(), &settings, &Default::default());
        assert!(loaded.gradle[0].sync_error.as_deref().unwrap().contains("cannot start"));
        assert!(loaded.gradle[1].sync_error.is_none());
        assert_eq!(loaded.gradle[1].projects[0].tasks[0].name, "healthy");
        // A wrapper without the execute bit (committed from Windows, unpacked from a zip)
        // runs through `sh`, and its mode is left alone.
        let plain_wrapper = root.join("a/gradlew");
        std::fs::write(&plain_wrapper, "#!/bin/sh\nprintf '%s\\n' 'Build tasks' '-----------' 'plain - ok'\n").unwrap();
        std::fs::set_permissions(&plain_wrapper, std::fs::Permissions::from_mode(0o644)).unwrap();
        models[0].command = plain_wrapper.to_string_lossy().into_owned();
        run(&models[0]).unwrap();
        let loaded = crate::load_linked(root, &cache, None, &Default::default(), &settings, &Default::default());
        assert!(loaded.gradle[0].sync_error.is_none());
        assert_eq!(loaded.gradle[0].projects[0].tasks[0].name, "plain");
        assert!(loaded.gradle[1].sync_error.is_none());
        assert_eq!(std::fs::metadata(&plain_wrapper).unwrap().permissions().mode() & 0o777, 0o644);
        let blocked_cache = root.join("blocked-cache");
        std::fs::write(&blocked_cache, "a file cannot contain sync caches").unwrap();
        assert!(
            sync_gradle_model(
                root,
                &blocked_cache,
                &models[0],
                &SyncOptions::default(),
                &CancellationToken::new(),
                &|_| {}
            )
            .is_err()
        );
    }

    #[cfg(unix)]
    #[test]
    fn independent_syncs_do_not_share_tasks_launchers_environments_or_failures() {
        use std::os::unix::fs::PermissionsExt;
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        for dir in ["a", "b"] {
            let build = root.join(dir);
            std::fs::create_dir_all(build.join("app")).unwrap();
            std::fs::write(build.join("settings.gradle"), "include 'app'").unwrap();
            std::fs::write(build.join("app/build.gradle"), "").unwrap();
            let report = serde_json::json!({"path": ":app", "dir": build.join("app")});
            let launcher = build.join("gradlew");
            std::fs::write(
                &launcher,
                format!("#!/bin/sh\npwd > actual-cwd\nprintf '%s' \"$JAVA_HOME\" > actual-env\nprintf '%s\\n' '@openidea-model\t{report}' 'Build tasks' '-----------' 'app:custom{dir} - custom task'\n"),
            ).unwrap();
            std::fs::set_permissions(launcher, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        let settings = ide_core::settings::GradleSettings {
            linked_projects: Some(vec!["a".into(), "b".into()]),
            ..Default::default()
        };
        let cache = root.join("cache");
        let models = gradle::load_linked(root, &settings);
        for model in &models {
            let options = SyncOptions {
                env: BTreeMap::from([("JAVA_HOME".into(), format!("/jdk-{}", model.dir))]),
                ..Default::default()
            };
            sync_gradle_model(root, &cache, model, &options, &CancellationToken::new(), &|_| {}).unwrap();
            assert_eq!(
                std::fs::read_to_string(root.join(&model.dir).join("actual-env")).unwrap(),
                format!("/jdk-{}", model.dir)
            );
            assert_eq!(
                std::fs::read_to_string(root.join(&model.dir).join("actual-cwd")).unwrap().trim(),
                root.join(&model.dir).canonicalize().unwrap().to_string_lossy()
            );
        }
        let load = || crate::load_linked(root, &cache, None, &Default::default(), &settings, &Default::default());
        let model = load();
        assert_eq!(model.gradle[0].projects[0].tasks[0].name, "customa");
        assert_eq!(model.gradle[1].projects[0].tasks[0].name, "customb");
        assert_ne!(gradle::cache_dir(&cache, "a"), gradle::cache_dir(&cache, "b"));
        let before = std::fs::read(gradle::cache_dir(&cache, "a").join(GRADLE_CACHE)).unwrap();
        std::fs::write(root.join("b/gradlew"), "#!/bin/sh\nprintf 'FAILURE: broken b\\n'\nexit 1\n").unwrap();
        sync_gradle_model(root, &cache, &models[1], &SyncOptions::default(), &CancellationToken::new(), &|_| {})
            .unwrap();
        let model = load();
        assert!(model.gradle[0].sync_error.is_none());
        assert!(model.gradle[1].sync_error.is_some());
        assert_eq!(std::fs::read(gradle::cache_dir(&cache, "a").join(GRADLE_CACHE)).unwrap(), before);
        let cancel = CancellationToken::new();
        cancel.cancel();
        assert!(sync_gradle_model(root, &cache, &models[0], &SyncOptions::default(), &cancel, &|_| {}).is_err());
        assert_eq!(std::fs::read(gradle::cache_dir(&cache, "a").join(GRADLE_CACHE)).unwrap(), before);
        let unlinked = ide_core::settings::GradleSettings { linked_projects: Some(vec![]), ..Default::default() };
        assert!(
            crate::load_linked(root, &cache, None, &Default::default(), &unlinked, &Default::default())
                .gradle
                .is_empty()
        );
        assert!(crate::gradle_source_roots(root, &cache, &unlinked, &Default::default()).is_empty());
    }

    /// The last Android modules a failed sync keeps count the same when it records that Isolated
    /// Projects failed and when the next one reads it: that one goes straight to the fallback.
    #[cfg(unix)]
    #[test]
    fn a_failing_isolated_android_build_is_tried_isolated_once() {
        use std::os::unix::fs::PermissionsExt;
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        // Included by a computed name: only the report lists `:app`, whose script is hashed too.
        std::fs::write(root.join("settings.gradle"), "include(*names)").unwrap();
        std::fs::write(root.join("gradle.properties"), "org.gradle.isolated-projects=true\n").unwrap();
        std::fs::create_dir_all(root.join("app")).unwrap();
        std::fs::write(root.join("app/build.gradle"), "plugins { id 'com.android.application' }").unwrap();
        let cache = root.join("cache");
        let launcher = root.join("gradlew");
        let runs = root.join("runs");
        let options = SyncOptions {
            env: BTreeMap::from([("GRADLE_USER_HOME".into(), root.join("gradle-home").to_string_lossy().into_owned())]),
            ..Default::default()
        };
        // One character per Gradle run: `i` with Isolated Projects kept, `f` the fallback.
        let sync = |script: &str| {
            let _ = std::fs::remove_file(&runs);
            let log = "case \"$*\" in *-Popenidea.isolated=true*) printf i >> runs;; *) printf f >> runs;; esac";
            std::fs::write(&launcher, format!("#!/bin/sh\n{log}\n{script}\n")).unwrap();
            std::fs::set_permissions(&launcher, std::fs::Permissions::from_mode(0o755)).unwrap();
            sync_gradle(root, &cache, &options, &CancellationToken::new(), &|_| {}).unwrap();
            std::fs::read_to_string(&runs).unwrap()
        };
        let app = serde_json::json!({
            "path": ":app", "dir": root.join("app"),
            "android": {"type": "application", "buildTypes": [{"name": "debug"}]},
        });
        assert_eq!(sync(&format!("printf '%s\\n' '@openidea-model\t{app}'")), "i");
        assert_eq!(sync("exit 1"), "if");
        assert_eq!(sync("exit 1"), "f");
        std::fs::write(root.join("app/build.gradle"), "plugins { id 'com.android.library' }").unwrap();
        assert_eq!(sync("exit 1"), "if", "tried again once a build file changed");
    }

    #[cfg(unix)]
    #[test]
    fn a_failed_sync_keeps_the_last_android_modules() {
        use std::os::unix::fs::PermissionsExt;
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        std::fs::write(root.join("settings.gradle"), "include 'app', 'lib'").unwrap();
        std::fs::create_dir_all(root.join("app")).unwrap();
        let cache = root.join("cache");
        let launcher = root.join("gradlew");
        let sync = |script: String| {
            std::fs::write(&launcher, format!("#!/bin/sh\n{script}\n")).unwrap();
            std::fs::set_permissions(&launcher, std::fs::Permissions::from_mode(0o755)).unwrap();
            sync_gradle(root, &cache, &SyncOptions::default(), &CancellationToken::new(), &|_| {}).unwrap();
            let paths: Vec<_> =
                crate::android_modules(root, &cache, &Default::default()).into_iter().map(|m| m.path).collect();
            paths
        };
        let report = |v: serde_json::Value| format!("printf '%s\\n' '@openidea-model\t{v}'");
        let lib = report(serde_json::json!({"path": ":lib", "dir": root.join("lib")}));
        let app = report(serde_json::json!({
            "path": ":app", "dir": root.join("app"),
            "android": {"type": "application", "buildTypes": [{"name": "debug"}]},
        }));
        let app_tasks = report(serde_json::json!({
            "path": ":app", "dir": root.join("app"),
            "android": {"type": "application", "buildTypes": [{"name": "debug"}], "unitTestTasks": ["testDebugUnitTest"]},
        }));
        let fail = "echo FAILURE; exit 1".to_owned();
        assert_eq!(sync(format!("{lib}\n{app}")), [":app"]);
        assert_eq!(sync(fail.clone()), [":app"]);
        assert_eq!(sync(fail.clone()), [":app"], "kept through repeated failures");
        let mut model = gradle::load(root).unwrap();
        apply_gradle_cache(root, &cache, &mut model);
        assert!(model.sync_error.is_some());
        assert!(model.projects.iter().any(|p| p.path == ":lib"), "the scripts still list the other modules");
        // A module only Gradle saw (a computed include) keeps its unit test tasks too.
        std::fs::write(root.join("settings.gradle"), "include 'lib'").unwrap();
        let model =
            crate::load_linked(root, &cache, None, &Default::default(), &Default::default(), &Default::default());
        let projects = &model.gradle[0].projects;
        let kept = projects.iter().find(|p| p.path == ":app").unwrap();
        assert!(kept.android);
        assert_eq!(kept.test_tasks.as_ref().unwrap()[0].name, "testDebugUnitTest");
        assert!(projects.iter().any(|p| p.path == ":lib" && !p.android));
        // Its build script counts as read: another failure shows the error, not "files changed".
        std::fs::create_dir_all(root.join("app")).unwrap();
        std::fs::write(root.join("app/build.gradle"), "// android").unwrap();
        let load = || {
            crate::load_linked(root, &cache, None, &Default::default(), &Default::default(), &Default::default())
                .gradle
                .remove(0)
        };
        assert!(load().stale, "the script is new");
        let resync = |script: &str| {
            std::fs::write(&launcher, format!("#!/bin/sh\n{script}\n")).unwrap();
            let options = SyncOptions::default();
            sync_gradle_model(root, &cache, &load(), &options, &CancellationToken::new(), &|_| {}).unwrap();
            let model = load();
            assert!(!model.stale, "stale after: {script}");
            model.sync_error.is_some()
        };
        assert!(resync(&fail));
        assert!(!resync(&format!("{lib}\n{app_tasks}")));
        assert!(resync(&fail), "the first failure after a success");
        assert!(resync(&fail));
        // Moved by the scripts since: the old report says nothing about the new folder.
        std::fs::write(root.join("settings.gradle"), "include 'app'\nproject(':app').projectDir = file('moved')")
            .unwrap();
        let moved = load().projects.into_iter().find(|p| p.path == ":app").unwrap();
        assert_eq!((moved.dir.as_str(), moved.android, moved.test_tasks), ("moved", false, None));
        assert!(sync(lib.clone()).is_empty(), "a successful sync confirms the removal");
        assert!(sync(fail.clone()).is_empty());
        assert_eq!(sync(format!("{lib}\n{app}")), [":app"]);
        std::fs::rename(root.join("app"), root.join("moved")).unwrap();
        assert!(sync(fail).is_empty(), "its folder is gone");
    }

    #[cfg(unix)]
    #[test]
    fn gradle_sync_uses_resolved_command_and_environment() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        std::fs::write(root.join("build.gradle"), "").unwrap();
        let launcher = root.join("configured-gradle");
        std::fs::write(&launcher, "#!/bin/sh\nprintf '%s\\n' \"$JAVA_HOME\" \"$GRADLE_USER_HOME\" > actual-env\n")
            .unwrap();
        std::fs::set_permissions(&launcher, std::fs::Permissions::from_mode(0o755)).unwrap();
        let options = SyncOptions {
            gradle_command: Some(launcher.to_string_lossy().into_owned()),
            env: BTreeMap::from([
                ("JAVA_HOME".into(), "/jdk21".into()),
                ("GRADLE_USER_HOME".into(), "/gradle-cache".into()),
            ]),
            ..Default::default()
        };
        sync_gradle(root, &root.join("cache"), &options, &CancellationToken::new(), &|_| {}).unwrap();
        assert_eq!(std::fs::read_to_string(root.join("actual-env")).unwrap(), "/jdk21\n/gradle-cache\n");
    }

    #[cfg(unix)]
    #[test]
    fn gradle_task_listing_keeps_the_configuration_cache_for_isolated_projects() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        std::fs::write(root.join("settings.gradle"), "include 'app'").unwrap();
        std::fs::write(
            root.join("gradle.properties"),
            "org.gradle.configuration-cache=true\norg.gradle.isolated-projects=true\n",
        )
        .unwrap();
        let launcher = root.join("gradlew");
        let app = serde_json::json!({"path": ":app", "dir": root.join("app")});
        std::fs::write(
            &launcher,
            format!(
                r#"#!/bin/sh
printf '%s\n' "$@" >> actual-args
printf '%s\n' 'Build tasks' '-----------' 'app:assembleDemo - Assembles the demo.'
printf '@openidea-model\t%s\n' '{app}'
"#
            ),
        )
        .unwrap();
        std::fs::set_permissions(&launcher, std::fs::Permissions::from_mode(0o755)).unwrap();
        let options = SyncOptions {
            env: BTreeMap::from([("GRADLE_USER_HOME".into(), root.join("gradle-home").to_string_lossy().into_owned())]),
            ..Default::default()
        };
        let cache = root.join("cache");
        sync_gradle(root, &cache, &options, &CancellationToken::new(), &|_| {}).unwrap();
        let args = std::fs::read_to_string(root.join("actual-args")).unwrap();
        assert!(!args.contains("configuration-cache=false"), "{args}");
        assert!(!args.contains("isolated-projects=false"), "{args}");
        assert!(args.lines().any(|arg| arg == gradle::ISOLATED_PROJECTS_ARG), "{args}");
        assert!(args.ends_with("tasks\n--all\n"), "{args}");
        let cached: GradleCache = read_cache(&cache, GRADLE_CACHE).unwrap();
        assert!(cached.tasks.iter().any(|(project, task)| project == ":app" && task.name == "assembleDemo"));
    }

    #[cfg(unix)]
    #[test]
    fn gradle_sync_without_isolated_projects_uses_plain_lifecycle_output() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        std::fs::write(root.join("build.gradle"), "").unwrap();
        let launcher = root.join("gradle-stub");
        std::fs::write(&launcher, "#!/bin/sh\nprintf '%s\\n' \"$@\" >> actual-args\n").unwrap();
        std::fs::set_permissions(&launcher, std::fs::Permissions::from_mode(0o755)).unwrap();
        let options = SyncOptions {
            gradle_command: Some(launcher.to_string_lossy().into_owned()),
            env: BTreeMap::from([("GRADLE_USER_HOME".into(), root.join("gradle-home").to_string_lossy().into_owned())]),
            ..Default::default()
        };
        let cache = root.join("cache");
        sync_gradle(root, &cache, &options, &CancellationToken::new(), &|_| {}).unwrap();
        let script = gradle::cache_dir(&cache, "").join("openidea-model.gradle").to_string_lossy().into_owned();
        let expected = [
            "--console=plain",
            "-Dorg.gradle.configuration-cache=false",
            "-Dorg.gradle.unsafe.configuration-cache=off",
            "--init-script",
            script.as_str(),
            "tasks",
            "--all",
        ]
        .join("\n");
        assert_eq!(std::fs::read_to_string(root.join("actual-args")).unwrap(), expected + "\n");
        assert_eq!(std::fs::read_to_string(&script).unwrap(), MODEL_INIT_SCRIPT);
    }

    #[test]
    fn inherited_pom_changes_invalidate_the_child_cache() {
        parent_changes_invalidate_the_child_cache("shared/pom.xml", "<relativePath>../shared/pom.xml</relativePath>");
        parent_changes_invalidate_the_child_cache("pom.xml", "<relativePath/>");
    }

    fn parent_changes_invalidate_the_child_cache(parent: &str, relative: &str) {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("app");
        let cache = tmp.path().join("cache");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::create_dir_all(tmp.path().join("shared")).unwrap();
        let parent = tmp.path().join(parent);
        let write_version = |version: &str| {
            std::fs::write(
                &parent,
                format!(
                    "<project><groupId>g</groupId><artifactId>parent</artifactId><version>1</version>\
                 <packaging>pom</packaging><properties><lib.version>{version}</lib.version></properties></project>"
                ),
            )
            .unwrap();
        };
        write_version("1");
        std::fs::write(
            root.join("pom.xml"),
            r#"<project><parent><groupId>g</groupId><artifactId>parent</artifactId><version>1</version>
            RELATIVE</parent><artifactId>child</artifactId>
            <dependencies><dependency><groupId>g</groupId><artifactId>lib</artifactId>
            <version>${lib.version}</version></dependency></dependencies></project>"#
                .replace("RELATIVE", relative),
        )
        .unwrap();
        let load = || maven::load_with_repo(&root, None);
        let original = load();
        let cached = MavenCache {
            version: MAVEN_CACHE_VERSION,
            hash: hash_files(&maven::build_files(&root, &original)),
            verbose: true,
            projects: vec![CachedMavenProject {
                key: original.projects[0].key(),
                dependencies: original.projects[0].dependencies.clone(),
                ..Default::default()
            }],
            ..Default::default()
        };
        write_cache(&cache, MAVEN_CACHE, &cached).unwrap();
        let read = || {
            let mut model = load();
            apply_maven_cache(&root, &cache, &mut model);
            model
        };
        assert!(!read().stale);
        write_version("2");
        let changed = read();
        assert!(changed.stale);
        assert_eq!(changed.projects[0].dependencies[0].version.as_deref(), Some("2"));
        std::fs::remove_file(parent).unwrap();
        assert!(read().stale);
    }

    #[test]
    fn maven_option_files_make_the_cache_stale_once_recorded() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("p");
        let cache_dir = tmp.path().join("cache");
        std::fs::create_dir_all(root.join(".mvn")).unwrap();
        std::fs::write(root.join("pom.xml"), "<project><groupId>g</groupId><artifactId>a</artifactId></project>")
            .unwrap();
        std::fs::write(root.join(".mvn/maven.config"), "-Pextra\n").unwrap();
        let load = || maven::load_with_repo(&root, None);
        let write = |option_hash: Option<String>| {
            let model = load();
            let cache = MavenCache {
                version: MAVEN_CACHE_VERSION,
                hash: hash_files(&maven::build_files(&root, &model)),
                verbose: true,
                option_hash,
                ..MavenCache::default()
            };
            write_cache(&cache_dir, MAVEN_CACHE, &cache).unwrap();
            model
        };
        let read = || {
            let mut model = load();
            apply_maven_cache(&root, &cache_dir, &mut model);
            model
        };
        // The upgrade alone doesn't trigger a reload, but the next workspace reload must include it.
        let model = write(None);
        let legacy = read();
        assert!(!legacy.stale);
        assert!(legacy.untracked_inputs);
        write(Some(hash_files(&model.option_files)));
        let current = read();
        assert!(!current.stale);
        assert!(!current.untracked_inputs);
        std::fs::write(root.join(".mvn/maven.config"), "-Pother\n").unwrap();
        assert!(read().stale);
        std::fs::remove_file(root.join(".mvn/maven.config")).unwrap();
        assert!(read().stale);
    }

    #[test]
    fn resolution_tracks_order_and_transitive_artifacts_but_not_omissions() {
        let library = MavenDependency { artifact_id: "lib".into(), ..Default::default() };
        let mut bridge =
            MavenDependency { artifact_id: "bridge".into(), children: vec![library.clone()], ..Default::default() };
        let digest = |d: &MavenDependency| resolution(std::slice::from_ref(d));
        let original = digest(&bridge);
        let child = &mut bridge.children[0];
        child.managed_from = Some("old".into());
        assert_eq!(original, digest(&bridge));
        bridge.children[0].scope = "runtime".into();
        assert_ne!(original, digest(&bridge));
        bridge.children[0].omitted = Some(maven::Omission::Duplicate);
        let omitted = digest(&bridge);
        bridge.children.clear();
        assert_eq!(omitted, digest(&bridge));
        assert_ne!(original, omitted);
        assert_ne!(resolution(&[bridge.clone(), library.clone()]), resolution(&[library, bridge]));
    }

    #[test]
    fn caches_merge_and_go_stale() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("p");
        let cache_dir = tmp.path().join("cache");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("pom.xml"), "<project><groupId>g</groupId><artifactId>a</artifactId></project>")
            .unwrap();
        let mut model = maven::load_with_repo(&root, None);
        assert!(model.synced_at.is_none());
        let cache = MavenCache {
            version: MAVEN_CACHE_VERSION,
            hash: hash_files(&maven::build_files(&root, &model)),
            at_ms: 5.0,
            error: None,
            verbose: true,
            jdk_activations: None,
            option_hash: None,
            projects: vec![CachedMavenProject {
                key: "g:a".into(),
                pom: None,
                plugins: vec![maven::plugin(
                    "org.apache.maven.plugins",
                    "maven-clean-plugin",
                    Some("3.2.0".into()),
                    &[],
                    None,
                )],
                dependencies: vec![MavenDependency { artifact_id: "dep".into(), ..MavenDependency::default() }],
            }],
            ..Default::default()
        };
        write_cache(&cache_dir, MAVEN_CACHE, &cache).unwrap();
        apply_maven_cache(&root, &cache_dir, &mut model);
        assert_eq!(model.synced_at, Some(5.0));
        assert!(!model.stale);
        assert_eq!(model.projects[0].plugins.len(), 1);
        assert_eq!(model.projects[0].dependencies[0].artifact_id, "dep");
        // Upgrade from a cache with trees but no digest. A failed run can have no tree at all.
        let digest = resolution(&model.projects[0].dependencies);
        assert_eq!(model.projects[0].resolution, Some(digest));
        let failed = MavenCache {
            error: Some("failed".into()),
            projects: Vec::new(),
            resolutions: Some(BTreeMap::from([("pom.xml".into(), digest)])),
            ..cache
        };
        write_cache(&cache_dir, MAVEN_CACHE, &failed).unwrap();
        let mut model = maven::load_with_repo(&root, None);
        apply_maven_cache(&root, &cache_dir, &mut model);
        assert_eq!(model.projects[0].resolution, Some(digest));

        std::fs::write(
            root.join("pom.xml"),
            "<project><groupId>g</groupId><artifactId>a</artifactId><version>2</version>\
             <dependencies><dependency><groupId>g</groupId><artifactId>fresh</artifactId><version>1</version></dependency></dependencies>\
             </project>",
        )
        .unwrap();
        let mut model = maven::load_with_repo(&root, None);
        apply_maven_cache(&root, &cache_dir, &mut model);
        assert!(model.stale);
        // The POM changed: the stale effective dependencies must not hide the new one (#249).
        assert_eq!(model.projects[0].dependencies[0].artifact_id, "fresh");
    }

    #[test]
    fn a_cache_from_an_older_ide_is_ignored() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("p");
        let cache_dir = tmp.path().join("cache");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("pom.xml"), "<project><groupId>g</groupId><artifactId>a</artifactId></project>")
            .unwrap();
        let mut model = maven::load_with_repo(&root, None);
        let cache = MavenCache {
            // What an older build wrote: no plugin descriptors were read back then, so
            // its goal lists would shadow the ones the model now knows.
            version: 0,
            hash: hash_files(&maven::build_files(&root, &model)),
            at_ms: 5.0,
            error: None,
            verbose: true,
            jdk_activations: None,
            option_hash: None,
            projects: vec![CachedMavenProject {
                key: "g:a".into(),
                pom: None,
                plugins: vec![maven::plugin(
                    "org.apache.maven.plugins",
                    "maven-clean-plugin",
                    Some("3.2.0".into()),
                    &[],
                    None,
                )],
                dependencies: vec![MavenDependency { artifact_id: "cached".into(), ..MavenDependency::default() }],
            }],
            ..Default::default()
        };
        write_cache(&cache_dir, MAVEN_CACHE, &cache).unwrap();
        apply_maven_cache(&root, &cache_dir, &mut model);
        assert!(model.synced_at.is_none(), "the cache is dropped, the model stays unsynced");
        assert!(model.projects[0].dependencies.iter().all(|d| d.artifact_id != "cached"));
    }

    #[test]
    fn gradle_reported_projects_replace_static_ones() {
        let tmp = tempfile::tempdir().unwrap();
        let ws = ide_core::canonicalize(tmp.path()).unwrap();
        let root = ws.join("app");
        let billing = ws.join("billing");
        std::fs::create_dir_all(root.join("shared")).unwrap();
        std::fs::create_dir_all(billing.join("modules/core")).unwrap();
        // Computed includes: nothing a static reading can see.
        std::fs::write(root.join("settings.gradle"), "rootProject.name = 'Shop'\n['billing'].each { includeFlat it }")
            .unwrap();
        std::fs::write(billing.join("modules/core/build.gradle"), "apply plugin: 'java'").unwrap();
        // Built with serde: a Windows path holds backslashes, which raw JSON text would leave unescaped.
        let line = |p: ReportedProject| format!("@openidea-model\t{}\n", serde_json::to_string(&p).unwrap());
        let (r, b) = (root.display().to_string(), billing.display().to_string());
        let core_src = |p: &str| format!("{b}/modules/core/src/{p}");
        let set = |name: &str, test: bool, src: &[&str], res: &[&str]| gradle::ReportedSourceSet {
            name: name.into(),
            test,
            src: src.iter().map(|p| core_src(p)).collect(),
            res: res.iter().map(|p| core_src(p)).collect(),
            ..Default::default()
        };
        // A settings script's own println comes first; task listing lines follow.
        let out = format!(
            "configuring billing\n{}{}{}@openidea-model\t{{broken\n\nOther tasks\n-----------\nbilling:core:jar\n",
            line(ReportedProject { path: ":".into(), dir: r.clone(), ..ReportedProject::default() }),
            line(ReportedProject {
                path: ":billing".into(),
                dir: b.clone(),
                java: Some(17),
                ..ReportedProject::default()
            }),
            line(ReportedProject {
                path: ":billing:core".into(),
                dir: format!("{b}/modules/core"),
                java: Some(21),
                source_sets: vec![
                    set("main", false, &["main/java"], &["main/resources"]),
                    set("test", true, &["main/java", "test/java"], &[]),
                ],
                ..ReportedProject::default()
            }),
        );
        let projects = parse_reported_projects(&out);
        assert_eq!(projects.len(), 3, "the malformed line is skipped");
        // As the init script prints a set whose resources Gradle filters or renames.
        let processed = parse_reported_projects(&format!(
            "@openidea-model\t{}",
            r#"{"path":":","dir":"/p","sourceSets":[{"name":"main","test":false,"src":[],"res":[],"processed":{"task":"processResources","dir":"/p/build/resources/main"}}]}"#
        ));
        assert_eq!(
            processed[0].source_sets[0].processed,
            Some(gradle::ProcessedResources { task: "processResources".into(), dir: "/p/build/resources/main".into() })
        );
        let src = |p: &str| PathBuf::from(core_src(p));
        let core = PathBuf::from(format!("{b}/modules/core"));
        assert_eq!(
            gradle::reported_source_roots(&projects, &Default::default()),
            [
                (src("main/java"), gradle::ReportedRoot::Source, core.clone()),
                (src("main/resources"), gradle::ReportedRoot::Resources, core.clone()),
                (src("test/java"), gradle::ReportedRoot::Test, core),
            ]
        );
        let mut model = gradle::load(&root).unwrap();
        assert_eq!(model.projects.len(), 1);
        gradle::merge_reported_projects(&root, &mut model, &projects);
        let paths: Vec<_> = model.projects.iter().map(|p| (p.path.as_str(), p.name.as_str())).collect();
        assert_eq!(paths, [(":", "Shop"), (":billing", "billing"), (":billing:core", "core")]);
        assert_eq!(model.projects[0].dir, "");
        assert!(root.join(model.projects[2].build_file.as_ref().unwrap()).is_file());
        assert_eq!(
            gradle::external_roots(&root, model.projects.iter().map(|p| p.dir.as_str())),
            std::slice::from_ref(&billing)
        );
        assert_eq!(model.java_version, Some(21), "the newest version any module needs");
        assert_eq!(
            gradle::parse_tasks(&out),
            [(":billing:core".into(), GradleTask { name: "jar".into(), group: "other".into(), description: None })]
        );

        // The cached projects are parsed once per change of the cache file.
        let cache_dir = ws.join("cache");
        let write = |projects: &[ReportedProject]| {
            let cache = GradleCache { projects: projects.to_vec(), ..GradleCache::default() };
            write_cache(&cache_dir, GRADLE_CACHE, &cache).unwrap();
        };
        write(&projects);
        let first = reported_gradle_projects(&cache_dir);
        assert!(Arc::ptr_eq(&first, &reported_gradle_projects(&cache_dir)), "unchanged: not parsed again");
        assert_eq!(crate::gradle_external_roots(&root, &cache_dir, &Default::default()), [billing]);
        write(&projects[..1]);
        assert_eq!(reported_gradle_projects(&cache_dir).len(), 1, "a new sync is read");
        std::fs::remove_file(cache_dir.join(GRADLE_CACHE)).unwrap();
        assert!(reported_gradle_projects(&cache_dir).is_empty());
    }

    #[test]
    fn gradle_cache_replaces_tasks_per_project() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("p");
        let cache_dir = tmp.path().join("cache");
        std::fs::create_dir_all(root.join("app")).unwrap();
        std::fs::write(root.join("settings.gradle"), "include 'app'").unwrap();
        std::fs::write(root.join("app/build.gradle"), "apply plugin: 'java'").unwrap();
        let mut model = gradle::load(&root).unwrap();
        let cache = GradleCache {
            hash: hash_gradle_files(&gradle::build_files(&root, &model)),
            at_ms: 1.0,
            error: None,
            tasks: vec![(":app".into(), GradleTask { name: "hello".into(), group: "demo".into(), description: None })],
            projects: [":", ":app"]
                .iter()
                .zip([root.clone(), root.join("app")])
                .map(|(path, dir)| ReportedProject {
                    path: (*path).into(),
                    dir: dir.to_string_lossy().into_owned(),
                    ..Default::default()
                })
                .collect(),
            resources: true,
            test_tasks: true,
            android: true,
            included_tasks: true,
            last_android: Vec::new(),
        };
        write_cache(&cache_dir, GRADLE_CACHE, &cache).unwrap();
        apply_gradle_cache(&root, &cache_dir, &mut model);
        assert_eq!(model.projects[1].tasks.len(), 1);
        assert!(model.projects[0].tasks.iter().any(|t| t.name == "wrapper"), "root keeps its defaults");
        assert!(!model.stale);
        write_cache(&cache_dir, GRADLE_CACHE, &GradleCache { resources: false, ..cache.clone() }).unwrap();
        let mut m = gradle::load(&root).unwrap();
        apply_gradle_cache(&root, &cache_dir, &mut m);
        assert!(m.stale, "synced before resource processing was read");
        for (build, stale) in [(None, false), (Some(":buildSrc"), false), (Some(":inc"), true)] {
            let mut old = GradleCache { included_tasks: false, ..cache.clone() };
            old.projects[1].build = build.map(Into::into);
            write_cache(&cache_dir, GRADLE_CACHE, &old).unwrap();
            let mut m = gradle::load(&root).unwrap();
            apply_gradle_cache(&root, &cache_dir, &mut m);
            assert_eq!(m.stale, stale, "synced before the tasks of included builds were read: {build:?}");
        }
        write_cache(&cache_dir, GRADLE_CACHE, &GradleCache { android: false, ..cache.clone() }).unwrap();
        let mut m = gradle::load(&root).unwrap();
        apply_gradle_cache(&root, &cache_dir, &mut m);
        assert!(!m.stale, "a build without Android needs no new sync for the Android model");
        std::fs::write(root.join("app/build.gradle"), "plugins { id 'com.android.application' }").unwrap();
        let mut m = gradle::load(&root).unwrap();
        let hash = hash_gradle_files(&gradle::build_files(&root, &m));
        write_cache(&cache_dir, GRADLE_CACHE, &GradleCache { hash: hash.clone(), ..cache.clone() }).unwrap();
        apply_gradle_cache(&root, &cache_dir, &mut m);
        assert!(!m.stale, "the same scripts, synced with the Android model");
        write_cache(&cache_dir, GRADLE_CACHE, &GradleCache { hash, android: false, ..cache.clone() }).unwrap();
        let mut m = gradle::load(&root).unwrap();
        apply_gradle_cache(&root, &cache_dir, &mut m);
        assert!(m.stale, "an Android build synced before the Android model was read");
        std::fs::write(root.join("app/build.gradle"), "apply plugin: 'java'").unwrap();
        let mut unread = cache.clone();
        unread.projects[0].android = Some(Default::default());
        write_cache(&cache_dir, GRADLE_CACHE, &unread).unwrap();
        let mut m = gradle::load(&root).unwrap();
        apply_gradle_cache(&root, &cache_dir, &mut m);
        assert!(m.stale, "synced before the unit test tasks were read");
        write_cache(&cache_dir, GRADLE_CACHE, &cache).unwrap();

        let stale_after = |script: &str| {
            std::fs::write(root.join("app/build.gradle"), script).unwrap();
            let mut m = gradle::load(&root).unwrap();
            apply_gradle_cache(&root, &cache_dir, &mut m);
            m.stale
        };
        assert!(!stale_after("// a note\napply   plugin: 'java'\n"), "comments and spacing don't count");
        assert!(stale_after("apply plugin: 'groovy'"));
        std::fs::write(root.join("app/build.gradle"), "apply plugin: 'java'").unwrap();
        std::fs::write(root.join("gradle.properties"), "org.gradle.jvmargs=-Xmx2g").unwrap();
        let mut m = gradle::load(&root).unwrap();
        apply_gradle_cache(&root, &cache_dir, &mut m);
        assert!(m.stale, "gradle.properties is watched");
    }

    #[test]
    fn applied_script_edits_invalidate_the_cached_gradle_model() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("project");
        let cache_dir = tmp.path().join("cache");
        std::fs::create_dir_all(root.join("gradle")).unwrap();
        std::fs::write(root.join("build.gradle"), "apply from: 'gradle/dependencies.gradle'").unwrap();
        let applied = root.join("gradle/dependencies.gradle");
        std::fs::write(&applied, "implementation 'g:a:1'").unwrap();
        let model = gradle::load(&root).unwrap();
        let cache = GradleCache {
            hash: hash_gradle_files(&gradle::build_files(&root, &model)),
            projects: vec![ReportedProject {
                path: ":".into(),
                dir: root.to_string_lossy().into_owned(),
                ..Default::default()
            }],
            resources: true,
            test_tasks: true,
            android: true,
            ..Default::default()
        };
        write_cache(&cache_dir, GRADLE_CACHE, &cache).unwrap();
        let stale = || {
            let mut model = gradle::load(&root).unwrap();
            apply_gradle_cache(&root, &cache_dir, &mut model);
            model.stale
        };
        assert!(!stale());
        std::fs::write(&applied, "// comment\nimplementation   'g:a:1'\n").unwrap();
        assert!(!stale());
        std::fs::write(&applied, "implementation 'g:a:2'").unwrap();
        assert!(stale());
        std::fs::remove_file(&applied).unwrap();
        assert!(stale());
    }

    #[test]
    fn the_offline_mode_of_the_last_sync_is_kept_for_the_language_server() {
        let tmp = tempfile::tempdir().unwrap();
        let cache = tmp.path().join("cache");
        assert!(!maven_offline(&cache), "never synced: online");
        assert!(save_maven_offline(&cache, true).unwrap());
        assert!(maven_offline(&cache));
        assert!(!save_maven_offline(&cache, true).unwrap(), "unchanged");
        assert!(save_maven_offline(&cache, false).unwrap());
        assert!(!maven_offline(&cache));
        assert!(!save_maven_offline(&tmp.path().join("other"), false).unwrap(), "online is the default");
    }

    const DEPENDENCY_TREE: &str = "org.apache.maven.plugins:maven-dependency-plugin:3.8.1:tree";
    const DEPENDENCY_TREE_JAR: &str =
        "org/apache/maven/plugins/maven-dependency-plugin/3.8.1/maven-dependency-plugin-3.8.1.jar";

    #[test]
    fn sync_reads_verbose_trees_with_a_pinned_plugin_unless_offline_without_it() {
        let tmp = tempfile::tempdir().unwrap();
        let help = "org.apache.maven.plugins:maven-help-plugin:3.5.1:effective-pom";
        let online = maven_sync_goals(Path::new("e.xml"), false, Some(tmp.path()), None);
        assert_eq!(online, [help, "-Doutput=e.xml", DEPENDENCY_TREE, "-Dverbose"]);
        // Offline with neither plugin cached: `effective-pom` is skipped so `mvn -o` does not fail
        // on an uncached `maven-help-plugin`, and the tree falls back to the project's own version.
        let offline = maven_sync_goals(Path::new("e.xml"), true, Some(tmp.path()), None);
        assert_eq!(offline, ["dependency:tree", "-Dverbose"]);
        // #5757 / #5844: offline, plugins in the local repository are named by their coordinates,
        // since the prefix needs group metadata a repository filled from a private mirror may lack;
        // a repository with `maven-dependency-plugin` but no 3.x `maven-help-plugin` runs only the tree.
        for (artifact, version) in [("maven-help-plugin", "2.2"), ("maven-dependency-plugin", "3.6.1")] {
            let jar =
                tmp.path().join(format!("org/apache/maven/plugins/{artifact}/{version}/{artifact}-{version}.jar"));
            std::fs::create_dir_all(jar.parent().unwrap()).unwrap();
            std::fs::write(&jar, "").unwrap();
        }
        let offline = maven_sync_goals(Path::new("e.xml"), true, Some(tmp.path()), None);
        assert_eq!(offline, ["org.apache.maven.plugins:maven-dependency-plugin:3.6.1:tree", "-Dverbose"]);
        let help_jar = tmp.path().join("org/apache/maven/plugins/maven-help-plugin/3.4.0/maven-help-plugin-3.4.0.jar");
        std::fs::create_dir_all(help_jar.parent().unwrap()).unwrap();
        std::fs::write(&help_jar, "").unwrap();
        // A version folder without its jar (only the POM was fetched) doesn't count.
        std::fs::create_dir_all(tmp.path().join("org/apache/maven/plugins/maven-help-plugin/3.10.0")).unwrap();
        let offline = maven_sync_goals(Path::new("e.xml"), true, Some(tmp.path()), None);
        assert_eq!(offline[0], "org.apache.maven.plugins:maven-help-plugin:3.4.0:effective-pom");
        assert_eq!(offline[2], "org.apache.maven.plugins:maven-dependency-plugin:3.6.1:tree");
        // Downloaded by an online sync: offline keeps using it, the project's version may be missing.
        let jar = tmp.path().join(DEPENDENCY_TREE_JAR);
        std::fs::create_dir_all(jar.parent().unwrap()).unwrap();
        std::fs::write(&jar, "").unwrap();
        assert_eq!(maven_sync_goals(Path::new("e.xml"), true, Some(tmp.path()), None)[2], DEPENDENCY_TREE);
    }

    /// #8114: an old Maven gets plugin versions it can load, also for the verbose tree.
    #[test]
    fn sync_goals_follow_the_maven_version() {
        let tmp = tempfile::tempdir().unwrap();
        let goals = maven_sync_goals(Path::new("e.xml"), false, Some(tmp.path()), Some((3, 3, 9)));
        assert_eq!(
            goals,
            [
                "org.apache.maven.plugins:maven-help-plugin:3.3.0:effective-pom",
                "-Doutput=e.xml",
                "org.apache.maven.plugins:maven-dependency-plugin:3.6.1:tree",
                "-Dverbose",
            ]
        );
    }

    #[test]
    fn cache_written_before_omissions_existed_still_loads() {
        let json = r#"{"hash":"x","at_ms":1.0,"error":null,"projects":[{"key":"g:a","plugins":[],
            "dependencies":[{"groupId":"g","artifactId":"d","version":"1","type":"jar","classifier":null,
            "scope":"compile","optional":false,"children":[]}]}]}"#;
        let cache: MavenCache = serde_json::from_str(json).unwrap();
        assert!(cache.projects[0].dependencies[0].resolved());
        assert!(!cache.verbose, "reloaded to read the omitted occurrences");
    }

    #[test]
    fn progress_and_error_lines() {
        assert_eq!(
            maven_building("[INFO] Building core 1.0-SNAPSHOT        [2/3]"),
            Some(("core 1.0-SNAPSHOT".into(), 2, 3))
        );
        assert_eq!(maven_building("[INFO] Building jar: x.jar"), None);
        let text = "[INFO] x\n[ERROR] Failed to execute goal\n[ERROR] \n[ERROR] Re-run Maven using -X\n";
        let out = |text: &str, truncated| crate::process::Output { success: false, text: text.to_owned(), truncated };
        assert_eq!(error_summary(&out(text, false)), "Failed to execute goal");
        let text = "[INFO] root ... SUCCESS [  0.001 s]\n[ERROR] lib ........ FAILURE [  0.040 s]\n[ERROR] BUILD FAILURE\n\
                    [ERROR] Plugin x:y:1 could not be resolved: -> [Help 1]\n[ERROR] [Help 1] http://x\n";
        assert_eq!(error_summary(&out(text, false)), "Plugin x:y:1 could not be resolved: -> [Help 1]");
        let text = "[ERROR] [ERROR] Some problems were encountered while processing the POMs:\n\
                    [FATAL] Non-parseable POM /p/a/pom.xml: end tag\n @ \n\
                    [ERROR] The build could not read 1 project -> [Help 1]\n[ERROR]   \n\
                    [ERROR]   The project  (/p/a/pom.xml) has 1 error\n\
                    [ERROR]     Non-parseable POM /p/a/pom.xml: end tag @ line 9 -> [Help 2]\n";
        assert_eq!(
            error_summary(&out(text, false)),
            "Non-parseable POM /p/a/pom.xml: end tag @ line 9 -> [Help 2]\nThe project  (/p/a/pom.xml) has 1 error"
        );
        let text = "[ERROR]   The project g:a:1 (/p/a/pom.xml) has 1 error\n[ERROR]     No version @ line 9\n\
                    [ERROR]   The project g:b:1 (/p/b/pom.xml) has 1 error\n[ERROR]     No version @ line 9\n\
                    [ERROR]   The project g:c:1 (/p/c/pom.xml) has 1 error\n[ERROR]     No version @ line 9\n";
        let summary = error_summary(&out(text, false));
        assert!(summary.starts_with("No version @ line 9\nThe project g:a:1 "), "{summary}");
        assert!(summary.contains("g:b:1") && summary.contains("g:c:1"), "{summary}");
        assert_eq!(error_summary(&out("one\nlast line\n\n", false)), "last line");
        let missing_jar = "错误: 找不到或无法加载主类 org.gradle.wrapper.GradleWrapperMain\n";
        assert!(error_summary(&out(missing_jar, false)).starts_with("gradle/wrapper/gradle-wrapper.jar is missing"));
        // A truncated capture says so instead of hiding that lines are missing.
        assert!(error_summary(&out(text, true)).ends_with("this summary may miss lines]"));
        // sbt prints lowercase `[error]` lines and, when loading fails, an interactive
        // retry prompt that must not become the summary.
        let sbt = "[warn] Project loading failed: (r)etry, (q)uit, (l)ast, or (i)gnore? (default: r)\n\
                   [error] /p/build.sbt:1:8: not found: value garbage\n\
                   [error] one error found\n";
        assert_eq!(error_summary(&out(sbt, false)), "/p/build.sbt:1:8: not found: value garbage\none error found");
        // sbt 1.13 prints the definition's compiler errors unprefixed, then only `EvalException`.
        let sbt = "/p/build.sbt:106: error: value setngs is not a member of sbt.Project\n\
                   \x20 .setngs(cnSettings)\n\
                   /p/build.sbt:143: error: not found: value commttings\n\
                   sbt.compiler.EvalException: Type error in expression\n\
                   [error] sbt.compiler.EvalException: Type error in expression\n\
                   [error] Use 'last' for the full log.\n\
                   [warn] Project loading failed: (r)etry, (q)uit, (l)ast, or (i)gnore? (default: r)\n";
        assert_eq!(
            error_summary(&out(sbt, false)),
            "/p/build.sbt:106: error: value setngs is not a member of sbt.Project\n\
             /p/build.sbt:143: error: not found: value commttings"
        );
        // Gradle Kotlin compiler errors must appear first instead of `> Task ...` progress lines.
        let gradle_kt = "> Task :ui:kmpPartiallyResolvedDependenciesChecker\n\
                         > Task :ui:checkKotlinGradlePluginConfigurationErrors SKIPPED\n\
                         > Task :ui:compileAndroidMain FAILED\n\
                         e: file:///D:/p/ExamItemCard.kt:525:9 Unresolved reference 'Box'.\n\
                         FAILURE: Build failed with an exception.\n\
                         * What went wrong:\n\
                         Execution failed for task ':ui:compileAndroidMain'.\n\
                         > A failure occurred while executing org.jetbrains.kotlin.compilerRunner\n";
        let summary = error_summary(&out(gradle_kt, false));
        assert!(summary.starts_with("e: file:///D:/p/ExamItemCard.kt:525:9 Unresolved reference 'Box'."), "{summary}");
        assert!(!summary.contains("> Task :ui:"), "{summary}");
    }

    #[test]
    fn a_truncated_successful_run_is_surfaced_not_silent() {
        let out = |truncated| crate::process::Output { success: true, text: String::new(), truncated };
        assert!(truncation_note(&out(false)).is_none());
        let note = truncation_note(&out(true)).unwrap();
        assert!(note.starts_with("the build printed more than the retained 32 MiB"), "{note}");
        assert!(note.ends_with("the model may be incomplete"));
    }

    #[test]
    fn maven_sync_leaves_out_the_settings_thread_count() {
        // The sync pins its own `-T1`; the user's `-T` (Settings › Maven) would win
        // over it on the mvnd command line and interleave the parsed output.
        let options = ["-s".to_owned(), "settings.xml".to_owned(), "-T".to_owned(), "4".to_owned()];
        assert_eq!(sync_maven_options(&options), ["-s", "settings.xml"]);
        let options = ["--threads".to_owned(), "2C".to_owned(), "-Dmaven.repo.local=/m2".to_owned()];
        assert_eq!(sync_maven_options(&options), ["-Dmaven.repo.local=/m2"]);
        assert_eq!(sync_maven_options(&["-T4".to_owned()]), Vec::<String>::new());
        assert_eq!(sync_maven_options(&["--threads=4".to_owned()]), Vec::<String>::new());
        assert!(sync_maven_options(&[]).is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn maven_sync_skips_excluded_wrappers_except_explicit_links() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        for dir in ["app", "scratch/tool", "scratch/linked"] {
            let path = root.join(dir);
            std::fs::create_dir_all(&path).unwrap();
            std::fs::write(path.join("pom.xml"), "<project><artifactId>app</artifactId></project>").unwrap();
            std::fs::write(path.join("mvnw"), "#!/bin/sh\ntouch synced\n").unwrap();
        }
        let mut options = SyncOptions::default();
        options.maven_settings.linked_projects.push("scratch/linked/pom.xml".into());
        sync_maven_skipping(root, &root.join("cache"), &options, &CancellationToken::new(), &|_| {}, |dir| {
            dir == root.join("scratch")
        })
        .unwrap();
        assert!(root.join("app/synced").exists());
        assert!(root.join("scratch/linked/synced").exists());
        assert!(!root.join("scratch/tool/synced").exists());

        for path in ["app/synced", "scratch/linked/synced"] {
            std::fs::remove_file(root.join(path)).unwrap();
        }
        options.maven_settings.auto_discover = false;
        sync_maven(root, &root.join("cache"), &options, &CancellationToken::new(), &|_| {}).unwrap();
        assert!(!root.join("app/synced").exists());
        assert!(root.join("scratch/linked/synced").exists());
        assert!(!root.join("scratch/tool/synced").exists());
    }

    #[cfg(unix)]
    #[test]
    fn maven_sync_runs_a_wrapper_without_the_execute_bit() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("p");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("pom.xml"), "<project><groupId>g</groupId><artifactId>a</artifactId></project>")
            .unwrap();
        let mvnw = root.join("mvnw");
        std::fs::write(&mvnw, "#!/bin/sh\nprintf '%s\\n' \"$@\" > mvnw-args\n").unwrap();
        std::fs::set_permissions(&mvnw, std::fs::Permissions::from_mode(0o644)).unwrap();
        let cache = tmp.path().join("cache");
        sync_maven(&root, &cache, &SyncOptions::default(), &CancellationToken::new(), &|_| {}).unwrap();
        let args = std::fs::read_to_string(root.join("mvnw-args")).unwrap();
        assert!(args.contains("maven-help-plugin:"), "args: {args}");
        let loaded =
            crate::load_linked(&root, &cache, None, &Default::default(), &Default::default(), &Default::default());
        let maven = loaded.maven.unwrap();
        assert!(maven.synced_at.is_some() && maven.sync_error.is_none(), "{:?}", maven.sync_error);
        assert_eq!(std::fs::metadata(&mvnw).unwrap().permissions().mode() & 0o777, 0o644);
    }

    #[cfg(unix)]
    #[test]
    fn maven_sync_keeps_alternate_pom_results_separate() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let pom = "<project><groupId>g</groupId><artifactId>a</artifactId><version>1</version></project>";
        for name in ["pom.xml", "pom-xc.xml"] {
            std::fs::write(root.join(name), pom).unwrap();
        }
        std::fs::write(
            root.join("mvnw"),
            r#"#!/bin/sh
dep=default
while [ "$#" -gt 0 ]; do
    if [ "$1" = "-f" ] && [ "$2" = "pom-xc.xml" ]; then dep=alternate; fi
    shift
done
printf '%s\n' '[INFO] --- dependency:3.8.1:tree (default-cli) @ a ---' '[INFO] g:a:jar:1' "[INFO] \- g:$dep:jar:1:compile"
"#,
        )
        .unwrap();
        let options = SyncOptions {
            maven_settings: ide_core::settings::MavenSettings {
                linked_projects: vec!["pom-xc.xml".into()],
                ..Default::default()
            },
            ..Default::default()
        };
        let cache = root.join("cache");
        sync_maven(root, &cache, &options, &CancellationToken::new(), &|_| {}).unwrap();
        let mut model = maven::load_linked(root, &options.maven_settings);
        apply_maven_cache(root, &cache, &mut model);
        assert_eq!(model.projects[0].dependencies[0].artifact_id, "default");
        assert_eq!(model.projects[1].dependencies[0].artifact_id, "alternate");
    }

    /// Independent projects side by side, each with a wrapper that logs its run, runs the
    /// project's `hook`, writes the POM as the effective one and prints the dependency
    /// `dep` names (`x:<project>` unless a test changes it).
    #[cfg(unix)]
    struct SideBySide {
        tmp: tempfile::TempDir,
        options: SyncOptions,
    }

    #[cfg(unix)]
    impl SideBySide {
        fn new(names: &[&str]) -> Self {
            // The temporary directory is a symlink on macOS.
            let tmp = tempfile::tempdir_in(ide_core::canonicalize(std::env::temp_dir()).unwrap()).unwrap();
            let repo = tmp.path().join("repo");
            let options = SyncOptions {
                maven_options: vec![format!("-Dmaven.repo.local={}", repo.display())],
                changed_only: true,
                ..Default::default()
            };
            let side = Self { tmp, options };
            for name in names {
                side.add(name);
            }
            side
        }

        fn write(&self, path: &str, text: &str) {
            let path = self.tmp.path().join(path);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, text).unwrap();
        }

        fn add(&self, name: &str) {
            self.pom(name, "");
            self.depend(name, name, "1");
            self.write(
                &format!("p/{name}/mvnw"),
                r#"#!/bin/sh
echo run >> runs
[ -e hook ] && . ./hook
for arg; do case "$arg" in -Doutput=*) cp pom.xml "${arg#-Doutput=}" ;; esac; done
printf '%s\n' '[INFO] --- dependency:3.8.1:tree (default-cli) @ a ---' "[INFO] g:$(sed 's/.*<groupId>g<.groupId><artifactId>\([^<]*\).*/\1/' pom.xml):jar:1" "[INFO] \- $(cat dep)"
[ ! -e fail ]
"#,
            );
        }

        /// Project `name` resolves `x:<artifact>:<version>`, which is in the local repository.
        fn depend(&self, name: &str, artifact: &str, version: &str) {
            self.install(artifact, version, "");
            self.write(&format!("p/{name}/dep"), &format!("x:{artifact}:jar:{version}:compile"));
        }

        fn pom(&self, name: &str, body: &str) {
            let pom = format!(
                "<project><groupId>g</groupId><artifactId>{name}</artifactId><version>1</version>{body}</project>"
            );
            self.write(&format!("p/{name}/pom.xml"), &pom);
        }

        /// Puts `x:<artifact>:<version>` in the local repository.
        fn install(&self, artifact: &str, version: &str, body: &str) {
            let pom = format!(
                "<project><groupId>x</groupId><artifactId>{artifact}</artifactId><version>{version}</version>\
                 <packaging>pom</packaging>{body}</project>"
            );
            self.write(&format!("repo/x/{artifact}/{version}/{artifact}-{version}.pom"), &pom);
            self.write(&format!("repo/x/{artifact}/{version}/{artifact}-{version}.jar"), "");
        }

        fn root(&self) -> PathBuf {
            self.tmp.path().join("p")
        }

        fn cache(&self) -> PathBuf {
            self.tmp.path().join("cache")
        }

        /// Syncs, and returns the projects Maven ran on.
        fn sync(&self) -> Vec<String> {
            sync_maven(&self.root(), &self.cache(), &self.options, &CancellationToken::new(), &|_| {}).unwrap();
            let mut ran: Vec<String> = Vec::new();
            for dir in std::fs::read_dir(self.root()).unwrap().flatten() {
                if let Ok(runs) = std::fs::read_to_string(dir.path().join("runs")) {
                    assert_eq!(runs, "run\n");
                    std::fs::remove_file(dir.path().join("runs")).unwrap();
                    ran.push(dir.file_name().into_string().unwrap());
                }
            }
            ran.sort();
            ran
        }

        /// The lines a sync adds to those of Maven about project `name`.
        fn notes(&self, name: &str) -> Vec<String> {
            let lines = std::sync::Mutex::new(Vec::new());
            let progress = |p: SyncProgress| lines.lock().unwrap().extend(p.line);
            sync_maven(&self.root(), &self.cache(), &self.options, &CancellationToken::new(), &progress).unwrap();
            let _ = std::fs::remove_file(self.root().join(name).join("runs"));
            let mut lines = lines.into_inner().unwrap();
            lines.retain(|line| line.starts_with(&format!("{name}: ")));
            lines
        }

        /// The model with the cached results, checked against a full sync into another cache
        /// and against the effective POM files.
        fn check(&self) -> MavenModel {
            let load = |cache: &Path| {
                let mut model = maven::load_with_repo(&self.root(), None);
                apply_maven_cache(&self.root(), cache, &mut model);
                MavenModel { synced_at: None, ..model }
            };
            let full = self.tmp.path().join("full");
            let options = SyncOptions { changed_only: false, ..self.options.clone() };
            sync_maven(&self.root(), &full, &options, &CancellationToken::new(), &|_| {}).unwrap();
            for dir in std::fs::read_dir(self.root()).unwrap().flatten() {
                let _ = std::fs::remove_file(dir.path().join("runs"));
            }
            let model = load(&self.cache());
            assert!(!model.stale);
            assert_eq!(model, load(&full));
            let tops = model.projects.iter().filter(|p| !p.aggregated).count();
            for n in 0..=tops {
                let read = |cache: &Path| std::fs::read_to_string(cache.join(format!("effective-pom-{n}.xml"))).ok();
                let effective = read(&self.cache());
                assert_eq!(effective, read(&full), "effective-pom-{n}.xml");
                assert_eq!(effective.is_some(), n < tops);
            }
            model
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_reload_runs_maven_only_for_the_project_that_changed() {
        let mut side = SideBySide::new(&["a", "b", "c"]);
        assert_eq!(side.sync(), ["a", "b", "c"], "nothing to keep yet");
        side.pom("b", "<name>changed</name>");
        side.depend("b", "new", "2");
        assert_eq!(side.sync(), ["b"]);
        let model = side.check();
        assert_eq!(
            model.projects.iter().map(|p| &*p.dependencies[0].artifact_id).collect::<Vec<_>>(),
            ["a", "new", "c"]
        );
        assert!(side.sync().is_empty());
        side.check();

        side.options.changed_only = false;
        assert_eq!(side.sync(), ["a", "b", "c"], "a reload by hand runs every project");
    }

    #[cfg(unix)]
    #[test]
    fn a_reload_keeps_results_with_their_project_when_projects_come_and_go() {
        let side = SideBySide::new(&["b", "c", "d"]);
        side.sync();
        side.add("a");
        assert_eq!(side.sync(), ["a"], "added before the others");
        side.check();
        std::fs::remove_dir_all(side.root().join("b")).unwrap();
        assert!(side.sync().is_empty(), "removed from the middle");
        side.check();
        std::fs::rename(side.root().join("a"), side.root().join("z")).unwrap();
        assert_eq!(side.sync(), ["z"], "moved to the end");
        assert_eq!(side.check().projects.iter().map(|p| &*p.dir).collect::<Vec<_>>(), ["c", "d", "z"]);
        assert!(side.sync().is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn a_reload_runs_a_failed_project_again_and_keeps_the_others() {
        let side = SideBySide::new(&["a", "b", "c"]);
        side.write("p/b/fail", "");
        side.sync();
        side.pom("c", "<name>changed</name>");
        assert_eq!(side.sync(), ["b", "c"]);
        let model = side.check();
        assert!(model.sync_error.is_some());
        assert_eq!(model.projects[0].dependencies[0].artifact_id, "a");
        std::fs::remove_file(side.root().join("b/fail")).unwrap();
        assert_eq!(side.sync(), ["b"]);
        assert!(side.check().sync_error.is_none());
        // A project that worked before and fails now is not kept either.
        side.write("p/a/fail", "");
        side.pom("a", "<name>changed</name>");
        assert_eq!(side.sync(), ["a"]);
        assert_eq!(side.sync(), ["a"]);
    }

    /// What a run does that finds no POM of a dependency, with the local repository `repo`.
    #[cfg(unix)]
    fn no_pom(repo: &Path, group: &str, artifact: &str, version: &str) -> String {
        let dir = repo.join(group).join(artifact).join(version);
        format!(
            "mkdir -p '{0}'; : > '{0}/{artifact}-{version}.pom.lastUpdated'\n\
             echo '[WARNING] The POM for {group}:{artifact}:jar:{version} is missing, no dependency information available'",
            dir.display()
        )
    }

    #[cfg(unix)]
    #[test]
    fn a_sync_names_the_dependency_whose_pom_is_missing() {
        let side = SideBySide::new(&["a", "b"]);
        side.write("p/a/dep", "x:lib:jar:9:compile");
        side.write("p/a/hook", &no_pom(&side.tmp.path().join("repo"), "x", "lib", "9"));
        assert_eq!(side.sync(), ["a", "b"]);
        let model = side.check();
        let missing = MissingPom { dependency: "x:lib:9".into(), modules: vec!["a".into()] };
        assert_eq!(model.missing_poms, [missing]);
        // The rest is as after any sync that worked.
        assert!(model.sync_error.is_none());
        assert_eq!(model.projects[0].dependencies[0].artifact_id, "lib");
        assert_eq!(model.projects[1].dependencies[0].artifact_id, "b");
        side.pom("b", "<name>changed</name>");
        assert_eq!(side.sync(), ["a", "b"], "a can't be kept, as before");
        assert_eq!(side.sync(), ["a"]);
        // Published without a POM: nothing is wrong once the artifact is there, without another sync.
        side.write("repo/x/lib/9/lib-9.jar", "");
        assert!(side.check().missing_poms.is_empty());
        // Corrected.
        std::fs::remove_file(side.tmp.path().join("repo/x/lib/9/lib-9.jar")).unwrap();
        assert_eq!(side.check().missing_poms.len(), 1);
        std::fs::remove_file(side.root().join("a/hook")).unwrap();
        side.depend("a", "lib", "1");
        side.sync();
        assert!(side.check().missing_poms.is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn a_missing_pom_that_changes_nothing_is_not_named() {
        // The version that lost to another one.
        let side = SideBySide::new(&["a"]);
        side.write("p/a/dep", "(x:lib:jar:9:compile - omitted for conflict with 1)");
        side.write("p/a/hook", &no_pom(&side.tmp.path().join("repo"), "x", "lib", "9"));
        side.sync();
        let model = side.check();
        assert!(!model.projects[0].dependencies[0].resolved());
        assert!(model.missing_poms.is_empty());
        // A project beside it that was never installed.
        let side = SideBySide::new(&["a", "b"]);
        side.write("p/a/dep", "g:b:jar:1:compile");
        side.write("p/a/hook", &no_pom(&side.tmp.path().join("repo"), "g", "b", "1"));
        side.sync();
        assert!(side.check().missing_poms.is_empty());
        // Its version is only known to Maven.
        side.write(
            "p/b/pom.xml",
            "<project><groupId>g</groupId><artifactId>b</artifactId><version>${revision}</version></project>",
        );
        side.sync();
        assert!(side.check().missing_poms.is_empty());
        // A module that is unlinked in the IDE.
        let mut side = SideBySide::new(&["a"]);
        side.pom("a", "<packaging>pom</packaging><modules><module>x</module></modules>");
        side.write(
            "p/a/x/pom.xml",
            "<project><groupId>g</groupId><artifactId>x</artifactId><version>1</version></project>",
        );
        let tree = "[INFO] --- dependency:3.8.1:tree (default-cli) @ x ---' '[INFO] g:x:jar:1' '[INFO] \\- x:lib:jar:9:compile";
        let hook = no_pom(&side.tmp.path().join("repo"), "x", "lib", "9");
        side.write("p/a/hook", &format!("{hook}\nprintf '%s\\n' '{tree}'"));
        side.sync();
        assert_eq!(side.check().missing_poms.len(), 1);
        side.options.maven_settings.unlinked_projects = vec!["a/x/pom.xml".into()];
        side.sync();
        let mut model = maven::load_with_repo(&side.root(), None);
        apply_maven_cache(&side.root(), &side.cache(), &mut model);
        assert!(model.missing_poms.is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn an_artifact_without_a_pom_is_looked_up_where_maven_keeps_it() {
        let named = |repo: &Path| format!("-Dmaven.repo.local={}", repo.display());
        for source in ["installation", "VM options", "maven.config", "MAVEN_ARGS", "shim", "tail", "-gs", "-s"] {
            let mut side = SideBySide::new(&["a"]);
            side.write("p/a/dep", "x:lib:jar:9:compile");
            let own = side.tmp.path().join("own");
            side.write("p/a/hook", &no_pom(&own, "x", "lib", "9"));
            side.write("user.xml", "<settings/>");
            side.options.maven_options.clear();
            side.options.maven_settings.user_settings = side.tmp.path().join("user.xml").display().to_string();
            side.options.env = ["MAVEN_OPTS", "MAVEN_ARGS"].map(|name| (name.to_owned(), String::new())).into();
            match source {
                "installation" | "shim" | "-gs" | "-s" => {
                    let maven = side.tmp.path().join("maven/bin/mvn");
                    std::fs::create_dir_all(maven.parent().unwrap()).unwrap();
                    std::fs::copy(side.root().join("a/mvnw"), &maven).unwrap();
                    side.options.maven_command = Some(maven.display().to_string());
                    let text = format!("<settings><localRepository>{}</localRepository></settings>", own.display());
                    // A version manager's `mvn` is somewhere else than the installation it starts.
                    let dir = if source == "shim" { "other" } else { "maven" };
                    side.write(&format!("{dir}/conf/settings.xml"), &text);
                    match source {
                        "-gs" => side.write("p/a/.mvn/maven.config", "-gs other.xml"),
                        "-s" => drop(side.options.env.insert("MAVEN_ARGS".into(), "-s other.xml".into())),
                        _ => {}
                    }
                }
                "VM options" => drop(side.options.env.insert("MAVEN_OPTS".into(), named(&own))),
                "maven.config" => side.write("p/a/.mvn/maven.config", &named(&own)),
                "tail" => {
                    side.write("p/a/.mvn/maven.config", &format!("{}\n-Dmaven.repo.local.tail=/shared", named(&own)))
                }
                _ => drop(side.options.env.insert("MAVEN_ARGS".into(), named(&own))),
            }
            side.write("own/x/lib/9/lib-9.jar", "");
            side.sync();
            assert!(side.check().missing_poms.is_empty(), "{source}");
            std::fs::remove_file(own.join("x/lib/9/lib-9.jar")).unwrap();
            assert_eq!(
                side.check().missing_poms.len(),
                usize::from(matches!(source, "installation" | "VM options" | "maven.config")),
                "{source}"
            );
        }
    }

    #[test]
    fn missing_poms_list_every_project_once() {
        let dep = |version: &str| MavenDependency {
            group_id: "x".into(),
            artifact_id: "lib".into(),
            version: Some(version.into()),
            kind: "jar".into(),
            ..Default::default()
        };
        let parent = MavenDependency { children: vec![dep("9"), dep("9")], ..dep("1") };
        let trees = [("g:a".to_owned(), vec![parent]), ("g:b".to_owned(), vec![dep("9")])];
        let text = "[WARNING] The POM for x:lib:jar:tests:9 is missing, no dependency information available\n\
                    [WARNING] The POM for x:lib:jar:1 is invalid, transitive dependencies (if any) will not be available\n";
        let repo = tempfile::tempdir().unwrap();
        // Maven looked for the POM in another repository.
        assert!(missing_poms(text, &trees, repo.path(), |key| Some(key.to_owned())).is_empty());
        std::fs::create_dir_all(repo.path().join("x/lib/9")).unwrap();
        std::fs::write(repo.path().join("x/lib/9/lib-9.pom.lastUpdated"), "").unwrap();
        let missing = missing_poms(text, &trees, repo.path(), |key| Some(key.to_owned()));
        assert_eq!(missing.len(), 1);
        assert_eq!(
            missing[0].pom,
            MissingPom { dependency: "x:lib:9".into(), modules: vec!["g:a".into(), "g:b".into()] }
        );
        // The artifact of one project can be there while the other's isn't.
        let tests = MavenDependency { classifier: Some("tests".into()), ..dep("9") };
        let trees = [("g:a".to_owned(), vec![dep("9")]), ("g:b".to_owned(), vec![tests])];
        let missing = missing_poms(text, &trees, repo.path(), |key| Some(key.to_owned()));
        let files: Vec<_> = missing.iter().map(|m| m.file.file_name().unwrap()).collect();
        assert_eq!(files, ["lib-9.jar", "lib-9-tests.jar"]);
        // Maven stores these types as classified jars, even without an explicit classifier.
        for (kind, classifier) in [("ejb-client", "client"), ("java-source", "sources"), ("javadoc", "javadoc")] {
            let trees = [("g:a".to_owned(), vec![MavenDependency { kind: kind.into(), ..dep("9") }])];
            let warning = format!(
                "[WARNING] The POM for x:lib:jar:{classifier}:9 is missing, no dependency information available"
            );
            let missing = missing_poms(&warning, &trees, repo.path(), |key| Some(key.to_owned()));
            assert_eq!(missing.len(), 1, "{kind}");
            assert_eq!(missing[0].file, repo.path().join(format!("x/lib/9/lib-9-{classifier}.jar")));
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_failed_sync_does_not_repeat_the_password_of_a_repository() {
        let side = SideBySide::new(&["a"]);
        side.write("p/a/fail", "");
        side.write(
            "p/a/hook",
            "echo '[ERROR] Could not transfer artifact x:lib:pom:9 from/to corp (https://me:p@ss/w@repo.corp/maven): 401'",
        );
        side.sync();
        assert_eq!(
            side.check().sync_error.unwrap(),
            "Could not transfer artifact x:lib:pom:9 from/to corp (https://repo.corp/maven): 401"
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_change_while_maven_runs_is_not_taken_for_synced() {
        let side = SideBySide::new(&["a", "b"]);
        side.write("p/a/hook", "sed 's/<version>1/<name>new<\\/name>&/' pom.xml > new && mv new pom.xml && rm hook");
        side.sync();
        assert_eq!(side.sync(), ["a"]);
        assert!(side.sync().is_empty());
        // The first project changes the second one, whose turn has not come yet.
        side.write(
            "p/a/hook",
            "sed 's/<version>1/<name>new<\\/name>&/' ../b/pom.xml > new && mv new ../b/pom.xml && rm hook",
        );
        side.pom("a", "");
        assert_eq!(side.sync(), ["a", "b"]);
        assert!(side.sync().is_empty());
        side.check();
    }

    #[cfg(unix)]
    #[test]
    fn a_kept_project_gets_the_goals_of_a_plugin_downloaded_since() {
        let side = SideBySide::new(&["a"]);
        side.pom("a", "<build><plugins><plugin><groupId>x</groupId><artifactId>demo-maven-plugin</artifactId><version>1</version></plugin></plugins></build>");
        side.sync();
        assert!(side.check().projects[0].plugins.iter().all(|p| p.goals.is_empty()));
        let jar = "repo/x/demo-maven-plugin/1/demo-maven-plugin-1.jar";
        side.write(jar, "");
        let mut zip = zip::ZipWriter::new(std::fs::File::create(side.tmp.path().join(jar)).unwrap());
        zip.start_file("META-INF/maven/plugin.xml", zip::write::SimpleFileOptions::default()).unwrap();
        let descriptor = b"<plugin><mojos><mojo><goal>run</goal></mojo></mojos></plugin>";
        std::io::Write::write_all(&mut zip, descriptor).unwrap();
        zip.finish().unwrap();
        assert!(side.sync().is_empty());
        assert!(side.check().projects[0].plugins.iter().any(|p| p.goals == ["run"]));
    }

    #[cfg(unix)]
    #[test]
    fn a_linked_project_outside_the_folder_keeps_its_results_and_its_launcher_counts() {
        let mut side = SideBySide::new(&["a"]);
        side.depend("a", "lib", "1");
        std::fs::rename(side.root().join("a"), side.tmp.path().join("q")).unwrap();
        let pom = side.tmp.path().join("q/pom.xml");
        let ran = || std::fs::remove_file(pom.with_file_name("runs")).is_ok();
        for linked in [pom.to_string_lossy().into_owned(), "../q/pom.xml".to_owned()] {
            side.options.maven_settings.linked_projects = vec![linked.clone()];
            side.sync();
            assert!(ran(), "{linked}");
            let mut model = maven::load_with_linked(&side.root(), None, &[], std::slice::from_ref(&linked));
            apply_maven_cache(&side.root(), &side.cache(), &mut model);
            assert_eq!(model.projects[0].dependencies[0].artifact_id, "lib", "{linked}");
        }
        side.options.maven_settings.linked_projects = vec![pom.to_string_lossy().into_owned()];
        side.sync();
        assert!(!ran(), "unchanged");
        let mvnw = pom.with_file_name("mvnw");
        std::fs::write(&mvnw, std::fs::read_to_string(&mvnw).unwrap() + "# changed\n").unwrap();
        side.sync();
        assert!(ran(), "launcher");
    }

    #[cfg(unix)]
    #[test]
    fn a_reload_says_whose_earlier_results_it_uses_and_runs_a_project_whose_jar_is_gone() {
        let side = SideBySide::new(&["a", "b"]);
        side.sync();
        std::fs::remove_file(side.tmp.path().join("repo/x/a/1/a-1.jar")).unwrap();
        let lines = std::sync::Mutex::new(Vec::new());
        let progress = |p: SyncProgress| lines.lock().unwrap().extend(p.line);
        sync_maven(&side.root(), &side.cache(), &side.options, &CancellationToken::new(), &progress).unwrap();
        assert!(side.root().join("a/runs").exists());
        assert!(!side.root().join("b/runs").exists());
        let lines = lines.into_inner().unwrap();
        let used: Vec<_> = lines.iter().filter(|line| line.contains("using the results")).collect();
        assert_eq!(
            used,
            ["b: using the results of an earlier sync with the same files. \
              Reload All Maven Projects runs Maven again."]
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_dependency_on_a_version_the_project_just_left_is_external() {
        let side = SideBySide::new(&["a", "b"]);
        let b = |version: &str| {
            format!("<project><groupId>g</groupId><artifactId>b</artifactId><version>{version}</version></project>")
        };
        side.write("p/b/pom.xml", &b("1-SNAPSHOT"));
        side.write("p/b/dep", "g:b:jar:1-SNAPSHOT:compile");
        side.write("p/a/hook", &format!("echo '{}' > ../b/pom.xml", b("2-SNAPSHOT")));
        side.sync();
        assert_eq!(side.sync(), ["b"]);
    }

    #[cfg(unix)]
    #[test]
    fn an_unlinked_module_with_a_snapshot_dependency_runs_its_project() {
        let mut side = SideBySide::new(&["a"]);
        side.pom("a", "<packaging>pom</packaging><modules><module>x</module></modules>");
        side.pom("a/x", "");
        side.write(
            "p/a/x/pom.xml",
            "<project><groupId>g</groupId><artifactId>x</artifactId><version>1</version></project>",
        );
        let tree = "[INFO] --- dependency:3.8.1:tree (default-cli) @ x ---' '[INFO] g:x:jar:1' '[INFO] \\- x:lib:jar:1-SNAPSHOT:compile";
        side.write("p/a/hook", &format!("printf '%s\\n' '{tree}'"));
        side.options.maven_settings.unlinked_projects = vec!["a/x/pom.xml".into()];
        side.sync();
        assert_eq!(side.sync(), ["a"]);
    }

    #[cfg(unix)]
    #[test]
    fn a_reload_stopped_after_the_first_project_is_made_up_for() {
        let side = SideBySide::new(&["a", "b", "c"]);
        side.sync();
        side.pom("a", "<name>changed</name>");
        side.pom("b", "<name>second</name>");
        let cancel = CancellationToken::new();
        let progress = |p: SyncProgress| {
            if p.message == "Reading second" {
                cancel.cancel();
            }
        };
        let stopped = sync_maven(&side.root(), &side.cache(), &side.options, &cancel, &progress).unwrap_err();
        assert_eq!(stopped.kind, ide_core::error::ErrorKind::Cancelled);
        std::fs::remove_file(side.root().join("a/runs")).unwrap();
        let _ = std::fs::remove_file(side.root().join("b/runs"));
        assert_eq!(side.sync(), ["a", "b"]);
        side.check();
    }

    #[cfg(unix)]
    #[test]
    fn a_stopped_reload_leaves_the_last_results() {
        let side = SideBySide::new(&["a", "b"]);
        side.sync();
        let before = std::fs::read(side.cache().join(MAVEN_CACHE)).unwrap();
        let cancel = CancellationToken::new();
        cancel.cancel();
        let stopped = sync_maven(&side.root(), &side.cache(), &side.options, &cancel, &|_| {}).unwrap_err();
        assert_eq!(stopped.kind, ide_core::error::ErrorKind::Cancelled);
        assert_eq!(std::fs::read(side.cache().join(MAVEN_CACHE)).unwrap(), before);
        assert!(side.sync().is_empty());
    }

    /// A profile turned on by a file.
    #[cfg(unix)]
    fn on_file(body: &str) -> String {
        format!(
            "<profiles><profile><id>f</id><activation><file><exists>x</exists></file></activation>{body}</profile></profiles>"
        )
    }

    #[cfg(unix)]
    #[test]
    fn a_reload_runs_a_project_whose_other_inputs_changed() {
        const PARENT: &str =
            "<parent><groupId>x</groupId><artifactId>parent</artifactId><version>1</version><relativePath/></parent>";
        const BOM: &str = "<dependencyManagement><dependencies><dependency><groupId>x</groupId><artifactId>bom</artifactId>\
             <version>1</version><type>pom</type><scope>import</scope></dependency></dependencies></dependencyManagement>";
        type Change = fn(&mut SideBySide);
        let changes: [(&str, Change); 14] = [
            ("parent in the repository", |s| s.install("parent", "1", "<name>n</name>")),
            ("BOM in the repository", |s| s.install("bom", "1", "<name>n</name>")),
            ("parent of the BOM", |s| s.install("base", "1", "<name>n</name>")),
            ("BOM gone", |s| std::fs::remove_dir_all(s.tmp.path().join("repo/x/bom")).unwrap()),
            ("settings", |s| s.write("settings.xml", "<settings><offline>false</offline></settings>")),
            ("maven.config", |s| s.write("p/a/.mvn/maven.config", "-Dx=1\n")),
            ("extensions", |s| s.write("p/a/.mvn/extensions.xml", "<extensions/>")),
            ("launcher", |s| {
                let mvnw = s.root().join("a/mvnw");
                std::fs::write(&mvnw, std::fs::read_to_string(&mvnw).unwrap() + "# changed\n").unwrap();
            }),
            ("file that turns on a profile of the BOM", |s| s.write("p/a/x", "")),
            ("wrapper version", |s| {
                s.write(
                    "p/a/.mvn/wrapper/maven-wrapper.properties",
                    "distributionUrl=https://x/apache-maven-3.9.1-bin.zip",
                )
            }),
            ("profiles", |s| s.options.profiles.push("extra".into())),
            ("offline", |s| s.options.offline = true),
            ("JDK", |s| s.options.jdk_version = Some("21".into())),
            ("environment", |s| drop(s.options.env.insert("LIB_VERSION".into(), "2".into()))),
        ];
        for (name, change) in changes {
            let mut side = SideBySide::new(&["a"]);
            side.install("base", "1", &on_file("<properties><unused>1</unused></properties>").replace(
                "<profiles>",
                "<profiles><profile><id>u</id><activation><file><exists>${unknown}/x</exists></file></activation><properties><other>1</other></properties></profile>",
            ));
            side.install("parent", "1", "");
            side.install("bom", "1", &PARENT.replace("parent</artifactId>", "base</artifactId>"));
            let settings = side.tmp.path().join("settings.xml");
            side.write("settings.xml", "<settings/>");
            side.options.maven_options.extend(["-s".into(), settings.display().to_string()]);
            side.options.maven_settings.user_settings = settings.display().to_string();
            side.pom("a", &format!("{PARENT}{BOM}<description>${{env.LIB_VERSION}}</description>"));
            side.sync();
            assert!(side.sync().is_empty(), "{name}: unchanged");
            change(&mut side);
            assert_eq!(side.sync(), ["a"], "{name}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_change_undone_while_maven_runs_is_not_taken_for_synced() {
        const BOM: &str = "<dependencyManagement><dependencies><dependency><groupId>x</groupId><artifactId>bom</artifactId>\
             <version>1</version><type>pom</type><scope>import</scope></dependency></dependencies></dependencyManagement>";
        const POM: &str =
            "cp pom.xml old; sleep 0.05; echo '<project/>' > pom.xml; sleep 0.05; cat old > pom.xml; rm hook old";
        const MOVED: &str = "mv pom.xml old; echo '<project/>' > pom.xml; sleep 0.05; mv old pom.xml; rm hook";
        const OPTIONS: &str = "mkdir .mvn; echo -Dv=2 > .mvn/maven.config; rm hook";
        for (hook, options_above) in
            [(POM, false), (MOVED, false), (OPTIONS, false), (OPTIONS, true), ("touch x; rm hook", false)]
        {
            let side = SideBySide::new(&["a", "b"]);
            side.install("bom", "1", &on_file("<properties><v>1</v></properties>"));
            side.pom("a", BOM);
            if options_above {
                side.write("p/.mvn/maven.config", "-Dv=1");
            }
            side.write("p/a/hook", hook);
            side.sync();
            let _ = std::fs::remove_dir_all(side.root().join("a/.mvn"));
            let _ = std::fs::remove_file(side.root().join("a/x"));
            side.pom("b", "<name>changed</name>");
            assert_eq!(side.sync(), ["a", "b"], "{hook} {options_above}");
            assert!(side.sync().is_empty(), "{hook} {options_above}");
            side.check();
        }
    }

    /// Project `a` run by a Maven installed in `maven`, on the JDK in `jdk`.
    #[cfg(unix)]
    fn with_installed_maven() -> SideBySide {
        let mut side = SideBySide::new(&["a"]);
        side.write("maven/bin/mvn", &std::fs::read_to_string(side.root().join("a/mvnw")).unwrap());
        let mvn = side.tmp.path().join("maven/bin/mvn");
        std::fs::set_permissions(&mvn, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
        side.options.maven_command = Some(mvn.to_string_lossy().into_owned());
        side.write("jdk/release", "JAVA_VERSION=\"21.0.1\"");
        side.options.env.insert("JAVA_HOME".into(), side.tmp.path().join("jdk").to_string_lossy().into_owned());
        side
    }

    #[cfg(unix)]
    #[test]
    fn a_reload_runs_a_project_whose_maven_jdk_or_environment_changed() {
        type Change = fn(&SideBySide);
        let changes: [(&str, Change); 4] = [
            ("settings of the installation", |s| s.write("maven/conf/settings.xml", "<settings/>")),
            ("settings of a Homebrew installation", |s| s.write("maven/libexec/conf/settings.xml", "<settings/>")),
            ("update of the JDK", |s| s.write("jdk/release", "JAVA_VERSION=\"21.0.2\"")),
            ("environment of the project", |s| {
                ide_core::project_env::set(&s.root(), vec![("LIB_VERSION".into(), Some("2".into()))]);
            }),
        ];
        for (name, change) in changes {
            let side = with_installed_maven();
            side.sync();
            assert!(side.sync().is_empty(), "{name}: unchanged");
            change(&side);
            assert_eq!(side.sync(), ["a"], "{name}");
            assert!(side.sync().is_empty(), "{name}: synced");
            ide_core::project_env::remove(&side.root());
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_reload_always_runs_a_project_with_settings_the_model_cannot_follow() {
        let on_file = format!("<settings>{}</settings>", on_file(""));
        let cases = [
            ("maven/conf/settings.xml", &on_file),
            ("settings.xml", &on_file),
            ("settings.xml", &"not XML".to_owned()),
            ("p/a/.mvn/own.xml", &on_file),
        ];
        for (file, text) in cases {
            let mut side = with_installed_maven();
            let settings = side.tmp.path().join("settings.xml");
            side.write("settings.xml", "<settings/>");
            side.options.maven_settings.user_settings = settings.display().to_string();
            if file.contains("own.xml") {
                side.write("p/a/.mvn/maven.config", "-s\n.mvn/own.xml\n");
            }
            side.write(file, "<settings/>");
            side.sync();
            assert!(side.sync().is_empty(), "{file}: understood");
            side.write(file, text);
            side.sync();
            assert_eq!(side.sync(), ["a"], "{file}: {text}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_repository_the_model_does_not_know_runs_maven_unless_an_option_names_it() {
        const OPTION: &str = "-Dmaven.repo.local=/elsewhere";
        type Setup = fn(&mut SideBySide);
        let cases: [(&str, Setup); 5] = [
            ("JAVA_TOOL_OPTIONS", |s| drop(s.options.env.insert("JAVA_TOOL_OPTIONS".into(), OPTION.into()))),
            ("JDK_JAVA_OPTIONS", |s| drop(s.options.env.insert("JDK_JAVA_OPTIONS".into(), OPTION.into()))),
            ("MAVEN_OPTS", |s| drop(s.options.env.insert("MAVEN_OPTS".into(), OPTION.into()))),
            ("MAVEN_ARGS", |s| drop(s.options.env.insert("MAVEN_ARGS".into(), OPTION.into()))),
            ("MAVEN_ARGS of the project", |s| {
                s.options.env.remove("MAVEN_ARGS");
                ide_core::project_env::set(&s.root(), vec![("MAVEN_ARGS".into(), Some(OPTION.into()))]);
            }),
        ];
        for (name, set) in cases {
            let mut side = with_installed_maven();
            // The machine that runs the tests can have one.
            side.options.env.extend(["MAVEN_OPTS", "MAVEN_ARGS"].map(|name| (name.into(), String::new())));
            let repo = side.tmp.path().join("repo");
            side.write(
                "settings.xml",
                &format!("<settings><localRepository>{}</localRepository></settings>", repo.display()),
            );
            let settings = side.tmp.path().join("settings.xml").display().to_string();
            side.options.maven_settings.user_settings = settings.clone();
            let with_option = std::mem::replace(&mut side.options.maven_options, vec!["-s".into(), settings]);
            side.sync();
            assert!(side.sync().is_empty(), "{name}: not set");
            set(&mut side);
            side.sync();
            assert_eq!(side.sync(), ["a"], "{name}");
            side.options.maven_options = with_option;
            side.sync();
            assert!(side.sync().is_empty(), "{name}: the option wins");
            // One more repository, whatever the option says.
            side.options.env.insert("MAVEN_OPTS".into(), "-Dmaven.repo.local.tail=/elsewhere".into());
            side.sync();
            assert_eq!(side.sync(), ["a"], "{name}: tail");
            ide_core::project_env::remove(&side.root());
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_repository_the_installation_names_too_keeps_the_results() {
        let repository =
            |repo: &Path| format!("<settings><localRepository>{}</localRepository></settings>", repo.display());
        for installed in ["maven/conf/settings.xml", "maven/libexec/conf/settings.xml"] {
            let mut side = with_installed_maven();
            side.options.env.extend(["MAVEN_OPTS", "MAVEN_ARGS"].map(|name| (name.into(), String::new())));
            let settings = side.tmp.path().join("settings.xml").display().to_string();
            side.options.maven_settings.user_settings = settings.clone();
            side.options.maven_options = vec!["-s".into(), settings];
            let repo = side.tmp.path().join("repo");
            side.write("settings.xml", &repository(&repo));
            side.write(installed, &repository(&repo));
            side.sync();
            assert!(side.sync().is_empty(), "{installed}: the same one");
            side.write(installed, &repository(Path::new("/elsewhere")));
            side.sync();
            assert_eq!(
                side.notes("a"),
                ["a: the next automatic reload runs Maven again, because the settings.xml of the Maven installation \
                  names another local repository."],
                "{installed}"
            );
            side.write(installed, &repository(&repo));
            assert!(side.sync().is_empty(), "{installed}: the same one again");
            let link = side.tmp.path().join("link");
            std::os::unix::fs::symlink(&repo, &link).unwrap();
            side.write(installed, &repository(&link));
            side.sync();
            assert!(side.sync().is_empty(), "{installed}: the same one by another path");
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_repository_changed_while_another_project_syncs_is_the_one_checked() {
        let mut side = SideBySide::new(&["a", "b"]);
        side.options.env.extend(["MAVEN_OPTS", "MAVEN_ARGS"].map(|name| (name.into(), String::new())));
        let settings = side.tmp.path().join("settings.xml");
        side.options.maven_settings.user_settings = settings.display().to_string();
        side.options.maven_options = vec!["-s".into(), settings.display().to_string()];
        let named = |repo: &str| {
            let repo = side.tmp.path().join(repo);
            format!("<settings><localRepository>{}</localRepository></settings>", repo.display())
        };
        side.write("settings.xml", &named("repo"));
        side.sync();
        assert!(side.sync().is_empty());
        // The JAR of b is only in the repository named until b's turn.
        for file in ["a/1/a-1.jar", "b/1/b-1.jar"] {
            side.write(&format!("other/x/{file}"), "");
        }
        std::fs::remove_file(side.tmp.path().join("repo/x/b/1/b-1.jar")).unwrap();
        side.write("settings.xml", &named("other"));
        side.write("next.xml", &named("repo"));
        side.write("p/a/hook", &format!("cp ../../next.xml '{}'", settings.display()));
        assert_eq!(side.sync(), ["a", "b"]);
    }

    #[cfg(unix)]
    #[test]
    fn a_repository_or_settings_only_the_environment_of_maven_names_run_maven() {
        for (name, value, reason) in [
            // The IDE runs without this variable, or with another value.
            (
                "CARGO_MANIFEST_DIR",
                "/elsewhere",
                "Maven's environment gives another value to a variable in the local repository of a settings.xml",
            ),
            ("MAVEN_ARGS", "-B -s /elsewhere.xml", "MAVEN_ARGS names a settings.xml"),
        ] {
            let mut side = with_installed_maven();
            side.options.env.extend(["MAVEN_OPTS", "MAVEN_ARGS"].map(|name| (name.into(), String::new())));
            let settings = side.tmp.path().join("settings.xml").display().to_string();
            side.options.maven_settings.user_settings = settings.clone();
            side.options.maven_options = vec!["-s".into(), settings];
            // The same folder whatever the variable is, so that only the check of it can tell.
            let up = "/..".repeat(Path::new(env!("CARGO_MANIFEST_DIR")).components().count());
            let repo = format!("${{env.CARGO_MANIFEST_DIR}}{up}{}", side.tmp.path().join("repo").display());
            let text = format!("<settings><localRepository>{repo}</localRepository></settings>");
            side.write("settings.xml", &text);
            side.write("maven/conf/settings.xml", &text);
            side.sync();
            assert!(side.sync().is_empty(), "{name}: not set");
            side.options.env.insert(name.into(), value.into());
            side.sync();
            assert_eq!(side.notes("a"), [format!("a: the next automatic reload runs Maven again, because {reason}.")]);
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_sync_says_why_the_next_one_runs_maven_again() {
        type Setup = fn(&mut SideBySide);
        let cases: [(&str, Setup); 14] = [
            ("x:lib:1-SNAPSHOT can change without a change in the project", |s| s.depend("a", "lib", "1-SNAPSHOT")),
            ("a version is a range, LATEST or RELEASE, or the effective POM can't be read", |s| {
                s.pom("a", "<dependencies><dependency><groupId>x</groupId><artifactId>l</artifactId><version>[1,2)</version></dependency></dependencies>");
            }),
            ("a parent or BOM is a SNAPSHOT from a repository", |s| {
                s.install("parent", "1-SNAPSHOT", "");
                s.pom(
                    "a",
                    "<parent><groupId>x</groupId><artifactId>parent</artifactId><version>1-SNAPSHOT</version></parent>",
                );
            }),
            ("a file turns on a profile of the POMs, or their parents and BOMs can't be followed", |s| {
                s.pom("a", &on_file(""))
            }),
            ("a parent POM wasn't found or couldn't be read", |s| {
                s.pom("a", "<parent><groupId>x</groupId><artifactId>parent</artifactId><version>1</version></parent>");
            }),
            ("the POM of x:lib:jar:1 is missing or invalid", |s| {
                s.write(
                    "p/a/hook",
                    "echo '[WARNING] The POM for x:lib:jar:1 is missing, no dependency information available'",
                );
            }),
            ("modules can import other versions of a BOM than their parent", |s| {
                s.install("bom", "1", "");
                s.install("bom", "2", "");
                let import = "<dependency><groupId>x</groupId><artifactId>bom</artifactId><version>${b}</version><type>pom</type><scope>import</scope></dependency>";
                s.install("parent", "1", &format!("<properties><b>1</b></properties><dependencyManagement><dependencies>{import}</dependencies></dependencyManagement>"));
                s.pom("a", "<parent><groupId>x</groupId><artifactId>parent</artifactId><version>1</version></parent><properties><b>2</b></properties>");
            }),
            ("the options in the environment name a local repository", |s| {
                s.options.env.insert("MAVEN_OPTS".into(), "-Dmaven.repo.local.tail=/elsewhere".into());
            }),
            ("a file turns on a profile of a settings.xml, or it can't be read", |s| {
                s.write("settings.xml", "not XML");
                s.options.maven_settings.user_settings = s.tmp.path().join("settings.xml").display().to_string();
            }),
            ("Maven wrote no effective POM", |s| {
                let mvnw = s.root().join("a/mvnw");
                std::fs::write(&mvnw, std::fs::read_to_string(&mvnw).unwrap().replace("-Doutput=*)", "-Dnone=*)"))
                    .unwrap();
            }),
            (".mvn/extensions.xml can change versions", |s| s.write("p/a/.mvn/extensions.xml", "<extensions/>")),
            ("the options in .mvn choose the local repository or the settings", |s| {
                s.write("p/a/.mvn/maven.config", "-Dmaven.repo.local=/elsewhere\n");
            }),
            ("Maven reports other modules or versions than the POMs have", |s| {
                s.write(
                    "p/a/hook",
                    "echo '[INFO] --- dependency:3.8.1:tree (default-cli) @ x ---'; echo '[INFO] g:x:jar:1'",
                );
            }),
            ("a POM or setting changed while Maven ran", |s| {
                s.write("p/a/hook", "sleep 0.02; echo '<!-- -->' >> pom.xml")
            }),
        ];
        for (reason, setup) in cases {
            let mut side = SideBySide::new(&["a"]);
            setup(&mut side);
            assert_eq!(side.notes("a"), [format!("a: the next automatic reload runs Maven again, because {reason}.")]);
        }
        let side = SideBySide::new(&["a"]);
        assert!(side.notes("a").is_empty(), "the results are kept");
        std::fs::remove_file(side.tmp.path().join("repo/x/a/1/a-1.jar")).unwrap();
        assert_eq!(side.notes("a"), ["a: Maven runs again, because x:a:1 isn't in the local repository."]);
        side.write("p/a/fail", "");
        side.pom("a", "<name>changed</name>");
        assert!(side.notes("a").is_empty(), "a failure is reported as one");
    }

    #[cfg(unix)]
    #[test]
    fn a_dependency_whose_project_was_added_to_the_folder_runs_maven() {
        let side = SideBySide::new(&["a"]);
        side.depend("a", "lib", "1");
        side.sync();
        assert!(side.sync().is_empty());
        side.add("b");
        side.write(
            "p/b/pom.xml",
            "<project><groupId>x</groupId><artifactId>lib</artifactId><version>1</version></project>",
        );
        assert_eq!(side.sync(), ["a", "b"]);
    }

    #[cfg(unix)]
    #[test]
    fn a_bom_of_the_reactor_itself_is_followed() {
        const IMPORT: &str = "<dependencyManagement><dependencies><dependency><groupId>g</groupId><artifactId>bom</artifactId>\
             <version>${revision}</version><type>pom</type><scope>import</scope></dependency></dependencies></dependencyManagement>";
        let side = SideBySide::new(&["a"]);
        let root = |modules: &str| {
            let body = format!(
                "<packaging>pom</packaging><properties><revision>1-SNAPSHOT</revision></properties>{modules}{IMPORT}"
            );
            side.pom("a", &body);
        };
        let bom = |body: &str| {
            let pom = format!(
                "<project><groupId>g</groupId><artifactId>bom</artifactId><version>${{revision}}</version>\
                 <packaging>pom</packaging><properties><revision>1-SNAPSHOT</revision></properties>{body}</project>"
            );
            side.write("p/a/bom/pom.xml", &pom);
        };
        let library = |version: &str| {
            format!(
                "<dependencyManagement><dependencies><dependency><groupId>x</groupId><artifactId>lib</artifactId>\
                 <version>{version}</version></dependency></dependencies></dependencyManagement>"
            )
        };
        root("<modules><module>bom</module></modules>");
        bom(&library("1"));
        let tree = "[INFO] --- dependency:3.8.1:tree (default-cli) @ bom ---' '[INFO] g:bom:pom:1-SNAPSHOT";
        side.write("p/a/hook", &format!("printf '%s\\n' '{tree}'"));
        let mvnw = side.root().join("a/mvnw");
        let text = std::fs::read_to_string(&mvnw).unwrap();
        let (start, end) = (text.find("g:$(sed").unwrap(), text.find("):jar:1").unwrap() + "):jar:1".len());
        std::fs::write(&mvnw, format!("{}g:a:pom:1{}", &text[..start], &text[end..])).unwrap();
        side.sync();
        assert!(side.sync().is_empty());
        side.check();
        // Another branch and back.
        bom(&library("2"));
        assert_eq!(side.sync(), ["a"], "the BOM changed");
        bom(&library("1"));
        assert!(side.sync().is_empty());
        side.check();
        // `mvn install` of the project, once.
        side.write("repo/g/bom/1-SNAPSHOT/bom-1-SNAPSHOT.pom", "<project/>");
        assert_eq!(side.sync(), ["a"], "installed");
        assert!(side.sync().is_empty());
        // Another project than the BOM imported.
        std::fs::remove_dir_all(side.tmp.path().join("repo/g")).unwrap();
        root("");
        side.sync();
        assert_eq!(side.sync(), ["a"], "the BOM is not in the reactor");
        // Maven rejects these; reading them ends.
        root("<modules><module>bom</module></modules>");
        bom(IMPORT);
        side.sync();
        assert_eq!(side.sync(), ["a"], "imports itself");
        bom("<parent><groupId>g</groupId><artifactId>a</artifactId><version>1</version></parent>");
        side.sync();
        assert_eq!(side.sync(), ["a"], "its parent imports it");
    }

    #[cfg(unix)]
    #[test]
    fn a_reactor_with_two_versions_of_a_module_always_runs() {
        let side = SideBySide::new(&["a"]);
        side.pom("a", "<packaging>pom</packaging><modules><module>m1</module><module>m2</module></modules>");
        let mut trees = String::new();
        for v in [1, 2] {
            let pom =
                format!("<project><groupId>g</groupId><artifactId>m</artifactId><version>{v}</version></project>");
            side.write(&format!("p/a/m{v}/pom.xml"), &pom);
            trees += &format!(" '[INFO] --- dependency:3.8.1:tree (default-cli) @ m ---' '[INFO] g:m:jar:{v}'");
        }
        side.write("p/a/hook", &format!("printf '%s\\n'{trees}"));
        let mvnw = side.root().join("a/mvnw");
        std::fs::write(&mvnw, std::fs::read_to_string(&mvnw).unwrap().replace("):jar:1\"", "):pom:1\"")).unwrap();
        side.sync();
        assert_eq!(side.sync(), ["a"]);
        assert_eq!(
            side.notes("a"),
            ["a: the next automatic reload runs Maven again, because two modules have the same group and artifact."]
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_reload_always_runs_a_project_whose_versions_can_move() {
        type Setup = fn(&SideBySide);
        fn bom(version: &str) -> String {
            format!(
                "<dependencyManagement><dependencies><dependency><groupId>x</groupId><artifactId>bom</artifactId>\
                 <version>{version}</version><type>pom</type><scope>import</scope></dependency></dependencies></dependencyManagement>"
            )
        }
        fn parent(version: &str) -> String {
            format!("<parent><groupId>x</groupId><artifactId>parent</artifactId><version>{version}</version></parent>")
        }
        let cases: [(&str, Setup, String); 26] = [
            ("SNAPSHOT dependency", |s| s.depend("a", "lib", "1-SNAPSHOT"), String::new()),
            ("range", |_| {}, "<dependencies><dependency><groupId>x</groupId><artifactId>l</artifactId><version>[1,2)</version></dependency></dependencies>".into()),
            ("managed range", |_| {}, "<dependencyManagement><dependencies><dependency><groupId>x</groupId><artifactId>l</artifactId><version>[1,2)</version></dependency></dependencies></dependencyManagement>".into()),
            ("SNAPSHOT BOM", |s| s.install("bom", "1-SNAPSHOT", ""), bom("1-SNAPSHOT")),
            ("missing BOM", |_| {}, bom("1")),
            ("missing parent", |_| {}, "<parent><groupId>x</groupId><artifactId>parent</artifactId><version>1</version></parent>".into()),
            ("SNAPSHOT parent", |s| s.install("parent", "1-SNAPSHOT", ""), "<parent><groupId>x</groupId><artifactId>parent</artifactId><version>1-SNAPSHOT</version></parent>".into()),
            ("profile turned on by a file", |_| {}, on_file("")),
            (
                "SNAPSHOT BOM named by a property its parent has",
                |s| {
                    s.install("bom", "1", "");
                    let import = "<dependencyManagement><dependencies><dependency><groupId>x</groupId><artifactId>bom</artifactId><version>${b}</version><type>pom</type><scope>import</scope></dependency></dependencies></dependencyManagement>";
                    s.install("parent", "1", &format!("<properties><b>1</b></properties>{import}"));
                },
                "<parent><groupId>x</groupId><artifactId>parent</artifactId><version>1</version></parent><properties><b>2-SNAPSHOT</b></properties>".into(),
            ),
            (
                "BOM of a version a child sets",
                |s| {
                    s.install("bom", "1", "");
                    s.install("bom", "2", "");
                    s.install("parent", "1", &format!("<properties><b>1</b></properties>{}", bom("${b}")));
                },
                format!("{}<properties><b>2</b></properties>", parent("1")),
            ),
            (
                "BOM of the project's version",
                |s| {
                    s.install("bom", "1", "");
                    s.install("parent", "1", &bom("${project.version}"));
                },
                parent("1"),
            ),
            (
                "range of parents",
                |s| {
                    s.write("p/pom.xml.parent", "<project><groupId>x</groupId><artifactId>parent</artifactId><version>3</version></project>");
                    s.install("parent", "1.5", "");
                },
                "<parent><groupId>x</groupId><artifactId>parent</artifactId><version>[1,2)</version><relativePath>../pom.xml.parent</relativePath></parent>".into(),
            ),
            (
                "SNAPSHOT BOM of a distant parent",
                |s| {
                    s.install("bom", "1-SNAPSHOT", "");
                    s.install("parent", "10", &bom("1-SNAPSHOT"));
                    for n in 1..10 {
                        s.install("parent", &n.to_string(), &parent(&(n + 1).to_string()));
                    }
                },
                parent("1"),
            ),
            (
                "local repository of its own settings",
                |s| {
                    s.write("p/a/.mvn/maven.config", "-s\nown.xml\n");
                    s.write("p/a/own.xml", "<settings><localRepository>/elsewhere</localRepository></settings>");
                },
                String::new(),
            ),
            (
                "local repository of its own options",
                |s| s.write("p/a/.mvn/maven.config", "-Dmaven.repo.local=/elsewhere\n"),
                String::new(),
            ),
            (
                "file named by an unknown property that turns on versions of the BOM",
                |s| {
                    let managed = "<dependencyManagement><dependencies><dependency><groupId>x</groupId><artifactId>l</artifactId><version>${v}</version></dependency></dependencies></dependencyManagement>";
                    let profile = on_file("<properties><v>2</v></properties>").replace(">x<", ">${unknown}/x<");
                    s.install("bom", "1", &format!("<properties><v>1</v></properties>{managed}{profile}"));
                },
                bom("1"),
            ),
            (
                "BOM of a version set above the parent that imports it",
                |s| {
                    s.install("bom", "1", "");
                    s.install("bom", "2", "");
                    s.install("parent", "2", "<properties><train>1</train><b>${train}</b></properties>");
                    s.install("parent", "1", &format!("{}{}", parent("2"), bom("${b}")));
                },
                format!("{}<properties><train>2</train></properties>", parent("1")),
            ),
            (
                "file named by an unknown property that turns off versions of the BOM",
                |s| {
                    let managed = "<dependencyManagement><dependencies><dependency><groupId>x</groupId><artifactId>l</artifactId><version>${v}</version></dependency></dependencies></dependencyManagement>";
                    let profiles = on_file("<properties><other>1</other></properties>").replace(">x<", ">${unknown}/x<").replace(
                        "<profiles>",
                        "<profiles><profile><id>d</id><activation><activeByDefault>true</activeByDefault></activation><properties><v>1</v></properties></profile>",
                    );
                    s.install("bom", "1", &format!("<properties><v>2</v></properties>{managed}{profiles}"));
                },
                bom("1"),
            ),
            (
                "settings named on a line of several options",
                |s| {
                    s.write("p/a/.mvn/maven.config", "-B -s own.xml\n");
                    s.write("p/a/own.xml", "<settings/>");
                },
                String::new(),
            ),
            (
                "global settings",
                |s| {
                    s.write("p/a/.mvn/maven.config", "-s\nown.xml\n-gs\nglobal.xml\n");
                    s.write("p/a/own.xml", "<settings/>");
                },
                String::new(),
            ),
            (
                "release of another project of the folder",
                |s| s.write("p/a/dep", "g:b:jar:1:compile"),
                String::new(),
            ),
            (
                "settings named above the project",
                |s| {
                    s.write("p/.mvn/maven.config", "-s\nown.xml\n");
                    s.write("p/own.xml", "<settings/>");
                    s.write("p/b/.mvn/maven.config", "");
                },
                String::new(),
            ),
            (
                "local repository of its own JVM options",
                |s| s.write("p/a/.mvn/jvm.config", "-Xmx1g -Dmaven.repo.local=/elsewhere\n"),
                String::new(),
            ),
            (
                "version the model doesn't have",
                |s| {
                    let mvnw = s.root().join("a/mvnw");
                    std::fs::write(&mvnw, std::fs::read_to_string(&mvnw).unwrap().replace(":jar:1\"", ":jar:2\"")).unwrap();
                },
                String::new(),
            ),
            (
                "dependency whose POM is missing",
                |s| s.write("p/a/hook", "echo '[WARNING] The POM for x:a:jar:1 is missing, no dependency information available'"),
                String::new(),
            ),
            (
                "module the model doesn't have",
                |s| {
                    let tree = "[INFO] --- dependency:3.8.1:tree (default-cli) @ x ---' '[INFO] g:x:jar:1";
                    s.write("p/a/hook", &format!("printf '%s\\n' '{tree}'"));
                },
                String::new(),
            ),
        ];
        for (name, setup, body) in cases {
            let side = SideBySide::new(&["a", "b"]);
            setup(&side);
            side.pom("a", &body);
            side.sync();
            assert_eq!(side.sync(), ["a"], "{name}");
        }
    }

    /// Checks out branch `name` of a repository with project `a`, which resolves `x:<name>` there.
    #[cfg(unix)]
    fn check_out(side: &SideBySide, name: &str) {
        side.pom("a", &format!("<name>{name}</name>"));
        side.depend("a", name, "1");
    }

    #[cfg(unix)]
    #[test]
    fn a_reload_on_a_branch_synced_before_uses_its_results() {
        let mut side = SideBySide::new(&["b"]);
        side.sync();
        // The other branch has a project the first one hasn't, listed before the common one.
        side.add("a");
        check_out(&side, "main");
        assert_eq!(side.sync(), ["a"]);
        check_out(&side, "topic");
        assert_eq!(side.sync(), ["a"]);
        for name in ["main", "topic", "main"] {
            check_out(&side, name);
            assert!(side.sync().is_empty(), "{name}");
            assert_eq!(side.check().projects[0].dependencies[0].artifact_id, name);
        }
        std::fs::remove_dir_all(side.root().join("a")).unwrap();
        assert!(side.sync().is_empty());
        side.check();
        side.add("a");
        check_out(&side, "topic");
        assert!(side.sync().is_empty());
        side.check();

        side.options.changed_only = false;
        assert_eq!(side.sync(), ["a", "b"], "a reload by hand runs every project");
        side.options.changed_only = true;
        check_out(&side, "main");
        assert!(side.sync().is_empty(), "and keeps the results of the other branch");
    }

    #[cfg(unix)]
    #[test]
    fn the_results_used_longest_ago_are_dropped() {
        let side = SideBySide::new(&["a"]);
        let sync = |name: &str| {
            check_out(&side, name);
            !side.sync().is_empty()
        };
        for n in 0..KEPT_SYNCS {
            assert!(sync(&format!("v{n}")));
        }
        let kept = || std::fs::read_dir(side.cache().join(MAVEN_RESULTS)).unwrap().count();
        assert_eq!(kept(), KEPT_SYNCS);
        assert!(!sync("v0"), "used again");
        assert!(sync("new"));
        assert_eq!(kept(), KEPT_SYNCS);
        assert!(!sync("v0"));
        assert!(!sync("v2"));
        assert!(sync("v1"), "used longest ago");
    }

    #[cfg(unix)]
    #[test]
    fn an_earlier_result_that_cannot_be_trusted_runs_maven() {
        type Change = fn(&SideBySide);
        fn each_result(side: &SideBySide, change: impl Fn(&Path)) {
            let files = std::fs::read_dir(side.cache().join(MAVEN_RESULTS)).unwrap();
            assert_eq!(files.flatten().map(|file| change(&file.path())).count(), 2);
        }
        let changes: [(&str, Change); 8] = [
            ("JAR gone", |s| std::fs::remove_file(s.tmp.path().join("repo/x/main/1/main-1.jar")).unwrap()),
            ("another version of the cache", |s| {
                let mut json: serde_json::Value = read_cache(&s.cache(), MAVEN_CACHE).unwrap();
                json["version"] = (MAVEN_CACHE_VERSION + 1).into();
                write_cache(&s.cache(), MAVEN_CACHE, &json).unwrap();
            }),
            ("unreadable cache", |s| s.write("cache/maven.json", "{")),
            ("result cut short", |s| {
                each_result(s, |file| {
                    let bytes = std::fs::read(file).unwrap();
                    std::fs::write(file, &bytes[..bytes.len() / 2]).unwrap();
                });
            }),
            ("result of another format", |s| {
                each_result(s, |file| {
                    let mut gz = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
                    std::io::Write::write_all(&mut gz, b"{\"projects\":[]}").unwrap();
                    std::fs::write(file, gz.finish().unwrap()).unwrap();
                });
            }),
            ("results gone", |s| std::fs::remove_dir_all(s.cache().join(MAVEN_RESULTS)).unwrap()),
            ("a file in place of the results", |s| {
                std::fs::remove_dir_all(s.cache().join(MAVEN_RESULTS)).unwrap();
                s.write("cache/maven-results", "");
            }),
            ("dependency now a project of the folder", |s| {
                s.add("main");
                s.write(
                    "p/main/pom.xml",
                    "<project><groupId>x</groupId><artifactId>main</artifactId><version>2</version></project>",
                );
            }),
        ];
        for (name, change) in changes {
            let side = SideBySide::new(&["a"]);
            check_out(&side, "main");
            side.sync();
            check_out(&side, "topic");
            side.sync();
            check_out(&side, "main");
            change(&side);
            assert!(side.sync().contains(&"a".to_owned()), "{name}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_missing_jar_of_an_unlinked_module_runs_its_project() {
        let mut side = SideBySide::new(&["a"]);
        side.pom("a", "<packaging>pom</packaging><modules><module>x</module></modules>");
        side.write(
            "p/a/x/pom.xml",
            "<project><groupId>g</groupId><artifactId>x</artifactId><version>1</version></project>",
        );
        side.install("lib", "1", "");
        let tree = "[INFO] --- dependency:3.8.1:tree (default-cli) @ x ---' '[INFO] g:x:jar:1' '[INFO] \\- x:lib:jar:1:compile";
        side.write("p/a/hook", &format!("printf '%s\\n' '{tree}'"));
        let mvnw = side.root().join("a/mvnw");
        std::fs::write(&mvnw, std::fs::read_to_string(&mvnw).unwrap().replace("):jar:1\"", "):pom:1\"")).unwrap();
        side.options.maven_settings.unlinked_projects = vec!["a/x/pom.xml".into()];
        side.sync();
        assert!(side.sync().is_empty());
        std::fs::remove_file(side.tmp.path().join("repo/x/lib/1/lib-1.jar")).unwrap();
        assert_eq!(side.sync(), ["a"]);
    }

    #[cfg(unix)]
    #[test]
    fn a_result_that_cannot_be_replaced_is_not_used() {
        use std::os::unix::fs::PermissionsExt;
        for fails in [true, false] {
            let mut side = SideBySide::new(&["a"]);
            side.sync();
            let results = side.cache().join(MAVEN_RESULTS);
            std::fs::set_permissions(&results, std::fs::Permissions::from_mode(0o555)).unwrap();
            if std::fs::write(results.join("probe"), "").is_ok() {
                return; // root writes anyway
            }
            if fails {
                side.write("p/a/fail", "");
            }
            side.options.changed_only = false;
            side.sync();
            side.options.changed_only = true;
            let ran = side.sync();
            std::fs::set_permissions(&results, std::fs::Permissions::from_mode(0o755)).unwrap();
            assert_eq!(ran, ["a"], "{fails}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn syncs_of_two_windows_do_not_mix_their_results() {
        let side = SideBySide::new(&["a"]);
        // The first run waits until the other window's sync runs too, or waits for it.
        side.write(
            "p/a/hook",
            "if mkdir first 2>/dev/null; then i=0; while [ ! -e second ] && [ $i -lt 100 ]; do sleep 0.1; i=$((i+1)); done; \
             else echo overlap > second; fi",
        );
        let sync = |waiting: bool| {
            let (root, cache, options) = (side.root(), side.cache(), side.options.clone());
            std::thread::spawn(move || {
                let progress = |p: SyncProgress| {
                    if waiting && p.message.starts_with("Waiting") {
                        std::fs::write(root.join("a/second"), "waited").unwrap();
                    }
                };
                sync_maven(&root, &cache, &options, &CancellationToken::new(), &progress).unwrap();
            })
        };
        let first = sync(false);
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
        while !side.root().join("a/first").exists() {
            assert!(std::time::Instant::now() < deadline, "the first run never started");
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        let second = sync(true);
        first.join().unwrap();
        second.join().unwrap();
        assert_eq!(std::fs::read_to_string(side.root().join("a/second")).unwrap(), "waited");
        assert_eq!(
            std::fs::read_to_string(side.root().join("a/runs")).unwrap(),
            "run\n",
            "the second uses its results"
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_branch_whose_versions_can_move_always_runs() {
        const RANGE: &str = "<dependencies><dependency><groupId>x</groupId><artifactId>l</artifactId><version>[1,2)</version></dependency></dependencies>";
        for (body, version) in [("", "1-SNAPSHOT"), (RANGE, "1")] {
            let side = SideBySide::new(&["a"]);
            for expected in [&["a"][..], &[]] {
                side.pom("a", body);
                side.depend("a", "lib", version);
                assert_eq!(side.sync(), ["a"], "{version}");
                check_out(&side, "topic");
                assert_eq!(side.sync(), expected, "{version}");
            }
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_project_that_failed_in_a_stopped_reload_runs_again() {
        let mut side = SideBySide::new(&["a", "b"]);
        side.sync();
        assert!(side.sync().is_empty());
        side.options.changed_only = false;
        side.write("p/a/fail", "");
        let cancel = CancellationToken::new();
        let progress = |p: SyncProgress| {
            if p.message == "Reading b" {
                cancel.cancel();
            }
        };
        sync_maven(&side.root(), &side.cache(), &side.options, &cancel, &progress).unwrap_err();
        std::fs::remove_file(side.root().join("a/runs")).unwrap();
        let _ = std::fs::remove_file(side.root().join("b/runs"));
        side.options.changed_only = true;
        assert_eq!(side.sync(), ["a", "b"]);
    }

    #[cfg(unix)]
    #[test]
    fn a_dropped_result_does_not_count_as_kept() {
        for stopped in [false, true] {
            let mut side = SideBySide::new(&["a"]);
            for n in 0..KEPT_SYNCS {
                check_out(&side, &format!("v{n}"));
                side.sync();
            }
            side.options.changed_only = false;
            side.write("p/a/fail", "");
            let cancel = CancellationToken::new();
            let progress = |p: SyncProgress| {
                if stopped && p.message.starts_with("Reading ") {
                    cancel.cancel();
                }
            };
            let synced = sync_maven(&side.root(), &side.cache(), &side.options, &cancel, &progress);
            assert_eq!(synced.is_err(), stopped);
            let _ = std::fs::remove_file(side.root().join("a/runs"));
            std::fs::remove_file(side.root().join("a/fail")).unwrap();
            side.options.changed_only = true;
            check_out(&side, "new");
            assert_eq!(side.sync(), ["a"]);
            check_out(&side, "v0");
            assert!(side.sync().is_empty(), "{stopped}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_reload_that_fails_or_is_stopped_drops_no_other_results() {
        let mut side = SideBySide::new(&["a"]);
        check_out(&side, "main");
        side.sync();
        side.write("p/a/fail", "");
        for n in 0..=KEPT_SYNCS {
            check_out(&side, &format!("broken{n}"));
            assert_eq!(side.sync(), ["a"]);
        }
        side.write("p/a/hook", "sleep 30");
        check_out(&side, "stopped");
        let cancel = CancellationToken::new();
        let progress = |p: SyncProgress| {
            if p.message.starts_with("Reading ") {
                cancel.cancel();
            }
        };
        sync_maven(&side.root(), &side.cache(), &side.options, &cancel, &progress).unwrap_err();
        for file in ["hook", "fail", "runs"] {
            let _ = std::fs::remove_file(side.root().join("a").join(file));
        }
        check_out(&side, "main");
        assert!(side.sync().is_empty());
        side.check();

        // Maven no longer reports the same for the same files.
        side.options.changed_only = false;
        side.write("p/a/fail", "");
        side.sync();
        side.options.changed_only = true;
        assert_eq!(side.sync(), ["a"]);
    }

    #[cfg(unix)]
    #[test]
    fn results_of_a_run_during_which_another_branch_was_checked_out_are_not_kept() {
        for back in ["", "sleep 0.05; cat old > pom.xml; "] {
            let side = SideBySide::new(&["a"]);
            check_out(&side, "main");
            let hook = format!("cp pom.xml old; sleep 0.05; sed 's/main/topic/' old > pom.xml; {back}rm hook old");
            side.write("p/a/hook", &hook);
            side.sync();
            check_out(&side, "topic");
            side.sync();
            check_out(&side, "main");
            assert_eq!(side.sync(), ["a"], "{back}");
            assert!(side.sync().is_empty());
            side.check();
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_cache_from_before_results_were_kept_runs_every_project() {
        let side = SideBySide::new(&["a", "b"]);
        side.sync();
        let mut json: serde_json::Value = read_cache(&side.cache(), MAVEN_CACHE).unwrap();
        assert!(json.as_object_mut().unwrap().remove("history").is_some());
        write_cache(&side.cache(), MAVEN_CACHE, &json).unwrap();
        assert_eq!(side.sync(), ["a", "b"]);
    }

    /// `root` with module `core`, and what `profile` adds when the JDK activates it: the module
    /// `modern` or only a property. Synced with `jdk` by a launcher printing `core`'s tree.
    #[cfg(unix)]
    fn synced_with_a_jdk_profile(base: &Path, profile: &str, jdk: Option<u32>) -> (PathBuf, PathBuf) {
        use std::os::unix::fs::PermissionsExt;
        let (root, cache) = (base.join("p"), base.join("cache"));
        let project = "<project><groupId>g</groupId><version>1</version>";
        for module in ["core", "modern"] {
            std::fs::create_dir_all(root.join(module)).unwrap();
            let pom = format!("{project}<artifactId>{module}</artifactId></project>");
            std::fs::write(root.join(module).join("pom.xml"), pom).unwrap();
        }
        let pom = format!(
            "{project}<artifactId>root</artifactId><packaging>pom</packaging><modules><module>core</module></modules>\
             <profiles><profile><id>modern</id><activation><jdk>[11,)</jdk></activation>{profile}</profile></profiles>\
             </project>"
        );
        std::fs::write(root.join("pom.xml"), pom).unwrap();
        let launcher = base.join("mvn");
        let tree = "[INFO] --- dependency:3.8.1:tree (default-cli) @ core ---\\n[INFO] g:core:jar:1\\n\
                    [INFO] \\\\- g:lib:jar:1:compile\\n[INFO]    \\\\- g:transitive:jar:1:compile\\n";
        std::fs::write(&launcher, format!("#!/bin/sh\nprintf '{tree}'\n")).unwrap();
        std::fs::set_permissions(&launcher, std::fs::Permissions::from_mode(0o755)).unwrap();
        let options = SyncOptions {
            maven_command: Some(launcher.to_string_lossy().into_owned()),
            jdk_version: jdk.map(|v| v.to_string()),
            ..Default::default()
        };
        sync_maven(&root, &cache, &options, &CancellationToken::new(), &|_| {}).unwrap();
        (root, cache)
    }

    #[cfg(unix)]
    fn loaded_with_jdk((root, cache): &(PathBuf, PathBuf), jdk: Option<u32>) -> MavenModel {
        crate::load_linked_with_jdk(
            root,
            cache,
            None,
            &Default::default(),
            &Default::default(),
            &Default::default(),
            jdk.map(|v| v.to_string()),
            &Default::default(),
            &Default::default(),
            |_| false,
        )
        .maven
        .unwrap()
    }

    #[cfg(unix)]
    const MODULE: &str = "<modules><module>modern</module></modules>";
    #[cfg(unix)]
    const PROPERTY: &str = "<properties><x>1</x></properties>";

    #[cfg(unix)]
    #[test]
    fn a_synced_model_with_a_jdk_profile_is_current() {
        for (profile, jdk, modules) in
            [(MODULE, Some(17), 3), (MODULE, Some(8), 2), (MODULE, None, 2), (PROPERTY, Some(17), 2)]
        {
            let tmp = tempfile::tempdir().unwrap();
            let model = loaded_with_jdk(&synced_with_a_jdk_profile(tmp.path(), profile, jdk), jdk);
            assert_eq!(model.projects.len(), modules, "{profile} {jdk:?}");
            assert!(!model.stale, "{profile} {jdk:?}");
            let core = model.projects.iter().find(|p| p.artifact_id == "core").unwrap();
            assert_eq!(core.dependencies[0].children[0].artifact_id, "transitive", "{profile} {jdk:?}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_jdk_change_is_stale_when_it_switches_a_profile() {
        for profile in [MODULE, PROPERTY] {
            for (synced, loaded, stale) in [
                (Some(17), Some(21), false),
                (Some(17), Some(8), true),
                (Some(8), Some(17), true),
                (Some(17), None, true),
                (None, Some(17), true),
                (None, Some(8), false),
            ] {
                let tmp = tempfile::tempdir().unwrap();
                let model = loaded_with_jdk(&synced_with_a_jdk_profile(tmp.path(), profile, synced), loaded);
                assert_eq!(model.stale, stale, "{profile} {synced:?} {loaded:?}");
                let core = model.projects.iter().find(|p| p.artifact_id == "core").unwrap();
                assert_eq!(core.dependencies.is_empty(), stale, "{profile} {synced:?} {loaded:?}");
            }
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_sync_from_before_jdk_profiles_were_recorded_stays_current() {
        let tmp = tempfile::tempdir().unwrap();
        let project = synced_with_a_jdk_profile(tmp.path(), PROPERTY, Some(17));
        let mut json: serde_json::Value = read_cache(&project.1, MAVEN_CACHE).unwrap();
        assert!(json.as_object_mut().unwrap().remove("jdk_activations").is_some());
        write_cache(&project.1, MAVEN_CACHE, &json).unwrap();
        assert!(!loaded_with_jdk(&project, Some(17)).stale);
    }

    #[cfg(unix)]
    #[test]
    fn maven_sync_runs_the_daemon_command_serially() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("p");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("pom.xml"), "<project><groupId>g</groupId><artifactId>a</artifactId></project>")
            .unwrap();
        let launcher = tmp.path().join("mvnd");
        std::fs::write(&launcher, "#!/bin/sh\nprintf '%s\\n' \"$@\" > mvnd-args\n").unwrap();
        std::fs::set_permissions(&launcher, std::fs::Permissions::from_mode(0o755)).unwrap();
        let options =
            SyncOptions { maven_command: Some(launcher.to_string_lossy().into_owned()), ..Default::default() };
        sync_maven(&root, &tmp.path().join("cache"), &options, &CancellationToken::new(), &|_| {}).unwrap();
        let args = std::fs::read_to_string(root.join("mvnd-args")).unwrap();
        // `-T1` pins the daemon serial so the dependency trees stay parseable.
        assert!(args.contains("-T1"), "args: {args}");
        assert!(args.contains("maven-help-plugin:"), "args: {args}");
    }

    /// #9099: plain Maven must not receive `-T1` — its multi-threaded builder
    /// crashes with an NPE on some plugin sets when handed that flag.
    #[cfg(unix)]
    #[test]
    fn maven_sync_leaves_the_thread_flag_out_for_plain_maven() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("p");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("pom.xml"), "<project><groupId>g</groupId><artifactId>a</artifactId></project>")
            .unwrap();
        let launcher = tmp.path().join("mvn");
        std::fs::write(&launcher, "#!/bin/sh\nprintf '%s\\n' \"$@\" > mvn-args\n").unwrap();
        std::fs::set_permissions(&launcher, std::fs::Permissions::from_mode(0o755)).unwrap();
        let options =
            SyncOptions { maven_command: Some(launcher.to_string_lossy().into_owned()), ..Default::default() };
        sync_maven(&root, &tmp.path().join("cache"), &options, &CancellationToken::new(), &|_| {}).unwrap();
        let args = std::fs::read_to_string(root.join("mvn-args")).unwrap();
        assert!(!args.contains("-T1"), "args: {args}");
        assert!(args.contains("maven-help-plugin:"), "args: {args}");
    }

    /// Needs sbt (`OPENIDEA_TEST_SBT`, else `sbt` on the search path) and a JDK.
    #[test]
    fn sbt_sync_reports_projects_the_root_does_not_aggregate() {
        let sbt = std::env::var_os("OPENIDEA_TEST_SBT")
            .map(PathBuf::from)
            .or_else(|| ide_core::process::find_executable("sbt", &ide_core::tool_path::search_path()));
        let Some(sbt) = sbt else {
            eprintln!("skipped: needs sbt (OPENIDEA_TEST_SBT)");
            return;
        };
        let temp = tempfile::tempdir().unwrap();
        // Unix permits a quote in the path; on Windows, the temp path exercises backslash escaping.
        let root = ide_core::canonicalize(temp.path()).unwrap();
        #[cfg(not(windows))]
        let root = root.join("a\"build");
        let files = [
            ("project/build.properties", "sbt.version=1.10.7\n"),
            (
                "build.sbt",
                "lazy val core = project\nlazy val bench = project.dependsOn(core)\nlazy val root = (project in file(\".\")).aggregate(core)\n",
            ),
        ];
        for (rel, text) in files {
            let path = root.join(rel);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, text).unwrap();
        }
        let mut build = crate::sbt::load(&root).remove(0);
        build.command = sbt.to_string_lossy().into_owned();
        let cache = root.join(".cache");
        let error =
            sync_sbt(&root, &cache, &build, &SyncOptions::default(), &CancellationToken::new(), &|_| {}).unwrap();
        assert_eq!(error, None);
        let projects = reported_sbt_projects(&crate::sbt::cache_dir(&cache, ""));
        let mut ids: Vec<&str> = projects.iter().map(|p| p.id.as_str()).collect();
        ids.sort();
        assert_eq!(ids, ["bench", "core", "root"], "each project once, aggregated or not");
        let bench = projects.iter().find(|p| p.id == "bench").unwrap();
        assert_eq!(PathBuf::from(&bench.base), root.join("bench"));
        // Every project resolved its classpath: sbt puts scala-library on all of them.
        let cached: SbtCache = read_cache(&crate::sbt::cache_dir(&cache, ""), SBT_CACHE).unwrap();
        for id in ["core", "bench", "root"] {
            let deps = cached.deps.iter().find(|d| d.id == id).unwrap_or_else(|| panic!("{id} has no deps line"));
            assert!(
                deps.dependencies.iter().any(|x| x.group == "org.scala-lang" && x.name == "scala-library"),
                "{id} resolved without scala-library: {:?}",
                deps.dependencies
            );
        }
        // `bench` depends on `core`: the sibling is a project of the build, not a library.
        let bench_deps = cached.deps.iter().find(|d| d.id == "bench").unwrap();
        assert!(
            !bench_deps.dependencies.iter().any(|x| x.group == "core" && x.version == "0.1.0-SNAPSHOT"),
            "the dependsOn sibling leaked into the libraries: {:?}",
            bench_deps.dependencies
        );
    }

    /// A custom test configuration is reported with its own folders and test flag instead of
    /// disappearing (#9887). The name avoids sbt's built-in `it` (IntegrationTest), which
    /// extends `runtime`, not `test`.
    /// Needs sbt (`OPENIDEA_TEST_SBT`, else `sbt` on the search path) and a JDK.
    #[test]
    fn sbt_sync_reports_custom_test_configurations() {
        let sbt = std::env::var_os("OPENIDEA_TEST_SBT")
            .map(PathBuf::from)
            .or_else(|| ide_core::process::find_executable("sbt", &ide_core::tool_path::search_path()));
        let Some(sbt) = sbt else {
            eprintln!("skipped: needs sbt (OPENIDEA_TEST_SBT)");
            return;
        };
        let temp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(temp.path()).unwrap();
        let files = [
            ("project/build.properties", "sbt.version=1.10.7\n"),
            (
                "build.sbt",
                "lazy val MyIT = config(\"myit\").extend(Test)\n\
                 lazy val core = project.configs(MyIT)\n\
                 .settings(\n\
                 MyIT / unmanagedSourceDirectories += baseDirectory.value / \"src\" / \"myit\" / \"scala\",\n\
                 MyIT / unmanagedResourceDirectories += baseDirectory.value / \"src\" / \"myit\" / \"resources\",\n\
                 )\n",
            ),
        ];
        for (rel, text) in files {
            let path = root.join(rel);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, text).unwrap();
        }
        let mut build = crate::sbt::load(&root).remove(0);
        build.command = sbt.to_string_lossy().into_owned();
        let cache = root.join(".cache");
        let error =
            sync_sbt(&root, &cache, &build, &SyncOptions::default(), &CancellationToken::new(), &|_| {}).unwrap();
        assert_eq!(error, None);
        let projects = reported_sbt_projects(&crate::sbt::cache_dir(&cache, ""));
        let core = projects.iter().find(|p| p.id == "core").expect("core reported");
        let names: Vec<&str> = core.configs.iter().map(|c| c.name.as_str()).collect();
        let it = core
            .configs
            .iter()
            .find(|c| c.name == "myit")
            .unwrap_or_else(|| panic!("the custom configuration is reported, got {names:?}"));
        assert!(it.test, "a configuration extending test is a test configuration");
        assert!(
            it.src.iter().any(|dir| dir.ends_with("/src/myit/scala") || dir.contains("src\\myit\\scala")),
            "its source folders are reported: {:?}",
            it.src
        );
        assert!(
            it.res.iter().any(|dir| dir.ends_with("/src/myit/resources") || dir.contains("src\\myit\\resources")),
            "its resource folders are reported: {:?}",
            it.res
        );
        // The standard configurations keep their roles: `test` is a test one, `compile` is not.
        let test = core.configs.iter().find(|c| c.name == "test").expect("test reported");
        assert!(test.test);
        let compile = core.configs.iter().find(|c| c.name == "compile").expect("compile reported");
        assert!(!compile.test);
    }

    /// A custom test configuration gets its own test task path next to the standard one, and a
    /// project without one has only the standard task (#9887). The custom configuration's name
    /// avoids sbt's built-in `it` (IntegrationTest), which extends `runtime`, not `test`.
    /// Needs sbt (`OPENIDEA_TEST_SBT`, else `sbt` on the search path) and a JDK.
    #[test]
    fn sbt_sync_reports_test_tasks_for_custom_test_configurations() {
        let sbt = std::env::var_os("OPENIDEA_TEST_SBT")
            .map(PathBuf::from)
            .or_else(|| ide_core::process::find_executable("sbt", &ide_core::tool_path::search_path()));
        let Some(sbt) = sbt else {
            eprintln!("skipped: needs sbt (OPENIDEA_TEST_SBT)");
            return;
        };
        let temp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(temp.path()).unwrap();
        let files = [
            ("project/build.properties", "sbt.version=1.10.7\n"),
            (
                "build.sbt",
                "lazy val MyIT = config(\"myit\").extend(Test)\n\
                 lazy val Alias = config(\"alias\").extend(Test)\n\
                 lazy val Checks = config(\"checks\").extend(Runtime)\n\
                 lazy val core = project.configs(MyIT, Alias, Checks)\n\
                 .settings(inConfig(MyIT)(Defaults.testSettings), inConfig(Checks)(Defaults.testSettings))\n",
            ),
        ];
        for (rel, text) in files {
            let path = root.join(rel);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, text).unwrap();
        }
        let mut build = crate::sbt::load(&root).remove(0);
        build.command = sbt.to_string_lossy().into_owned();
        let cache = root.join(".cache");
        let error =
            sync_sbt(&root, &cache, &build, &SyncOptions::default(), &CancellationToken::new(), &|_| {}).unwrap();
        assert_eq!(error, None);
        let projects = reported_sbt_projects(&crate::sbt::cache_dir(&cache, ""));
        let core = projects.iter().find(|p| p.id == "core").expect("core reported");
        // The configuration's identifier scopes the task path, as sbt's shell resolves it.
        // Alias delegates to Test. Checks defines its own task despite extending Runtime.
        assert_eq!(
            core.test_tasks,
            ["Checks/testOnly", "MyIT/testOnly", "Test/testOnly"],
            "core reported {:?}",
            core.test_tasks
        );
        for p in projects.iter().filter(|p| p.id != "core") {
            assert_eq!(p.test_tasks, ["Test/testOnly"], "{} reported {:?}", p.id, p.test_tasks);
        }
    }

    /// The sync leaves Isolated Projects and the configuration cache on (#8261): the second sync
    /// reuses the cache, and both cache what the same build reports without Isolated Projects.
    /// Needs `JAVA_HOME` and Gradle (`OPENIDEA_TEST_GRADLE`, else `gradle` on the search path).
    #[test]
    fn gradle_sync_keeps_isolated_projects_and_reports_the_same_build() {
        let Some((gradle, _)) = gradle::test_gradle() else {
            eprintln!("skipped: needs JAVA_HOME and gradle (OPENIDEA_TEST_GRADLE)");
            return;
        };
        let temp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(temp.path()).unwrap();
        let files = [
            (
                "gradle.properties",
                "org.gradle.daemon=false\norg.gradle.configuration-cache=true\norg.gradle.isolated-projects=true\norg.gradle.unsafe.isolated-projects=true\n",
            ),
            (
                "settings.gradle",
                // A reused configuration cache skips the settings script: it counts the configurations.
                "rootProject.name = 'root'\ninclude 'lib', 'app'\nincludeBuild 'inc'\nnew File(settingsDir, 'configured.txt') << 'x'\n",
            ),
            ("build.gradle", ""),
            ("lib/build.gradle", "plugins { id 'java' }\nsourceSets.main.java.srcDirs = ['linked']\n"),
            ("app/build.gradle", "plugins { id 'java' }\ndependencies { implementation project(':lib') }\n"),
            ("inc/settings.gradle", "rootProject.name = 'inc'\ninclude 'tool'\n"),
            (
                "inc/tool/build.gradle",
                "plugins { id 'java' }\ntasks.register('launch') { group = 'Demo runs' }\ntasks.register('plain')\n\
                 tasks.register('broken') { throw new IllegalStateException('cannot be created') }\n",
            ),
            ("buildSrc/build.gradle", "plugins { id 'java' }\n"),
        ];
        for (rel, text) in files {
            let path = root.join(rel);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, text).unwrap();
        }
        let mut model = gradle::load(&root).unwrap();
        model.command = gradle.to_string_lossy().into_owned();
        let cache = root.join(".cache");
        let sync = || {
            sync_gradle_model(&root, &cache, &model, &SyncOptions::default(), &CancellationToken::new(), &|_| {})
                .unwrap();
            let mut cached: GradleCache = read_cache(&gradle::cache_dir(&cache, &model.dir), GRADLE_CACHE).unwrap();
            assert_eq!(cached.error, None);
            cached.tasks.sort_by(|a, b| (&a.0, &a.1.name).cmp(&(&b.0, &b.1.name)));
            cached.projects.sort_by(|a, b| a.path.cmp(&b.path));
            (cached.projects, cached.tasks)
        };
        let configured = || std::fs::read_to_string(root.join("configured.txt")).unwrap().len();
        let stored = sync();
        let paths: Vec<&str> = stored.0.iter().map(|p| p.path.as_str()).collect();
        assert_eq!(paths, [":", ":app", ":buildSrc", ":inc", ":inc:tool", ":lib"]);
        assert!(
            stored.1.iter().any(|(project, task)| project == ":lib" && task.name == "compileJava"),
            "{:?}",
            stored.1
        );
        let included: Vec<_> = stored.1.iter().filter(|(project, _)| project == ":inc:tool").collect();
        assert!(included.iter().any(|(_, t)| t.name == "launch" && t.group == "demo runs"), "{included:?}");
        assert!(included.iter().any(|(_, t)| t.name == "plain" && t.group == "other"), "{included:?}");
        assert!(included.iter().all(|(_, t)| t.name != "broken"), "{included:?}");
        assert!(!stored.1.iter().any(|(project, _)| project == ":buildSrc"));
        let reused = sync();
        assert_eq!(configured(), 1, "the second sync configured the build again");
        assert_eq!(reused, stored);
        // The model script uses nothing deprecated, which this setting would fail the sync for.
        let strict = "org.gradle.daemon=false\norg.gradle.warning.mode=fail\n";
        std::fs::write(root.join("gradle.properties"), strict).unwrap();
        assert_eq!(sync(), stored, "the same build without Isolated Projects");
        assert_eq!(configured(), 2);
        // A reused cache would keep the folder a symbolic link pointed to.
        #[cfg(unix)]
        {
            let source = |projects: &[gradle::ReportedProject]| {
                projects.iter().find(|p| p.path == ":lib").unwrap().source_sets[0].src.clone()
            };
            std::fs::write(root.join("gradle.properties"), files[0].1).unwrap();
            for target in ["one", "two"] {
                std::fs::create_dir_all(root.join("lib").join(target)).unwrap();
                let _ = std::fs::remove_file(root.join("lib/linked"));
                std::os::unix::fs::symlink(target, root.join("lib/linked")).unwrap();
                assert_eq!(source(&sync().0), [root.join("lib").join(target).to_string_lossy()]);
            }
        }
        // The report rides on `tasks`: without it the sync reads the build as before.
        std::fs::write(root.join("gradle.properties"), files[0].1).unwrap();
        std::fs::write(root.join("build.gradle"), "tasks.named('tasks') { enabled = false }\n").unwrap();
        let read: Vec<String> = sync().0.into_iter().map(|p| p.path).collect();
        assert_eq!(read, [":", ":app", ":buildSrc", ":inc", ":inc:tool", ":lib"]);
    }

    /// Shell lines setting `$src` to the plugin source folder the `--addPluginSbtFile` file adds.
    #[cfg(unix)]
    const FIND_PLUGIN_SOURCE: &str = "plugin=; for a in \"$@\"; do case $a in --addPluginSbtFile=*) plugin=${a#--addPluginSbtFile=};; esac; done\n\
         src=$(sed -n 's/.*file(\"\\(.*\\)\").*/\\1/p' \"$plugin\")\n";

    #[cfg(unix)]
    #[test]
    fn sbt_sync_reports_evaluated_roots_without_writing_into_the_build() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        std::fs::write(root.join("build.sbt"), "").unwrap();
        let report = serde_json::json!({
            "id": "core", "base": root.join("core"),
            "mainSrc": [root.join("core/src/main/scala")], "testSrc": [],
            "mainRes": [], "testRes": [], "target": root.join("core/target"),
        });
        // The fake sbt follows `--addPluginSbtFile` to the plugin source, records that it was
        // there while it ran and where it was, then prints the line the real plugin prints.
        let launcher = root.join("sbt");
        std::fs::write(
            &launcher,
            format!(
                "#!/bin/sh\n{FIND_PLUGIN_SOURCE}\
                 test -f \"$src/OpenideaReport.scala\" && echo yes > plugin-was-there\n\
                 echo \"$src\" > plugin-dir\n\
                 printf '@openidea-model\\t{report}\\n'\n"
            ),
        )
        .unwrap();
        std::fs::set_permissions(&launcher, std::fs::Permissions::from_mode(0o755)).unwrap();
        let cache = root.join("cache");
        let builds = crate::sbt::load(root);
        assert_eq!(builds.len(), 1);
        assert_eq!(builds[0].command, "./sbt");
        let error =
            sync_sbt(root, &cache, &builds[0], &SyncOptions::default(), &CancellationToken::new(), &|_| {}).unwrap();
        assert_eq!(error, None);
        assert_eq!(std::fs::read_to_string(root.join("plugin-was-there")).unwrap(), "yes\n");
        // The plugin lived outside the build and is gone; the build's `project/` was never touched.
        let plugin_dir = PathBuf::from(std::fs::read_to_string(root.join("plugin-dir")).unwrap().trim());
        assert!(!plugin_dir.starts_with(root), "{plugin_dir:?}");
        assert!(!plugin_dir.exists(), "{plugin_dir:?}");
        assert!(!root.join("project").exists());
        let projects = reported_sbt_projects(&crate::sbt::cache_dir(&cache, ""));
        assert_eq!(projects.len(), 1);
        assert_eq!(projects[0].id, "core");
        // Fresh after the sync; a comment does not change that, a real edit does.
        let state = || {
            let mut b = crate::sbt::load(root).remove(0);
            apply_sbt_cache(root, &cache, &mut b);
            (b.synced_at.is_some(), b.stale)
        };
        assert_eq!(state(), (true, false));
        std::fs::write(root.join("build.sbt"), "// a note\n").unwrap();
        assert_eq!(state(), (true, false));
        std::fs::write(root.join("build.sbt"), "lazy val core = project\n").unwrap();
        assert_eq!(state(), (true, true));
        std::fs::write(root.join("build.sbt"), "").unwrap();
        std::fs::create_dir_all(root.join("project")).unwrap();
        std::fs::write(root.join("project/Dependencies.scala"), "object Dependencies").unwrap();
        assert_eq!(state(), (true, true), "project/*.scala is part of the build");
        std::fs::remove_file(root.join("project/Dependencies.scala")).unwrap();
        std::fs::write(root.join("project/metals.sbt"), "addSbtPlugin(x)").unwrap();
        assert_eq!(state(), (true, false), "Metals' own plugin file is not the user's build");
        let roots = crate::sbt_source_roots(root, &cache, &Default::default());
        assert_eq!(
            roots
                .iter()
                .map(|(d, k, _)| (d.strip_prefix(root).unwrap().to_string_lossy().into_owned(), *k))
                .collect::<Vec<_>>(),
            [
                ("core/src/main/scala".to_string(), crate::gradle::ReportedRoot::Source),
                ("core/target".to_string(), crate::gradle::ReportedRoot::Excluded),
            ]
        );
    }

    /// A cache from before the projects reported their test tasks is stale, so the next reload
    /// reads them again (#9887).
    #[cfg(unix)]
    #[test]
    fn sbt_sync_marks_a_cache_without_test_tasks_stale() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        std::fs::write(root.join("build.sbt"), "lazy val core = project\n").unwrap();
        let report = serde_json::json!({"id": "core", "base": root.join("core"), "testTasks": ["Test/testOnly"]});
        let launcher = root.join("sbt");
        std::fs::write(&launcher, format!("#!/bin/sh\nprintf '@openidea-model\\t{report}\\n'\n")).unwrap();
        std::fs::set_permissions(&launcher, std::fs::Permissions::from_mode(0o755)).unwrap();
        let build = crate::sbt::load(root).remove(0);
        let cache = root.join("cache");
        sync_sbt(root, &cache, &build, &SyncOptions::default(), &CancellationToken::new(), &|_| {}).unwrap();
        let state = || {
            let mut b = crate::sbt::load(root).remove(0);
            apply_sbt_cache(root, &cache, &mut b);
            (reported_sbt_projects(&crate::sbt::cache_dir(&cache, ""))[0].test_tasks.clone(), b.stale)
        };
        assert_eq!(state(), (vec!["Test/testOnly".to_string()], false), "a fresh sync reads the test tasks");
        // Rewrite the cache as one from before the test tasks were read: same content, no flag.
        let dir = crate::sbt::cache_dir(&cache, "");
        let mut old: SbtCache = read_cache(&dir, SBT_CACHE).unwrap();
        old.test_tasks = false;
        write_cache(&dir, SBT_CACHE, &old).unwrap();
        assert!(state().1, "a cache from before the test tasks were read is stale");
        old.error = Some("build failed".into());
        write_cache(&dir, SBT_CACHE, &old).unwrap();
        assert!(!state().1, "a failed sync waits for a build edit before offering another reload");
    }

    /// The public model carries the test tasks of the last sync, each with the source folders
    /// of the configuration it runs; before the first sync the field is null.
    #[cfg(unix)]
    #[test]
    fn sbt_load_exposes_the_reported_test_tasks() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap();
        std::fs::write(root.join("build.sbt"), "lazy val core = project\n").unwrap();
        let report = serde_json::json!({
            "id": "core",
            "base": root.join("core"),
            "configs": [
                {"name": "test", "src": [root.join("core/src/test/scala")], "res": [], "test": true},
                {"name": "myit", "src": [root.join("core/src/myit/scala")], "res": [], "test": true},
            ],
            "testTasks": ["MyIT/testOnly", "Test/testOnly"],
        });
        let launcher = root.join("sbt");
        std::fs::write(
            &launcher,
            format!("#!/bin/sh\nprintf '[info] importing\\n@openidea-model\\t{report}\\n@openidea-deps\\t{{}}\\n'\n"),
        )
        .unwrap();
        std::fs::set_permissions(&launcher, std::fs::Permissions::from_mode(0o755)).unwrap();
        let cache = root.join("cache");
        let model =
            || crate::load_linked(&root, &cache, None, &Default::default(), &Default::default(), &Default::default());
        fn core(model: &crate::BuildModel) -> &crate::sbt::SbtProject {
            model.sbt[0].projects.iter().find(|p| p.id == "core").unwrap()
        }
        // Before the first sync, no project knows its test tasks.
        assert_eq!(core(&model()).test_tasks, None);
        let build = crate::sbt::load(&root).remove(0);
        let output = std::cell::RefCell::new(Vec::new());
        sync_sbt(&root, &cache, &build, &SyncOptions::default(), &CancellationToken::new(), &|p| {
            output.borrow_mut().extend(p.line);
        })
        .unwrap();
        let lines = output.into_inner();
        assert!(lines[0].ends_with("openideaReport"));
        assert_eq!(&lines[1..], &["[info] importing"]);
        let task = |path: &str, folders: &[&str]| crate::sbt::SbtTestTask {
            path: path.into(),
            source_folders: folders.iter().map(|f| (*f).into()).collect(),
        };
        // The task path is scoped with the configuration's identifier (`MyIT`), the
        // configuration is reported by its name (`myit`); the folders follow the former.
        assert_eq!(
            core(&model()).test_tasks,
            Some(vec![
                task("MyIT/testOnly", &["core/src/myit/scala"]),
                task("Test/testOnly", &["core/src/test/scala"]),
            ])
        );
    }

    #[cfg(unix)]
    #[test]
    fn sbt_sync_keeps_an_edit_during_evaluation_stale() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let cache = root.join("cache");
        std::fs::write(root.join("build.sbt"), "name := \"before\"\n").unwrap();
        let launcher = root.join("sbt");
        // Save new input after the launcher has consumed the old one, without a timing race.
        std::fs::write(
            &launcher,
            "#!/bin/sh\nset -e\ncp build.sbt evaluated\nprintf '%s\\n' 'name := \"after\"' > build.sbt\n",
        )
        .unwrap();
        std::fs::set_permissions(&launcher, std::fs::Permissions::from_mode(0o755)).unwrap();
        let mut build = crate::sbt::load(root).remove(0);
        for (evaluated, stale) in [("before", true), ("after", false)] {
            let error =
                sync_sbt(root, &cache, &build, &SyncOptions::default(), &CancellationToken::new(), &|_| {}).unwrap();
            assert_eq!(error, None);
            assert_eq!(std::fs::read_to_string(root.join("evaluated")).unwrap(), format!("name := \"{evaluated}\"\n"));
            apply_sbt_cache(root, &cache, &mut build);
            assert_eq!(build.stale, stale, "evaluated {evaluated}");
        }
    }

    /// The dependency lines are cached without the build's own modules, and the next model load
    /// merges them into the projects. A cache from before dependencies were read merges none.
    #[cfg(unix)]
    #[test]
    fn sbt_sync_caches_dependencies_and_the_model_merges_them() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        std::fs::write(root.join("build.sbt"), "lazy val core = project\nlazy val bench = project.dependsOn(core)\n")
            .unwrap();
        let model = serde_json::json!({
            "id": "core", "org": "com.acme", "version": "1.0", "base": root.join("core"),
            "mainSrc": [], "testSrc": [], "mainRes": [], "testRes": [], "target": root.join("core/target"),
        });
        let deps = serde_json::json!({
            "id": "core",
            "dependencies": [
                {"group": "org.scala-lang", "name": "scala-library", "version": "2.13.16"},
                {"group": "com.acme", "name": "core_2.13", "version": "1.0"},
            ],
        });
        // The fake sbt prints the lines the real plugin prints.
        let launcher = root.join("sbt");
        std::fs::write(
            &launcher,
            format!("#!/bin/sh\nprintf '@openidea-model\\t{model}\\n@openidea-deps\\t{deps}\\n'"),
        )
        .unwrap();
        std::fs::set_permissions(&launcher, std::fs::Permissions::from_mode(0o755)).unwrap();
        let cache = root.join("cache");
        let mut build = crate::sbt::load(root).remove(0);
        build.command = "./sbt".into();
        let error =
            sync_sbt(root, &cache, &build, &SyncOptions::default(), &CancellationToken::new(), &|_| {}).unwrap();
        assert_eq!(error, None);
        let cached: SbtCache = read_cache(&crate::sbt::cache_dir(&cache, ""), SBT_CACHE).unwrap();
        let core = cached.deps.iter().find(|d| d.id == "core").unwrap();
        let names: Vec<&str> = core.dependencies.iter().map(|d| d.name.as_str()).collect();
        assert_eq!(names, ["scala-library"], "the dependsOn sibling is not a library");
        // The next model load lists them under the project.
        let mut builds = crate::sbt::load(root);
        apply_sbt_dependencies(&cache, &mut builds);
        let core = builds[0].projects.iter().find(|p| p.id == "core").unwrap();
        let names: Vec<String> = core.dependencies.iter().map(|d| format!("{}:{}", d.group, d.name)).collect();
        assert_eq!(names, ["org.scala-lang:scala-library"]);
        assert!(builds[0].projects.iter().find(|p| p.id == "bench").unwrap().dependencies.is_empty());
        // A cache from before dependencies were read merges none.
        let dir = crate::sbt::cache_dir(&cache, "");
        std::fs::write(dir.join(SBT_CACHE), r#"{"at_ms":0,"error":null,"projects":[]}"#).unwrap();
        let mut builds = crate::sbt::load(root);
        apply_sbt_dependencies(&cache, &mut builds);
        assert!(builds[0].projects.iter().all(|p| p.dependencies.is_empty()));
    }

    #[test]
    fn sbt_sync_caches_a_launcher_that_cannot_start_and_honours_cancellation() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        std::fs::write(root.join("build.sbt"), "").unwrap();
        let build = crate::sbt::SbtBuild {
            dir: String::new(),
            command: "./missing-sbt".into(),
            version: None,
            projects: Vec::new(),
            synced_at: None,
            stale: false,
        };
        let cache = root.join("cache");
        let cancel = CancellationToken::new();
        cancel.cancel();
        assert!(sync_sbt(root, &cache, &build, &SyncOptions::default(), &cancel, &|_| {}).is_err());
        // A launcher that cannot start is an error of the sync, not of the whole reload.
        let error =
            sync_sbt(root, &cache, &build, &SyncOptions::default(), &CancellationToken::new(), &|_| {}).unwrap();
        assert!(error.is_some());
        let cached: SbtCache = read_cache(&crate::sbt::cache_dir(&cache, ""), SBT_CACHE).unwrap();
        assert!(cached.error.is_some());
        assert!(cached.projects.is_empty());
        assert!(!root.join("project").exists());
        // A failed reload of unchanged files is not offered again until a build file changes.
        let stale = || {
            let mut b = build.clone();
            apply_sbt_cache(root, &cache, &mut b);
            b.stale
        };
        assert!(!stale());
        std::fs::write(root.join("build.sbt"), "lazy val core = project\n").unwrap();
        assert!(stale());
    }

    /// Two windows reloading one build: the first import's sbt is still running when the
    /// second starts. Both compile the same `project/` definition, so they take turns, and
    /// each still finds its own plugin source until its sbt exits.
    #[cfg(unix)]
    #[test]
    fn concurrent_sbt_syncs_of_one_build_both_get_the_report() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().to_path_buf();
        std::fs::write(root.join("build.sbt"), "").unwrap();
        let report = serde_json::json!({
            "id": "core", "base": root.join("core"),
            "mainSrc": [root.join("core/src/main/scala")], "testSrc": [],
            "mainRes": [], "testRes": [], "target": root.join("core/target"),
        });
        // The first launcher (it wins the `mkdir`) stays open until the second import has
        // started: its sbt running (`second-started`) or it waiting for this build
        // (`second-waiting`). A launcher that overlaps another (`running` exists) fails, as
        // two sbt processes compiling one `project/target` would; every launcher prints the
        // report only if its plugin source is still there after a pause.
        let launcher = root.join("sbt");
        std::fs::write(
            &launcher,
            format!(
                "#!/bin/sh\n{FIND_PLUGIN_SOURCE}\
                 mkdir running 2>/dev/null || {{ echo overlap >> reported; exit 1; }}\n\
                 if mkdir first 2>/dev/null; then\n\
                   i=0; while [ ! -e second-started ] && [ ! -e second-waiting ] && [ $i -lt 100 ]; do sleep 0.1; i=$((i+1)); done\n\
                 else\n\
                   touch second-started\n\
                 fi\n\
                 sleep 0.5\n\
                 rmdir running\n\
                 test -f \"$src/OpenideaReport.scala\" || exit 0\n\
                 echo run >> reported\n\
                 printf '@openidea-model\\t{report}\\n'\n"
            ),
        )
        .unwrap();
        std::fs::set_permissions(&launcher, std::fs::Permissions::from_mode(0o755)).unwrap();
        let build = crate::sbt::load(&root).remove(0);
        let sync = |cache: PathBuf, waiting: Option<PathBuf>| {
            let (root, build) = (root.clone(), build.clone());
            std::thread::spawn(move || {
                let progress = move |p: SyncProgress| {
                    if let Some(w) = &waiting
                        && p.message.starts_with("Waiting")
                    {
                        std::fs::write(w, "").unwrap();
                    }
                };
                sync_sbt(&root, &cache, &build, &SyncOptions::default(), &CancellationToken::new(), &progress).unwrap()
            })
        };
        let first = sync(root.join("cache-a"), None);
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
        while !root.join("first").exists() {
            assert!(std::time::Instant::now() < deadline, "the first launcher never started");
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        let second = sync(root.join("cache-b"), Some(root.join("second-waiting")));
        assert_eq!(first.join().unwrap(), None);
        assert_eq!(second.join().unwrap(), None);
        assert_eq!(std::fs::read_to_string(root.join("reported")).unwrap(), "run\nrun\n");
        for cache in ["cache-a", "cache-b"] {
            let projects = reported_sbt_projects(&crate::sbt::cache_dir(&root.join(cache), ""));
            assert_eq!(projects.iter().map(|p| p.id.as_str()).collect::<Vec<_>>(), ["core"], "{cache}");
        }
        assert!(!root.join("project").exists());
    }

    /// A Gradle launcher that prints `output` and exits with `code`.
    fn gradle_stub(dir: &Path, output: &str, code: u8) -> String {
        std::fs::write(dir.join("stub-output.txt"), output).unwrap();
        #[cfg(windows)]
        let launcher = {
            let launcher = dir.join("gradle-stub.cmd");
            std::fs::write(&launcher, format!("@type \"%~dp0stub-output.txt\"\r\n@exit /b {code}\r\n")).unwrap();
            launcher
        };
        #[cfg(unix)]
        let launcher = {
            use std::os::unix::fs::PermissionsExt;
            let launcher = dir.join("gradle-stub");
            std::fs::write(&launcher, format!("#!/bin/sh\ncat \"$(dirname \"$0\")/stub-output.txt\"\nexit {code}\n"))
                .unwrap();
            std::fs::set_permissions(&launcher, std::fs::Permissions::from_mode(0o755)).unwrap();
            launcher
        };
        launcher.to_string_lossy().into_owned()
    }

    /// The events of a sync of the Gradle build in `root`, launched with `launcher`.
    fn gradle_sync_events(root: &Path, launcher: String) -> Vec<BuildSyncEvent> {
        let options = SyncOptions {
            gradle_command: Some(launcher),
            env: BTreeMap::from([("GRADLE_USER_HOME".into(), root.join("gradle-home").to_string_lossy().into_owned())]),
            ..Default::default()
        };
        let events = std::cell::RefCell::new(Vec::new());
        sync_gradle(root, &root.join("cache"), &options, &CancellationToken::new(), &|p| {
            events.borrow_mut().extend(p.event);
        })
        .unwrap();
        events.into_inner()
    }

    #[test]
    fn a_gradle_sync_reports_its_steps_and_the_failure_with_its_stack_trace() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        std::fs::write(root.join("settings.gradle"), "rootProject.name = 'mod'\n").unwrap();
        std::fs::write(root.join("build.gradle"), "").unwrap();
        let output = "> Configure project :\n\
            Fabric Loom: 1.19.4\n\n\
            FAILURE: Build failed with an exception.\n\n\
            * What went wrong:\n\
            A problem occurred configuring root project 'mod'.\n\
            > Could not resolve all artifacts for configuration 'classpath'.\n   \
            > Dependency requires at least JVM runtime version 25. This build uses a Java 17 JVM.\n\n\
            * Try:\n\
            > Run this build using a Java 25 or newer JVM.\n\n\
            * Exception is:\n\
            org.gradle.api.ProjectConfigurationException: A problem occurred configuring root project 'mod'.\n\
            \tat org.gradle.configuration.project.LifecycleProjectEvaluator.wrapException(LifecycleProjectEvaluator.java:84)\n\n\
            BUILD FAILED in 3s\n";
        let events = gradle_sync_events(root, gradle_stub(root, output, 1));
        let Some(BuildSyncEvent::Started { name, started_at_ms }) = events.first() else { panic!("{events:?}") };
        assert_eq!(name, "mod");
        assert!(*started_at_ms > 0);
        let steps: Vec<&str> = events
            .iter()
            .filter_map(|e| match e {
                BuildSyncEvent::Step { title } => Some(title.as_str()),
                _ => None,
            })
            .collect();
        assert_eq!(steps, ["Loading Gradle tasks", "Configure project :"]);
        let Some(BuildSyncEvent::Finished { outcome: BuildSyncOutcome::Failed { failures }, .. }) = events.last()
        else {
            panic!("{events:?}")
        };
        let [failure] = failures.as_slice() else { panic!("{failures:?}") };
        assert_eq!(
            failure.cause,
            "Dependency requires at least JVM runtime version 25. This build uses a Java 17 JVM."
        );
        assert_eq!(failure.hint.as_deref(), Some("Gradle runs on Java 17, but this build needs JDK 25 or newer."));
        assert!(
            failure.detail.starts_with("A problem occurred configuring root project 'mod'.\n"),
            "{}",
            failure.detail
        );
        assert!(
            failure.detail.contains("\tat org.gradle.configuration.project.LifecycleProjectEvaluator"),
            "{}",
            failure.detail
        );
        assert!(!failure.detail.contains("* Try") && !failure.detail.contains("BUILD FAILED"), "{}", failure.detail);
    }

    #[test]
    fn a_gradle_sync_that_succeeds_finishes_without_failures() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        std::fs::write(root.join("build.gradle"), "").unwrap();
        let events = gradle_sync_events(root, gradle_stub(root, "> Configure project :\nBUILD SUCCESSFUL in 1s\n", 0));
        assert!(matches!(events.first(), Some(BuildSyncEvent::Started { .. })), "{events:?}");
        assert!(
            matches!(events.last(), Some(BuildSyncEvent::Finished { outcome: BuildSyncOutcome::Succeeded, .. })),
            "{events:?}"
        );
    }

    #[test]
    fn each_gradle_failure_keeps_its_own_cause_and_stack_trace() {
        let text = "FAILURE: Build completed with 2 failures.\n\n\
            1: Task failed with an exception.\n-----------\n\
            * What went wrong:\nExecution failed for task ':a:compileJava'.\n> Compilation failed; see the compiler output below.\n\n\
            * Exception is:\norg.gradle.api.tasks.TaskExecutionException: Execution failed for task ':a:compileJava'.\n\tat A.run(A.java:1)\n\n\
            ==============================================================================\n\n\
            2: Task failed with an exception.\n-----------\n\
            * What went wrong:\nExecution failed for task ':b:test'.\n> There were failing tests.\n\n\
            * Try:\n> Run with --scan.\n\n\
            BUILD FAILED in 5s\n";
        let failures = gradle_failures(text);
        let causes: Vec<&str> = failures.iter().map(|f| f.cause.as_str()).collect();
        assert_eq!(causes, ["Compilation failed; see the compiler output below.", "There were failing tests."]);
        assert!(failures[0].detail.ends_with("\tat A.run(A.java:1)"), "{}", failures[0].detail);
        assert_eq!(failures[1].detail, "Execution failed for task ':b:test'.\n> There were failing tests.");
        assert!(failures.iter().all(|f| f.hint.is_none()));
        // A build that fails without Gradle's report is one failure: the summary.
        let output = Output { success: false, text: "cannot start gradlew: not found".into(), truncated: false };
        let [failure] = sync_failures(&output).try_into().unwrap();
        assert_eq!(failure.cause, "cannot start gradlew: not found");
    }
}
