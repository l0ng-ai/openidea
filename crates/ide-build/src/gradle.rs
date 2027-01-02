//! Gradle projects for the Gradle tool window: the project structure from
//! `settings.gradle(.kts)` (read statically) and the task list from
//! `gradle tasks --all` (after a sync; until then the usual tasks of the
//! applied plugins are shown).

use ide_core::gradle::strip_comments;
use serde::{Deserialize, Serialize};
use specta::Type;
use std::collections::{BTreeMap, HashMap};
use std::path::{Component, Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

pub const SETTINGS_FILES: &[&str] = &["settings.gradle.kts", "settings.gradle"];
pub const BUILD_FILES: &[&str] = &["build.gradle.kts", "build.gradle"];
const ISOLATED_PROJECTS: [&str; 2] = ["org.gradle.isolated-projects", "org.gradle.unsafe.isolated-projects"];

/// Tells the IDE's model-reading init scripts that the build enables Isolated Projects: each project
/// then adds itself instead of being read from the root, and a task reports, which a reused
/// configuration cache still runs.
pub(crate) const ISOLATED_PROJECTS_ARG: &str = "-Popenidea.isolated=true";

/// Appended to those scripts for such a build.
pub(crate) const CANONICAL_PATHS_SCRIPT: &str = include_str!("gradle-canonical-paths.gradle");

/// Arguments turning the configuration cache off for a step whose init script reads the evaluated
/// projects. Not `--no-configuration-cache`: Gradle before 6.6 doesn't know the option and stops.
/// The property had the second name until 8.1; Gradle 6.5 takes `off` for it but not `false`.
pub(crate) const NO_CONFIGURATION_CACHE: [&str; 2] =
    ["-Dorg.gradle.configuration-cache=false", "-Dorg.gradle.unsafe.configuration-cache=off"];

/// Arguments turning Isolated Projects off for the IDE build step of the build at `dir`, when the
/// build enables it: Gradle refuses the step without the configuration cache, and its init script
/// reads projects across the build. Other builds keep their command line.
pub(crate) fn no_isolated_projects(dir: &Path, env: &BTreeMap<String, String>) -> Vec<String> {
    if !enables_isolated_projects(dir, env) {
        return Vec::new();
    }
    ISOLATED_PROJECTS.iter().map(|key| format!("-D{key}=false")).collect()
}

/// Whether the build at `dir` enables Isolated Projects, which Gradle refuses to run without the
/// configuration cache. Gradle 9 still reads the Gradle 8 name.
pub(crate) fn enables_isolated_projects(dir: &Path, env: &BTreeMap<String, String>) -> bool {
    isolated_projects(dir, user_home_of(dir, env).as_deref())
}

/// The Maven repository `mavenLocal()` of the build at `dir` is when a `gradle.properties` moves it
/// (`systemProp.maven.repo.local`). `None`: where Maven's own settings say.
pub fn moved_maven_local(dir: &Path) -> Option<PathBuf> {
    maven_local_in(dir, user_home_of(dir, &BTreeMap::new()).as_deref())
}

fn maven_local_in(dir: &Path, user_home: Option<&Path>) -> Option<PathBuf> {
    const KEY: &str = "systemProp.maven.repo.local";
    // As for every property, the user home's file wins.
    let repo = user_home
        .and_then(|home| file_properties(home).remove(KEY))
        .or_else(|| file_properties(dir).remove(KEY))
        .filter(|repo| !repo.is_empty())?;
    Some(dir.join(repo))
}

fn user_home_of(dir: &Path, env: &BTreeMap<String, String>) -> Option<PathBuf> {
    // The variable as the Gradle process gets it: the project's and the login shell's environment too.
    let inherited = ide_core::process::host_vars_in(dir)
        .chain(ide_core::process::shell_env_in(dir))
        .find(|(key, _)| key == "GRADLE_USER_HOME")
        .map(|(_, value)| value);
    user_home(dir, env, inherited, dirs::home_dir())
}

fn user_home(
    dir: &Path,
    env: &BTreeMap<String, String>,
    inherited: Option<std::ffi::OsString>,
    home: Option<PathBuf>,
) -> Option<PathBuf> {
    let set = env.get("GRADLE_USER_HOME").map(PathBuf::from).or_else(|| inherited.map(PathBuf::from));
    set.map(|path| dir.join(path)).or_else(|| Some(home?.join(".gradle")))
}

/// The user home's `gradle.properties` overrides the build's; when the two names disagree, Gradle
/// keeps Isolated Projects off.
fn isolated_projects(dir: &Path, user_home: Option<&Path>) -> bool {
    let user = user_home.map(file_properties).unwrap_or_default();
    let build = file_properties(dir);
    let values: Vec<bool> = ISOLATED_PROJECTS
        .iter()
        .filter_map(|key| user.get(*key).or_else(|| build.get(*key)))
        .map(|value| value.eq_ignore_ascii_case("true"))
        .collect();
    values.contains(&true) && !values.contains(&false)
}

/// Groovy for init scripts that add a task to one project (needs `GradleVersion` imported): `isolated`
/// is whether the build enables Isolated Projects on Gradle 8.8+, where such a script must register
/// it from `gradle.lifecycle` instead of reading the project from the root. `BuildFeatures` (8.5+) is
/// only injected, so a class compiled at run time reads it.
pub(crate) const ISOLATED_PROJECTS_SCRIPT: &str = r#"def isolated = false
// When that fails, the build is treated as one without Isolated Projects.
if (GradleVersion.current() >= GradleVersion.version('8.8')) try {
    def features = new GroovyClassLoader(Gradle.classLoader).parseClass('''
        abstract class OpenideaIsolatedProjects implements org.gradle.api.Plugin<org.gradle.api.invocation.Gradle> {
            @javax.inject.Inject abstract org.gradle.api.configuration.BuildFeatures getFeatures()
            boolean active
            void apply(org.gradle.api.invocation.Gradle gradle) { active = features.isolatedProjects.active.getOrElse(false) }
        }''')
    gradle.pluginManager.apply(features)
    isolated = gradle.plugins.getPlugin(features).active
} catch (Throwable ignored) {}
"#;

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct GradleModel {
    /// Project-relative directory of the build (where `settings.gradle` is); `""` = project root.
    pub dir: String,
    /// The root project first, then subprojects in `include` order.
    pub projects: Vec<GradleProject>,
    pub java_version: Option<u32>,
    /// `gradlew` of the build (absolute), else `gradle`.
    pub command: String,
    /// Environment for runs (`JAVA_HOME`); filled in by the shell.
    pub env: BTreeMap<String, String>,
    /// When the task list was last read from Gradle (Unix ms); `None` = static defaults.
    pub synced_at: Option<f64>,
    pub stale: bool,
    pub sync_error: Option<String>,
    /// Linked in IntelliJ IDEA (`.idea/gradle.xml`) and not found by discovery.
    #[serde(default)]
    #[specta(optional)]
    pub linked_in_idea: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct GradleProject {
    /// Gradle path: `:` for the root project, `:app`, `:libs:core`; for a project of a
    /// nested build its identity path (`:lib:core`), which addresses its tasks from the root.
    pub path: String,
    pub name: String,
    /// Project-relative directory.
    pub dir: String,
    /// Project-relative build script, if any.
    pub build_file: Option<String>,
    pub tasks: Vec<GradleTask>,
    /// Configurations Gradle can resolve, or null before Gradle reports the project.
    #[serde(default)]
    #[specta(optional)]
    pub resolvable_configurations: Option<Vec<String>>,
    /// Identity path of the nested build holding the project (`:lib` for `includeBuild`,
    /// `:buildSrc`); null for the opened build.
    #[serde(default)]
    pub build: Option<String>,
    /// The project's `Test` tasks, or null before Gradle reports the project.
    #[serde(default)]
    #[specta(optional)]
    pub test_tasks: Option<Vec<GradleTestTask>>,
    /// Whether the last sync reported an Android plugin in the project.
    #[serde(default)]
    #[specta(optional)]
    pub android: bool,
    /// The selected build variant of an Android module that has some.
    #[serde(skip)]
    pub android_variant: Option<String>,
}

/// A `Test` task and the source folders of the source sets whose test classes it runs.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct GradleTestTask {
    /// Name in its project (`test`, `integrationTest`).
    pub name: String,
    /// Project-relative.
    pub source_folders: Vec<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
pub struct GradleTask {
    pub name: String,
    /// Lower-case group (`build`, `build setup`, `other`).
    pub group: String,
    pub description: Option<String>,
}

fn task(group: &str, name: &str) -> GradleTask {
    GradleTask { name: name.to_owned(), group: group.to_owned(), description: None }
}

/// Quoted string literals in `s`.
fn literals(s: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut rest = s;
    while let Some(start) = rest.find(['"', '\'']) {
        let Some((value, used)) = literal(&rest[start..]) else { break };
        out.push(value);
        rest = &rest[start + used..];
    }
    out
}

/// Arguments of `include(...)` (Kotlin) or `include 'a', 'b'` (Groovy, continued
/// over lines that end with a comma).
fn include_args(after: &str) -> Vec<String> {
    if let Some(inner) = after.trim_start().strip_prefix('(') {
        return literals(&inner[..inner.find(')').unwrap_or(inner.len())]);
    }
    let mut out = Vec::new();
    for line in after.lines() {
        out.extend(literals(line));
        if !line.trim_end().ends_with(',') {
            break;
        }
    }
    out
}

/// What a settings script declares, read statically.
#[derive(Debug, Default, PartialEq)]
pub struct Settings {
    pub name: Option<String>,
    /// Included project paths (`:app`), in declaration order.
    pub includes: Vec<String>,
    /// Project directories that differ from the default `<path>` under the build
    /// dir, relative to it: `includeFlat` siblings and literal `projectDir = file(..)`.
    pub dirs: BTreeMap<String, String>,
}

/// The included projects, root project name and directory overrides of a settings script.
/// Interpolated (`"$m"`) names and directories cannot be read without Gradle and are skipped.
pub fn parse_settings(text: &str) -> Settings {
    let text = strip_comments(text);
    let mut s = Settings::default();
    for (i, _) in text.match_indices("rootProject.name") {
        let line = text[i + "rootProject.name".len()..].lines().next().unwrap_or_default();
        if let Some(n) = literals(line).into_iter().next() {
            s.name = Some(n);
        }
    }
    let mut from = 0;
    while let Some(i) = text[from..].find("include") {
        let at = from + i;
        from = at + "include".len();
        let flat = text[from..].starts_with("Flat");
        if flat {
            from += "Flat".len();
        }
        let before_ok = at == 0 || !text[..at].ends_with(|c: char| c.is_alphanumeric() || c == '_' || c == '.');
        let after = &text[from..];
        let after_ok = after.starts_with(|c: char| c == '(' || c.is_whitespace());
        if !before_ok || !after_ok {
            continue;
        }
        for p in include_args(after).into_iter().filter(|p| !p.contains('$')) {
            let path = if p.starts_with(':') { p } else { format!(":{p}") };
            if path.len() <= 1 {
                continue;
            }
            // `includeFlat 'a'` is the sibling directory `../a` of the root project.
            if flat {
                s.dirs.insert(path.clone(), format!("../{}", path.trim_start_matches(':')));
            }
            if !s.includes.contains(&path) {
                s.includes.push(path);
            }
        }
    }
    // `project(':a').projectDir = file('../a')`; a later assignment wins, as in Gradle.
    for line in text.lines() {
        let Some((left, right)) = line.split_once(".projectDir") else { continue };
        let Some(right) = right.trim_start().strip_prefix('=') else { continue };
        let Some(arg) = right.trim_start().strip_prefix("file") else { continue };
        let (Some(path), Some(dir)) = (
            left.rsplit_once("project").map(|(_, p)| literals(p)).and_then(|l| l.into_iter().next()),
            literals(arg).into_iter().next(),
        ) else {
            continue;
        };
        if !path.contains('$') && !dir.contains('$') {
            let path = if path.starts_with(':') { path } else { format!(":{path}") };
            s.dirs.insert(path, dir);
        }
    }
    s
}

/// `a/b/../c` → `a/c`, without touching the filesystem.
pub(crate) fn normalize(p: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for c in p.components() {
        match c {
            std::path::Component::CurDir => {}
            std::path::Component::ParentDir if out.file_name().is_some() => {
                out.pop();
            }
            c => out.push(c),
        }
    }
    out
}

/// The first automatically discovered build, for callers operating on one build.
pub fn build_dir(root: &Path) -> Option<PathBuf> {
    build_dirs(root).into_iter().next()
}

/// How long [`cached_builds`] reuses a walk. Project roots, content roots and the index
/// ask for the builds many times while a project opens; on a network share each walk is
/// thousands of round trips. A build file changing in a project calls [`forget_build_dirs`].
const BUILD_DIRS_TTL: Duration = Duration::from_secs(30);

/// The builds of a project whose settings link none.
#[derive(Clone, Default)]
struct Builds {
    discovered: Vec<PathBuf>,
    /// Further builds IntelliJ IDEA links ([`idea_links`]), e.g. one nested in a discovered build.
    idea: Vec<PathBuf>,
}

type BuildDirsCache = HashMap<PathBuf, (Instant, Builds)>;

static BUILD_DIRS: Mutex<Option<BuildDirsCache>> = Mutex::new(None);

/// Build folders `.idea/gradle.xml` links (`GradleProjectSettings`), without those that hold no
/// build now; in the form [`normalize_linked_projects`] saves them.
fn idea_links(root: &Path) -> Vec<String> {
    let Ok(text) = std::fs::read_to_string(root.join(".idea/gradle.xml")) else { return Vec::new() };
    let Ok(doc) = roxmltree::Document::parse(&text) else { return Vec::new() };
    let mut out = Vec::new();
    for option in doc.descendants().filter(|n| n.attribute("name") == Some("externalProjectPath")) {
        let Some(value) = option.attribute("value") else { continue };
        let dir = value.replace("$PROJECT_DIR$", &root.to_string_lossy());
        let dir = match dirs::home_dir() {
            Some(home) => dir.replace("$USER_HOME$", &home.to_string_lossy()),
            None => dir,
        };
        for dir in normalize_linked_projects(root, &[dir]).unwrap_or_default() {
            if !out.contains(&dir) {
                out.push(dir);
            }
        }
    }
    out
}

fn build_dirs(root: &Path) -> Vec<PathBuf> {
    let builds = builds(root);
    builds.discovered.into_iter().chain(builds.idea).collect()
}

/// Walks for builds now; the result also refreshes [`cached_builds`].
fn builds(root: &Path) -> Builds {
    let markers: Vec<_> = SETTINGS_FILES.iter().chain(BUILD_FILES).copied().collect();
    let discovered = ide_core::project_roots::discover_jvm(root, &markers, |_| false);
    let idea = idea_links(root).into_iter().map(|dir| root.join(dir)).filter(|dir| !discovered.contains(dir)).collect();
    let builds = Builds { discovered, idea };
    let now = Instant::now();
    let mut guard = BUILD_DIRS.lock().unwrap_or_else(|e| e.into_inner());
    let map = guard.get_or_insert_with(HashMap::new);
    map.retain(|_, (at, _)| now.duration_since(*at) < BUILD_DIRS_TTL);
    map.insert(root.to_path_buf(), (now, builds.clone()));
    builds
}

fn cached_build_dirs(root: &Path) -> Vec<PathBuf> {
    let builds = cached_builds(root);
    builds.discovered.into_iter().chain(builds.idea).collect()
}

fn cached_builds(root: &Path) -> Builds {
    let cached = BUILD_DIRS.lock().unwrap_or_else(|e| e.into_inner()).as_ref().and_then(|m| m.get(root)).cloned();
    match cached {
        Some((at, builds)) if at.elapsed() < BUILD_DIRS_TTL => builds,
        _ => builds(root),
    }
}

/// Forgets the discovered Gradle builds of `root`, and of folders above or below it
/// (after a build or settings script appeared, changed or was removed there).
pub fn forget_build_dirs(root: &Path) {
    if let Some(map) = BUILD_DIRS.lock().unwrap_or_else(|e| e.into_inner()).as_mut() {
        map.retain(|dir, _| !dir.starts_with(root) && !root.starts_with(dir));
    }
}

fn wrapper(dir: &Path) -> String {
    let name = if cfg!(windows) { "gradlew.bat" } else { "gradlew" };
    if dir.join(name).is_file() {
        return dir.join(name).to_string_lossy().into_owned();
    }
    if cfg!(windows) { "gradle.bat".into() } else { "gradle".into() }
}

pub(crate) fn rel(root: &Path, p: &Path) -> String {
    p.strip_prefix(root).unwrap_or(p).to_string_lossy().replace('\\', "/")
}

/// The tasks Gradle's own plugins add, for display before the first sync.
pub fn default_tasks(is_root: bool, script: &str) -> Vec<GradleTask> {
    let mut out = Vec::new();
    if is_root {
        out.extend([task("build setup", "init"), task("build setup", "wrapper")]);
    }
    for t in [
        "buildEnvironment",
        "dependencies",
        "dependencyInsight",
        "help",
        "javaToolchains",
        "projects",
        "properties",
        "tasks",
    ] {
        out.push(task("help", t));
    }
    let jvm = [
        "java",
        "application",
        "kotlin(",
        "org.jetbrains.kotlin",
        "groovy",
        "scala",
        "org.springframework.boot",
        "war",
    ]
    .iter()
    .any(|k| script.contains(k));
    if jvm {
        for t in ["assemble", "build", "buildDependents", "buildNeeded", "classes", "clean", "jar", "testClasses"] {
            out.push(task("build", t));
        }
        out.extend([task("verification", "check"), task("verification", "test"), task("documentation", "javadoc")]);
    }
    if script.contains("application") {
        out.push(task("application", "run"));
    }
    if script.contains("org.springframework.boot") {
        out.extend([task("application", "bootRun"), task("build", "bootJar")]);
    }
    out
}

/// Reads the Gradle build under `root` (no Gradle run), or `None` when there is none.
fn read_first(d: &Path, names: &[&str]) -> Option<(String, String)> {
    names.iter().find_map(|n| std::fs::read_to_string(d.join(n)).ok().map(|t| (n.to_string(), t)))
}

/// The project `path` in `pdir`, with the default tasks of its build script.
/// Outside `root` the directory stays absolute (`rel` falls back).
fn project_at(root: &Path, path: String, name: String, pdir: &Path) -> GradleProject {
    let script = read_first(pdir, BUILD_FILES);
    let tasks = default_tasks(path == ":", script.as_ref().map(|(_, t)| t.as_str()).unwrap_or_default());
    GradleProject {
        build_file: script.map(|(n, _)| rel(root, &pdir.join(n))),
        dir: rel(root, pdir),
        path,
        name,
        tasks,
        resolvable_configurations: None,
        build: None,
        test_tasks: None,
        android: false,
        android_variant: None,
    }
}

/// A project as Gradle evaluated it (the sync's init script, `gradle-model.gradle`).
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReportedProject {
    pub path: String,
    /// Absolute, canonical.
    pub dir: String,
    /// Absolute output folder (`layout.buildDirectory`).
    #[serde(default)]
    pub build_dir: Option<String>,
    #[serde(default)]
    pub source_sets: Vec<ReportedSourceSet>,
    #[serde(default)]
    pub resolvable_configurations: Option<Vec<String>>,
    /// Toolchain language version, else target compatibility.
    #[serde(default)]
    pub java: Option<u32>,
    /// Identity path of the nested build (included build, buildSrc) reporting the project.
    #[serde(default)]
    pub build: Option<String>,
    /// The Android Gradle plugin's model, for Android modules.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub android: Option<crate::android::ReportedAndroid>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct ReportedSourceSet {
    pub name: String,
    pub test: bool,
    /// Absolute source folders (Java, Kotlin, Groovy, …), which need not exist.
    #[serde(default)]
    pub src: Vec<String>,
    /// Absolute resource folders.
    #[serde(default)]
    pub res: Vec<String>,
    /// Set when Gradle changes the resources while copying them (filters, `expand`, renames,
    /// includes / excludes, extra sources), which the Java language server's copy does not.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub processed: Option<ProcessedResources>,
    /// The `Test` tasks whose `testClassesDirs` hold the set's classes.
    #[serde(default, rename = "testTasks", skip_serializing_if = "Vec::is_empty")]
    pub test_tasks: Vec<String>,
}

/// The task that copies a source set's resources, and where it writes them.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProcessedResources {
    /// Task name in its project (`processResources`).
    pub task: String,
    /// Absolute output folder.
    pub dir: String,
}

pub(crate) const MODEL_LINE: &str = "@openidea-model\t";

/// The projects printed by `gradle-model.gradle`; malformed lines are skipped.
pub fn parse_reported_projects(output: &str) -> Vec<ReportedProject> {
    output.lines().filter_map(|l| serde_json::from_str(l.trim_end().strip_prefix(MODEL_LINE)?).ok()).collect()
}

/// `(project path, task)` of the included builds' projects printed by `gradle-model.gradle`:
/// `gradle tasks --all` lists only the root build's. Apart from [`ReportedProject`], which hot
/// paths clone.
pub fn parse_reported_tasks(output: &str) -> Vec<(String, GradleTask)> {
    #[derive(Deserialize)]
    struct Project {
        path: String,
        #[serde(default)]
        tasks: Vec<GradleTask>,
    }
    output
        .lines()
        .filter_map(|l| serde_json::from_str::<Project>(l.trim_end().strip_prefix(MODEL_LINE)?).ok())
        .flat_map(|p| p.tasks.into_iter().map(move |t| (p.path.clone(), t)))
        .collect()
}

/// Records `dir` as `kind` of the project at `owner`: the first role wins, except that any
/// role wins over [`ReportedRoot::Hidden`] (one module's other variant may be another's selected root).
/// `index` holds the first position of each folder in `out`: a large Android build reports tens of
/// thousands, and every search asks for them.
fn claim(
    out: &mut Vec<(PathBuf, ReportedRoot, PathBuf)>,
    index: &mut HashMap<PathBuf, usize>,
    dir: PathBuf,
    kind: ReportedRoot,
    owner: &str,
) {
    match index.get(&dir).map(|&i| &mut out[i]) {
        None => {
            index.insert(dir.clone(), out.len());
            out.push((dir, kind, PathBuf::from(owner)));
        }
        Some(entry) if entry.1 == ReportedRoot::Hidden && kind != ReportedRoot::Hidden => {
            *entry = (dir, kind, PathBuf::from(owner));
        }
        Some(_) => {}
    }
}

/// Source roots of the reported source sets: `(absolute folder, role, absolute folder of its project)`.
/// Android modules contribute the folders of the variant `variants` maps their Gradle path to.
pub fn reported_source_roots<'a>(
    reported: impl IntoIterator<Item = &'a ReportedProject>,
    variants: &std::collections::BTreeMap<String, String>,
) -> Vec<(PathBuf, ReportedRoot, PathBuf)> {
    let mut out: Vec<(PathBuf, ReportedRoot, PathBuf)> = Vec::new();
    let mut index = HashMap::new();
    for p in reported {
        if let Some(a) = &p.android
            && let Some(variant) = a.select(variants.get(&p.path).map(String::as_str))
        {
            for (dir, kind) in a.roots(&variant, p.build_dir.as_deref().map(Path::new)) {
                claim(&mut out, &mut index, dir, kind, &p.dir);
            }
        }
        for set in &p.source_sets {
            let (src, res) = if set.test {
                (ReportedRoot::Test, ReportedRoot::TestResources)
            } else {
                (ReportedRoot::Source, ReportedRoot::Resources)
            };
            for (dir, kind) in set.src.iter().map(|d| (d, src)).chain(set.res.iter().map(|d| (d, res))) {
                let dir = PathBuf::from(dir);
                // A folder shared by `main` and another set is `main`'s, as in IDEA.
                claim(&mut out, &mut index, dir, kind, &p.dir);
            }
        }
        // IDEA excludes the build folder of every module.
        if let Some(b) = &p.build_dir {
            index.entry(PathBuf::from(b)).or_insert(out.len());
            out.push((PathBuf::from(b), ReportedRoot::Excluded, PathBuf::from(&p.dir)));
        }
    }
    out
}

/// Role of a folder a Gradle sync reported.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ReportedRoot {
    Source,
    Test,
    Resources,
    TestResources,
    Excluded,
    /// Not a root, and not one static detection may guess either: another build variant's folder.
    Hidden,
}

fn reported_project(root: &Path, p: &ReportedProject, name: String) -> GradleProject {
    let mut project = project_at(root, p.path.clone(), name, Path::new(&p.dir));
    // buildSrc is built before the build, never addressable as `:buildSrc:<task>`.
    if p.build.as_deref().is_some_and(|b| b.ends_with(":buildSrc")) {
        project.tasks.clear();
    }
    project.resolvable_configurations = p.resolvable_configurations.clone();
    project.build = p.build.clone();
    project.test_tasks = Some(test_tasks(root, p));
    project
}

/// Adds the projects of `kept`, from before a failed sync, that the build scripts do not show
/// (a computed `include`).
pub(crate) fn restore_projects(root: &Path, model: &mut GradleModel, kept: &[ReportedProject]) {
    for p in kept {
        if !model.projects.iter().any(|project| project.path == p.path) {
            let name = p.path.rsplit(':').next().unwrap_or_default().to_owned();
            model.projects.push(reported_project(root, p, name));
        }
    }
}

/// Replaces the statically read projects with the ones Gradle reported (root first):
/// settings scripts may compute their projects, which no static reading sees.
pub fn merge_reported_projects(root: &Path, model: &mut GradleModel, reported: &[ReportedProject]) {
    if reported.is_empty() {
        return;
    }
    let root_name = model.projects.iter().find(|p| p.path == ":").map(|p| p.name.clone());
    model.projects = reported
        .iter()
        .map(|p| {
            let name = match p.path.as_str() {
                ":" => root_name.clone().unwrap_or_default(),
                path => path.rsplit(':').next().unwrap_or_default().to_owned(),
            };
            reported_project(root, p, name)
        })
        .collect();
    // Each build reports its projects when it is evaluated (nested builds first).
    model.projects.sort_by(|a, b| a.path.cmp(&b.path));
    // One JDK runs the whole build: the newest any module needs.
    if let Some(v) = reported.iter().filter_map(|p| p.java).max() {
        model.java_version = Some(v);
    }
}

fn test_tasks(root: &Path, p: &ReportedProject) -> Vec<GradleTestTask> {
    let mut out: Vec<GradleTestTask> = Vec::new();
    for set in &p.source_sets {
        for name in &set.test_tasks {
            let folders = set.src.iter().map(|dir| rel(root, Path::new(dir)));
            match out.iter_mut().find(|t| t.name == *name) {
                Some(task) => task.source_folders.extend(folders),
                None => out.push(GradleTestTask { name: name.clone(), source_folders: folders.collect() }),
            }
        }
    }
    out
}

/// Project directories outside `root`, outermost only (`../svc`, not also `../svc/sources/app`):
/// the folders IDEA shows as extra top-level module roots.
pub fn external_roots<'a>(root: &Path, dirs: impl IntoIterator<Item = &'a str>) -> Vec<PathBuf> {
    let mut dirs: Vec<PathBuf> = dirs.into_iter().map(|d| root.join(d)).filter(|d| !d.starts_with(root)).collect();
    dirs.sort();
    dirs.dedup();
    let mut out: Vec<PathBuf> = Vec::new();
    for d in dirs {
        if !out.iter().any(|o| d.starts_with(o)) {
            out.push(d);
        }
    }
    out
}

pub fn load(root: &Path) -> Option<GradleModel> {
    let dir = build_dir(root)?;
    load_build(root, dir.strip_prefix(root).unwrap_or(&dir))
}

/// Loads exactly this build, without searching its child folders.
pub fn load_build(root: &Path, dir: &Path) -> Option<GradleModel> {
    // Linked builds are saved with forward slashes; rebuild the path so the launcher
    // and module folders use the platform's separators.
    let dir: PathBuf = root.join(dir).components().collect();
    if !SETTINGS_FILES.iter().chain(BUILD_FILES).any(|name| dir.join(name).is_file()) {
        return None;
    }
    let settings = read_first(&dir, SETTINGS_FILES).map(|(_, t)| parse_settings(&t)).unwrap_or_default();
    let root_name =
        settings.name.unwrap_or_else(|| dir.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default());
    let mut projects = vec![project_at(root, ":".into(), root_name, &dir)];
    for path in settings.includes {
        let pdir = match settings.dirs.get(&path) {
            Some(d) => normalize(&dir.join(d)),
            None => dir.join(path.trim_start_matches(':').replace(':', "/")),
        };
        let name = path.rsplit(':').next().unwrap_or_default().to_owned();
        projects.push(project_at(root, path, name, &pdir));
    }
    let java_version = projects
        .iter()
        .filter_map(|p| p.build_file.as_ref())
        .filter_map(|f| std::fs::read_to_string(root.join(f)).ok())
        .find_map(|t| script_java_version(&strip_comments(&t)));
    Some(GradleModel { dir: rel(root, &dir), projects, java_version, command: wrapper(&dir), ..GradleModel::default() })
}

/// The settings script and the build scripts of the build in `dir` and of the modules it includes,
/// without their comments.
pub fn scripts(dir: &Path) -> Vec<String> {
    let modules = load_build(dir, Path::new("")).map(|b| b.projects).unwrap_or_default();
    let files = modules.into_iter().filter_map(|p| std::fs::read_to_string(dir.join(p.build_file?)).ok());
    read_first(dir, SETTINGS_FILES).map(|(_, text)| text).into_iter().chain(files).map(|t| strip_comments(&t)).collect()
}

/// Validates user-selected build folders and stores a stable, deduplicated identity.
pub fn normalize_linked_projects(root: &Path, dirs: &[String]) -> ide_core::IdeResult<Vec<String>> {
    let root = ide_core::canonicalize(root)?;
    let mut out = Vec::new();
    for dir in dirs {
        let path = ide_core::canonicalize(root.join(dir))?;
        if !path.is_dir() || !SETTINGS_FILES.iter().chain(BUILD_FILES).any(|name| path.join(name).is_file()) {
            return Err(ide_core::IdeError::invalid(format!("No Gradle build in {}", path.display())));
        }
        let dir = rel(&root, &path);
        if !out.contains(&dir) {
            out.push(dir);
        }
    }
    Ok(out)
}

/// The form `normalize_linked_projects` saves `dir` in, also for a folder that no longer
/// exists, so a path the UI sends (`C:\…` on Windows) matches the saved entry.
pub fn linked_project_key(root: &Path, dir: &str) -> String {
    match (ide_core::canonicalize(root), ide_core::canonicalize(root.join(dir))) {
        (Ok(root), Ok(path)) => rel(&root, &path),
        _ => dir.replace('\\', "/"),
    }
}

/// Directories of Gradle builds inside `root` (canonical): the linked ones when builds are
/// linked, the discovered ones otherwise. The root build itself (`""`) and builds outside
/// `root` are not listed.
pub fn internal_build_dirs(root: &Path, settings: &ide_core::settings::GradleSettings) -> Vec<PathBuf> {
    let base = ide_core::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
    let mut out = Vec::new();
    for dir in linked_dirs_cached(root, settings) {
        let path = base.join(dir);
        if !crate::may_be_inside(&base, &path) {
            continue;
        }
        let Ok(path) = ide_core::canonicalize(path) else { continue };
        if path != base && path.starts_with(&base) && !out.contains(&path) {
            out.push(path);
        }
    }
    out
}

/// Linked build identities without reading their scripts, as of now (a sync, a build).
pub(crate) fn linked_dirs(root: &Path, settings: &ide_core::settings::GradleSettings) -> Vec<String> {
    linked_dirs_from(root, settings, build_dirs)
}

/// [`linked_dirs`] for hot paths (project and index roots): discovered builds are reused for a while.
pub fn linked_dirs_cached(root: &Path, settings: &ide_core::settings::GradleSettings) -> Vec<String> {
    linked_dirs_from(root, settings, cached_build_dirs)
}

/// The build folders to import one by one instead of leaving it to a tool's own discovery: the ones
/// the settings link or, when they link none, all builds once IntelliJ IDEA links one that
/// discovery does not find.
pub fn explicit_links(root: &Path, settings: &ide_core::settings::GradleSettings) -> Option<Vec<String>> {
    settings.linked_projects.clone().or_else(|| {
        let builds = cached_builds(root);
        (!builds.idea.is_empty())
            .then(|| builds.discovered.iter().chain(&builds.idea).map(|dir| rel(root, dir)).collect())
    })
}

fn linked_dirs_from(
    root: &Path,
    settings: &ide_core::settings::GradleSettings,
    discover: fn(&Path) -> Vec<PathBuf>,
) -> Vec<String> {
    match &settings.linked_projects {
        None => discover(root).iter().map(|dir| rel(root, dir)).collect(),
        Some(dirs) => {
            let mut out = Vec::new();
            for dir in dirs {
                if let Ok(dirs) = normalize_linked_projects(root, std::slice::from_ref(dir)) {
                    for dir in dirs {
                        if !out.contains(&dir) {
                            out.push(dir);
                        }
                    }
                }
            }
            out
        }
    }
}

pub fn load_linked(root: &Path, settings: &ide_core::settings::GradleSettings) -> Vec<GradleModel> {
    load_linked_skipping(root, settings, |_| false)
}

/// Keep the directory cache independent of settings. Check discovered paths
/// before reading scripts, leaving explicit links alone.
pub fn load_linked_skipping(
    root: &Path,
    settings: &ide_core::settings::GradleSettings,
    skip_dir: impl Fn(&Path) -> bool,
) -> Vec<GradleModel> {
    if settings.linked_projects.is_some() {
        return linked_dirs(root, settings).iter().filter_map(|dir| load_build(root, Path::new(dir))).collect();
    }
    let builds = builds(root);
    let discovered = builds.discovered.iter().filter(|dir| dir.as_path() == root || !skip_dir(dir));
    let mut models: Vec<GradleModel> = discovered.filter_map(|dir| load_build(root, dir)).collect();
    models.extend(
        builds.idea.iter().filter_map(|dir| Some(GradleModel { linked_in_idea: true, ..load_build(root, dir)? })),
    );
    models
}

/// A build's task paths are local to it, so sync caches must be local to its identity too.
pub fn cache_dir(cache: &Path, build_dir: &str) -> PathBuf {
    if build_dir.is_empty() {
        return cache.to_path_buf();
    }
    cache.join("gradle").join(dir_key(build_dir))
}

/// A folder name standing for the path `dir`.
pub(crate) fn dir_key(dir: &str) -> String {
    let hash = dir.bytes().fold(0xcbf29ce484222325u64, |h, b| (h ^ u64::from(b)).wrapping_mul(0x100000001b3));
    format!("{hash:016x}")
}

/// Where the state of the project file or folder `path` is kept: always inside `base`, also when
/// `path` is outside the root (absolute, or through `..`).
pub(crate) fn state_path(base: &Path, path: &str) -> PathBuf {
    if Path::new(path).components().all(|c| matches!(c, Component::Normal(_) | Component::CurDir)) {
        base.join(path)
    } else {
        base.join("_linked").join(dir_key(path))
    }
}

/// `JavaLanguageVersion.of(21)` / `sourceCompatibility = JavaVersion.VERSION_17` in a build script.
pub fn script_java_version(text: &str) -> Option<u32> {
    let number = |s: &str| -> Option<u32> {
        let s = s.trim_start_matches([' ', '\t']);
        let s = s.strip_prefix('=').map_or(s, str::trim_start);
        let s = s.trim_start_matches([' ', '\t', '(', '"', '\'']);
        let s = s.strip_prefix("JavaVersion.VERSION_").unwrap_or(s);
        let s = s.strip_prefix("1_").or_else(|| s.strip_prefix("1.")).unwrap_or(s);
        s.chars().take_while(char::is_ascii_digit).collect::<String>().parse().ok()
    };
    for key in ["JavaLanguageVersion.of(", "sourceCompatibility", "jvmToolchain("] {
        if let Some(v) = text.match_indices(key).find_map(|(i, _)| number(&text[i + key.len()..])) {
            return Some(v);
        }
    }
    None
}

/// Configurations whose dependencies are libraries (`testFixturesImplementation` ends in one).
const DEPENDENCY_CONFIGURATIONS: &[&str] = &[
    "implementation",
    "api",
    "compileOnly",
    "runtimeOnly",
    "compileOnlyApi",
    "annotationProcessor",
    "kapt",
    "ksp",
    "compile",
    "runtime",
    "testCompile",
    "testRuntime",
    "developmentOnly",
];

fn is_dependency_configuration(name: &str) -> bool {
    DEPENDENCY_CONFIGURATIONS.iter().any(|c| {
        name == *c || {
            let mut cap = c.chars();
            let first = cap.next().map(|f| f.to_ascii_uppercase()).into_iter();
            let capitalised: String = first.chain(cap).collect();
            name.len() > c.len() && name.ends_with(&capitalised)
        }
    })
}

/// `(group, artifact, version)` of the external dependencies a build script declares:
/// `implementation 'g:a:v'`, `api("g:a:v:classifier@jar")`, the map notation
/// `implementation group: 'g', name: 'a', version: 'v'` (Groovy) / `group = "g", …` (Kotlin),
/// version catalog accessors (`implementation(libs.spring.boot.starter.web)`, see
/// [`read_version_catalogs`]), and whole-statement references into an `ext` map from an
/// applied script (`compile libraries.exampleCommon`, see [`assigned_map`]).
/// Versions written as `${gsonVersion}` are filled in from `properties` (`ext` values, see
/// [`script_properties`]); ranges and unknown names are skipped.
pub fn script_dependencies(
    text: &str,
    properties: &BTreeMap<String, String>,
    catalogs: &VersionCatalogs,
) -> Vec<(String, String, String)> {
    let text = strip_comments(text);
    let mut out = Vec::new();
    for line in text.lines().flat_map(statements) {
        let line = line.trim_start();
        let name: String = line.chars().take_while(|c| c.is_ascii_alphanumeric() || *c == '_').collect();
        if name.is_empty() || !is_dependency_configuration(&name) {
            continue;
        }
        let rest = &line[name.len()..];
        let lits = literals(rest);
        let map_value = |key: &str| -> Option<String> {
            let i = rest.find(key)?;
            let after = rest[i + key.len()..].trim_start().strip_prefix([':', '='])?;
            literals(after).into_iter().next()
        };
        let mut coordinates: Vec<(String, String, String)> =
            match (map_value("group"), map_value("name"), map_value("version")) {
                (Some(g), Some(a), Some(v)) => vec![(g, a, v)],
                _ => match lits.first() {
                    Some(l) => split(l).into_iter().collect(),
                    None => {
                        // `compile libraries.exampleCommon`: the whole statement references an
                        // entry of an `ext` map from an applied script (a shared libraries.gradle).
                        // The entry holds the full coordinate, or one per line for a list entry,
                        // its versions interpolated from the sibling entries.
                        let name = rest.trim_start();
                        let value = (!name.is_empty() && !name.contains([' ', '\t', '(']) && name.contains('.'))
                            .then(|| {
                                properties
                                    .get(name)
                                    .or_else(|| name.rsplit('.').next().and_then(|last| properties.get(last)))
                            })
                            .flatten();
                        value
                            .map(|value| interpolate(value, properties))
                            .map(|value| value.lines().filter_map(split).collect())
                            .unwrap_or_default()
                    }
                },
            };
        coordinates.extend(catalogs.resolve(rest));
        for (g, a, v) in coordinates {
            let v = interpolate(&v, properties);
            let plain = |s: &str| {
                !s.is_empty() && s.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_' | '+'))
            };
            if plain(&g) && plain(&a) && plain(&v) && !v.contains('+') {
                out.push((g, a, v));
            }
        }
    }
    out
}

/// The version catalogs of one Gradle build: every `gradle/<name>.versions.toml` under its
/// settings directory, keyed by the catalog name the scripts use (`libs`, `deps`, …).
/// Libraries and bundles are keyed by their normalized accessor segments (Gradle turns
/// `-`, `_` and `.` into accessor levels and folds a leading capital run). Entries that
/// cannot be resolved to a plain coordinate are skipped.
#[derive(Default, Clone, Debug)]
pub struct VersionCatalogs {
    catalogs: BTreeMap<String, Catalog>,
}

#[derive(Default, Clone, Debug)]
struct Catalog {
    /// Accessor path (without the catalog name) → coordinates; bundles under `bundles.<path>`.
    entries: BTreeMap<String, Vec<(String, String, String)>>,
}

/// Members of the `Provider` an accessor returns; the frontend keeps the same list in
/// `src/features/build-tools/versionCatalog.ts`.
const PROVIDER_MEMBERS: &[&str] = &[
    "asProvider",
    "filter",
    "flatMap",
    "get",
    "getOrElse",
    "getOrNull",
    "isPresent",
    "map",
    "orElse",
    "orNull",
    "present",
    "zip",
];

/// Gradle's property name for an accessor segment: a leading capital run followed by a
/// lowercase letter keeps its last capital (`JSONPath` → `jsonPath`).
fn property_name(segment: &str) -> String {
    let upper = segment.chars().take_while(char::is_ascii_uppercase).count();
    let fold = match upper {
        0 => return segment.to_owned(),
        1 => 1,
        _ if upper < segment.chars().count() && segment.chars().nth(upper).is_some_and(|c| c.is_ascii_lowercase()) => {
            upper - 1
        }
        _ => upper,
    };
    let mut chars = segment.chars();
    let folded: String = chars.by_ref().take(fold).collect::<String>().to_ascii_lowercase();
    folded + chars.as_str()
}

/// The accessor segments Gradle generates for an alias: `-`, `_` and `.` all separate.
fn accessor_segments(alias: &str) -> Vec<String> {
    alias.split(['-', '_', '.']).filter(|s| !s.is_empty()).map(property_name).collect()
}

/// The catalogs a build's scripts can reference, from its `gradle/` directory.
pub fn read_version_catalogs(build_dir: &Path) -> VersionCatalogs {
    let mut out = VersionCatalogs::default();
    let dir = build_dir.join("gradle");
    let Ok(entries) = std::fs::read_dir(&dir) else { return out };
    let mut files: Vec<PathBuf> =
        entries.flatten().map(|e| e.path()).filter(|p| p.to_string_lossy().ends_with(".versions.toml")).collect();
    files.sort();
    for file in files {
        let Some(name) = file.file_name().and_then(|n| n.to_str()).and_then(|n| n.strip_suffix(".versions.toml"))
        else {
            continue;
        };
        if name.is_empty() || !name.chars().all(|c| c.is_alphanumeric() || c == '_' || c == '-') {
            continue;
        }
        let Ok(text) = std::fs::read_to_string(&file) else { continue };
        let Ok(table) = text.parse::<toml::Table>() else { continue };
        out.catalogs.insert(name.to_owned(), parse_catalog(&table));
    }
    out
}

fn parse_catalog(table: &toml::Table) -> Catalog {
    let mut catalog = Catalog::default();
    let versions = table
        .get("versions")
        .and_then(toml::Value::as_table)
        .map(|t| {
            t.iter()
                .filter_map(|(key, value)| version_value(value, &BTreeMap::new()).map(|v| (key.clone(), v)))
                .collect()
        })
        .unwrap_or_default();
    let mut libraries = BTreeMap::new();
    if let Some(entries) = table.get("libraries").and_then(toml::Value::as_table) {
        for (alias, value) in entries {
            let Some(coordinate) = library_coordinate(value, &versions) else { continue };
            let key = accessor_segments(alias).join(".");
            libraries.insert(key.clone(), coordinate.clone());
            catalog.entries.insert(key, vec![coordinate]);
        }
    }
    if let Some(entries) = table.get("bundles").and_then(toml::Value::as_table) {
        for (alias, value) in entries {
            let coordinates = value
                .as_array()
                .map(|items| {
                    items
                        .iter()
                        .filter_map(|item| item.as_str())
                        .filter_map(|member| libraries.get(&accessor_segments(member).join(".")).cloned())
                        .collect::<Vec<_>>()
                })
                .unwrap_or_default();
            if !coordinates.is_empty() {
                catalog.entries.insert(format!("bundles.{}", accessor_segments(alias).join(".")), coordinates);
            }
        }
    }
    catalog
}

/// A `[versions]` value or a library's `version` field: written directly, or as a
/// `{ ref = … }` / `{ require|strictly|prefer = … }` table.
fn version_value(value: &toml::Value, versions: &BTreeMap<String, String>) -> Option<String> {
    if let Some(s) = value.as_str() {
        return Some(s.to_owned());
    }
    let t = value.as_table()?;
    if let Some(reference) = t.get("ref").and_then(toml::Value::as_str) {
        return versions.get(reference).cloned();
    }
    ["require", "strictly", "prefer"]
        .iter()
        .find_map(|key| t.get(*key).and_then(toml::Value::as_str).map(str::to_owned))
}

/// A `[libraries]` entry: a `"g:a:v"` string, `{ module = "g:a:v" }` (the version field,
/// when present, replaces an inline one) or the `{ group, artifact|name, version }` form.
fn library_coordinate(value: &toml::Value, versions: &BTreeMap<String, String>) -> Option<(String, String, String)> {
    let (module, version) = if let Some(s) = value.as_str() {
        (s.to_owned(), None)
    } else {
        let t = value.as_table()?;
        match t.get("module").and_then(toml::Value::as_str) {
            Some(module) => (
                module.to_owned(),
                match t.get("version") {
                    Some(v) => Some(version_value(v, versions)?),
                    None => None,
                },
            ),
            None => {
                let group = t.get("group").and_then(toml::Value::as_str)?;
                let artifact = t.get("artifact").or_else(|| t.get("name")).and_then(toml::Value::as_str)?;
                (format!("{group}:{artifact}"), Some(version_value(t.get("version")?, versions)?))
            }
        }
    };
    let mut parts = module.split('@').next().unwrap_or(&module).split(':');
    let group = parts.next()?.to_owned();
    let artifact = parts.next()?.to_owned();
    let version = version.or_else(|| parts.next().map(str::to_owned))?;
    (!group.is_empty() && !artifact.is_empty() && !version.is_empty()).then_some((group, artifact, version))
}

/// `g:a:v` (`classifier` and `@ext` suffixes dropped); a catalog shorthand or an `ext` entry.
fn split(l: &str) -> Option<(String, String, String)> {
    let l = l.split('@').next().unwrap_or(l);
    let mut parts = l.split(':');
    Some((parts.next()?.to_owned(), parts.next()?.to_owned(), parts.next()?.to_owned()))
}

impl VersionCatalogs {
    /// The coordinates the catalog accessor chains in `rest` (a dependency statement's
    /// arguments) refer to. A chain may end in the members of the returned `Provider`.
    fn resolve(&self, rest: &str) -> Vec<(String, String, String)> {
        let mut out = Vec::new();
        for chain in identifier_chains(rest) {
            let Some(catalog) = self.catalogs.get(&chain[0]) else { continue };
            let segments: Vec<String> = chain[1..].iter().map(|s| property_name(s)).collect();
            catalog.lookup(&chain[1..], &segments, &mut out);
        }
        out
    }
}

impl Catalog {
    /// Longest accessor-prefix lookup, mirroring the frontend's `catalogEntry`: the section
    /// (`bundles`/`versions`/`plugins`) is stripped, and anything past the entry must be a
    /// `Provider` member. `raw` and `segments` are the same chain before and after folding.
    fn lookup(&self, raw: &[String], segments: &[String], out: &mut Vec<(String, String, String)>) {
        let (prefix, offset) = match segments.first().map(String::as_str) {
            Some("versions") | Some("plugins") => return,
            Some("bundles") => ("bundles.", 1),
            _ => ("", 0),
        };
        for n in (1..=segments.len() - offset).rev() {
            let key = format!("{}{}", prefix, segments[offset..offset + n].join("."));
            match self.entries.get(&key) {
                Some(found) => {
                    if n + offset == segments.len()
                        || raw.get(n + offset).is_some_and(|tail| PROVIDER_MEMBERS.contains(&tail.as_str()))
                    {
                        out.extend(found.iter().cloned());
                    }
                    return;
                }
                None => continue,
            }
        }
    }
}

/// Dotted identifier chains outside quoted strings, longest first-wins (`libs.foo.get`).
fn identifier_chains(text: &str) -> Vec<Vec<String>> {
    let mut out = Vec::new();
    let mut index = 0;
    while index < text.len() {
        let c = text[index..].chars().next().unwrap();
        if c == '"' || c == '\'' {
            index += literal(&text[index..]).map_or(text.len() - index, |(_, used)| used);
            continue;
        }
        if c.is_alphabetic() || c == '_' {
            let (word, _) = identifier(&text[index..]);
            let mut chain = vec![word.to_owned()];
            let mut next = index + word.len();
            while text[next..].starts_with('.') {
                let (member, _) = identifier(&text[next + 1..]);
                if member.is_empty() {
                    break;
                }
                chain.push(member.to_owned());
                next += 1 + member.len();
            }
            index = next;
            if chain.len() > 1 {
                out.push(chain);
            }
            continue;
        }
        index += c.len_utf8();
    }
    out
}

/// `line` split at `{` and `;` outside quoted strings, so a `${version}` stays in one piece.
fn statements(line: &str) -> Vec<&str> {
    let mut out = Vec::new();
    let mut start = 0;
    let mut index = 0;
    while index < line.len() {
        let c = line[index..].chars().next().unwrap();
        if c == '"' || c == '\'' {
            index += literal(&line[index..]).map_or(line.len() - index, |(_, used)| used);
            continue;
        }
        if matches!(c, '{' | '}' | ';' | '\n') {
            out.push(&line[start..index]);
            start = index + c.len_utf8();
        }
        index += c.len_utf8();
    }
    out.push(&line[start..]);
    out
}

/// `apply from: 'x.gradle'` (Groovy) and `apply(from = "x.gradle.kts")` (Kotlin DSL)
/// targets, as written in the script.
pub fn applied_scripts(text: &str) -> Vec<String> {
    let text = strip_comments(text);
    let mut out = Vec::new();
    for (index, word) in code_words(&text) {
        if word != "apply" || !starts_word(&text, index) {
            continue;
        }
        let mut rest = text[index + "apply".len()..].trim_start();
        if let Some(inner) = rest.strip_prefix('(') {
            rest = inner.trim_start();
        }
        let Some(rest) = rest.strip_prefix("from") else { continue };
        let Some(rest) = rest.trim_start().strip_prefix(':').or_else(|| rest.trim_start().strip_prefix('=')) else {
            continue;
        };
        let mut rest = rest.trim_start();
        if let Some(inner) = rest.strip_prefix("file") {
            let inner = inner.trim_start();
            if let Some(inner) = inner.strip_prefix('(') {
                rest = inner.trim_start();
            }
        }
        if let Some((path, _)) = literal(rest) {
            out.push(path);
        }
    }
    out
}

/// Literal extra properties declared by Groovy's `ext` or Kotlin's `extra`.
pub fn script_properties(text: &str) -> BTreeMap<String, String> {
    let text = strip_comments(text);
    let mut out = BTreeMap::new();
    for (index, word) in code_words(&text) {
        if !starts_word(&text, index) {
            continue;
        }
        let rest = text[index + word.len()..].trim_start();
        if word == "val" || word == "var" {
            let (name, rest) = identifier(rest);
            let Some(rest) = rest.trim_start().strip_prefix("by").map(str::trim_start) else { continue };
            let Some(rest) = rest.strip_prefix("extra").map(str::trim_start) else { continue };
            if let Some(rest) = rest.strip_prefix('(')
                && let Some((value, used)) = literal(rest.trim_start())
                && rest.trim_start()[used..].trim_start().starts_with(')')
                && !name.is_empty()
            {
                out.insert(name.to_owned(), value);
            }
            continue;
        }
        if word != "ext" && word != "extra" {
            continue;
        }
        if let Some(block) = rest.strip_prefix('{') {
            if let Some(end) = matching_brace(block) {
                out.extend(assignments(&block[..end]));
            }
        } else if let Some(rest) = rest.strip_prefix('.') {
            let (name, rest) = identifier(rest);
            if let Some(value) = assigned_literal(rest)
                && !name.is_empty()
            {
                out.insert(name.to_owned(), value);
            } else if !name.is_empty()
                && let Some(entries) = assigned_map(rest)
            {
                // `ext.versions = [ springBoot : '2.0.8', … ]`: entries are stored as
                // `<map>.<key>` so a `${versions.springBoot}` reference finds them.
                for (key, value) in entries {
                    out.insert(format!("{name}.{key}"), value);
                }
            }
        } else if let Some(rest) = rest.strip_prefix('[')
            && let Some((name, used)) = literal(rest.trim_start())
            && let Some(rest) = rest.trim_start()[used..].trim_start().strip_prefix(']')
            && let Some(value) = assigned_literal(rest)
        {
            out.insert(name, value);
        }
    }
    out
}

pub(crate) fn file_properties(build_dir: &Path) -> BTreeMap<String, String> {
    let text = std::fs::read_to_string(build_dir.join("gradle.properties")).unwrap_or_default();
    text.lines()
        .filter_map(|line| {
            let line = line.trim();
            if line.starts_with(['#', '!']) {
                return None;
            }
            let separator = line.find(|c: char| c == '=' || c == ':' || c.is_whitespace())?;
            let (key, rest) = line.split_at(separator);
            let value = rest.trim_start().trim_start_matches(['=', ':']).trim_start();
            (!key.is_empty()).then(|| (key.to_owned(), value.to_owned()))
        })
        .collect()
}

/// The build script of a project and, recursively, the scripts it applies with `apply from`,
/// read from disk: absolute path and text. Targets that do not exist are skipped.
pub fn scripts_of(root: &Path, project_dir: &Path, build_dir: &Path, build_file: &Path) -> Vec<(PathBuf, String)> {
    const MAX_SCRIPTS: usize = 256;
    const MAX_DEPTH: usize = 32;
    let mut out = Vec::new();
    let mut seen = std::collections::HashSet::new();
    let first = normalize(&root.join(build_file));
    let Ok(identity) = ide_core::canonicalize(&first) else { return out };
    seen.insert(identity);
    let mut stack = vec![(first, 0)];
    while let Some((path, depth)) = stack.pop() {
        let Ok(text) = std::fs::read_to_string(&path) else { continue };
        if depth < MAX_DEPTH {
            let mut targets = Vec::new();
            for spec in applied_scripts(&text) {
                if seen.len() >= MAX_SCRIPTS {
                    break;
                }
                if let Some(target) = resolve_script(&spec, &path, project_dir, build_dir)
                    && let Ok(identity) = ide_core::canonicalize(&target)
                    && seen.insert(identity)
                {
                    targets.push((target, depth + 1));
                }
            }
            stack.extend(targets.into_iter().rev());
        }
        out.push((path, text));
    }
    out
}

/// Relative targets are project-scoped, with a lenient fallback beside the applying script.
fn resolve_script(spec: &str, script: &Path, project_dir: &Path, build_dir: &Path) -> Option<PathBuf> {
    let spec = spec.trim();
    if spec.contains("://") {
        return None;
    }
    let properties = BTreeMap::from([
        ("rootDir".into(), build_dir.to_string_lossy().into_owned()),
        ("rootProject.projectDir".into(), build_dir.to_string_lossy().into_owned()),
        ("projectDir".into(), project_dir.to_string_lossy().into_owned()),
    ]);
    let spec = interpolate(spec, &properties);
    if spec.contains('$') {
        return None;
    }
    let path = Path::new(&spec);
    if path.is_absolute() {
        return path.is_file().then(|| normalize(path));
    }
    let project_path = normalize(&project_dir.join(path));
    if project_path.is_file() {
        return Some(project_path);
    }
    let path = normalize(&script.parent()?.join(path));
    path.is_file().then_some(path)
}

pub(crate) fn project_build_dir(root: &Path, model: &GradleModel, project: &GradleProject) -> PathBuf {
    let dir = project.build.as_ref().and_then(|build| model.projects.iter().find(|p| &p.path == build));
    root.join(dir.map_or(&model.dir, |p| &p.dir))
}

/// `2.8.9` for `${gsonVersion}` / `$gsonVersion` / `${ext.gsonVersion}`; unknown names and
/// expressions are left as written, so ranges and catalogs stay skipped.
fn interpolate(value: &str, properties: &BTreeMap<String, String>) -> String {
    if !value.contains('$') {
        return value.to_owned();
    }
    let mut out = String::with_capacity(value.len());
    let mut chars = value.chars().peekable();
    while let Some(c) = chars.next() {
        if c != '$' {
            out.push(c);
            continue;
        }
        let braced = chars.peek() == Some(&'{');
        if braced {
            chars.next();
        }
        let mut name = String::new();
        if braced {
            for n in chars.by_ref() {
                if n == '}' {
                    break;
                }
                name.push(n);
            }
        } else {
            while let Some(&n) = chars.peek() {
                if n.is_alphanumeric() || n == '_' || n == '.' {
                    name.push(n);
                    chars.next();
                } else {
                    break;
                }
            }
        }
        let key = name.strip_prefix("ext.").or_else(|| name.strip_prefix("extra.")).unwrap_or(&name);
        let bracket = name.strip_prefix("ext[").or_else(|| name.strip_prefix("extra[")).and_then(|rest| {
            let (key, used) = literal(rest.trim_start())?;
            (rest.trim_start()[used..].trim() == "]").then_some(key)
        });
        match properties.get(bracket.as_deref().unwrap_or(key)) {
            Some(v) if !name.is_empty() => out.push_str(v),
            _ => {
                out.push('$');
                if braced {
                    out.push('{');
                }
                out.push_str(&name);
                if braced {
                    out.push('}');
                }
            }
        }
    }
    out
}

/// Whether `index` starts a whole word in `text` (not `reapply`, `my.apply`).
fn starts_word(text: &str, index: usize) -> bool {
    text[..index].chars().next_back().is_none_or(|c| !(c.is_alphanumeric() || c == '_' || c == '.'))
}

/// Identifiers outside quoted strings, with their byte positions.
fn code_words(text: &str) -> Vec<(usize, &str)> {
    let mut out = Vec::new();
    let mut index = 0;
    while index < text.len() {
        let c = text[index..].chars().next().unwrap();
        if c == '"' || c == '\'' {
            index += literal(&text[index..]).map_or(text.len() - index, |(_, used)| used);
        } else if c.is_alphabetic() || c == '_' {
            let (word, _) = identifier(&text[index..]);
            out.push((index, word));
            index += word.len();
        } else {
            index += c.len_utf8();
        }
    }
    out
}

fn identifier(text: &str) -> (&str, &str) {
    let end = text.find(|c: char| !(c.is_alphanumeric() || c == '_')).unwrap_or(text.len());
    text.split_at(end)
}

fn assigned_literal(text: &str) -> Option<String> {
    let rest = text.trim_start().strip_prefix('=')?.trim_start();
    let (value, used) = literal(rest)?;
    // Do not turn a computed value (`'1.' + suffix`) into a concrete version.
    let tail = rest[used..].trim_start_matches([' ', '\t', '\r']);
    (tail.is_empty() || tail.starts_with(['\n', ';', '}'])).then_some(value)
}

/// The entries of a Groovy map literal (`= [ key : 'value', … ]`), each `key` paired with
/// the first quoted literal of its entry (`dependencies.create("g:a:v") { … }` included).
fn assigned_map(text: &str) -> Option<Vec<(String, String)>> {
    let rest = text.trim_start().strip_prefix('=')?.trim_start();
    let inner = rest.strip_prefix('[')?;
    let mut depth = 0usize;
    let mut end = None;
    let mut chars = inner.char_indices().peekable();
    while let Some((index, c)) = chars.next() {
        match c {
            '"' | '\'' => {
                for (_, skipped) in chars.by_ref() {
                    if skipped == c {
                        break;
                    }
                }
            }
            '[' => depth += 1,
            ']' => {
                if depth == 0 {
                    // Closes the map itself; nested `]` (array-valued entries) just unwind.
                    end = Some(index);
                    break;
                }
                depth -= 1;
            }
            _ => {}
        }
    }
    let inner = &inner[..end?];
    let mut out = Vec::new();
    for statement in map_entries(inner) {
        let (name, rest) = identifier(statement.trim_start());
        if name.is_empty() {
            continue;
        }
        // A list entry (`poi : ["g:a:v", "g:b:v"]`) adds each of its coordinates, one per line.
        let value = if rest.trim_start().strip_prefix(':').is_some_and(|v| v.trim_start().starts_with('[')) {
            literals(rest).join("\n")
        } else {
            let Some(value) = literals(rest).into_iter().next() else { continue };
            value
        };
        if value.is_empty() {
            continue;
        }
        out.push((name.to_owned(), value));
    }
    Some(out)
}

/// The entries of a map literal's body: split at the commas outside strings and nested
/// `[…]`, `(…)` and `{…}`, so a list or a closure stays in its entry across lines.
fn map_entries(inner: &str) -> Vec<&str> {
    let mut out = Vec::new();
    let (mut start, mut depth, mut index) = (0, 0usize, 0);
    while index < inner.len() {
        let c = inner[index..].chars().next().unwrap();
        match c {
            '"' | '\'' => {
                index += literal(&inner[index..]).map_or(inner.len() - index, |(_, used)| used);
                continue;
            }
            '[' | '(' | '{' => depth += 1,
            ']' | ')' | '}' => depth = depth.saturating_sub(1),
            ',' if depth == 0 => {
                out.push(&inner[start..index]);
                start = index + 1;
            }
            _ => {}
        }
        index += c.len_utf8();
    }
    out.push(&inner[start..]);
    out
}

/// The quoted string at the start of `s`, and how many bytes it spans.
fn literal(s: &str) -> Option<(String, usize)> {
    let quote = s.chars().next().filter(|c| *c == '"' || *c == '\'')?;
    let rest = &s[quote.len_utf8()..];
    let mut index = 0;
    while index < rest.len() {
        let c = rest[index..].chars().next()?;
        if c == quote {
            return Some((rest[..index].to_owned(), quote.len_utf8() + index + c.len_utf8()));
        }
        if c == '\\' {
            index += c.len_utf8();
            index += rest[index..].chars().next()?.len_utf8();
        } else if quote == '"' && rest[index..].starts_with("${") {
            index += 2;
            index += matching_brace(&rest[index..])? + 1;
        } else {
            index += c.len_utf8();
        }
    }
    None
}

/// Byte index of the `}` closing a `{` that was already consumed, ignoring quoted text.
fn matching_brace(text: &str) -> Option<usize> {
    let mut depth = 1usize;
    let mut index = 0;
    while index < text.len() {
        let c = text[index..].chars().next()?;
        if c == '"' || c == '\'' {
            index += literal(&text[index..])?.1;
            continue;
        }
        if c == '{' {
            depth += 1;
        } else if c == '}' {
            depth -= 1;
            if depth == 0 {
                return Some(index);
            }
        }
        index += c.len_utf8();
    }
    None
}

/// `name = 'value'` pairs in `text`.
fn assignments(text: &str) -> Vec<(String, String)> {
    statements(text)
        .into_iter()
        .filter_map(|statement| {
            let (name, rest) = identifier(statement.trim_start());
            let value = assigned_literal(rest)?;
            (!name.is_empty()).then(|| (name.to_owned(), value))
        })
        .collect()
}

/// Every settings and build script of the model (for change detection).
pub fn build_files(root: &Path, model: &GradleModel) -> Vec<PathBuf> {
    let dir = root.join(&model.dir);
    let mut out: Vec<PathBuf> = SETTINGS_FILES.iter().map(|f| dir.join(f)).filter(|p| p.is_file()).collect();
    out.extend(model.projects.iter().filter_map(|p| p.build_file.as_ref().map(|f| root.join(f))));
    // Scripts a build script applies are build files too: editing one can change the model.
    for project in &model.projects {
        let Some(file) = project.build_file.as_deref() else { continue };
        let build_dir = project_build_dir(root, model, project);
        let properties = build_dir.join("gradle.properties");
        if properties.is_file() {
            out.push(properties);
        }
        let applied = scripts_of(root, &root.join(&project.dir), &build_dir, Path::new(file));
        out.extend(applied.into_iter().skip(1).map(|(path, _)| path));
    }
    // The settings of each nested build (its root project's folder).
    for p in model.projects.iter().filter(|p| p.build.as_deref() == Some(p.path.as_str())) {
        let nested = root.join(&p.dir);
        out.extend(SETTINGS_FILES.iter().map(|f| nested.join(f)).filter(|f| f.is_file()));
    }
    // What IDEA's auto-import also watches: properties, the wrapper and version catalogs.
    let extra = ["gradle.properties", "gradle/wrapper/gradle-wrapper.properties"].map(|f| dir.join(f));
    out.extend(extra.into_iter().filter(|p| p.is_file()));
    if let Ok(entries) = std::fs::read_dir(dir.join("gradle")) {
        let mut catalogs: Vec<PathBuf> = entries
            .flatten()
            .map(|e| e.path())
            .filter(|p| p.to_string_lossy().ends_with(".versions.toml") && p.is_file())
            .collect();
        catalogs.sort();
        out.extend(catalogs);
    }
    out.sort();
    out.dedup();
    out
}

/// A build script without comments and with whitespace runs collapsed, so editing a
/// comment or reformatting does not make a sync stale (IDEA hashes lexer tokens alike).
pub(crate) fn script_fingerprint(text: &str) -> String {
    strip_comments(text).split_whitespace().collect::<Vec<_>>().join(" ")
}

/// `(project path, task)` from `gradle tasks --all` console output; tasks listed as
/// `app:run` belong to `:app`, unqualified ones to the root project `:`.
pub fn parse_tasks(output: &str) -> Vec<(String, GradleTask)> {
    let lines: Vec<&str> = output.lines().collect();
    let mut out = Vec::new();
    let mut group: Option<String> = None;
    let mut i = 0;
    while i < lines.len() {
        let line = lines[i].trim_end();
        let underline = lines.get(i + 1).map(|l| l.trim_end()).unwrap_or_default();
        if !line.is_empty() && underline.len() >= 3 && underline.chars().all(|c| c == '-') && !line.starts_with('-') {
            group = line.strip_suffix(" tasks").map(str::to_lowercase);
            i += 2;
            continue;
        }
        if line.is_empty() {
            group = None;
            i += 1;
            continue;
        }
        if let Some(g) = &group {
            let (name, description) = match line.split_once(" - ") {
                Some((n, d)) => (n.trim(), Some(d.trim().to_owned())),
                None => (line.trim(), None),
            };
            if !name.is_empty() && !name.contains(char::is_whitespace) {
                let (project, task_name) = match name.rsplit_once(':') {
                    Some((p, t)) => (format!(":{}", p.trim_start_matches(':')), t),
                    None => (":".to_owned(), name),
                };
                out.push((project, GradleTask { name: task_name.to_owned(), group: g.clone(), description }));
            }
        }
        i += 1;
    }
    out
}

/// Static fallback until Gradle has reported its tasks.
pub(crate) fn has_war_plugin(script: &str) -> bool {
    let script = strip_comments(script);
    script.split(|c: char| !c.is_alphanumeric() && c != '_').any(|word| word == "war")
}

/// A real Gradle for tests (`OPENIDEA_TEST_GRADLE`, else `gradle` on the search path) and its
/// version as (major, minor); `None` without it or without `JAVA_HOME`.
#[cfg(test)]
pub(crate) fn test_gradle() -> Option<(PathBuf, (u32, u32))> {
    std::env::var_os("JAVA_HOME")?;
    let gradle = std::env::var_os("OPENIDEA_TEST_GRADLE")
        .map(PathBuf::from)
        .or_else(|| ide_core::process::find_executable("gradle", &ide_core::tool_path::search_path()))?;
    let out = std::process::Command::new(&gradle).arg("--version").output().ok()?;
    let text = String::from_utf8_lossy(&out.stdout).into_owned();
    let version = text.lines().find_map(|l| l.strip_prefix("Gradle "))?.trim().to_owned();
    let mut parts = version.split('.').map(|p| p.parse::<u32>().unwrap_or(0));
    Some((gradle.clone(), (parts.next()?, parts.next().unwrap_or(0))))
}

/// Runs a planned Gradle command in `root`; its output, or the failure with it.
#[cfg(test)]
pub(crate) fn run_test_gradle(root: &Path, cwd: &str, command: &str, args: &[String]) -> Result<String, String> {
    let out = std::process::Command::new(command).args(args).current_dir(root.join(cwd)).output().unwrap();
    let text = format!("{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
    if out.status.success() { Ok(text) } else { Err(text) }
}

/// Two builds for init-script tests, each with `files` under `app`: one in the Groovy DSL without
/// Isolated Projects, one in the Kotlin DSL with it (and so the configuration cache).
#[cfg(test)]
pub(crate) fn write_test_builds(
    base: &Path,
    groovy: &str,
    kotlin: &str,
    files: &[(&str, &str)],
) -> [(PathBuf, bool); 2] {
    let plain = base.join("plain");
    let isolated = base.join("isolated");
    let mut all = vec![
        (plain.join("gradle.properties"), "org.gradle.daemon=false\n".to_owned()),
        (plain.join("settings.gradle"), "rootProject.name = 'plain'\ninclude 'app'\n".to_owned()),
        (plain.join("app/build.gradle"), groovy.to_owned()),
        (
            isolated.join("gradle.properties"),
            "org.gradle.daemon=false\norg.gradle.configuration-cache=true\n\
             org.gradle.isolated-projects=true\norg.gradle.unsafe.isolated-projects=true\n"
                .to_owned(),
        ),
        (
            isolated.join("settings.gradle.kts"),
            "rootProject.name = \"isolated\"\ninclude(\"app\")\nincludeBuild(\"inc\")\n".to_owned(),
        ),
        // An included build with a project at the same path, whose tasks are realized early.
        (isolated.join("inc/settings.gradle.kts"), "rootProject.name = \"inc\"\ninclude(\"app\")\n".to_owned()),
        (isolated.join("inc/app/build.gradle.kts"), "plugins { java }\ntasks.all {}\n".to_owned()),
        (isolated.join("app/build.gradle.kts"), kotlin.to_owned()),
    ];
    for (rel, text) in files {
        all.push((plain.join("app").join(rel), text.to_string()));
        all.push((isolated.join("app").join(rel), text.to_string()));
    }
    for (path, text) in all {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, text).unwrap();
    }
    [(plain, false), (isolated, true)]
}

#[cfg(test)]
mod tests {
    #[test]
    fn discovered_builds_are_reused_until_forgotten() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        std::fs::create_dir_all(root.join("a")).unwrap();
        std::fs::write(root.join("a/settings.gradle"), "").unwrap();
        assert_eq!(super::cached_build_dirs(root), vec![root.join("a")]);
        std::fs::create_dir_all(root.join("b")).unwrap();
        std::fs::write(root.join("b/build.gradle"), "").unwrap();
        // A walk per call is thousands of round trips on a network share.
        assert_eq!(super::cached_build_dirs(root), vec![root.join("a")]);
        super::forget_build_dirs(&root.join("b"));
        assert_eq!(super::cached_build_dirs(root), vec![root.join("a"), root.join("b")]);
        // A sync sees a new build at once, and so does every later lookup.
        std::fs::create_dir_all(root.join("c")).unwrap();
        std::fs::write(root.join("c/build.gradle"), "").unwrap();
        let all = vec![root.join("a"), root.join("b"), root.join("c")];
        assert_eq!(super::build_dirs(root), all);
        assert_eq!(super::cached_build_dirs(root), all);
    }

    #[test]
    fn default_linkage_discovers_all_shallow_builds() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        for file in [
            "Cargo.toml",
            "package.json",
            "fixtures/kotlin-gradle/settings.gradle.kts",
            "fixtures/kotlin-gradle/build.gradle.kts",
            "fixtures/kotlin-gradle/tools/settings.gradle",
            "services/backend/api/settings.gradle",
            "standalone/build.gradle",
            "ignored/src/settings.gradle",
            "ignored/out/build.gradle",
            "node_modules/example/settings.gradle",
            "target/example/build.gradle",
            "build/example/settings.gradle",
            "dist/example/build.gradle",
            "vendor/example/settings.gradle",
            ".hidden/settings.gradle",
            "too/deep/to/find/settings.gradle",
        ] {
            let path = root.join(file);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, "").unwrap();
        }
        let models = super::load_linked(root, &Default::default());
        assert_eq!(
            models.iter().map(|m| m.dir.as_str()).collect::<Vec<_>>(),
            ["fixtures/kotlin-gradle", "ignored/src", "services/backend/api", "standalone"]
        );
        std::fs::write(root.join("build.gradle.kts"), "").unwrap();
        let models = super::load_linked(root, &Default::default());
        assert_eq!(models.len(), 1);
        assert!(models[0].dir.is_empty());
    }

    #[test]
    fn builds_linked_in_idea_join_the_discovered_ones_until_the_settings_link_builds() {
        let temp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(temp.path()).unwrap();
        let root = base.join("workspace");
        for dir in ["workspace", "workspace/mc/1.7.10", "workspace/mc/1.12.2", "workspace/mc/other", "external"] {
            std::fs::create_dir_all(base.join(dir)).unwrap();
            std::fs::write(base.join(dir).join("settings.gradle"), "").unwrap();
        }
        let settings = ide_core::settings::GradleSettings::default();
        let dirs = || {
            let models = super::load_linked(&root, &settings);
            models.into_iter().map(|m| (m.dir, m.linked_in_idea)).collect::<Vec<_>>()
        };
        assert_eq!(dirs(), [(String::new(), false)], "a build nested in another is not discovered");
        assert_eq!(super::explicit_links(&root, &settings), None);

        let link = |path: &str| {
            format!(
                r#"<GradleProjectSettings><option name="externalProjectPath" value="{path}" /><option name="modules">
                   <set><option value="$PROJECT_DIR$/mc/other" /></set></option></GradleProjectSettings>"#
            )
        };
        let links =
            ["$PROJECT_DIR$", "$PROJECT_DIR$/mc/1.12.2", "$PROJECT_DIR$/mc/1.7.10", "$PROJECT_DIR$/../external"];
        let links = links.into_iter().chain(["$PROJECT_DIR$/gone"]).map(link).collect::<String>();
        std::fs::create_dir(root.join(".idea")).unwrap();
        std::fs::write(
            root.join(".idea/gradle.xml"),
            format!(
                r#"<?xml version="1.0" encoding="UTF-8"?><project version="4"><component name="GradleSettings">
                   <option name="linkedExternalProjectsSettings">{links}</option></component></project>"#
            ),
        )
        .unwrap();
        let external = super::rel(&root, &base.join("external"));
        let expected =
            [(String::new(), false), ("mc/1.12.2".into(), true), ("mc/1.7.10".into(), true), (external.clone(), true)];
        assert_eq!(dirs(), expected);
        let all = ["", "mc/1.12.2", "mc/1.7.10", external.as_str()];
        assert_eq!(super::linked_dirs_cached(&root, &settings), all);
        assert_eq!(super::explicit_links(&root, &settings).unwrap(), all);

        let unlinked =
            ide_core::settings::GradleSettings { linked_projects: Some(vec!["".into()]), ..settings.clone() };
        assert_eq!(super::load_linked(&root, &unlinked).len(), 1, "the project's own links win");
        std::fs::write(root.join(".idea/gradle.xml"), "<project").unwrap();
        assert_eq!(dirs().len(), 1);
    }

    #[test]
    fn internal_build_dirs_lists_sibling_builds_inside_the_root_only() {
        let temp = tempfile::tempdir().unwrap();
        let base = ide_core::canonicalize(temp.path()).unwrap();
        let root = base.join("workspace");
        for name in ["repo-a", "repo-b"] {
            std::fs::create_dir_all(root.join(name)).unwrap();
            std::fs::write(root.join(name).join("settings.gradle"), "").unwrap();
        }
        let external = base.join("external");
        std::fs::create_dir_all(&external).unwrap();
        std::fs::write(external.join("build.gradle"), "").unwrap();
        // Discovered: sibling builds come back; a build at the root itself would not (below).
        assert_eq!(
            super::internal_build_dirs(&root, &Default::default()),
            vec![root.join("repo-a"), root.join("repo-b")]
        );
        // Linked: explicit linkage yields the same set; entries outside `root` stay out.
        let linked = ide_core::settings::GradleSettings {
            linked_projects: Some(vec!["repo-a".into(), "repo-b".into(), "../external".into()]),
            ..Default::default()
        };
        assert_eq!(super::internal_build_dirs(&root, &linked), vec![root.join("repo-a"), root.join("repo-b")]);
        // A build at the root itself (`""`) is not listed, leaving nothing inside `root`.
        std::fs::write(root.join("build.gradle.kts"), "").unwrap();
        super::forget_build_dirs(&root);
        assert_eq!(super::internal_build_dirs(&root, &Default::default()), Vec::<PathBuf>::new());
    }

    #[cfg(unix)]
    #[test]
    fn default_linkage_does_not_follow_symlinks() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        std::fs::create_dir(root.join("real")).unwrap();
        std::fs::write(root.join("real/build.gradle"), "").unwrap();
        std::os::unix::fs::symlink(root.join("real"), root.join("alias")).unwrap();
        let models = super::load_linked(root, &Default::default());
        assert_eq!(models.iter().map(|m| m.dir.as_str()).collect::<Vec<_>>(), ["real"]);
    }

    #[test]
    fn a_path_from_the_ui_finds_the_saved_link() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("workspace");
        let external = temp.path().join("external");
        for dir in [root.join("a"), external.clone()] {
            std::fs::create_dir_all(&dir).unwrap();
            std::fs::write(dir.join("settings.gradle"), "").unwrap();
        }
        let native = |p: &std::path::Path| p.to_string_lossy().into_owned();
        // Saved by linking; unlinking may send a native, absolute or non-canonical spelling.
        for (dir, sent) in [
            ("a", native(&root.join("a"))),
            ("a", "a".to_owned()),
            ("a", native(&root.join("a").join("..").join("a"))),
            ("../external", native(&external)),
        ] {
            let saved = super::normalize_linked_projects(&root, &[dir.into()]).unwrap();
            assert_eq!(super::linked_project_key(&root, &sent), saved[0], "{sent}");
        }
        // A folder deleted since it was linked still matches its saved entry.
        assert_eq!(super::linked_project_key(&root, r"gone\build"), "gone/build");
    }

    #[test]
    fn explicit_linkage_preserves_default_discovery_and_can_unlink_every_build() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        for dir in ["a", "b"] {
            std::fs::create_dir(root.join(dir)).unwrap();
            std::fs::write(root.join(dir).join("settings.gradle"), format!("rootProject.name = '{dir}'")).unwrap();
        }
        assert_eq!(
            super::load_linked(root, &Default::default()).iter().map(|m| m.dir.as_str()).collect::<Vec<_>>(),
            ["a", "b"]
        );
        let mut settings = ide_core::settings::GradleSettings {
            linked_projects: Some(vec!["b".into(), "./b".into(), "a".into()]),
            ..Default::default()
        };
        let models = super::load_linked(root, &settings);
        assert_eq!(models.iter().map(|g| g.dir.as_str()).collect::<Vec<_>>(), ["b", "a"]);
        settings.linked_projects = Some(vec![]);
        assert!(super::load_linked(root, &settings).is_empty());
        assert!(super::normalize_linked_projects(root, &["missing".into()]).is_err());
        assert!(super::normalize_linked_projects(root, &["".into()]).is_err());
        assert!(super::load_build(root, root).is_none(), "exact loading never picks a child");
    }

    #[cfg(unix)]
    #[test]
    fn linked_directories_deduplicate_symlinks_and_keep_external_builds() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("workspace");
        let external = temp.path().join("external");
        std::fs::create_dir(&root).unwrap();
        std::fs::create_dir(&external).unwrap();
        std::fs::write(external.join("build.gradle"), "").unwrap();
        std::os::unix::fs::symlink(&external, root.join("alias")).unwrap();
        let dirs = super::normalize_linked_projects(&root, &["alias".into(), "../external".into()]).unwrap();
        assert_eq!(dirs, [external.canonicalize().unwrap().to_string_lossy().to_string()]);
    }
    #[test]
    fn script_dependencies_read_string_and_map_notations() {
        let script = r#"
plugins { id 'java' }
dependencies {
    implementation 'com.google.guava:guava:33.0.0-jre'
    api("org.slf4j:slf4j-api:2.0.9")
    testImplementation "junit:junit:4.13.2@jar"
    // implementation 'commented:out:1.0'
    compileOnly group: 'org.projectlombok', name: 'lombok', version: '1.18.30'
    runtimeOnly(group = "com.h2database", name = "h2", version = "2.2.224")
    implementation "org.x:dyn:${ver}"
    implementation 'org.x:range:1.+'
    implementation libs.okhttp
    implementation project(':core')
    classpath 'not:a:library'
}
"#;
        let deps = script_dependencies(script, &BTreeMap::new(), &VersionCatalogs::default());
        let names: Vec<String> = deps.iter().map(|(g, a, v)| format!("{g}:{a}:{v}")).collect();
        assert_eq!(
            names,
            [
                "com.google.guava:guava:33.0.0-jre",
                "org.slf4j:slf4j-api:2.0.9",
                "junit:junit:4.13.2",
                "org.projectlombok:lombok:1.18.30",
                "com.h2database:h2:2.2.224",
            ]
        );
    }

    #[test]
    fn catalog_accessors_fold_separators_and_capitals() {
        assert_eq!(accessor_segments("spring-boot"), ["spring", "boot"]);
        assert_eq!(accessor_segments("log4j2_api"), ["log4j2", "api"]);
        assert_eq!(property_name("JSONPath"), "jsonPath");
        assert_eq!(property_name("JSON"), "json");
        assert_eq!(property_name("Json"), "json");
        assert_eq!(property_name("foo"), "foo");
        assert_eq!(property_name(""), "");
    }

    #[test]
    fn script_dependencies_resolve_version_catalog_aliases() {
        let dir = tempfile::tempdir().expect("temp dir");
        let gradle = dir.path().join("gradle");
        std::fs::create_dir_all(&gradle).expect("create gradle dir");
        std::fs::write(
            gradle.join("libs.versions.toml"),
            r#"
[versions]
springboot = "3.5.16"
slf4j = { require = "2.0.9" }

[libraries]
spring-boot-starter-web = { group = "org.springframework.boot", artifact = "spring-boot-starter-web", version.ref = "springboot" }
slf4j-api = { module = "org.slf4j:slf4j-api", version.ref = "slf4j" }
gson = "com.google.code.gson:gson:2.11.0"
lombok = { group = "org.projectlombok", name = "lombok", version = "1.18.36" }
groovy-JSON = { module = "org.apache.groovy:groovy-json", version = "4.0.21" }
kotlin-stdlib = { module = "org.jetbrains.kotlin:kotlin-stdlib", version = "2.1.21" }
dynamic = { module = "org.x:dynamic", version = "${ghost}" }
broken = { group = "org.x", artifact = "broken" }
junit = "junit:junit:4.13.2"
mockito = { module = "org.mockito:mockito-core", version = "5.12.0" }

[bundles]
testing = ["junit", "mockito", "absent"]

[plugins]
spring-boot = { id = "org.springframework.boot", version.ref = "springboot" }
"#,
        )
        .expect("write libs.versions.toml");
        std::fs::write(
            gradle.join("deps.versions.toml"),
            "[libraries]\ncommons = \"org.apache.commons:commons-lang3:3.14.0\"\n",
        )
        .expect("write deps.versions.toml");
        let catalogs = read_version_catalogs(dir.path());
        let script = r#"
dependencies {
    implementation(libs.spring.boot.starter.web)
    implementation libs.slf4j.api
    compileOnly(libs.lombok)
    runtimeOnly(libs.gson)
    implementation(libs.groovy.JSON)
    implementation(platform(libs.kotlin.stdlib))
    implementation(libs.bundles.testing)
    implementation(deps.commons.get())
    implementation(libs.versions.springboot.get())
    api(libs.unknown.alias)
    implementation("text with libs.not.a.chain inside")
    implementation(libs.dynamic)
}
"#;
        let names: Vec<String> = script_dependencies(script, &BTreeMap::new(), &catalogs)
            .into_iter()
            .map(|(g, a, v)| format!("{g}:{a}:{v}"))
            .collect();
        assert_eq!(
            names,
            [
                "org.springframework.boot:spring-boot-starter-web:3.5.16",
                "org.slf4j:slf4j-api:2.0.9",
                "org.projectlombok:lombok:1.18.36",
                "com.google.code.gson:gson:2.11.0",
                "org.apache.groovy:groovy-json:4.0.21",
                "org.jetbrains.kotlin:kotlin-stdlib:2.1.21",
                "junit:junit:4.13.2",
                "org.mockito:mockito-core:5.12.0",
                "org.apache.commons:commons-lang3:3.14.0",
            ]
        );
    }

    #[test]
    fn applied_scripts_read_groovy_and_kotlin_forms() {
        let script = r#"
            apply plugin: 'java'
            apply from: 'gradle/dependencies.gradle'
            apply from: file('gradle/extra.gradle')
            apply(from = "gradle/kotlin.gradle.kts")
            apply(from = file("gradle/kotlin-file.gradle.kts"))
            // apply from: 'commented.gradle'
            reapply from: 'not-a-call.gradle'
        "#;
        assert_eq!(
            applied_scripts(script),
            [
                "gradle/dependencies.gradle",
                "gradle/extra.gradle",
                "gradle/kotlin.gradle.kts",
                "gradle/kotlin-file.gradle.kts"
            ]
        );
    }

    #[test]
    fn ext_values_fill_in_dependency_versions() {
        let script = r#"
            ext {
                gsonVersion = '2.8.9'
                junit = "4.13.2"
            }
            ext.logback = '1.4.14'
            dependencies {
                implementation "com.google.code.gson:gson:${gsonVersion}"
                testImplementation "junit:junit:$junit"
                implementation "ch.qos.logback:logback-classic:${ext.logback}"
                implementation 'org.plain:literal:1.0'
                implementation "org.x:unknown:${missing}"
            }
        "#;
        let names: Vec<String> = script_dependencies(script, &script_properties(script), &VersionCatalogs::default())
            .into_iter()
            .map(|(g, a, v)| format!("{g}:{a}:{v}"))
            .collect();
        assert_eq!(
            names,
            [
                "com.google.code.gson:gson:2.8.9",
                "junit:junit:4.13.2",
                "ch.qos.logback:logback-classic:1.4.14",
                "org.plain:literal:1.0",
            ]
        );
    }

    #[test]
    fn extra_properties_support_brackets_and_kotlin_delegates() {
        for declaration in [
            "ext.x = '1.2'",
            "ext { x = '1.2' }",
            "ext[\"x\"] = '1.2'",
            "extra[\"x\"] = \"1.2\"",
            "val x by extra(\"1.2\")",
        ] {
            let script = format!("{declaration}\ndependencies {{ implementation \"g:a:${{x}}\" }}");
            assert_eq!(
                script_dependencies(&script, &script_properties(&script), &VersionCatalogs::default()),
                [("g".into(), "a".into(), "1.2".into())],
                "{declaration}"
            );
        }
    }

    #[test]
    fn resolves_a_dependency_declared_through_an_ext_map_reference() {
        let script = r#"
            ext.versions = [
                springBoot : '2.0.8.RELEASE',
                exampleCommon : '1.0.30-SNAPSHOT',
            ]

            ext.libraries = [
                exampleCommon : "com.example:example-common:${versions.exampleCommon}",
                springWeb : "org.springframework:spring-web:${versions.springBoot}",
                poi : ["org.example:easypoi-base:${versions.springBoot}",
                    "org.example:easypoi-web:${versions.springBoot}"],
                flextable : dependencies.create("com.example:internal-flextable:0.2.8-SNAPSHOT") {
                    exclude group: 'org.apache.tomcat.embed', module: 'tomcat-embed-core'
                    force = true
                },
            ]

            dependencies {
                compile libraries.exampleCommon
                compile libraries.springWeb
                compile libraries.poi
                compile libraries.flextable
                compile 'org.apache.commons:commons-collections4:4.1'
            }
        "#;
        assert_eq!(
            script_dependencies(script, &script_properties(script), &VersionCatalogs::default()),
            [
                ("com.example".into(), "example-common".into(), "1.0.30-SNAPSHOT".into()),
                ("org.springframework".into(), "spring-web".into(), "2.0.8.RELEASE".into()),
                ("org.example".into(), "easypoi-base".into(), "2.0.8.RELEASE".into()),
                ("org.example".into(), "easypoi-web".into(), "2.0.8.RELEASE".into()),
                ("com.example".into(), "internal-flextable".into(), "0.2.8-SNAPSHOT".into()),
                ("org.apache.commons".into(), "commons-collections4".into(), "4.1".into())
            ]
        );
    }

    #[test]
    fn parsers_ignore_apply_and_ext_inside_strings() {
        let script = r#"
            println "apply from: 'fake.gradle'"
            println "ext.x = 'bogus'"
            ext.real = '1'
        "#;
        assert!(applied_scripts(script).is_empty());
        assert_eq!(script_properties(script), BTreeMap::from([("real".into(), "1".into())]));
    }

    #[test]
    fn dependency_statements_preserve_interpolation_and_escaped_quotes() {
        let script = r#"dependencies { implementation "g:a:${v}"; api(group = "g", name = "b", version = "${v}-RC1") }; dependencies { runtimeOnly 'g:c:2' }"#;
        let properties = BTreeMap::from([("v".into(), "1.2".into())]);
        assert_eq!(
            script_dependencies(script, &properties, &VersionCatalogs::default()),
            [
                ("g".into(), "a".into(), "1.2".into()),
                ("g".into(), "b".into(), "1.2-RC1".into()),
                ("g".into(), "c".into(), "2".into())
            ]
        );
        assert_eq!(
            statements(r#"println "escaped\"; {still quoted}"; implementation 'g:a:1'"#),
            [r#"println "escaped\"; {still quoted}""#, " implementation 'g:a:1'"]
        );
    }

    #[test]
    fn dependency_versions_skip_unresolved_names_and_expressions() {
        let script = r#"dependencies {
            implementation "g:missing:${unknown}"
            implementation "g:expression:${1 + 2}"
            implementation "g:cyclic:${cycle}"
            implementation 'g:range:[1,2)'
            implementation 'g:dynamic:1.+'
        }"#;
        let properties = BTreeMap::from([("cycle".into(), "${cycle}".into())]);
        assert!(script_dependencies(script, &properties, &VersionCatalogs::default()).is_empty());
    }

    #[test]
    fn extra_property_references_support_qualified_and_bracket_access() {
        let script = r#"dependencies {
            implementation "g:a:${ext.x}"
            implementation "g:b:${extra.x}"
            implementation "g:c:${ext['x']}"
            implementation "g:d:${extra["x"]}"
        }"#;
        let properties = BTreeMap::from([("x".into(), "1".into())]);
        assert_eq!(script_dependencies(script, &properties, &VersionCatalogs::default()).len(), 4);
    }

    #[test]
    fn applied_scripts_are_read_recursively_and_survive_cycles() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        std::fs::create_dir_all(root.join("gradle")).unwrap();
        std::fs::write(root.join("build.gradle"), "apply from: 'gradle/deps.gradle'\n").unwrap();
        std::fs::write(root.join("gradle/deps.gradle"), "apply from: '$rootDir/gradle/more.gradle'\n").unwrap();
        std::fs::write(root.join("gradle/more.gradle"), "apply from: 'deps.gradle'\n").unwrap();

        let scripts: Vec<String> = scripts_of(root, root, root, Path::new("build.gradle"))
            .into_iter()
            .map(|(path, _)| path.strip_prefix(root).unwrap().to_string_lossy().replace('\\', "/"))
            .collect();
        assert_eq!(scripts, ["build.gradle", "gradle/deps.gradle", "gradle/more.gradle"]);
        assert_eq!(build_files(root, &load(root).unwrap()).len(), 3);
    }

    #[test]
    fn applied_paths_prefer_the_project_directory() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        std::fs::create_dir_all(root.join("gradle")).unwrap();
        std::fs::write(root.join("build.gradle"), "apply from: 'gradle/deps.gradle'").unwrap();
        std::fs::write(root.join("gradle/deps.gradle"), "apply from: 'versions.gradle'").unwrap();
        std::fs::write(root.join("versions.gradle"), "right").unwrap();
        std::fs::write(root.join("gradle/versions.gradle"), "wrong").unwrap();
        let scripts = scripts_of(root, root, root, Path::new("build.gradle"));
        assert_eq!(scripts.len(), 3);
        assert_eq!(scripts[2].1, "right");
    }

    #[test]
    fn nested_applied_paths_are_relative_to_the_project_directory() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        std::fs::create_dir_all(root.join("gradle")).unwrap();
        std::fs::write(root.join("build.gradle"), "apply from: 'gradle/a.gradle'").unwrap();
        std::fs::write(root.join("gradle/a.gradle"), "apply from: 'gradle/b.gradle'").unwrap();
        std::fs::write(root.join("gradle/b.gradle"), "").unwrap();
        let scripts = scripts_of(root, root, root, Path::new("build.gradle"));
        assert_eq!(scripts.len(), 3);
        assert_eq!(scripts[2].0, root.join("gradle/b.gradle"));
    }

    #[test]
    fn applied_paths_fall_back_to_the_applying_script_directory() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        std::fs::create_dir_all(root.join("gradle")).unwrap();
        std::fs::write(root.join("build.gradle"), "apply from: 'gradle/a.gradle'").unwrap();
        std::fs::write(root.join("gradle/a.gradle"), "apply from: 'c.gradle'").unwrap();
        std::fs::write(root.join("gradle/c.gradle"), "").unwrap();
        let scripts = scripts_of(root, root, root, Path::new("build.gradle"));
        assert_eq!(scripts.len(), 3);
        assert_eq!(scripts[2].0, root.join("gradle/c.gradle"));
    }

    #[test]
    fn applied_paths_resolve_gradle_directory_variables() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let project = root.join("app");
        let script = project.join("gradle/deps.gradle");
        std::fs::create_dir_all(script.parent().unwrap()).unwrap();
        std::fs::write(root.join("shared.gradle"), "").unwrap();
        std::fs::write(project.join("local.gradle"), "").unwrap();
        for prefix in ["$rootDir", "${rootDir}", "$rootProject.projectDir", "${rootProject.projectDir}"] {
            assert_eq!(
                resolve_script(&format!("{prefix}/shared.gradle"), &script, &project, root),
                Some(root.join("shared.gradle")),
                "{prefix}"
            );
        }
        for prefix in ["$projectDir", "${projectDir}"] {
            assert_eq!(
                resolve_script(&format!("{prefix}/local.gradle"), &script, &project, root),
                Some(project.join("local.gradle")),
                "{prefix}"
            );
        }
        assert_eq!(
            resolve_script(root.join("shared.gradle").to_str().unwrap(), &script, &project, root),
            Some(root.join("shared.gradle"))
        );
    }

    #[test]
    fn applied_scripts_skip_urls_and_missing_files() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        // Even a local path resembling a URL must not be read.
        if !cfg!(windows) {
            for scheme in ["http", "https"] {
                let local = root.join(format!("{scheme}:/example.com/deps.gradle"));
                std::fs::create_dir_all(local.parent().unwrap()).unwrap();
                std::fs::write(local, "implementation 'g:remote:1'").unwrap();
            }
        }
        std::fs::write(root.join("build.gradle"), "apply from: 'http://example.com/deps.gradle'\napply(from = \"https://example.com/deps.gradle\")\napply from: 'missing.gradle'").unwrap();
        assert_eq!(scripts_of(root, root, root, Path::new("build.gradle")).len(), 1);
    }

    #[test]
    fn applied_scripts_deduplicate_self_application_and_path_aliases() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        std::fs::create_dir_all(root.join("gradle")).unwrap();
        std::fs::write(
            root.join("build.gradle"),
            "apply from: 'build.gradle'\napply from: 'gradle/../build.gradle'\napply from: 'gradle/a.gradle'",
        )
        .unwrap();
        std::fs::write(root.join("gradle/a.gradle"), "apply from: '../build.gradle'").unwrap();
        assert_eq!(scripts_of(root, root, root, Path::new("build.gradle")).len(), 2);
    }

    #[cfg(unix)]
    #[test]
    fn applied_scripts_deduplicate_symlink_cycles() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        std::fs::write(root.join("build.gradle"), "apply from: 'alias/build.gradle'").unwrap();
        std::os::unix::fs::symlink(root, root.join("alias")).unwrap();
        assert_eq!(scripts_of(root, root, root, Path::new("build.gradle")).len(), 1);
    }

    #[test]
    fn applied_script_traversal_bounds_depth_and_total_files() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        for i in 0..300 {
            std::fs::write(root.join(format!("{i}.gradle")), format!("apply from: '{}.gradle'", i + 1)).unwrap();
        }
        let chain = scripts_of(root, root, root, Path::new("0.gradle"));
        assert_eq!(chain.len(), 33);
        let fanout: String = (0..300).map(|i| format!("apply from: '{i}.gradle'\n")).collect();
        std::fs::write(root.join("build.gradle"), fanout).unwrap();
        assert_eq!(scripts_of(root, root, root, Path::new("build.gradle")).len(), 256);
    }

    #[test]
    fn applied_scripts_use_their_composite_build_root() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        std::fs::create_dir_all(root.join("included/app")).unwrap();
        std::fs::write(root.join("build.gradle"), "").unwrap();
        std::fs::write(root.join("included/build.gradle"), "").unwrap();
        std::fs::write(root.join("included/app/build.gradle"), "apply from: \"${rootDir}/deps.gradle\"").unwrap();
        std::fs::write(root.join("included/deps.gradle"), "implementation 'g:included:1'").unwrap();
        let mut model = load(root).unwrap();
        for (path, dir) in [(":included", "included"), (":included:app", "included/app")] {
            let mut project = project_at(root, path.into(), path.into(), &root.join(dir));
            project.build = Some(":included".into());
            model.projects.push(project);
        }
        assert!(build_files(root, &model).contains(&root.join("included/deps.gradle")));
        let model = crate::BuildModel { maven: None, gradle: vec![model], sbt: Vec::new() };
        assert_eq!(
            crate::dependency_coordinates(root, &model, root.join(".cache").as_path())[0].artifact_id,
            "included"
        );
    }

    use super::*;

    #[test]
    fn a_selected_root_beats_another_modules_hidden_claim_in_either_order() {
        let shared = PathBuf::from("/p/shared/src");
        let a = (shared.clone(), ReportedRoot::Hidden, "/p/a");
        let b = (shared.clone(), ReportedRoot::Source, "/p/b");
        let c = (shared.clone(), ReportedRoot::Test, "/p/c");
        for order in [[&a, &b, &c], [&b, &a, &c], [&c, &a, &b]] {
            let (mut out, mut index) = (Vec::new(), HashMap::new());
            for (dir, kind, owner) in order {
                claim(&mut out, &mut index, dir.clone(), *kind, owner);
            }
            assert_eq!(out.len(), 1);
            let expected = if order[0].1 == ReportedRoot::Test { ReportedRoot::Test } else { ReportedRoot::Source };
            assert_eq!(out[0].1, expected, "the first active role wins, Hidden never does: {order:?}");
        }
        let (mut hidden_only, mut index) = (Vec::new(), HashMap::new());
        claim(&mut hidden_only, &mut index, shared.clone(), ReportedRoot::Hidden, "/p/a");
        claim(&mut hidden_only, &mut index, shared, ReportedRoot::Hidden, "/p/b");
        assert_eq!(hidden_only.len(), 1);
    }

    #[test]
    fn a_build_folder_shared_with_a_source_set_keeps_the_role_reported_first() {
        let project = |dir: &str, src: &str, build: &str| ReportedProject {
            dir: dir.into(),
            build_dir: Some(build.into()),
            source_sets: vec![ReportedSourceSet { name: "main".into(), src: vec![src.into()], ..Default::default() }],
            ..Default::default()
        };
        let reported = [
            project("/p/a", "/p/a/src", "/p/out"),
            project("/p/b", "/p/out", "/p/a/src"),
            project("/p/c", "/p/out/", "/p/out"),
            project("/p/d", "/p/a/SRC", "/p/a/src/build"),
        ];
        let roots = reported_source_roots(&reported, &BTreeMap::new());
        let got: Vec<_> = roots.iter().map(|(d, k, o)| (d.to_str().unwrap(), *k, o.to_str().unwrap())).collect();
        assert_eq!(
            got,
            [
                ("/p/a/src", ReportedRoot::Source, "/p/a"),
                ("/p/out", ReportedRoot::Excluded, "/p/a"),
                ("/p/a/src", ReportedRoot::Excluded, "/p/b"),
                ("/p/out", ReportedRoot::Excluded, "/p/c"),
                ("/p/a/SRC", ReportedRoot::Source, "/p/d"),
                ("/p/a/src/build", ReportedRoot::Excluded, "/p/d"),
            ]
        );
    }

    #[test]
    fn another_variants_folder_becomes_a_source_root_after_being_a_build_folder() {
        let android = crate::android::ReportedAndroid {
            build_types: ["debug", "release"]
                .map(|name| crate::android::BuildType { name: name.into(), ..Default::default() })
                .into(),
            source_sets: vec![crate::android::AndroidSourceSet {
                name: "release".into(),
                src: vec!["/p/shared".into()],
                ..Default::default()
            }],
            ..Default::default()
        };
        let reported = [
            ReportedProject { dir: "/p/a".into(), android: Some(android), ..Default::default() },
            ReportedProject { dir: "/p/b".into(), build_dir: Some("/p/shared".into()), ..Default::default() },
            ReportedProject {
                dir: "/p/c".into(),
                source_sets: vec![ReportedSourceSet { src: vec!["/p/shared".into()], ..Default::default() }],
                ..Default::default()
            },
        ];
        let shared = PathBuf::from("/p/shared");
        assert_eq!(
            reported_source_roots(&reported, &BTreeMap::new()),
            [
                (shared.clone(), ReportedRoot::Source, PathBuf::from("/p/c")),
                (shared, ReportedRoot::Excluded, PathBuf::from("/p/b")),
            ]
        );
    }

    #[test]
    fn isolated_projects_are_read_from_the_build_and_the_user_home() {
        let temp = tempfile::tempdir().unwrap();
        let (build, home) = (temp.path().join("build"), temp.path().join("home"));
        std::fs::create_dir_all(&build).unwrap();
        std::fs::create_dir_all(&home).unwrap();
        let enabled = |user_home: Option<&Path>| isolated_projects(&build, user_home);
        assert!(!enabled(Some(&home)), "no gradle.properties");
        std::fs::write(build.join("gradle.properties"), "org.gradle.jvmargs=-Xmx2g\n").unwrap();
        assert!(!enabled(Some(&home)), "not enabled");
        std::fs::write(build.join("gradle.properties"), "org.gradle.isolated-projects=true\n").unwrap();
        assert!(enabled(Some(&home)), "the build's gradle.properties");
        assert!(enabled(None));
        std::fs::write(home.join("gradle.properties"), "org.gradle.isolated-projects=false\n").unwrap();
        assert!(!enabled(Some(&home)), "the user home overrides the build");
        std::fs::write(build.join("gradle.properties"), "").unwrap();
        std::fs::write(home.join("gradle.properties"), "org.gradle.unsafe.isolated-projects = true\n").unwrap();
        assert!(enabled(Some(&home)), "the user home's gradle.properties, Gradle 8 name");
        std::fs::write(build.join("gradle.properties"), "org.gradle.isolated-projects=false\n").unwrap();
        assert!(!enabled(Some(&home)), "disabled under either name wins");
    }

    #[test]
    fn gradle_properties_move_the_local_maven_repository() {
        let temp = tempfile::tempdir().unwrap();
        let (build, home) = (temp.path().join("build"), temp.path().join("home"));
        for dir in [&build, &home] {
            std::fs::create_dir_all(dir).unwrap();
        }
        assert_eq!(maven_local_in(&build, Some(&home)), None);
        std::fs::write(build.join("gradle.properties"), "systemProp.maven.repo.local=repo\n").unwrap();
        assert_eq!(maven_local_in(&build, Some(&home)), Some(build.join("repo")));
        let moved = temp.path().join("moved");
        let text = format!("systemProp.maven.repo.local={}\n", moved.to_string_lossy().replace('\\', "/"));
        std::fs::write(home.join("gradle.properties"), text).unwrap();
        assert_eq!(maven_local_in(&build, Some(&home)), Some(moved));
    }

    #[test]
    fn the_gradle_user_home_is_the_builds_setting_then_the_environment_then_dot_gradle() {
        let dir = Path::new("/build");
        let env = BTreeMap::from([("GRADLE_USER_HOME".to_owned(), "/setting".to_owned())]);
        let inherited = || Some(std::ffi::OsString::from("/inherited"));
        let home = || Some(PathBuf::from("/home/u"));
        assert_eq!(user_home(dir, &env, inherited(), home()), Some(PathBuf::from("/setting")));
        assert_eq!(user_home(dir, &BTreeMap::new(), inherited(), home()), Some(PathBuf::from("/inherited")));
        assert_eq!(user_home(dir, &BTreeMap::new(), None, home()), Some(PathBuf::from("/home/u/.gradle")));
        let relative = Some(std::ffi::OsString::from("gradle-home"));
        assert_eq!(user_home(dir, &BTreeMap::new(), relative, home()), Some(PathBuf::from("/build/gradle-home")));
    }

    #[test]
    fn builds_without_isolated_projects_keep_their_command_line() {
        let temp = tempfile::tempdir().unwrap();
        let env = BTreeMap::from([("GRADLE_USER_HOME".to_owned(), temp.path().join("home").display().to_string())]);
        assert!(no_isolated_projects(temp.path(), &env).is_empty());
        std::fs::write(temp.path().join("gradle.properties"), "org.gradle.isolated-projects=true\n").unwrap();
        assert_eq!(
            no_isolated_projects(temp.path(), &env),
            ["-Dorg.gradle.isolated-projects=false", "-Dorg.gradle.unsafe.isolated-projects=false"]
        );
    }

    #[test]
    fn settings_scripts() {
        let kts = r#"
            // include("commented")
            rootProject.name = "gradle-demo"
            include("app", "lib")
            include(":libs:core")
            /* include("block") */
            includeBuild("plugins")
        "#;
        let s = parse_settings(kts);
        assert_eq!(s.name.as_deref(), Some("gradle-demo"));
        assert_eq!(s.includes, [":app", ":lib", ":libs:core"]);
        assert!(s.dirs.is_empty());

        let groovy = "rootProject.name = 'demo'\ninclude 'a',\n        'b'\ninclude ':c'\nprintln 'x'\n";
        let s = parse_settings(groovy);
        assert_eq!(s.name.as_deref(), Some("demo"));
        assert_eq!(s.includes, [":a", ":b", ":c"]);
    }

    #[test]
    fn settings_include_flat_and_project_dirs() {
        let groovy = r#"
            includeFlat 'svc-a'
            includeFlat 'svc-b', 'svc-c' // trailing comment
            ['x', 'y'].each { m -> include ":svc-a:$m" }
            include ':wo'
            project(':wo').projectDir = file('../svc-a/.worktrees/wo')
            project(":dyn").projectDir = file("${rootDir}/dyn")
            includeFlated 'not-a-call'
        "#;
        let s = parse_settings(groovy);
        assert_eq!(s.includes, [":svc-a", ":svc-b", ":svc-c", ":wo"]);
        assert_eq!(
            s.dirs.into_iter().collect::<Vec<_>>(),
            [
                (":svc-a".into(), "../svc-a".into()),
                (":svc-b".into(), "../svc-b".into()),
                (":svc-c".into(), "../svc-c".into()),
                (":wo".into(), "../svc-a/.worktrees/wo".into()),
            ]
        );

        let kts = "includeFlat(\"k\")\nproject(\":k\").projectDir = file(\"../other\")";
        let s = parse_settings(kts);
        assert_eq!(s.includes, [":k"]);
        assert_eq!(s.dirs.get(":k").map(String::as_str), Some("../other"));
    }

    #[test]
    fn loads_include_flat_siblings() {
        let tmp = tempfile::tempdir().unwrap();
        let ws = tmp.path();
        std::fs::create_dir_all(ws.join("root")).unwrap();
        std::fs::create_dir_all(ws.join("svc")).unwrap();
        std::fs::write(ws.join("root/settings.gradle"), "rootProject.name = 'Root'\nincludeFlat 'svc'").unwrap();
        std::fs::write(ws.join("svc/build.gradle"), "plugins { id 'java' }").unwrap();
        let root = ws.join("root");
        let m = load(&root).unwrap();
        let svc = m.projects.iter().find(|p| p.path == ":svc").unwrap();
        assert_eq!(Path::new(&svc.dir), ws.join("svc"));
        assert_eq!(svc.build_file.as_deref().map(Path::new), Some(ws.join("svc/build.gradle").as_path()));
        assert!(root.join(svc.build_file.as_ref().unwrap()).is_file());
    }

    #[test]
    fn task_list_output() {
        let out = "\
------------------------------------------------------------
Tasks runnable from root project 'gradle-demo'
------------------------------------------------------------

Application tasks
-----------------
app:run - Runs this project as a JVM application

Build Setup tasks
-----------------
init - Initializes a new Gradle build.
wrapper - Generates Gradle wrapper files.

Other tasks
-----------
app:compileJava - Compiles main Java source.
prepareKotlinBuildScriptModel
libs:core:jar

Rules
-----
Pattern: clean<TaskName>: Cleans the output files of a task.
";
        let tasks = parse_tasks(out);
        let flat: Vec<(&str, &str, &str, Option<&str>)> = tasks
            .iter()
            .map(|(p, t)| (p.as_str(), t.group.as_str(), t.name.as_str(), t.description.as_deref()))
            .collect();
        assert_eq!(
            flat,
            [
                (":app", "application", "run", Some("Runs this project as a JVM application")),
                (":", "build setup", "init", Some("Initializes a new Gradle build.")),
                (":", "build setup", "wrapper", Some("Generates Gradle wrapper files.")),
                (":app", "other", "compileJava", Some("Compiles main Java source.")),
                (":", "other", "prepareKotlinBuildScriptModel", None),
                (":libs:core", "other", "jar", None),
            ]
        );
    }

    #[test]
    fn loads_projects_and_default_tasks() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        std::fs::write(root.join("settings.gradle.kts"), "rootProject.name = \"demo\"\ninclude(\"app\")").unwrap();
        std::fs::create_dir_all(root.join("app")).unwrap();
        std::fs::write(root.join("app/build.gradle.kts"), "plugins { application }").unwrap();
        let wrapper = if cfg!(windows) { "gradlew.bat" } else { "gradlew" };
        std::fs::write(root.join(wrapper), "#!/bin/sh").unwrap();
        let m = load(root).unwrap();
        assert_eq!(m.dir, "");
        let ps: Vec<(&str, &str, &str, Option<&str>)> = m
            .projects
            .iter()
            .map(|p| (p.path.as_str(), p.name.as_str(), p.dir.as_str(), p.build_file.as_deref()))
            .collect();
        assert_eq!(ps, [(":", "demo", "", None), (":app", "app", "app", Some("app/build.gradle.kts"))]);
        assert!(m.projects[0].tasks.iter().any(|t| t.name == "wrapper"));
        assert!(!m.projects[0].tasks.iter().any(|t| t.name == "build"));
        assert!(m.projects[1].tasks.iter().any(|t| t.name == "run" && t.group == "application"));
        assert!(m.command.ends_with(wrapper));
        assert_eq!(build_files(root, &m).len(), 2);
        assert_eq!(m.java_version, None);
        assert_eq!(
            script_java_version("java { toolchain { languageVersion = JavaLanguageVersion.of(21) } }"),
            Some(21)
        );
        assert_eq!(script_java_version("sourceCompatibility = JavaVersion.VERSION_1_8"), Some(8));
        assert_eq!(script_java_version("kotlin { jvmToolchain(17) }"), Some(17));
        assert_eq!(script_java_version("sourceCompatibility = '11'"), Some(11));
        assert_eq!(script_java_version("sourceCompatibility =\n    JavaVersion.VERSION_17"), Some(17));
        assert_eq!(script_java_version("sourceCompatibility\r\n21"), None);

        let none = tempfile::tempdir().unwrap();
        assert!(load(none.path()).is_none());
    }

    #[test]
    fn java_version_after_a_gradle_property_read() {
        let script = "val previous = java.sourceCompatibility\njava { sourceCompatibility = JavaVersion.VERSION_17 }";
        assert_eq!(script_java_version(script), Some(17));
    }

    #[test]
    fn merges_included_builds_and_build_src_by_identity_path() {
        let tmp = tempfile::tempdir().unwrap();
        let ws = tmp.path();
        for d in ["shop/app", "shop/buildSrc", "lib/core"] {
            std::fs::create_dir_all(ws.join(d)).unwrap();
        }
        std::fs::write(ws.join("shop/settings.gradle"), "rootProject.name = 'shop'\ninclude 'app'").unwrap();
        std::fs::write(ws.join("lib/settings.gradle"), "include 'core'").unwrap();
        let root = ws.join("shop");
        // In evaluation order, as the init script prints it: nested builds first.
        let line = |path: &str, d: &str, build: Option<&str>| {
            let project = ReportedProject {
                path: path.into(),
                dir: ws.join(d).to_string_lossy().into_owned(),
                build: build.map(Into::into),
                resolvable_configurations: match path {
                    ":" => Some(vec!["reviewTools".into(), "runtimeClasspath".into()]),
                    ":lib:core" => Some(Vec::new()),
                    _ => None,
                },
                ..ReportedProject::default()
            };
            format!("{MODEL_LINE}{}\n", serde_json::to_string(&project).unwrap())
        };
        let out = [
            line(":lib", "lib", Some(":lib")),
            line(":lib:core", "lib/core", Some(":lib")),
            line(":buildSrc", "shop/buildSrc", Some(":buildSrc")),
            line(":", "shop", None),
            line(":app", "shop/app", None),
        ]
        .concat();
        let mut model = load(&root).unwrap();
        merge_reported_projects(&root, &mut model, &parse_reported_projects(&out));
        let projects: Vec<_> =
            model.projects.iter().map(|p| (p.path.as_str(), p.name.as_str(), p.build.as_deref())).collect();
        assert_eq!(
            projects,
            [
                (":", "shop", None),
                (":app", "app", None),
                (":buildSrc", "buildSrc", Some(":buildSrc")),
                (":lib", "lib", Some(":lib")),
                (":lib:core", "core", Some(":lib")),
            ]
        );
        let build_src = &model.projects[2];
        assert!(build_src.tasks.is_empty(), "buildSrc tasks cannot run from the root build");
        assert_eq!(
            model.projects[0].resolvable_configurations,
            Some(vec!["reviewTools".into(), "runtimeClasspath".into()])
        );
        assert_eq!(model.projects[1].resolvable_configurations, None);
        assert_eq!(model.projects[4].resolvable_configurations, Some(Vec::new()));
        assert!(!model.projects[4].tasks.is_empty());
        assert!(build_files(&root, &model).contains(&ws.join("lib/settings.gradle")));
    }

    #[test]
    fn reported_test_tasks_carry_the_source_folders_they_run() {
        let tmp = tempfile::tempdir().unwrap();
        let root = ide_core::canonicalize(tmp.path()).unwrap();
        let src = |dir: &str| root.join(dir).to_string_lossy().into_owned();
        let set = |name: &str, dirs: &[&str], tasks: &[&str]| ReportedSourceSet {
            name: name.into(),
            test: !tasks.is_empty(),
            src: dirs.iter().map(|d| src(d)).collect(),
            test_tasks: tasks.iter().map(|t| (*t).into()).collect(),
            ..ReportedSourceSet::default()
        };
        // As `gradle-model.gradle` prints a project with a JVM test suite.
        let reported = ReportedProject {
            path: ":app".into(),
            dir: src("app"),
            source_sets: vec![
                set("main", &["app/src/main/java"], &[]),
                set("test", &["app/src/test/java"], &["test"]),
                set(
                    "integrationTest",
                    &["app/src/integrationTest/java", "app/src/integrationTest/kotlin"],
                    &["integrationTest"],
                ),
            ],
            ..ReportedProject::default()
        };
        let line = format!("{MODEL_LINE}{}\n", serde_json::to_string(&reported).unwrap());
        assert!(line.contains(r#""testTasks":["integrationTest"]"#), "{line}");
        let mut model = GradleModel::default();
        merge_reported_projects(&root, &mut model, &parse_reported_projects(&line));
        let task = |name: &str, folders: &[&str]| GradleTestTask {
            name: name.into(),
            source_folders: folders.iter().map(|f| (*f).into()).collect(),
        };
        assert_eq!(
            model.projects[0].test_tasks,
            Some(vec![
                task("test", &["app/src/test/java"]),
                task("integrationTest", &["app/src/integrationTest/java", "app/src/integrationTest/kotlin"]),
            ])
        );
    }
}
