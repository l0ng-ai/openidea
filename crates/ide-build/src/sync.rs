//! Reading the effective build from Maven / Gradle itself ("Reload" in the tool
//! windows): `mvn help:effective-pom dependency:tree -Dverbose` and `gradle tasks --all`,
//! run in the background with progress and cancellation. Results are cached
//! per project (`maven.json`, `gradle.json` in the cache directory) and merged
//! into the static model by [`crate::load`]; a changed build file marks them stale.

use crate::gradle::{self, GradleModel, GradleTask, ReportedProject, parse_reported_projects};
use crate::maven::{self, MavenDependency, MavenModel, MavenPlugin};
use crate::process::{self, Output};
use ide_core::{CancellationToken, IdeError, IdeResult};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use specta::Type;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::SystemTime;

#[derive(Clone, Debug, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct SyncProgress {
    pub message: String,
    /// 0..1, or `None` when indeterminate.
    pub fraction: Option<f32>,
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
    /// Major version of the JDK Maven runs on, the same as the model is loaded with.
    pub jdk_version: Option<u32>,
    /// Maven launcher replacing the project's `mvnw` / `mvn` (Settings › Maven home).
    pub maven_command: Option<String>,
    /// Resolved Gradle launcher from Settings.
    pub gradle_command: Option<String>,
    /// Maven options before the goals (`-s`, `-Dmaven.repo.local=`).
    pub maven_options: Vec<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
struct CachedMavenProject {
    key: String,
    plugins: Vec<MavenPlugin>,
    /// Effective direct dependencies, with transitive ones when `dependency:tree` ran.
    dependencies: Vec<MavenDependency>,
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
    /// The trees list omitted occurrences (`-Dverbose`); older caches are reloaded.
    #[serde(default)]
    verbose: bool,
    /// [`MavenModel::jdk_activations`] of the sync; `None` in caches from before they were recorded.
    #[serde(default)]
    jdk_activations: Option<BTreeSet<String>>,
    /// Hash of the `.mvn` option files of the sync; `None` in caches from before they were hashed.
    #[serde(default)]
    option_hash: Option<String>,
    /// Per build file, the hashes of its bytes and of its [`maven::pom_fingerprint`]; empty in
    /// caches from before comments were ignored, which compare `hash`.
    #[serde(default)]
    pom_hashes: Vec<(String, Option<String>)>,
    /// [`inputs_hash`] of a sync that read every project completely; `None` after a failed or
    /// partial sync, and in caches from before it was recorded.
    #[serde(default)]
    inputs: Option<String>,
    /// The repository files the model came from; their digest is part of `inputs`.
    #[serde(default)]
    artifacts: Vec<PathBuf>,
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

/// Marks `build` (in `root`) as evaluated and whether its build files changed since.
pub fn apply_sbt_cache(root: &Path, cache_dir: &Path, build: &mut crate::sbt::SbtBuild) {
    let Some(cache) = read_cache::<SbtCache>(&crate::sbt::cache_dir(cache_dir, &build.dir), SBT_CACHE) else {
        return;
    };
    build.synced_at = Some(cache.at_ms);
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

/// Whether the project was last synced offline (`-o`): the Java language server then
/// resolves it offline too.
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
    std::fs::rename(&tmp, dir.join(name))?;
    Ok(())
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

/// The hash of a POM's bytes and, like [`hash_gradle_files`], of its [`maven::pom_fingerprint`]
/// when it is UTF-8 and parses.
fn pom_hashes(file: &PathBuf) -> (String, Option<String>) {
    let bytes = std::fs::read(file).unwrap_or_default();
    (hash_contents(std::slice::from_ref(file), |_| bytes.clone()), fingerprint_hash(file, &bytes))
}

fn fingerprint_hash(file: &PathBuf, bytes: &[u8]) -> Option<String> {
    let text = maven::pom_fingerprint(std::str::from_utf8(bytes).ok()?)?;
    Some(hash_contents(std::slice::from_ref(file), |_| text.clone().into_bytes()))
}

/// Whether each POM kept its bytes or only changed what Maven doesn't read since the sync;
/// only a POM whose bytes changed is parsed.
fn poms_unchanged(files: &[PathBuf], cached: &[(String, Option<String>)]) -> bool {
    files.len() == cached.len()
        && files.iter().zip(cached).all(|(f, (raw, pom))| {
            hash_files(std::slice::from_ref(f)) == *raw
                || pom.is_some() && fingerprint_hash(f, &std::fs::read(f).unwrap_or_default()) == *pom
        })
}

fn hash_contents(files: &[PathBuf], read: impl Fn(&Path) -> Vec<u8>) -> String {
    let mut h: u64 = 0xcbf29ce484222325;
    let mut feed = |bytes: &[u8]| {
        for b in bytes {
            h ^= u64::from(*b);
            h = h.wrapping_mul(0x100000001b3);
        }
    };
    for f in files {
        feed(f.to_string_lossy().as_bytes());
        feed(&[0]);
        feed(&read(f));
        feed(&[0]);
    }
    format!("{h:016x}")
}

fn now_ms() -> f64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0.0, |d| d.as_millis() as f64)
}

/// What a Maven sync of `projects` reads besides the build files its cache hashes: its options,
/// and the files of each launch as a launch build fingerprints them. `None` when a file cannot be read.
fn inputs_hash(
    root: &Path,
    projects: &[maven::MavenProject],
    options: &SyncOptions,
    cancel: &CancellationToken,
) -> Option<String> {
    let SyncOptions { maven_settings, offline, profiles, env, jdk_version, maven_command, maven_options, .. } = options;
    let mut files = Vec::new();
    let mut settings = Vec::new();
    let mut configs = BTreeSet::new();
    let mut goals = Vec::new();
    let args = sync_maven_options(maven_options);
    let inherited = |key: &str| env.get(key).cloned().or_else(|| std::env::var(key).ok());
    // The `mvn` script reads more arguments, files among them, from `MAVEN_ARGS`.
    if inherited("MAVEN_ARGS").is_some_and(|args| !args.trim().is_empty()) {
        return None;
    }
    // Another user home is another `~/.m2/settings.xml`, another repository another set of
    // artifacts than the ones recorded, and an extension class path loads extensions.
    let user_home = |options: &str| {
        ["user.home", "maven.repo.local", "maven.ext.class.path", "aether."].iter().any(|key| options.contains(key))
    };
    if maven_options
        .iter()
        .any(|arg| ["maven.repo.local.", "maven.ext.class.path", "aether."].iter().any(|key| arg.contains(key)))
    {
        return None;
    }
    let repo = maven::local_repository_for(maven_options);
    let repo_given = maven_options.iter().any(|arg| arg.starts_with("-Dmaven.repo.local="));
    if ["MAVEN_OPTS", "JAVA_TOOL_OPTIONS", "_JAVA_OPTIONS"]
        .iter()
        .any(|key| inherited(key).is_some_and(|o| user_home(&o)))
    {
        return None;
    }
    // The launcher scripts source these before Maven starts.
    let mavenrc = dirs::home_dir()
        .into_iter()
        .flat_map(|home| [".mavenrc", "mavenrc_pre.bat", "mavenrc_pre.cmd"].map(|name| home.join(name)))
        .chain(
            [
                "/etc/mavenrc",
                "/usr/local/etc/mavenrc",
                "/opt/homebrew/etc/mavenrc",
                "/home/linuxbrew/.linuxbrew/etc/mavenrc",
            ]
            .map(PathBuf::from),
        )
        .chain(std::env::var_os("PROGRAMDATA").map(|dir| Path::new(&dir).join("mavenrc.cmd")));
    if mavenrc.into_iter().any(|file| file.exists()) {
        return None;
    }
    let java_home = inherited("JAVA_HOME");
    for top in projects.iter().filter(|p| !p.aggregated) {
        let cwd = root.join(&top.dir);
        // `.mvn/maven.config` can name more files Maven reads: reuse only a sync whose
        // config holds none.
        let config = maven::MavenConfig::file(&cwd);
        let jvm_config = config.with_file_name("jvm.config");
        if configs.insert(config.clone())
            && (!maven::MavenConfig::args(&config)
                .is_some_and(|args| args.iter().all(|arg| plain_config_arg(arg) && !user_home(arg)))
                || std::fs::read_to_string(&jvm_config).is_ok_and(|text| user_home(&text)))
        {
            return None;
        }
        // Core extensions load before the build and can rewrite it.
        if config.with_file_name("extensions.xml").exists() {
            return None;
        }
        // The option files themselves, so that one written or removed since the sync counts.
        files.extend(["maven.config", "jvm.config", "extensions.xml"].map(|name| config.with_file_name(name)));
        let command = maven_command.as_deref().unwrap_or(&top.command);
        let program = process::program_path(command, env, &cwd);
        // A launcher script of the project's can read anything; Maven's wrapper and a distribution
        // read the files hashed here.
        if dunce::canonicalize(&program)
            .unwrap_or_else(|_| program.clone())
            .starts_with(dunce::canonicalize(root).unwrap_or_else(|_| root.to_path_buf()))
            && !program.parent().and_then(Path::parent).is_some_and(|home| has_jar(&home.join("boot"), 1))
            && !std::fs::read_to_string(&program).is_ok_and(|text| {
                ["Apache Maven Wrapper startup", "Maven Start Up Batch script", "Maven2 Start Up Batch script"]
                    .iter()
                    .any(|marker| text.contains(marker))
            })
        {
            return None;
        }
        // Jars in the distribution's `lib/ext` load as core extensions.
        if let Ok(program) = dunce::canonicalize(&program)
            && let Some(home) = program.parent().and_then(Path::parent)
            && has_jar(&home.join("lib/ext"), 2)
        {
            return None;
        }
        // Offline, which plugin versions the sync runs depends on what the repository holds.
        goals.push(maven_sync_goals(
            Path::new("effective-pom.xml"),
            *offline,
            repo.as_deref(),
            maven::maven_version(command),
        ));
        crate::compile::fingerprint::maven_config_files(root, &program, &args, &cwd, &mut files);
        // An updated JDK in the same folder can switch `<jdk>` profiles of a minor version.
        crate::compile::fingerprint::java_files(java_home.as_deref(), env, &cwd, &mut files);
        settings.extend(settings_args(&args).map(|file| cwd.join(file)));
    }
    files.extend(maven::user_settings_file(root, maven_settings));
    settings.extend(maven::user_settings_file(root, maven_settings));
    files.extend(dirs::home_dir().map(|home| home.join(".m2").join("toolchains.xml")));
    for key in ["MAVEN_HOME", "M2_HOME"] {
        if let Some(home) = inherited(key) {
            files.extend(["settings.xml", "toolchains.xml"].map(|file| Path::new(&home).join("conf").join(file)));
        }
    }
    // Of a `.mvn` folder only the wrapper's distribution: the option files there are hashed as
    // the model's `option_files`, and the rest (a repository, downloaded jars) is not configuration.
    let files: BTreeSet<PathBuf> = files
        .into_iter()
        .map(|file| match file.file_name() == Some(".mvn".as_ref()) {
            true => file.join("wrapper").join("maven-wrapper.properties"),
            false => file,
        })
        .collect();
    // A folder named as a settings file would be scanned whole; Maven rejects it anyway. A
    // settings profile turned on by a file, property, environment variable, OS or JDK reads
    // inputs outside these files.
    settings.extend(files.iter().filter(|file| file.file_name() == Some("settings.xml".as_ref())).cloned());
    if files.iter().any(|file| file.is_dir()) || settings.iter().any(|file| activates_by_condition(file)) {
        return None;
    }
    // A repository the sync didn't take from its options is not the one its artifacts were recorded in.
    let home = dirs::home_dir().unwrap_or_default();
    let other_repository = |text: String| {
        let Ok(doc) = roxmltree::Document::parse(&text) else { return true };
        doc.descendants().filter(|n| n.has_tag_name("localRepository")).any(|n| {
            let path = n.text().unwrap_or_default().trim().replace("${user.home}", &home.to_string_lossy());
            path.contains("${") || Some(PathBuf::from(path)) != repo
        })
    };
    if !repo_given && settings.iter().any(|file| std::fs::read_to_string(file).is_ok_and(other_repository)) {
        return None;
    }
    let files = crate::compile::fingerprint::scan_all(root, files.into_iter().collect(), cancel).ok()?;
    // Outside the project a stamp is the length and mtime only, which an edit within the same
    // second can keep: small files there are hashed whole (a native launcher is not). `scan_all`
    // has rejected anything but files and folders.
    let mut contents = Vec::new();
    for file in files.keys().filter(|file| file.is_absolute()) {
        if cancel.is_cancelled() {
            return None;
        }
        if std::fs::metadata(file).is_ok_and(|m| m.is_file() && m.len() <= 1 << 20) {
            contents.extend([file.to_string_lossy().as_bytes(), &[0]].concat());
            contents.extend(std::fs::read(file).ok()?);
            contents.push(0);
        }
    }
    let contents = hash_contents(&[PathBuf::new()], |_| contents.clone());
    // Profiles and plugins can read any environment variable: a signature of the inherited
    // environment, as a launch build fingerprints it.
    let inherited: BTreeMap<_, _> = std::env::vars_os().collect();
    let mut environment = std::hash::DefaultHasher::new();
    std::hash::Hash::hash(&inherited, &mut environment);
    let environment = std::hash::Hasher::finish(&environment);
    let values = (
        maven_settings,
        offline,
        profiles,
        env,
        jdk_version,
        maven_command,
        maven_options,
        files,
        contents,
        environment,
        repo,
        goals,
    );
    let json = serde_json::to_vec(&values).ok()?;
    Some(hash_contents(&[PathBuf::new()], |_| json.clone()))
}

/// A `maven.config` argument that names no file and asks for no repository update. Values of
/// `-P`, `-D` and `-T` may follow on their own line. One with blanks (Maven before 3.9 splits
/// lines at them, a lone CR ends a line) may hide another option.
fn plain_config_arg(arg: &str) -> bool {
    let flags = ["-B", "--batch-mode", "-ntp", "--no-transfer-progress", "-q", "--quiet", "-e", "--errors"];
    let valued = ["-P", "--activate-profiles", "-D", "--define", "-T", "--threads"];
    if arg.contains(char::is_whitespace) {
        return false;
    }
    flags.contains(&arg)
        || ["-X", "--debug", "-o", "--offline", "-V", "--show-version", "-fae", "--fail-at-end"].contains(&arg)
        || valued.iter().any(|option| arg.starts_with(option))
        || !arg.starts_with('-')
}

/// Whether a sync of `model` with `options` would read what its last sync read, by the inputs
/// [`apply_maven_cache`] took from that sync's cache. Never when the sync must check remote
/// snapshots for updates.
pub fn maven_sync_inputs_unchanged(
    root: &Path,
    model: &MavenModel,
    options: &SyncOptions,
    cancel: &CancellationToken,
) -> bool {
    let update_snapshots = options.maven_options.iter().any(|arg| arg == "-U" || arg == "--update-snapshots");
    !(update_snapshots && !options.offline)
        && model.sync_inputs.is_some()
        && model.sync_inputs == verified_inputs(root, &model.projects, options, &model.sync_artifacts, cancel)
}

/// [`inputs_hash`] with the digest of the repository files a sync's model came from.
fn verified_inputs(
    root: &Path,
    projects: &[maven::MavenProject],
    options: &SyncOptions,
    artifacts: &[PathBuf],
    cancel: &CancellationToken,
) -> Option<String> {
    Some(format!("{}-{}", inputs_hash(root, projects, options, cancel)?, artifact_digest(artifacts)))
}

/// A POM by content, a plugin jar (whose descriptor gives the goals) by length and mtime, a
/// missing file or a folder as such.
fn artifact_digest(artifacts: &[PathBuf]) -> String {
    hash_contents(artifacts, |file| match std::fs::metadata(file) {
        Err(_) => b"missing".to_vec(),
        Ok(m) if m.is_dir() => b"folder".to_vec(),
        Ok(_) if file.extension() == Some("pom".as_ref()) => {
            [b"pom ".as_slice(), &std::fs::read(file).unwrap_or_default()].concat()
        }
        Ok(m) => format!("file {} {:?}", m.len(), m.modified().ok()).into_bytes(),
    })
}

/// Adds the artifacts a Maven run resolved from the repository to `out`: those of `deps` outside
/// that run's `reactor` (`group:artifact:version`). `None` for a conflict or cycle, whose
/// losing subtree the tree doesn't show.
fn external_artifacts(
    deps: &[MavenDependency],
    reactor: &HashSet<String>,
    out: &mut BTreeSet<(String, String, String)>,
) -> Option<()> {
    for d in deps {
        match d.omitted {
            Some(maven::Omission::Duplicate) => continue,
            Some(_) => return None,
            None => {}
        }
        let version = d.version.as_deref()?;
        if !reactor.contains(&format!("{}:{}:{version}", d.group_id, d.artifact_id)) {
            out.insert((d.group_id.clone(), d.artifact_id.clone(), version.to_owned()));
        }
        external_artifacts(&d.children, reactor, out)?;
    }
    Some(())
}

/// The repository files a complete sync's model came from: the POMs of the `external` artifacts
/// with their parent chains and imported BOMs, the files their profiles check in the folders
/// Maven ran in (`run_dirs`), and the jars of the `plugins`. `None` when they don't decide the
/// model alone: a POM that is missing, unidentified or [`activation_files`] can't verify, or a
/// plugin without a fixed release version (Maven fills one in, or picks the newest snapshot jar).
fn repository_inputs<'a>(
    repo: Option<&Path>,
    external: &BTreeSet<(String, String, String)>,
    plugins: impl IntoIterator<Item = &'a MavenPlugin>,
    run_dirs: &[PathBuf],
    effective: &[String],
    user_properties: &HashSet<String>,
) -> Option<Vec<PathBuf>> {
    let repo = repo?;
    let mut files = Vec::new();
    for plugin in plugins {
        let version = plugin.version.as_deref().filter(|v| !v.ends_with("-SNAPSHOT") && !dynamic_version(v))?;
        let mut jar = repo.to_path_buf();
        jar.extend(plugin.group_id.split('.'));
        jar.extend([plugin.artifact_id.as_str(), version]);
        jar.push(format!("{}-{version}.jar", plugin.artifact_id));
        // Without it Maven's descriptor (and the model's goals) come from another jar there.
        if !jar.is_file() {
            return None;
        }
        files.push(jar);
    }
    let poms = maven::repository_poms(repo, external.iter().map(|(g, a, v)| (g.as_str(), a.as_str(), v.as_str())))?;
    let texts: Vec<String> = poms.iter().map(std::fs::read_to_string).collect::<Result<_, _>>().ok()?;
    let docs: Vec<roxmltree::Document> =
        texts.iter().map(|t| roxmltree::Document::parse(t)).collect::<Result<_, _>>().ok()?;
    let effective: Vec<roxmltree::Document> =
        effective.iter().map(|t| roxmltree::Document::parse(t)).collect::<Result<_, _>>().ok()?;
    if relocated(repo, docs.iter().chain(&effective), external) {
        return None;
    }
    if !docs.iter().all(|doc| imports_fixed(doc, &docs, user_properties)) {
        return None;
    }
    for doc in &docs {
        for file in activation_files(doc)? {
            match Path::new(&file).is_absolute() {
                true => files.push(PathBuf::from(file)),
                false => files.extend(run_dirs.iter().map(|dir| dir.join(&file))),
            }
        }
    }
    files.extend(poms);
    files.sort();
    files.dedup();
    Some(files)
}

/// Whether the BOMs `pom` and its parents (among `poms`) import are named without a property
/// that the profiles turned on or a child overriding it decide, which the resolver doesn't
/// follow: each one is defined once in the chain, outside profiles, down to plain text.
fn imports_fixed(pom: &roxmltree::Document, poms: &[roxmltree::Document], user_properties: &HashSet<String>) -> bool {
    let child = |n: roxmltree::Node, name: &str| {
        n.children().find(|c| c.has_tag_name(name)).and_then(|c| c.text()).map(str::trim).unwrap_or_default().to_owned()
    };
    let coordinates = |doc: &roxmltree::Document| {
        let root = doc.root_element();
        let parent = root.children().find(|c| c.has_tag_name("parent"));
        let inherited =
            |name: &str| Some(child(root, name)).filter(|v| !v.is_empty()).or_else(|| parent.map(|p| child(p, name)));
        (inherited("groupId").unwrap_or_default(), child(root, "artifactId"), inherited("version").unwrap_or_default())
    };
    let mut chain = vec![pom];
    while let Some(parent) = chain.last().unwrap().root_element().children().find(|c| c.has_tag_name("parent")) {
        let wanted = (child(parent, "groupId"), child(parent, "artifactId"), child(parent, "version"));
        match poms.iter().find(|doc| coordinates(doc) == wanted) {
            Some(doc) if chain.len() <= maven::MAX_PARENT_DEPTH => chain.push(doc),
            _ => return false,
        }
    }
    // Maven interpolates a parent's import with the child's own coordinates.
    let (group, _, version) = coordinates(pom);
    let builtin_fixed = |doc: &roxmltree::Document, name: &str| {
        let (g, a, v) = coordinates(doc);
        match name.strip_prefix("project.").or_else(|| name.strip_prefix("pom.")).unwrap_or(name) {
            "groupId" => g == group,
            "version" => v == version,
            "artifactId" => std::ptr::eq(doc, pom) || a.is_empty(),
            _ => !name.starts_with("project.") && !name.starts_with("pom.") && !name.starts_with("parent."),
        }
    };
    let mut definitions: HashMap<&str, Vec<(&str, bool)>> = HashMap::new();
    for n in chain.iter().flat_map(|doc| doc.descendants()) {
        if n.is_element() && n.parent_element().is_some_and(|p| p.has_tag_name("properties")) {
            let in_profile = n.ancestors().any(|a| a.has_tag_name("profile"));
            definitions.entry(n.tag_name().name()).or_default().push((n.text().unwrap_or_default(), in_profile));
        }
    }
    fn names(text: &str) -> impl Iterator<Item = &str> {
        text.split("${").skip(1).filter_map(|rest| rest.split_once('}').map(|(name, _)| name))
    }
    // Every name an import's coordinates reach, through the properties defining them.
    for doc in &chain {
        let imports = doc.descendants().filter(|n| {
            n.has_tag_name("dependency")
                && n.children().any(|c| c.has_tag_name("scope") && c.text().map(str::trim) == Some("import"))
        });
        let mut pending: Vec<&str> =
            imports.flat_map(|i| i.children().filter_map(|c| c.text()).flat_map(names).collect::<Vec<_>>()).collect();
        let mut seen = HashSet::new();
        while let Some(name) = pending.pop() {
            if !seen.insert(name) {
                continue;
            }
            // A property set on the command line may override the POM's own.
            if user_properties.contains(name) {
                return false;
            }
            match definitions.get(name).map(Vec::as_slice) {
                Some([(value, false)]) => pending.extend(names(value)),
                Some(_) => return false,
                None if !std::ptr::eq(*doc, pom) && !builtin_fixed(doc, name) => return false,
                None => {}
            }
        }
    }
    true
}

/// The names of the user and system properties a sync sets (`-Dname=value`) in the IDE's Maven
/// options, the JVM option variables, and `.mvn/maven.config` and `jvm.config` of the folders
/// Maven runs in.
fn user_properties(options: &SyncOptions, run_dirs: &[PathBuf]) -> HashSet<String> {
    let mut args: Vec<String> = options.maven_options.clone();
    for key in ["MAVEN_OPTS", "JAVA_TOOL_OPTIONS", "_JAVA_OPTIONS", "JDK_JAVA_OPTIONS"] {
        let value = options.env.get(key).cloned().or_else(|| std::env::var(key).ok()).unwrap_or_default();
        args.extend(value.split_whitespace().map(str::to_owned));
    }
    let mut names = HashSet::new();
    for dir in run_dirs {
        let config = maven::MavenConfig::file(dir);
        names.extend(maven::MavenConfig::read(&config).property_names().map(str::to_owned));
        let jvm = std::fs::read_to_string(config.with_file_name("jvm.config")).unwrap_or_default();
        args.extend(jvm.split_whitespace().map(str::to_owned));
    }
    names.extend(
        args.iter()
            .filter_map(|arg| arg.strip_prefix("-D"))
            .map(|p| p.split_once('=').map_or(p, |(name, _)| name).to_owned()),
    );
    names
}

/// Whether a dependency the `poms` declare may have resolved through a relocation: the tree shows
/// the artifact it moved to, so the relocating POM isn't among the files recorded. Checks every
/// version of the declared artifact in `repo` other than one `resolved` shows.
fn relocated<'a, 'i: 'a>(
    repo: &Path,
    poms: impl IntoIterator<Item = &'a roxmltree::Document<'i>>,
    resolved: &BTreeSet<(String, String, String)>,
) -> bool {
    let mut checked = HashSet::new();
    for doc in poms {
        let root = doc.root_element();
        let group = root
            .children()
            .find(|c| c.has_tag_name("groupId"))
            .or_else(|| {
                root.children().find(|c| c.has_tag_name("parent"))?.children().find(|c| c.has_tag_name("groupId"))
            })
            .and_then(|n| n.text())
            .unwrap_or_default()
            .trim();
        let declared = doc.descendants().filter(|n| {
            n.has_tag_name("dependency")
                && n.parent_element().is_some_and(|p| p.has_tag_name("dependencies"))
                && !n.ancestors().any(|a| a.has_tag_name("dependencyManagement") || a.has_tag_name("build"))
        });
        for dep in declared {
            let field = |name: &str| {
                dep.children()
                    .find(|c| c.has_tag_name(name))
                    .and_then(|c| c.text())
                    .map(|t| t.trim().replace("${project.groupId}", group).replace("${pom.groupId}", group))
            };
            let (Some(g), Some(a)) = (field("groupId"), field("artifactId")) else { continue };
            // shortcut: other properties in a declared coordinate are not followed; a relocation
            // behind one goes unseen.
            if g.contains("${") || a.contains("${") || !checked.insert((g.clone(), a.clone())) {
                continue;
            }
            let dir = g.split('.').fold(repo.to_path_buf(), |dir, part| dir.join(part)).join(&a);
            let Ok(versions) = std::fs::read_dir(&dir) else { continue };
            for version in versions.flatten() {
                let v = version.file_name().to_string_lossy().into_owned();
                if resolved.contains(&(g.clone(), a.clone(), v.clone())) {
                    continue;
                }
                let moved = std::fs::read_to_string(version.path().join(format!("{a}-{v}.pom"))).is_ok_and(|text| {
                    roxmltree::Document::parse(&text).is_ok_and(|pom| {
                        pom.descendants().any(|n| {
                            n.has_tag_name("relocation")
                                && n.parent_element().is_some_and(|p| p.has_tag_name("distributionManagement"))
                        })
                    })
                });
                if moved {
                    return true;
                }
            }
        }
    }
    false
}

/// A version range (`[1.0,2.0)`, `[1.5]`), `LATEST` or `RELEASE`: resolved against what the
/// repository holds.
fn dynamic_version(value: &str) -> bool {
    (value.starts_with(['[', '(']) && value.ends_with([']', ')']) && (value.contains(',') || value.starts_with('[')))
        || value == "LATEST"
        || value == "RELEASE"
}

/// Whether a POM declares a [`dynamic_version`] (or with `snapshots`, a SNAPSHOT) as a version or
/// property outside its build, which takes no part in resolving it as a dependency.
fn declares_dynamic_version(doc: &roxmltree::Document, snapshots: bool) -> bool {
    doc.descendants().filter(|n| n.is_element()).any(|n| {
        let value = n.text().map(str::trim).unwrap_or_default();
        let versioned = n.has_tag_name("version") || n.parent_element().is_some_and(|p| p.has_tag_name("properties"));
        // A property can hold part of a range another value puts together: `${lower}${upper}`.
        let range_part = n.parent_element().is_some_and(|p| p.has_tag_name("properties"))
            && ((value.starts_with(['[', '(']) && !value.contains(char::is_whitespace))
                || ((value.starts_with(['[', '(']) || value.ends_with([']', ')'])) && value.contains(',')));
        versioned
            && !n.ancestors().any(|a| a.has_tag_name("build") || a.has_tag_name("reporting"))
            && (dynamic_version(value) || range_part || (snapshots && value.ends_with("-SNAPSHOT")))
    })
}

/// The files whose presence turns on profiles of a repository POM, when nothing else can make
/// it resolve differently: no relocation, no [`declares_dynamic_version`], no profile activated by
/// the OS version or by a file named with a property, and no BOM imported by a profile that
/// depends on a condition. Profiles activated by the JDK, the OS or a property follow the JDK
/// files and the environment the inputs hash. Maven checks a relative activation file of a
/// repository POM against the folder it runs in; one under `${basedir}` never matches there.
fn activation_files(doc: &roxmltree::Document) -> Option<Vec<String>> {
    if declares_dynamic_version(doc, true) {
        return None;
    }
    let mut files = Vec::new();
    for n in doc.descendants().filter(|n| n.is_element()) {
        let value = n.text().map(str::trim).unwrap_or_default();
        let in_activation = n.ancestors().any(|a| a.has_tag_name("activation"));
        let parent = n.parent_element();
        if in_activation && parent.is_some_and(|p| p.has_tag_name("file")) {
            if value.contains("${basedir}") || value.contains("${project.basedir}") {
                continue;
            }
            if value.contains("${") {
                return None;
            }
            files.push(value.to_owned());
        }
        // A moved artifact, not the shade plugin's `<relocations>`.
        let conditional_import = n.has_tag_name("scope")
            && value == "import"
            && n.ancestors().filter(|a| a.has_tag_name("profile")).any(|profile| {
                profile.children().filter(|c| c.has_tag_name("activation")).any(|activation| {
                    activation.children().any(|c| c.is_element() && !c.has_tag_name("activeByDefault"))
                })
            });
        if (n.has_tag_name("relocation") && parent.is_some_and(|p| p.has_tag_name("distributionManagement")))
            || (in_activation && n.has_tag_name("version") && parent.is_some_and(|p| p.has_tag_name("os")))
            || (in_activation && n.has_tag_name("name") && value == "os.version")
            || conditional_import
        {
            return None;
        }
    }
    Some(files)
}

/// The user and global settings files `-s` and `-gs` name, as given.
/// Whether an (effective) POM declares a build extension: a plugin with `<extensions>` other
/// than `false`, or `<build><extensions>`. True when it doesn't parse.
fn declares_extension(text: &str) -> bool {
    let Ok(doc) = roxmltree::Document::parse(text) else { return true };
    doc.descendants().any(|n| match n.parent_element() {
        Some(p) if n.has_tag_name("extensions") && p.has_tag_name("plugin") => n.text().map(str::trim) != Some("false"),
        Some(p) if n.has_tag_name("extension") => p.has_tag_name("extensions"),
        _ => false,
    })
}

/// Whether `dir` holds a jar, looking `depth` folders deep.
fn has_jar(dir: &Path, depth: usize) -> bool {
    std::fs::read_dir(dir).into_iter().flatten().flatten().any(|entry| {
        let path = entry.path();
        path.extension() == Some("jar".as_ref()) || (depth > 1 && path.is_dir() && has_jar(&path, depth - 1))
    })
}

fn settings_args(args: &[String]) -> impl Iterator<Item = &str> {
    args.iter().enumerate().filter_map(|(i, arg)| match arg.as_str() {
        "-s" | "--settings" | "-gs" | "--global-settings" => args.get(i + 1).map(String::as_str),
        _ => arg.strip_prefix("--settings=").or_else(|| arg.strip_prefix("--global-settings=")),
    })
}

/// Whether a settings file declares a profile whose `<activation>` holds more than
/// `activeByDefault`, or exists and isn't well-formed XML.
fn activates_by_condition(file: &Path) -> bool {
    if !file.is_file() {
        return false;
    }
    let Some(text) = crate::xml::read_text(file) else { return true };
    let Ok(doc) = roxmltree::Document::parse(&text) else { return true };
    profile_activates_by_condition(&doc)
}

fn profile_activates_by_condition(doc: &roxmltree::Document) -> bool {
    doc.descendants().filter(|n| n.has_tag_name("activation")).any(|activation| {
        activation.parent().is_some_and(|p| p.has_tag_name("profile"))
            && activation.children().any(|c| c.is_element() && !c.has_tag_name("activeByDefault"))
    })
}

/// Whether a dependency tree resolves a SNAPSHOT outside `reactor` (`group:artifact:version`):
/// the local repository may hold a newer one than the sync read.
fn resolves_snapshot(dependencies: &[MavenDependency], reactor: &HashSet<String>) -> bool {
    dependencies.iter().any(|d| {
        let version = d.version.as_deref().unwrap_or_default();
        d.resolved()
            && ((version.ends_with("-SNAPSHOT")
                && !reactor.contains(&format!("{}:{}:{version}", d.group_id, d.artifact_id)))
                || resolves_snapshot(&d.children, reactor))
    })
}

/// Merges the cached effective build into `model`.
pub fn apply_maven_cache(root: &Path, cache_dir: &Path, model: &mut MavenModel) {
    let Some(cache) = read_cache::<MavenCache>(cache_dir, MAVEN_CACHE) else { return };
    if cache.version != MAVEN_CACHE_VERSION {
        return; // built by an older IDE: what it holds no longer matches the model
    }
    model.synced_at = Some(cache.at_ms);
    model.sync_error = cache.error.clone();
    model.sync_inputs = cache.inputs.clone();
    model.sync_artifacts = cache.artifacts.clone();
    // Keep an older cache usable, but include it in the next workspace reload until options are hashed.
    model.untracked_inputs |= cache.option_hash.is_none();
    let files = maven::build_files(root, model);
    let poms_changed = cache.hash != hash_files(&files);
    // Another JDK can switch profiles of the same build files.
    let others_changed = cache.jdk_activations.as_ref().is_some_and(|jdks| *jdks != model.jdk_activations)
        || cache.option_hash.as_ref().is_some_and(|hash| *hash != hash_files(&model.option_files));
    let changed = poms_changed || others_changed;
    model.stale = !cache.verbose || changed;
    // Only comments or layout changed: the POMs ask for what was synced, but the model stays
    // stale until the other inputs of that sync are confirmed (`maven_sync_inputs_unchanged`).
    model.layout_only_edit = poms_changed
        && !others_changed
        && cache.verbose
        && model.sync_inputs.is_some()
        && !model.untracked_inputs
        && poms_unchanged(&files, &cache.pom_hashes);
    // A cache older than the current build files: its effective-POM plugins and
    // resolved dependencies would hide what the POMs declare now (a just added
    // dependency never appears). The static parse stays until Reload.
    if changed {
        return;
    }
    merge_cache(model, &cache);
}

/// After a layout-only edit ([`MavenModel::layout_only_edit`]), keeps the last sync's result
/// when a sync with `options` would read what that sync read.
pub fn confirm_layout_only_edit(
    root: &Path,
    cache_dir: &Path,
    model: &mut MavenModel,
    options: &SyncOptions,
    cancel: &CancellationToken,
) {
    if !model.layout_only_edit || !maven_sync_inputs_unchanged(root, model, options, cancel) {
        return;
    }
    // The cache the model was judged by, not one another sync wrote since.
    let Some(cache) = read_cache::<MavenCache>(cache_dir, MAVEN_CACHE) else { return };
    if model.synced_at == Some(cache.at_ms)
        && cache.inputs.is_some()
        && cache.inputs == model.sync_inputs
        && poms_unchanged(&maven::build_files(root, model), &cache.pom_hashes)
    {
        model.stale = false;
        merge_cache(model, &cache);
    }
}

fn merge_cache(model: &mut MavenModel, cache: &MavenCache) {
    for p in &mut model.projects {
        if let Some(c) = cache.projects.iter().find(|c| c.key == p.key()) {
            if !c.plugins.is_empty() {
                p.plugins = c.plugins.clone();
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
    // every other one would offer a reload it doesn't need).
    let outdated = cache.error.is_none()
        && (cache.projects.is_empty()
            || !cache.resources
            || !cache.test_tasks
            || (!cache.android && crate::android::build_names_android_plugin(&root.join(&model.dir))));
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
    let lines: Vec<&str> = text
        .lines()
        .filter(|l| {
            let l = l.trim_start();
            l.starts_with("[ERROR]")
                || l.starts_with("[error]")
                || l.starts_with("FAILURE:")
                || l.starts_with("* What went wrong")
                || l.starts_with("> ")
        })
        .map(|l| {
            let l = l.trim_start();
            let l = l.strip_prefix("[ERROR]").or_else(|| l.strip_prefix("[error]")).unwrap_or(l);
            l.trim()
        })
        .filter(|l| {
            !l.is_empty()
                && !l.starts_with("Re-run Maven")
                && !l.starts_with("To see the full stack trace")
                // sbt's interactive retry prompt when project loading fails.
                && !l.starts_with("(r)etry")
        })
        .take(4)
        .collect();
    let mut summary = if lines.is_empty() {
        text.lines().rev().find(|l| !l.trim().is_empty()).unwrap_or("the build failed").trim().to_owned()
    } else {
        lines.join("\n")
    };
    if output.truncated {
        summary.push_str("\n[the build printed more than the retained output; this summary may miss lines]");
    }
    summary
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
    let activation =
        maven::ProfileActivation::new(root, &options.maven_settings, &options.profiles, options.jdk_version);
    let linked = &options.maven_settings.linked_projects;
    let poms = maven::project_poms(root, linked, options.maven_settings.auto_discover, skip_dir);
    let mut model = maven::load_from_poms(root, maven::default_local_repo(), &activation, linked, poms);
    maven::UnlinkedProjects::from_model(&model, &options.maven_settings).filter(&mut model);
    std::fs::create_dir_all(cache_dir)?;
    let build_files = maven::build_files(root, &model);
    let mut cache = MavenCache {
        version: MAVEN_CACHE_VERSION,
        hash: hash_files(&build_files),
        pom_hashes: build_files.iter().map(pom_hashes).collect(),
        verbose: true,
        jdk_activations: Some(model.jdk_activations.clone()),
        option_hash: Some(hash_files(&model.option_files)),
        ..MavenCache::default()
    };
    // Before Maven starts: a file changed while it runs then differs from what is recorded. The
    // repository files are known only from a sync's result, so the last sync's are taken: the
    // result is verified when this one reads the same files, unchanged meanwhile.
    let inputs = inputs_hash(root, &model.projects, options, cancel);
    let previous = read_cache::<MavenCache>(cache_dir, MAVEN_CACHE)
        .filter(|c| c.version == MAVEN_CACHE_VERSION)
        .map(|c| c.artifacts)
        .unwrap_or_default();
    let before = artifact_digest(&previous);
    let mut external = BTreeSet::new();
    let mut effective_texts = Vec::new();
    if cancel.is_cancelled() {
        return Err(IdeError::cancelled());
    }
    // Every project of each reactor gets its effective POM and its tree from that reactor's run,
    // or the result is incomplete.
    let mut complete = true;
    // Where the build resolves its jars, and therefore where the plugin goals are read from.
    let repo = maven::local_repository_for(&options.maven_options);
    let mut errors: Vec<String> = Vec::new();
    let run_dirs: Vec<PathBuf> = model.projects.iter().filter(|p| !p.aggregated).map(|p| root.join(&p.dir)).collect();
    for (n, top) in model.projects.iter().filter(|p| !p.aggregated).enumerate() {
        let effective = cache_dir.join(format!("effective-pom-{n}.xml"));
        let _ = std::fs::remove_file(&effective);
        let command = options.maven_command.as_deref().unwrap_or(&top.command);
        // `-T1` keeps mvnd serial: its default parallel build interleaves the
        // `dependency:tree` output of concurrent modules, which the sync parses
        // as one stream. Plain mvn is serial already, and its multi-threaded
        // builder crashes on `-T1` with some plugin sets (NPE in
        // MultiThreadedBuilder, issue #9099) — so only the daemon gets the flag.
        let mut args: Vec<String> = vec!["-B".into(), "-fae".into(), "-Dstyle.color=never".into()];
        if maven::is_mvnd_command(command) {
            args.push("-T1".into());
        }
        args.push(maven::LOCAL_REPO_TRACKING_ARG.into());
        args.extend(sync_maven_options(&options.maven_options));
        if options.offline {
            args.push("-o".into());
        }
        if !options.profiles.is_empty() {
            args.push(format!("-P{}", options.profiles.join(",")));
        }
        args.extend(maven_sync_goals(&effective, options.offline, repo.as_deref(), maven::maven_version(command)));
        progress(SyncProgress { message: format!("Reading {}", top.display_name), fraction: None });
        let out = run(command, &args, &root.join(&top.dir), &options.env, cancel, |line| {
            if let Some((name, i, total)) = maven_building(line) {
                let fraction = (i.saturating_sub(1) as f32 / total.max(1) as f32).min(1.0);
                progress(SyncProgress { message: format!("Building model of {name}"), fraction: Some(fraction) });
            } else if let Some(url) =
                line.strip_prefix("Downloading from ").and_then(|l| l.split_once(": ")).map(|(_, u)| u)
            {
                progress(SyncProgress {
                    message: format!("Downloading {}", url.rsplit('/').next().unwrap_or(url)),
                    fraction: None,
                });
            }
        })?;
        let effective_text = std::fs::read_to_string(&effective).unwrap_or_default();
        effective_texts.push(effective_text.clone());
        let effective_projects = maven::parse_effective_pom_in(&effective_text, repo.as_deref());
        // A build extension can change the model; Maven fills in a plugin version without one
        // from the repository's metadata.
        complete &= !declares_extension(&effective_text) && !out.text.contains("plugin.version' for");
        let trees = maven::parse_dependency_tree(&out.text);
        let reactor = maven::reactor_projects(&model, top);
        let coordinates: HashSet<String> =
            reactor.iter().map(|p| format!("{}:{}:{}", p.group_id, p.artifact_id, p.version)).collect();
        // A version range, `LATEST` or `RELEASE` resolves against what the repository holds now.
        complete &= roxmltree::Document::parse(&effective_text).is_ok_and(|doc| !declares_dynamic_version(&doc, false));
        complete &= trees.iter().all(|(_, tree)| external_artifacts(tree, &coordinates, &mut external).is_some());
        complete &= reactor.iter().all(|p| {
            effective_projects.iter().any(|(key, ..)| *key == p.key()) && trees.iter().any(|(key, _)| *key == p.key())
        }) && !trees.iter().any(|(_, tree)| resolves_snapshot(tree, &coordinates));
        for (key, plugins, deps) in effective_projects {
            let dependencies = trees.iter().find(|(k, _)| *k == key).map(|(_, t)| t.clone()).unwrap_or(deps);
            cache.projects.push(CachedMavenProject { key, plugins, dependencies });
        }
        // Modules whose effective POM could not be written still get their tree.
        for (key, tree) in trees {
            if !cache.projects.iter().any(|c| c.key == key) {
                cache.projects.push(CachedMavenProject { key, plugins: Vec::new(), dependencies: tree });
            }
        }
        if !out.success {
            errors.push(error_summary(&out));
        } else if let Some(note) = truncation_note(&out) {
            errors.push(note);
        }
    }
    cache.at_ms = now_ms();
    cache.error = (!errors.is_empty()).then(|| errors.join("\n"));
    // A build file edited while Maven ran: what it read is not what was hashed.
    let unchanged = cache.hash == hash_files(&build_files)
        && cache.option_hash.as_ref().is_some_and(|hash| *hash == hash_files(&model.option_files));
    if complete
        && unchanged
        && cache.error.is_none()
        && let Some(artifacts) = repository_inputs(
            repo.as_deref(),
            &external,
            cache.projects.iter().flat_map(|p| &p.plugins),
            &run_dirs,
            &effective_texts,
            &user_properties(options, &run_dirs),
        )
    {
        if artifacts == previous && artifact_digest(&artifacts) == before {
            cache.inputs = inputs.map(|inputs| format!("{inputs}-{before}"));
        }
        cache.artifacts = artifacts;
    }
    write_cache(cache_dir, MAVEN_CACHE, &cache)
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
    let known_failing = isolated_projects_failed(root, cache_dir, model);
    let mut model = model.clone();
    let cache_dir = gradle::cache_dir(cache_dir, &model.dir);
    std::fs::create_dir_all(&cache_dir)?;
    let build_dir = root.join(&model.dir);
    let unavailable = std::cell::Cell::new(false);
    progress(SyncProgress { message: "Loading Gradle tasks".into(), fraction: None });
    // `per_project`: the build enables Isolated Projects and keeps it, with the configuration cache.
    let attempt = |per_project: bool| -> IdeResult<Output> {
        let extra = if per_project { gradle::CANONICAL_PATHS_SCRIPT } else { "" };
        // Apart: another sync of this build may be reading the other version.
        let init_script =
            cache_dir.join(if per_project { "openidea-model-isolated.gradle" } else { "openidea-model.gradle" });
        std::fs::write(&init_script, format!("{MODEL_INIT_SCRIPT}{extra}"))?;
        let mut args: Vec<String> = vec!["--console=plain".into(), "-q".into()];
        if per_project {
            args.push(gradle::ISOLATED_PROJECTS_ARG.into());
        } else {
            // The init script reports the evaluated projects, even when a build enables the configuration cache.
            args.push("-Dorg.gradle.configuration-cache=false".into());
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
        match run(command, &args, &build_dir, &options.env, cancel, |_| {}) {
            Ok(out) => Ok(out),
            Err(_) if cancel.is_cancelled() => Err(IdeError::cancelled()),
            Err(error) if error.kind == ide_core::error::ErrorKind::Unavailable => {
                unavailable.set(true);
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
    let cache = GradleCache {
        hash: hash_gradle_files(&gradle::build_files(root, &model)),
        at_ms: now_ms(),
        error: if !out.success { Some(error_summary(&out)) } else { truncation_note(&out) },
        tasks: if out.success { gradle::parse_tasks(&out.text) } else { Vec::new() },
        projects,
        resources: true,
        test_tasks: true,
        android: true,
        last_android,
    };
    write_cache(&cache_dir, GRADLE_CACHE, &cache)?;
    // A fallback alone tells us nothing about isolated mode. Keep the original stamp so a
    // changed or missing project report invalidates it on the next sync or probe.
    if isolated && known_failing {
        return Ok(());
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
    Ok(())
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
    let _lock = lock_sbt_build(&build_root, cancel, progress)?;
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
    progress(SyncProgress { message: format!("Reading sbt projects{scope}"), fraction: None });
    let out = match run(&build.command, &args, &build_root, &options.env, cancel, |_| {}) {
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

/// An exclusive OS lock on a file in the temp folder named after the canonical build
/// folder, released when the returned file is dropped (or its process dies).
fn lock_sbt_build(
    build_root: &Path,
    cancel: &CancellationToken,
    progress: &dyn Fn(SyncProgress),
) -> IdeResult<std::fs::File> {
    let canonical = dunce::canonicalize(build_root).unwrap_or_else(|_| build_root.to_path_buf());
    let key = canonical
        .to_string_lossy()
        .bytes()
        .fold(0xcbf29ce484222325u64, |h, b| (h ^ u64::from(b)).wrapping_mul(0x100000001b3));
    let path = std::env::temp_dir().join(format!("openidea-sbt-import-{key:016x}.lock"));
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
            progress(SyncProgress { message: "Waiting for another sbt import of this build".into(), fraction: None });
            told = true;
        }
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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
        let loaded = crate::load_linked(root, &cache, None, &Default::default(), &settings);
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
        let loaded = crate::load_linked(root, &cache, None, &Default::default(), &settings);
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
        let load = || crate::load_linked(root, &cache, None, &Default::default(), &settings);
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
        assert!(crate::load_linked(root, &cache, None, &Default::default(), &unlinked).gradle.is_empty());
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
        let fail = "echo FAILURE; exit 1".to_owned();
        assert_eq!(sync(format!("{lib}\n{app}")), [":app"]);
        assert_eq!(sync(fail.clone()), [":app"]);
        assert_eq!(sync(fail.clone()), [":app"], "kept through repeated failures");
        let mut model = gradle::load(root).unwrap();
        apply_gradle_cache(root, &cache, &mut model);
        assert!(model.sync_error.is_some());
        assert!(model.projects.iter().any(|p| p.path == ":lib"), "the scripts still list the other modules");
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

    /// A build without Isolated Projects is synced with the command line and script it had before #8261.
    #[cfg(unix)]
    #[test]
    fn gradle_sync_without_isolated_projects_keeps_its_command_line() {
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
            "-q",
            "-Dorg.gradle.configuration-cache=false",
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
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("app");
        let shared = tmp.path().join("shared");
        let cache = tmp.path().join("cache");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::create_dir_all(&shared).unwrap();
        let parent = shared.join("pom.xml");
        let write_version = |version: &str| {
            std::fs::write(
                &parent,
                format!(
                    "<project><groupId>g</groupId><artifactId>parent</artifactId><version>1</version>\
                 <properties><lib.version>{version}</lib.version></properties></project>"
                ),
            )
            .unwrap();
        };
        write_version("1");
        std::fs::write(
            root.join("pom.xml"),
            r#"<project><parent><groupId>g</groupId><artifactId>parent</artifactId><version>1</version>
            <relativePath>../shared/pom.xml</relativePath></parent><artifactId>child</artifactId>
            <dependencies><dependency><groupId>g</groupId><artifactId>lib</artifactId>
            <version>${lib.version}</version></dependency></dependencies></project>"#,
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
    fn pom_fingerprints_skip_only_what_maven_ignores() {
        let fp = |text: &str| maven::pom_fingerprint(text);
        assert_eq!(fp("\u{feff}<!-- a --><p>\n  <x/>\n</p>").as_deref(), Some("\u{feff}<p><x/></p>"));
        assert_eq!(fp("<?xml version=\"1.0\"?>\n<!-- a -->\n<p/>\n").as_deref(), Some("<?xml version=\"1.0\"?><p/>"));
        assert_eq!(fp("<p>\r\n  <x/>\r\n</p>"), fp("<p>\n<x/></p>"));
        assert_eq!(fp("<p>&#32;<x/></p>"), fp("<p><x/></p>"));
        // Whitespace merged with CDATA into one text node.
        for spaced in ["<p> <![CDATA[ ]]><x/></p>", "<p> <!--c--><![CDATA[ ]]><x/></p>", "<p><x/> <![CDATA[ ]]></p>"] {
            assert_eq!(fp(spaced).as_deref(), Some("<p><x/></p>"), "{spaced}");
        }
        assert_eq!(fp("<p><x/>\r\n<![CDATA[\t]]>\n</p>"), fp("<p><x/></p>"));
        for kept in [
            "<p><x>Mac  OS X</x><y> </y></p>",
            "<p>1<!-- a -->2</p>",
            "<p>&#160;<x/></p>",
            "<p>a<!-- a --><x/></p>",
            "<p><?pi <!-- a --> ?></p>",
            "<p><q> <![CDATA[a]]></q></p>",
            "<p> <![CDATA[a]]><x/></p>",
        ] {
            assert_eq!(fp(kept).as_deref(), Some(kept));
        }
        // Without the comment the text around it joins: Maven reads another value, or rejects it.
        assert_ne!(fp("<p><q>a\r<!--c-->\nb</q></p>"), fp("<p><q>a\r\nb</q></p>"));
        assert_ne!(fp("<p><q>]]<!--c-->></q></p>"), fp("<p><q>]]></q></p>"));
        // `xml:space="preserve"` can make whitespace between elements content.
        assert_eq!(fp("<p xml:space=\"preserve\"><a/> <b/></p>"), None);
        assert_eq!(fp("<p><q xml:space=\"default\"><a/></q></p>"), None);
        for broken in [
            "<p><!-- unfinished</p>",
            "<!DOCTYPE p><p/>",
            "<p><!-- a -- b --><x/></p>",
            "\n<?xml version=\"1.0\"?><p/>",
        ] {
            assert_eq!(fp(broken), None, "{broken}");
        }
    }

    #[test]
    fn a_settings_profile_activated_by_a_condition_is_not_verified() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("p");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("pom.xml"), "<project><groupId>g</groupId><artifactId>a</artifactId></project>")
            .unwrap();
        // Maven reads a settings file under any name.
        let settings = tmp.path().join("settings.conf");
        let model = maven::load_with_repo(&root, None);
        let mut options = SyncOptions::default();
        options.maven_settings.user_settings = settings.to_string_lossy().into_owned();
        let inputs = |profile: &str| {
            std::fs::write(
                &settings,
                format!("<settings><profiles><profile><id>x</id>{profile}</profile></profiles></settings>"),
            )
            .unwrap();
            inputs_hash(&root, &model.projects, &options, &CancellationToken::new())
        };
        assert!(inputs("").is_some());
        assert!(inputs("<activation><activeByDefault>true</activeByDefault></activation>").is_some());
        for condition in [
            "<file><exists>/marker</exists></file>",
            "<property><name>x</name></property>",
            "<os><family>unix</family></os>",
            "<jdk>21</jdk>",
        ] {
            assert_eq!(inputs(&format!("<activation>{condition}</activation>")), None, "{condition}");
        }
        std::fs::write(&settings, "<settings><profiles>").unwrap();
        assert_eq!(inputs_hash(&root, &model.projects, &options, &CancellationToken::new()), None);
    }

    #[cfg(unix)]
    #[test]
    fn only_a_complete_sync_of_unchanged_files_is_recorded_as_verified() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("p");
        let cache_dir = tmp.path().join("cache");
        for (dir, version) in [("app", "1"), ("lib", "1-SNAPSHOT")] {
            std::fs::create_dir_all(root.join(dir)).unwrap();
            let text = format!(
                "<project><groupId>g</groupId><artifactId>{dir}</artifactId><version>{version}</version></project>"
            );
            std::fs::write(root.join(dir).join("pom.xml"), text).unwrap();
        }
        let launcher = tmp.path().join("mvn");
        let options =
            SyncOptions { maven_command: Some(launcher.to_string_lossy().into_owned()), ..Default::default() };
        // Each build's effective POM and tree; `app` may take `lib`'s SNAPSHOT, and may edit its POM.
        let verified = |snapshot: bool, edit: bool, range: bool| {
            let dependencies = if range {
                "<dependencies><dependency><groupId>g</groupId><artifactId>x</artifactId><version>[1.0,2.0)</version></dependency></dependencies>"
            } else {
                ""
            };
            let script = format!(
                "#!/bin/sh\na=$(basename \"$PWD\")\nv=1; [ \"$a\" = lib ] && v=1-SNAPSHOT\n\
                 for x in \"$@\"; do case \"$x\" in -Doutput=*) printf '<project><groupId>g</groupId><artifactId>%s</artifactId>{dependencies}</project>' \"$a\" > \"${{x#-Doutput=}}\";; esac; done\n\
                 printf '[INFO] --- dependency:3.8.1:tree (default-cli) @ %s ---\\n[INFO] g:%s:jar:%s\\n' \"$a\" \"$a\" \"$v\"\n\
                 [ \"$a\" = app ] && {snapshot} && printf '[INFO] \\\\- g:lib:jar:1-SNAPSHOT:compile\\n'\n\
                 [ \"$a\" = app ] && {edit} && printf '<!-- c -->' >> pom.xml\nexit 0\n"
            );
            std::fs::write(&launcher, script).unwrap();
            std::fs::set_permissions(&launcher, std::fs::Permissions::from_mode(0o755)).unwrap();
            sync_maven(&root, &cache_dir, &options, &CancellationToken::new(), &|_| {}).unwrap();
            let mut model = maven::load_with_repo(&root, None);
            apply_maven_cache(&root, &cache_dir, &mut model);
            assert!(model.sync_error.is_none());
            model.sync_inputs.is_some()
        };
        assert!(verified(false, false, false));
        // `lib` is another build: `app` resolves its SNAPSHOT from the local repository.
        assert!(!verified(true, false, false), "a SNAPSHOT from outside the reactor");
        assert!(!verified(false, true, false), "a POM edited while Maven runs");
        assert!(!verified(false, false, true), "a version range");
    }

    #[test]
    fn inputs_follow_maven_args_and_the_jdk_in_place() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("p");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("pom.xml"), "<project><groupId>g</groupId><artifactId>a</artifactId></project>")
            .unwrap();
        let jdk = tmp.path().join("jdk");
        std::fs::create_dir_all(&jdk).unwrap();
        std::fs::write(jdk.join("release"), "JAVA_VERSION=\"21.0.1\"").unwrap();
        let model = maven::load_with_repo(&root, None);
        let mut options = SyncOptions::default();
        options.env.insert("JAVA_HOME".into(), jdk.to_string_lossy().into_owned());
        let inputs = |options: &SyncOptions| inputs_hash(&root, &model.projects, options, &CancellationToken::new());
        let before = inputs(&options);
        assert!(before.is_some());
        std::fs::write(jdk.join("release"), "JAVA_VERSION=\"21.0.2\"").unwrap();
        assert_ne!(inputs(&options), before, "a JDK updated in place");
        // An option file written since the sync.
        let before = inputs(&options);
        std::fs::create_dir_all(root.join(".mvn")).unwrap();
        std::fs::write(root.join(".mvn/maven.config"), "-Pnew\n").unwrap();
        assert!(inputs(&options).is_some_and(|now| Some(now) != before), "a maven.config written since");
        std::fs::write(root.join(".mvn/jvm.config"), "-Duser.home=/work/home\n").unwrap();
        assert_eq!(inputs(&options), None, "jvm.config may move the user home");
        std::fs::remove_file(root.join(".mvn/jvm.config")).unwrap();
        options.env.insert("MAVEN_OPTS".into(), "-Duser.home=/work/home".into());
        assert_eq!(inputs(&options), None, "MAVEN_OPTS may move the user home");
        options.env.remove("MAVEN_OPTS");
        std::fs::write(root.join(".mvn/extensions.xml"), "<extensions/>").unwrap();
        assert_eq!(inputs(&options), None, "a core extension");
        std::fs::remove_file(root.join(".mvn/extensions.xml")).unwrap();
        assert!(inputs(&options).is_some());
        // A project launcher script other than Maven's wrapper.
        std::fs::write(root.join("mvnw"), "#!/bin/sh\nexec mvn \"-Dlib.version=$(cat .mvn/lib)\" \"$@\"\n").unwrap();
        let wrapped = maven::load_with_repo(&root, None);
        let wrapped_inputs = || inputs_hash(&root, &wrapped.projects, &options, &CancellationToken::new());
        assert_eq!(wrapped_inputs(), None, "a script of the project's");
        std::fs::write(root.join("mvnw"), "#!/bin/sh\n# Apache Maven Wrapper startup batch script, version 3.3.2\n")
            .unwrap();
        assert!(wrapped_inputs().is_some());
        std::fs::remove_file(root.join("mvnw")).unwrap();
        // Chosen as the Maven home: the same.
        std::fs::create_dir_all(root.join("tools/bin")).unwrap();
        std::fs::write(root.join("tools/bin/mvn"), "#!/bin/sh\nexec mvn \"$@\"\n").unwrap();
        let home = SyncOptions {
            maven_command: Some(root.join("tools/bin/mvn").to_string_lossy().into_owned()),
            ..options.clone()
        };
        assert_eq!(inputs(&home), None, "a Maven home of the project's");
        std::fs::create_dir_all(root.join("tools/boot")).unwrap();
        assert_eq!(inputs(&home), None, "a folder named boot");
        std::fs::write(root.join("tools/boot/plexus-classworlds-2.8.0.jar"), "").unwrap();
        assert!(inputs(&home).is_some(), "a distribution");
        options.env.insert("MAVEN_ARGS".into(), "-s /work/custom.xml".into());
        assert_eq!(inputs(&options), None, "MAVEN_ARGS may name a settings file");
    }

    #[test]
    fn user_properties_read_every_way_maven_config_sets_one() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(tmp.path().join(".mvn")).unwrap();
        std::fs::write(tmp.path().join(".mvn/maven.config"), "-Da=1\n--define=b=2\n-D\nc=3\n").unwrap();
        std::fs::write(tmp.path().join(".mvn/jvm.config"), "-Dd=4\n").unwrap();
        let options = SyncOptions { maven_options: vec!["-De=5".into()], ..Default::default() };
        let names = user_properties(&options, &[tmp.path().to_path_buf()]);
        for name in ["a", "b", "c", "d", "e"] {
            assert!(names.contains(name), "{name} in {names:?}");
        }
    }

    /// Installs `group:artifact:version` in `repo` with `body` in its POM, as an earlier install did.
    fn released_pom(repo: &Path, group: &str, artifact: &str, version: &str, body: &str) -> PathBuf {
        let dir = repo.join(group.replace('.', "/")).join(artifact).join(version);
        std::fs::create_dir_all(&dir).unwrap();
        let pom = dir.join(format!("{artifact}-{version}.pom"));
        std::fs::write(
            &pom,
            format!("<project><groupId>{group}</groupId><artifactId>{artifact}</artifactId><version>{version}</version>{body}</project>"),
        )
        .unwrap();
        let earlier = SystemTime::now() - std::time::Duration::from_secs(60);
        std::fs::File::options().write(true).open(&pom).unwrap().set_modified(earlier).unwrap();
        pom
    }

    #[test]
    fn repository_inputs_follow_the_poms_a_sync_read() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path().join("repo");
        let app = tmp.path().join("app");
        let dep = |artifact: &str, version: &str, omitted: Option<maven::Omission>| MavenDependency {
            group_id: "g".into(),
            artifact_id: artifact.into(),
            version: Some(version.into()),
            omitted,
            ..Default::default()
        };
        let user = std::cell::RefCell::new(HashSet::new());
        let inputs = |deps: Vec<MavenDependency>, plugins: Vec<MavenPlugin>| {
            let mut external = BTreeSet::new();
            external_artifacts(&deps, &HashSet::from(["g:app:1".to_owned()]), &mut external)?;
            repository_inputs(Some(&repo), &external, &plugins, std::slice::from_ref(&app), &[], &user.borrow())
        };
        let parent = released_pom(&repo, "g", "parent", "1", "");
        let bom = released_pom(&repo, "g", "bom", "1", "");
        let lib = released_pom(
            &repo,
            "g",
            "lib",
            "1",
            "<parent><groupId>g</groupId><artifactId>parent</artifactId><version>1</version></parent>\
             <dependencyManagement><dependencies><dependency><groupId>g</groupId><artifactId>bom</artifactId>\
             <version>1</version><type>pom</type><scope>import</scope></dependency></dependencies></dependencyManagement>",
        );
        let files =
            inputs(vec![dep("lib", "1", None), dep("lib", "1", Some(maven::Omission::Duplicate))], vec![]).unwrap();
        assert_eq!(files, [bom, lib, parent], "the POM, its parent and its BOM");
        assert!(inputs(vec![dep("app", "1", None)], vec![]).unwrap().is_empty(), "a reactor project");
        assert_eq!(inputs(vec![dep("lib", "2", None)], vec![]), None, "not in the repository");
        assert_eq!(inputs(vec![dep("lib", "1", Some(maven::Omission::Conflict))], vec![]), None, "a losing subtree");
        let unfixed = |body: &str| {
            released_pom(&repo, "g", "other", "1", body);
            inputs(vec![dep("other", "1", None)], vec![])
        };
        assert!(unfixed("").is_some());
        let declared = |version: &str| {
            format!(
                "<dependencies><dependency><groupId>g</groupId><artifactId>x</artifactId><version>{version}</version></dependency></dependencies>"
            )
        };
        assert_eq!(unfixed(&declared("[1.0,2.0)")), None, "a version range");
        assert_eq!(unfixed(&declared("[1.0, 2.0)")), None, "a range with a space");
        assert_eq!(unfixed(&declared("[1.5]")), None, "a pinned range");
        assert_eq!(unfixed(&declared("LATEST")), None);
        assert_eq!(unfixed(&declared("1-SNAPSHOT")), None);
        assert_eq!(unfixed("<properties><x.version>(,2]</x.version></properties>"), None, "a range in a property");
        assert!(unfixed("<properties><x.desc>(requires Java 8)</x.desc></properties>").is_some(), "not a range");
        assert_eq!(
            unfixed("<distributionManagement><relocation><groupId>h</groupId></relocation></distributionManagement>"),
            None
        );
        let build = |inner: &str| {
            format!("<build><plugins><plugin><configuration>{inner}</configuration></plugin></plugins></build>")
        };
        assert!(unfixed(&build("<relocations><relocation/></relocations>")).is_some(), "shading");
        assert!(unfixed(&build("<version>[3.6,)</version>")).is_some(), "a build rule");
        let profile = |activation: &str, inner: &str| {
            format!("<profiles><profile><activation>{activation}</activation>{inner}</profile></profiles>")
        };
        assert!(unfixed(&profile("<jdk>17</jdk>", "")).is_some());
        let checked = unfixed(&profile("<file><exists>src/profile.x</exists></file>", "")).unwrap();
        assert!(checked.contains(&app.join("src/profile.x")), "relative to the folder Maven runs in");
        assert!(
            unfixed(&profile("<file><exists>${basedir}/x</exists></file>", "")).is_some_and(|f| f.len() == 1),
            "never there"
        );
        assert_eq!(unfixed(&profile("<file><exists>${env.HOME}/x</exists></file>", "")), None);
        assert_eq!(unfixed(&profile("<os><version>14</version></os>", "")), None);
        let import = "<dependencyManagement><dependencies><dependency><groupId>g</groupId><artifactId>bom</artifactId>\
                      <version>1</version><type>pom</type><scope>import</scope></dependency></dependencies></dependencyManagement>";
        assert_eq!(unfixed(&profile("<jdk>17</jdk>", import)), None, "a BOM a condition imports");
        let by_property = import.replace("<version>1</version>", "<version>${bom.version}</version>");
        assert_eq!(
            unfixed(&format!(
                "<properties><bom.version>1</bom.version></properties>{}{by_property}",
                profile("<jdk>17</jdk>", "<properties><bom.version>2</bom.version></properties>")
            )),
            None,
            "a BOM a condition picks"
        );
        released_pom(
            &repo,
            "g",
            "bomparent",
            "1",
            &format!("<properties><bom.version>1</bom.version></properties>{by_property}"),
        );
        let child = "<parent><groupId>g</groupId><artifactId>bomparent</artifactId><version>1</version></parent>";
        assert_eq!(
            unfixed(&format!("{child}<properties><bom.version>2</bom.version></properties>")),
            None,
            "a child overriding the BOM its parent imports"
        );
        assert!(unfixed(child).is_some());
        let own_version = import.replace("<version>1</version>", "<version>${project.version}</version>");
        released_pom(&repo, "g", "versionparent", "0", &own_version);
        // The resolver reads bom:0 where Maven reads bom:1.
        released_pom(&repo, "g", "bom", "0", "");
        released_pom(&repo, "g", "versionparent", "1", &own_version);
        assert_eq!(
            unfixed("<parent><groupId>g</groupId><artifactId>versionparent</artifactId><version>0</version></parent>"),
            None,
            "a parent importing the BOM of its child's version"
        );
        assert!(
            unfixed("<parent><groupId>g</groupId><artifactId>versionparent</artifactId><version>1</version></parent>")
                .is_some()
        );
        let through = format!("<properties><bom.version>${{project.version}}</bom.version></properties>{by_property}");
        released_pom(&repo, "g", "throughparent", "0", &through);
        released_pom(&repo, "g", "throughparent", "1", &through);
        let through_child = |v: &str| {
            format!("<parent><groupId>g</groupId><artifactId>throughparent</artifactId><version>{v}</version></parent>")
        };
        assert_eq!(unfixed(&through_child("0")), None, "the child's version through a property");
        assert!(unfixed(&through_child("1")).is_some());
        user.borrow_mut().insert("bom.version".to_owned());
        assert_eq!(unfixed(&through_child("1")), None, "a property the command line sets");
        user.borrow_mut().clear();
        // The tree shows where a relocation led; the declared artifact's POM moved it there.
        released_pom(
            &repo,
            "old",
            "lib",
            "1",
            "<distributionManagement><relocation><groupId>g</groupId><artifactId>lib</artifactId></relocation></distributionManagement>",
        );
        let declaring = |group: &str| {
            format!(
                "<dependencies><dependency><groupId>{group}</groupId><artifactId>lib</artifactId></dependency></dependencies>"
            )
        };
        assert_eq!(unfixed(&declaring("old")), None, "a relocated dependency");
        assert!(unfixed(&declaring("${project.groupId}")).is_some(), "the version it resolved to");
        assert_eq!(
            unfixed("<properties><lower>[1.0,</lower><upper>2.0)</upper></properties>"),
            None,
            "a range put together"
        );
        // A parent chain longer than the model follows.
        for depth in 0..12 {
            let parent = format!(
                "<parent><groupId>g</groupId><artifactId>p{}</artifactId><version>1</version></parent>",
                depth + 1
            );
            released_pom(&repo, "g", &format!("p{depth}"), "1", if depth < 11 { &parent } else { "" });
        }
        assert_eq!(inputs(vec![dep("p0", "1", None)], vec![]), None, "a deep parent chain");
        let deep_bom = import.replace("<artifactId>bom</artifactId>", "<artifactId>p0</artifactId>");
        assert_eq!(unfixed(&deep_bom), None, "a BOM's deep parent chain");
        let plugin = |version: Option<&str>| MavenPlugin {
            group_id: "org.example".into(),
            artifact_id: "tool".into(),
            version: version.map(Into::into),
            prefix: "tool".into(),
            goals: vec![],
        };
        let jar = repo.join("org/example/tool/1/tool-1.jar");
        assert_eq!(inputs(vec![], vec![plugin(Some("1"))]), None, "Maven would read another jar there");
        std::fs::create_dir_all(jar.parent().unwrap()).unwrap();
        std::fs::write(&jar, "").unwrap();
        let files = inputs(vec![], vec![plugin(Some("1"))]).unwrap();
        assert_eq!(files, std::slice::from_ref(&jar));
        assert_eq!(inputs(vec![], vec![plugin(None)]), None, "a plugin version Maven fills in");
        assert_eq!(inputs(vec![], vec![plugin(Some("1-SNAPSHOT"))]), None, "the newest snapshot jar");
        // Removing it, or installing an empty file where one was missing, changes the digest.
        let before = artifact_digest(&files);
        std::fs::remove_file(&jar).unwrap();
        let missing = artifact_digest(&files);
        assert_ne!(missing, before);
        std::fs::write(&jar, "x").unwrap();
        assert_ne!(artifact_digest(&files), missing);
    }

    #[test]
    fn a_sync_is_verified_when_it_reads_what_the_last_one_read() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("p");
        let cache_dir = tmp.path().join("cache");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(
            root.join("pom.xml"),
            "<project><groupId>g</groupId><artifactId>a</artifactId><version>1</version></project>",
        )
        .unwrap();
        let launcher = tmp.path().join("mvn");
        std::fs::write(
            &launcher,
            "#!/bin/sh\nfor a in \"$@\"; do case \"$a\" in -Doutput=*) printf '<project><groupId>g</groupId><artifactId>a</artifactId><version>1</version></project>' > \"${a#-Doutput=}\";; esac; done\n\
             printf '[INFO] --- dependency:3.8.1:tree (default-cli) @ a ---\\n[INFO] g:a:jar:1\\n[INFO] \\\\- g:lib:jar:1:compile\\n'\n",
        )
        .unwrap();
        std::fs::set_permissions(&launcher, std::fs::Permissions::from_mode(0o755)).unwrap();
        let repo = tmp.path().join("repo");
        released_pom(&repo, "g", "lib", "1", "");
        let options = SyncOptions {
            maven_command: Some(launcher.to_string_lossy().into_owned()),
            maven_options: vec![format!("-Dmaven.repo.local={}", repo.display())],
            ..Default::default()
        };
        let verified = || {
            sync_maven(&root, &cache_dir, &options, &CancellationToken::new(), &|_| {}).unwrap();
            read_cache::<MavenCache>(&cache_dir, MAVEN_CACHE).unwrap().inputs.is_some()
        };
        assert!(!verified(), "the first sync has no earlier one to compare with");
        assert!(verified());
        assert!(verified());
        // Installed again after that sync: what it recorded no longer holds.
        let model = maven::load_with_repo(&root, None);
        let holds = || {
            let cache = read_cache::<MavenCache>(&cache_dir, MAVEN_CACHE).unwrap();
            cache.inputs
                == verified_inputs(&root, &model.projects, &options, &cache.artifacts, &CancellationToken::new())
        };
        assert!(holds());
        released_pom(&repo, "g", "lib", "1", "<description>again</description>");
        assert!(!holds());
        assert!(verified(), "a sync of the new POM after a verified one");
        assert!(holds());
    }

    #[test]
    fn a_build_extension_is_not_verified() {
        let pom = |ext: &str| {
            format!(
                "<project><build><plugins><plugin><artifactId>x</artifactId>{ext}</plugin></plugins></build></project>"
            )
        };
        assert!(declares_extension(&pom("<extensions>true</extensions>")));
        assert!(declares_extension(&pom("<extensions>${ext}</extensions>")));
        assert!(!declares_extension(&pom("<extensions>false</extensions>")));
        assert!(!declares_extension(&pom("")));
        assert!(declares_extension("<project>"));
    }

    #[test]
    fn an_omitted_snapshot_is_not_resolved() {
        let dep = |version: &str, omitted: bool| MavenDependency {
            group_id: "g".into(),
            artifact_id: "lib".into(),
            version: Some(version.into()),
            omitted: omitted.then_some(maven::Omission::Conflict),
            ..Default::default()
        };
        let reactor = HashSet::new();
        assert!(!resolves_snapshot(&[dep("2", false), dep("1-SNAPSHOT", true)], &reactor));
        assert!(resolves_snapshot(&[dep("1-SNAPSHOT", false)], &reactor));
    }

    #[test]
    fn a_pom_that_does_not_parse_matches_only_its_bytes() {
        let tmp = tempfile::tempdir().unwrap();
        let pom = tmp.path().join("pom.xml");
        std::fs::write(&pom, "<p><!-- unfinished</p>").unwrap();
        let files = [pom.clone()];
        // The fingerprint of another POM that happens to equal these bytes.
        let same_text = hash_contents(&files, |_| b"<p><!-- unfinished</p>".to_vec());
        assert!(!poms_unchanged(&files, &[("other".into(), Some(same_text))]));
        assert!(poms_unchanged(&files, &[pom_hashes(&pom)]));
    }

    #[cfg(unix)]
    #[test]
    fn maven_cache_ignores_pom_comment_and_layout_edits() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("p");
        let cache_dir = tmp.path().join("cache");
        std::fs::create_dir_all(&root).unwrap();
        let launcher = tmp.path().join("mvn");
        let tree = "[INFO] --- dependency:3.8.1:tree (default-cli) @ a ---\\n[INFO] g:a:jar:1\\n\
                    [INFO] \\\\- g:lib:jar:1:compile\\n";
        // Writes the effective POM `-Doutput` names and prints the tree, then exits with `$EXIT`.
        let effective = "<project><groupId>g</groupId><artifactId>a</artifactId><version>1</version></project>";
        let script = |tree: &str, exit: u8| {
            let script = format!(
                "#!/bin/sh\nfor a in \"$@\"; do case \"$a\" in -Doutput=*) printf '{effective}' > \"${{a#-Doutput=}}\";; esac; done\n\
                 printf '{tree}'\nexit {exit}\n"
            );
            std::fs::write(&launcher, script).unwrap();
            std::fs::set_permissions(&launcher, std::fs::Permissions::from_mode(0o755)).unwrap();
        };
        script(tree, 0);
        let repo = tmp.path().join("repo");
        released_pom(&repo, "g", "lib", "1", "");
        let options = SyncOptions {
            maven_command: Some(launcher.to_string_lossy().into_owned()),
            maven_options: vec![format!("-Dmaven.repo.local={}", repo.display())],
            ..Default::default()
        };
        let cancel = CancellationToken::new();
        let pom = root.join("pom.xml");
        let decl = "<?xml version=\"1.0\"?>\n";
        let plain = format!(
            "{decl}<project>\n  <groupId>g</groupId>\n  <artifactId>a</artifactId>\n  <version>1</version>\n</project>\n"
        );
        // Twice: a sync is verified when it reads the repository files the one before it read.
        let sync = |text: &str| {
            std::fs::write(&pom, text).unwrap();
            for _ in 0..2 {
                sync_maven(&root, &cache_dir, &options, &cancel, &|_| {}).unwrap();
            }
        };
        let load = |text: &str| {
            std::fs::write(&pom, text).unwrap();
            let loaded = crate::load_linked(&root, &cache_dir, None, &Default::default(), &Default::default());
            loaded.maven.unwrap()
        };
        // As the host loads it: a layout-only edit is current once the sync's other inputs hold.
        // A current model keeps the synced dependencies; a stale one shows only what the POM declares.
        let stale = |text: &str| {
            let mut maven = load(text);
            confirm_layout_only_edit(&root, &cache_dir, &mut maven, &options, &cancel);
            let dependencies = &maven.projects[0].dependencies;
            if maven.stale {
                assert!(dependencies.is_empty(), "{dependencies:?}");
            } else {
                assert_eq!(dependencies[0].artifact_id, "lib");
            }
            maven.stale
        };
        sync(&plain);
        let note = plain.replace("  <version>", "  <!-- pinned for the release -->\n  <version>");
        assert!(!stale(&note), "adding a comment");
        assert!(!stale(&note.replace("pinned for the release", "pinned\n     until 2.0")), "editing a comment");
        assert!(!stale(&plain.replace("</version>", "</version><!-- note -->")), "a comment after an element");
        assert!(!stale(&plain.replace(decl, &format!("{decl}<!-- license -->\n"))), "a header comment");
        assert!(!stale(&plain.replace("\n  <", "\n\t\t<")), "reindenting");
        assert!(!stale(&plain.replace('\n', "\r\n")), "line endings");
        assert!(!stale(&plain));
        assert!(stale(&note.replace(">1<", ">2<")), "a version change with the comment");
        assert!(stale(&plain.replace("<version>1</version>", "<!-- <version>1</version> -->")), "commenting out");
        assert!(stale(&plain.replace("<version>1", "<!-- unfinished <version>1")), "an unfinished comment");
        assert!(stale(&plain.replace(">1<", ">1<!-- c -->0<")), "a comment inside a value");
        // Maven rejects a no-break space where XML allows only layout whitespace.
        assert!(stale(&plain.replace("  <version>", "\u{a0} <version>")), "a no-break space");
        let value = |v: &str| plain.replace("<version>1</version>", &format!("<version>1</version><name>{v}</name>"));
        sync(&value("Mac  OS X"));
        assert!(stale(&value("Mac OS X")), "spaces inside a value");
        sync(&value("<![CDATA[<!-- a -->]]>"));
        assert!(stale(&value("<![CDATA[<!-- b -->]]>")), "comment-like text in CDATA is content");
        sync(&plain);
        std::fs::create_dir_all(root.join("m")).unwrap();
        std::fs::write(root.join("m/pom.xml"), "<project><groupId>g</groupId><artifactId>m</artifactId></project>")
            .unwrap();
        assert!(stale(&note.replace("</project>", "<modules><module>m</module></modules></project>")), "a module");
        std::fs::create_dir_all(root.join(".mvn")).unwrap();
        std::fs::write(root.join(".mvn/maven.config"), "-Pextra\n").unwrap();
        assert!(stale(&note), "an option file with the comment");
        std::fs::remove_dir_all(root.join(".mvn")).unwrap();
        // A file-activated profile reads more than the hashed POMs: any edit resyncs, as before.
        let activated = plain.replace(
            "</project>",
            "<profiles><profile><id>x</id><activation><file><exists>src</exists></file></activation></profile></profiles></project>",
        );
        sync(&activated);
        let edited = load(&activated.replace("  <version>", "  <!-- c -->\n  <version>"));
        assert!(edited.untracked_inputs && edited.stale);
        // A cache written before comments were ignored keeps the byte comparison.
        sync(&note);
        let file = cache_dir.join(MAVEN_CACHE);
        let mut json: serde_json::Value = serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
        json.as_object_mut().unwrap().remove("pom_hashes").unwrap();
        std::fs::write(&file, json.to_string()).unwrap();
        assert!(!stale(&note));
        assert!(stale(&plain));
        // A sync that failed, read no project, or resolved a SNAPSHOT from the local repository
        // can't vouch for what Maven would read now.
        let unverified = |tree: &str, exit: u8| {
            script(tree, exit);
            sync(&plain);
            assert!(stale(&note), "{tree:?} exit {exit}");
        };
        unverified(tree, 1);
        unverified("", 0);
        unverified(&tree.replace("g:lib:jar:1", "g:lib:jar:1-SNAPSHOT"), 0);
        script(tree, 0);
        sync(&plain);
        assert!(!stale(&note));
        // Another sync writes its cache between judging the edit and confirming it.
        sync(&plain);
        let mut maven = load(&note);
        assert!(maven.layout_only_edit);
        sync(&note);
        confirm_layout_only_edit(&root, &cache_dir, &mut maven, &options, &cancel);
        assert!(maven.stale && maven.projects[0].dependencies.is_empty());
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
            pom_hashes: Vec::new(),
            inputs: None,
            artifacts: Vec::new(),
            projects: vec![CachedMavenProject {
                key: "g:a".into(),
                plugins: vec![maven::plugin(
                    "org.apache.maven.plugins",
                    "maven-clean-plugin",
                    Some("3.2.0".into()),
                    &[],
                    None,
                )],
                dependencies: vec![MavenDependency { artifact_id: "dep".into(), ..MavenDependency::default() }],
            }],
        };
        write_cache(&cache_dir, MAVEN_CACHE, &cache).unwrap();
        apply_maven_cache(&root, &cache_dir, &mut model);
        assert_eq!(model.synced_at, Some(5.0));
        assert!(!model.stale);
        assert_eq!(model.projects[0].plugins.len(), 1);
        assert_eq!(model.projects[0].dependencies[0].artifact_id, "dep");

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
            pom_hashes: Vec::new(),
            inputs: None,
            artifacts: Vec::new(),
            projects: vec![CachedMavenProject {
                key: "g:a".into(),
                plugins: vec![maven::plugin(
                    "org.apache.maven.plugins",
                    "maven-clean-plugin",
                    Some("3.2.0".into()),
                    &[],
                    None,
                )],
                dependencies: vec![MavenDependency { artifact_id: "cached".into(), ..MavenDependency::default() }],
            }],
        };
        write_cache(&cache_dir, MAVEN_CACHE, &cache).unwrap();
        apply_maven_cache(&root, &cache_dir, &mut model);
        assert!(model.synced_at.is_none(), "the cache is dropped, the model stays unsynced");
        assert!(model.projects[0].dependencies.iter().all(|d| d.artifact_id != "cached"));
    }

    #[test]
    fn gradle_reported_projects_replace_static_ones() {
        let tmp = tempfile::tempdir().unwrap();
        let ws = dunce::canonicalize(tmp.path()).unwrap();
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
        let loaded = crate::load_linked(&root, &cache, None, &Default::default(), &Default::default());
        let maven = loaded.maven.unwrap();
        assert!(maven.synced_at.is_some() && maven.sync_error.is_none(), "{:?}", maven.sync_error);
        assert_eq!(std::fs::metadata(&mvnw).unwrap().permissions().mode() & 0o777, 0o644);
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
            jdk_version: jdk,
            ..Default::default()
        };
        sync_maven(&root, &cache, &options, &CancellationToken::new(), &|_| {}).unwrap();
        (root, cache)
    }

    #[cfg(unix)]
    fn loaded_with_jdk((root, cache): &(PathBuf, PathBuf), jdk: Option<u32>) -> MavenModel {
        crate::load_linked_with_jdk(root, cache, None, &Default::default(), &Default::default(), jdk, |_| false)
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
        let root = dunce::canonicalize(temp.path()).unwrap();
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
        let root = dunce::canonicalize(temp.path()).unwrap();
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
        let root = dunce::canonicalize(temp.path()).unwrap();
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
        let root = dunce::canonicalize(temp.path()).unwrap();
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
            ("inc/tool/build.gradle", "plugins { id 'java' }\n"),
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
        let reused = sync();
        assert_eq!(configured(), 1, "the second sync configured the build again");
        assert_eq!(reused, stored);
        std::fs::write(root.join("gradle.properties"), "org.gradle.daemon=false\n").unwrap();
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
        let roots = crate::sbt_source_roots(root, &cache);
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
}
